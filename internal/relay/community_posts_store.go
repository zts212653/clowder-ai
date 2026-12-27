package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// CreatePost creates a public card in a circle with daily per-device rate limiting.
func (s *CommunityStore) CreatePost(ctx context.Context, deviceID string, in CommunityPostInput, now time.Time) (CommunityPost, error) {
	if s == nil {
		return CommunityPost{}, ErrCommunityDisabled
	}
	circleID := strings.TrimSpace(in.CircleID)
	kind, ok := normalizeCommunityPostKind(in.Kind)
	if !ok {
		return CommunityPost{}, fmt.Errorf("%w: invalid post kind", ErrCommunityInvalid)
	}
	title, ok := cleanCommunityText(in.Title, CommunityMaxPostTitleRunes)
	if !ok || title == "" {
		return CommunityPost{}, fmt.Errorf("%w: title required (<= %d chars)", ErrCommunityInvalid, CommunityMaxPostTitleRunes)
	}
	body, ok := cleanCommunityText(in.Body, CommunityMaxPostBodyRunes)
	if !ok {
		return CommunityPost{}, fmt.Errorf("%w: body too long", ErrCommunityInvalid)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return CommunityPost{}, ErrCommunityDisabled
	}
	if banned, err := s.isBannedLocked(ctx, deviceID); err != nil {
		return CommunityPost{}, err
	} else if banned {
		return CommunityPost{}, ErrCommunityBanned
	}
	exists, err := s.circleExistsLocked(ctx, circleID)
	if err != nil {
		return CommunityPost{}, err
	}
	if !exists {
		return CommunityPost{}, fmt.Errorf("%w: unknown circle %q", ErrCommunityInvalid, circleID)
	}

	since := now.UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var recentCount int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM community_posts WHERE device_id = ? AND created_at >= ?`, deviceID, since).Scan(&recentCount); err != nil {
		return CommunityPost{}, err
	}
	if recentCount >= CommunityDailyPostLimit {
		return CommunityPost{}, ErrCommunityRateLimited
	}

	rawID, err := RandomBytes(9)
	if err != nil {
		return CommunityPost{}, err
	}
	postID := "cp_" + B64U(rawID)
	createdAt := now.UTC().Format(time.RFC3339)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO community_posts (id, circle_id, device_id, kind, title, body, likes_count, comments_count, created_at, hidden)
		VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 0)`,
		postID, circleID, deviceID, kind, title, body, createdAt,
	); err != nil {
		return CommunityPost{}, err
	}

	authorName, authorAvatar, authorPub, authorGate := s.authorMetaLocked(ctx, deviceID)
	return CommunityPost{
		ID:            postID,
		CircleID:      circleID,
		DeviceID:      deviceID,
		AuthorName:    authorName,
		AuthorAvatar:  authorAvatar,
		AuthorSignPub: authorPub,
		AuthorGate:    authorGate,
		Kind:          kind,
		Title:         title,
		Body:          body,
		LikesCount:    0,
		CommentsCount: 0,
		LikedByMe:     false,
		HeatScore:     communityHeatScore(0, 0, createdAt, now),
		CreatedAt:     createdAt,
	}, nil
}

// DeletePost removes a post if owned by deviceID.
func (s *CommunityStore) DeletePost(ctx context.Context, deviceID, postID string) error {
	if s == nil {
		return ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ErrCommunityDisabled
	}
	var owner string
	err := s.db.QueryRowContext(ctx, `SELECT device_id FROM community_posts WHERE id = ?`, postID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrCommunityNotFound
	}
	if err != nil {
		return err
	}
	if owner != deviceID {
		return ErrCommunityForbidden
	}
	_, err = s.db.ExecContext(ctx, `DELETE FROM community_posts WHERE id = ?`, postID)
	return err
}

// ListFeed returns ranked public cards filtered by optional circle and search query.
func (s *CommunityStore) ListFeed(ctx context.Context, viewerDeviceID, circleID, query string, limit int, now time.Time) ([]CommunityPost, error) {
	if s == nil {
		return nil, ErrCommunityDisabled
	}
	if limit <= 0 || limit > 100 {
		limit = 40
	}
	circleID = strings.TrimSpace(circleID)
	q := strings.ToLower(strings.TrimSpace(query))

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, ErrCommunityDisabled
	}

	likedSet := make(map[string]struct{})
	if viewerDeviceID != "" {
		lRows, lerr := s.db.QueryContext(ctx, `SELECT post_id FROM community_post_likes WHERE device_id = ?`, viewerDeviceID)
		if lerr == nil {
			for lRows.Next() {
				var pid string
				if lRows.Scan(&pid) == nil {
					likedSet[pid] = struct{}{}
				}
			}
			_ = lRows.Close()
		}
	}

	args := []any{}
	sqlStr := `
		SELECT p.id, p.circle_id, p.device_id,
		       COALESCE(pr.display_name, ''), COALESCE(pr.avatar, ''), COALESCE(pr.sign_pub, ''), COALESCE(pr.gate_mode, 'cat_screen'),
		       p.kind, p.title, p.body, p.likes_count, p.comments_count, p.created_at
		FROM community_posts p
		LEFT JOIN community_profiles pr ON pr.device_id = p.device_id
		WHERE p.hidden = 0 AND COALESCE(pr.banned, 0) = 0`
	if circleID != "" {
		sqlStr += ` AND p.circle_id = ?`
		args = append(args, circleID)
	}
	sqlStr += ` ORDER BY p.created_at DESC LIMIT 300`

	rows, err := s.db.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	posts := make([]CommunityPost, 0, limit)
	for rows.Next() {
		var p CommunityPost
		if err := rows.Scan(
			&p.ID, &p.CircleID, &p.DeviceID,
			&p.AuthorName, &p.AuthorAvatar, &p.AuthorSignPub, &p.AuthorGate,
			&p.Kind, &p.Title, &p.Body, &p.LikesCount, &p.CommentsCount, &p.CreatedAt,
		); err != nil {
			return nil, err
		}
		if p.AuthorName == "" {
			p.AuthorName = shortDeviceLabel(p.DeviceID)
		}
		if q != "" && !postMatchesQuery(p, q) {
			continue
		}
		_, p.LikedByMe = likedSet[p.ID]
		p.HeatScore = communityHeatScore(p.LikesCount, p.CommentsCount, p.CreatedAt, now)
		posts = append(posts, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	sort.SliceStable(posts, func(i, j int) bool {
		if posts[i].HeatScore != posts[j].HeatScore {
			return posts[i].HeatScore > posts[j].HeatScore
		}
		return posts[i].CreatedAt > posts[j].CreatedAt
	})
	if len(posts) > limit {
		posts = posts[:limit]
	}
	return posts, nil
}

// ToggleLike toggles a device's like on a post atomically.
func (s *CommunityStore) ToggleLike(ctx context.Context, deviceID, postID string, now time.Time) (bool, int, error) {
	if s == nil {
		return false, 0, ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return false, 0, ErrCommunityDisabled
	}
	if banned, err := s.isBannedLocked(ctx, deviceID); err != nil {
		return false, 0, err
	} else if banned {
		return false, 0, ErrCommunityBanned
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var hidden int
	if err := tx.QueryRowContext(ctx, `SELECT hidden FROM community_posts WHERE id = ?`, postID).Scan(&hidden); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, 0, ErrCommunityNotFound
		}
		return false, 0, err
	}
	if hidden != 0 {
		return false, 0, ErrCommunityNotFound
	}

	res, err := tx.ExecContext(ctx, `DELETE FROM community_post_likes WHERE post_id = ? AND device_id = ?`, postID, deviceID)
	if err != nil {
		return false, 0, err
	}
	n, _ := res.RowsAffected()
	liked := false
	if n == 0 {
		if _, err := tx.ExecContext(ctx, `INSERT INTO community_post_likes (post_id, device_id, created_at) VALUES (?, ?, ?)`,
			postID, deviceID, now.UTC().Format(time.RFC3339)); err != nil {
			return false, 0, err
		}
		liked = true
	}
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM community_post_likes WHERE post_id = ?`, postID).Scan(&count); err != nil {
		return false, 0, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE community_posts SET likes_count = ? WHERE id = ?`, count, postID); err != nil {
		return false, 0, err
	}
	if err := tx.Commit(); err != nil {
		return false, 0, err
	}
	return liked, count, nil
}

// ListComments returns flat chronological comments for a post.
func (s *CommunityStore) ListComments(ctx context.Context, postID string, limit int) ([]CommunityComment, error) {
	if s == nil {
		return nil, ErrCommunityDisabled
	}
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, ErrCommunityDisabled
	}

	var hidden int
	if err := s.db.QueryRowContext(ctx, `SELECT hidden FROM community_posts WHERE id = ?`, postID).Scan(&hidden); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrCommunityNotFound
		}
		return nil, err
	}
	if hidden != 0 {
		return nil, ErrCommunityNotFound
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT c.id, c.post_id, c.device_id, COALESCE(pr.display_name, ''), COALESCE(pr.avatar, ''), c.body, c.created_at
		FROM community_comments c
		LEFT JOIN community_profiles pr ON pr.device_id = c.device_id
		WHERE c.post_id = ? AND c.hidden = 0 AND COALESCE(pr.banned, 0) = 0
		ORDER BY c.created_at ASC
		LIMIT ?`, postID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CommunityComment, 0)
	for rows.Next() {
		var cm CommunityComment
		if err := rows.Scan(&cm.ID, &cm.PostID, &cm.DeviceID, &cm.AuthorName, &cm.AuthorAvatar, &cm.Body, &cm.CreatedAt); err != nil {
			return nil, err
		}
		if cm.AuthorName == "" {
			cm.AuthorName = shortDeviceLabel(cm.DeviceID)
		}
		out = append(out, cm)
	}
	return out, rows.Err()
}

// CreateComment adds a comment to a post and updates comments_count atomically.
func (s *CommunityStore) CreateComment(ctx context.Context, deviceID, postID, rawBody string, now time.Time) (CommunityComment, error) {
	if s == nil {
		return CommunityComment{}, ErrCommunityDisabled
	}
	body, ok := cleanCommunityText(rawBody, CommunityMaxCommentBodyRunes)
	if !ok || body == "" {
		return CommunityComment{}, fmt.Errorf("%w: comment body required (<= %d chars)", ErrCommunityInvalid, CommunityMaxCommentBodyRunes)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return CommunityComment{}, ErrCommunityDisabled
	}
	if banned, err := s.isBannedLocked(ctx, deviceID); err != nil {
		return CommunityComment{}, err
	} else if banned {
		return CommunityComment{}, ErrCommunityBanned
	}

	since := now.UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var recentCount int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM community_comments WHERE device_id = ? AND created_at >= ?`, deviceID, since).Scan(&recentCount); err != nil {
		return CommunityComment{}, err
	}
	if recentCount >= CommunityDailyCommentLimit {
		return CommunityComment{}, ErrCommunityRateLimited
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return CommunityComment{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var hidden int
	if err := tx.QueryRowContext(ctx, `SELECT hidden FROM community_posts WHERE id = ?`, postID).Scan(&hidden); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return CommunityComment{}, ErrCommunityNotFound
		}
		return CommunityComment{}, err
	}
	if hidden != 0 {
		return CommunityComment{}, ErrCommunityNotFound
	}

	rawID, err := RandomBytes(9)
	if err != nil {
		return CommunityComment{}, err
	}
	cid := "cc_" + B64U(rawID)
	createdAt := now.UTC().Format(time.RFC3339)
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO community_comments (id, post_id, device_id, body, created_at, hidden)
		VALUES (?, ?, ?, ?, ?, 0)`, cid, postID, deviceID, body, createdAt); err != nil {
		return CommunityComment{}, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE community_posts SET comments_count = (SELECT COUNT(*) FROM community_comments WHERE post_id = ? AND hidden = 0)
		WHERE id = ?`, postID, postID); err != nil {
		return CommunityComment{}, err
	}
	if err := tx.Commit(); err != nil {
		return CommunityComment{}, err
	}

	authorName, authorAvatar, _, _ := s.authorMetaLocked(ctx, deviceID)
	return CommunityComment{
		ID:           cid,
		PostID:       postID,
		DeviceID:     deviceID,
		AuthorName:   authorName,
		AuthorAvatar: authorAvatar,
		Body:         body,
		CreatedAt:    createdAt,
	}, nil
}

// DeleteComment removes a comment owned by deviceID and updates post comments_count.
func (s *CommunityStore) DeleteComment(ctx context.Context, deviceID, commentID string) error {
	if s == nil {
		return ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ErrCommunityDisabled
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var owner, postID string
	err = tx.QueryRowContext(ctx, `SELECT device_id, post_id FROM community_comments WHERE id = ?`, commentID).Scan(&owner, &postID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrCommunityNotFound
	}
	if err != nil {
		return err
	}
	if owner != deviceID {
		return ErrCommunityForbidden
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM community_comments WHERE id = ?`, commentID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE community_posts SET comments_count = (SELECT COUNT(*) FROM community_comments WHERE post_id = ? AND hidden = 0)
		WHERE id = ?`, postID, postID); err != nil {
		return err
	}
	return tx.Commit()
}

// CreateReport records an abuse/spam report with per-device daily throttling.
func (s *CommunityStore) CreateReport(ctx context.Context, reporterDeviceID string, in CommunityReportInput, now time.Time) error {
	if s == nil {
		return ErrCommunityDisabled
	}
	tType := strings.ToLower(strings.TrimSpace(in.TargetType))
	if tType != "profile" && tType != "post" && tType != "comment" {
		return fmt.Errorf("%w: invalid targetType", ErrCommunityInvalid)
	}
	targetID := strings.TrimSpace(in.TargetID)
	if targetID == "" || len(targetID) > 128 {
		return fmt.Errorf("%w: invalid targetId", ErrCommunityInvalid)
	}
	reason, ok := cleanCommunityText(in.Reason, CommunityMaxReportReason)
	if !ok {
		return fmt.Errorf("%w: reason too long", ErrCommunityInvalid)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ErrCommunityDisabled
	}

	since := now.UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var cnt int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM community_reports WHERE reporter_device_id = ? AND created_at >= ?`, reporterDeviceID, since).Scan(&cnt); err != nil {
		return err
	}
	if cnt >= CommunityDailyReportLimit {
		return ErrCommunityRateLimited
	}
	rawID, err := RandomBytes(9)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO community_reports (id, reporter_device_id, target_type, target_id, reason, created_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
		"cr_"+B64U(rawID), reporterDeviceID, tType, targetID, reason, now.UTC().Format(time.RFC3339),
	)
	return err
}

// SetDeviceBanned toggles the moderation ban flag on a device profile.
func (s *CommunityStore) SetDeviceBanned(ctx context.Context, deviceID string, banned bool) error {
	if s == nil {
		return ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ErrCommunityDisabled
	}
	flag := 0
	if banned {
		flag = 1
	}
	_, err := s.db.ExecContext(ctx, `UPDATE community_profiles SET banned = ? WHERE device_id = ?`, flag, deviceID)
	return err
}

// SetPostHidden toggles the moderation hidden flag on a post.
func (s *CommunityStore) SetPostHidden(ctx context.Context, postID string, hidden bool) error {
	if s == nil {
		return ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ErrCommunityDisabled
	}
	flag := 0
	if hidden {
		flag = 1
	}
	_, err := s.db.ExecContext(ctx, `UPDATE community_posts SET hidden = ? WHERE id = ?`, flag, postID)
	return err
}

func (s *CommunityStore) authorMetaLocked(ctx context.Context, deviceID string) (name, avatar, signPub, gate string) {
	err := s.db.QueryRowContext(ctx, `SELECT display_name, COALESCE(avatar, ''), sign_pub, gate_mode FROM community_profiles WHERE device_id = ?`, deviceID).Scan(&name, &avatar, &signPub, &gate)
	if err != nil || strings.TrimSpace(name) == "" {
		return shortDeviceLabel(deviceID), avatar, signPub, "cat_screen"
	}
	return name, avatar, signPub, gate
}

func shortDeviceLabel(deviceID string) string {
	if len(deviceID) >= 8 {
		return "猫友 " + strings.ToUpper(deviceID[:8])
	}
	return "猫友"
}

func communityHeatScore(likes, comments int, createdAt string, now time.Time) float64 {
	ageHours := 0.0
	if ts, err := time.Parse(time.RFC3339, strings.TrimSpace(createdAt)); err == nil {
		if d := now.UTC().Sub(ts); d > 0 {
			ageHours = d.Hours()
		}
	}
	score := float64(likes*2+comments*3+1) / math.Pow(ageHours+2.0, 1.5)
	return math.Round(score*10000) / 10000
}

func postMatchesQuery(p CommunityPost, q string) bool {
	return strings.Contains(strings.ToLower(p.Title), q) ||
		strings.Contains(strings.ToLower(p.Body), q) ||
		strings.Contains(strings.ToLower(p.AuthorName), q)
}
