package relay

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

const communitySchemaSQL = `
CREATE TABLE IF NOT EXISTS community_circles (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	color TEXT NOT NULL DEFAULT '#1d72c8',
	sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS community_profiles (
	device_id TEXT PRIMARY KEY,
	sign_pub TEXT NOT NULL,
	display_name TEXT NOT NULL,
	avatar TEXT NOT NULL DEFAULT '',
	bio TEXT NOT NULL DEFAULT '',
	now_text TEXT NOT NULL DEFAULT '',
	now_updated_at TEXT NOT NULL,
	looking_for TEXT NOT NULL DEFAULT '',
	tags_json TEXT NOT NULL DEFAULT '[]',
	circles_json TEXT NOT NULL DEFAULT '[]',
	gate_mode TEXT NOT NULL DEFAULT 'cat_screen',
	updated_at TEXT NOT NULL,
	banned INTEGER NOT NULL DEFAULT 0,
	cooldown_until TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_community_profiles_now_updated ON community_profiles(now_updated_at DESC);

CREATE TABLE IF NOT EXISTS community_posts (
	id TEXT PRIMARY KEY,
	circle_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'finding',
	title TEXT NOT NULL,
	body TEXT NOT NULL DEFAULT '',
	likes_count INTEGER NOT NULL DEFAULT 0,
	comments_count INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	hidden INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY(circle_id) REFERENCES community_circles(id)
);

CREATE INDEX IF NOT EXISTS idx_community_posts_circle_created ON community_posts(circle_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_community_posts_device_created ON community_posts(device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS community_post_likes (
	post_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (post_id, device_id),
	FOREIGN KEY(post_id) REFERENCES community_posts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS community_comments (
	id TEXT PRIMARY KEY,
	post_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	body TEXT NOT NULL,
	created_at TEXT NOT NULL,
	hidden INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY(post_id) REFERENCES community_posts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_community_comments_post_created ON community_comments(post_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_community_comments_device_created ON community_comments(device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS community_reports (
	id TEXT PRIMARY KEY,
	reporter_device_id TEXT NOT NULL,
	target_type TEXT NOT NULL,
	target_id TEXT NOT NULL,
	reason TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_reports_reporter_created ON community_reports(reporter_device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_community_reports_target_created ON community_reports(target_type, target_id, created_at DESC);
`

// CommunityStore persists the official Cat Social plaza state in <dir>/community.db.
// It is physically isolated from rooms.db (E2EE group chats) and telemetry.db.
type CommunityStore struct {
	mu     sync.Mutex
	db     *sql.DB
	dbPath string

	cacheMu       sync.RWMutex
	bannedCache   map[string]struct{}
	cooldownCache map[string]time.Time
	reportIPSeen  map[string]time.Time
}

// OpenCommunityStore opens (or initializes) <dir>/community.db in WAL mode and seeds default circles.
func OpenCommunityStore(dir string) (*CommunityStore, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil, errors.New("empty community directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create community dir: %w", err)
	}
	dbPath := filepath.Join(dir, "community.db")
	db, err := sqliteutil.OpenWAL("file:"+filepath.ToSlash(dbPath), "_pragma=synchronous(NORMAL)&_pragma=foreign_keys(ON)")
	if err != nil {
		return nil, fmt.Errorf("open community db: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(communitySchemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init community schema: %w", err)
	}
	if err := ensureCommunityColumns(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate community schema: %w", err)
	}
	s := &CommunityStore{
		db:            db,
		dbPath:        dbPath,
		bannedCache:   make(map[string]struct{}),
		cooldownCache: make(map[string]time.Time),
		reportIPSeen:  make(map[string]time.Time),
	}
	if err := s.seedCircles(context.Background()); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("seed community circles: %w", err)
	}
	s.loadRestrictionCache(context.Background(), time.Now().UTC())
	return s, nil
}

// Close closes the underlying SQLite database.
func (s *CommunityStore) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}
	err := s.db.Close()
	s.db = nil
	return err
}

func ensureCommunityColumns(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA table_info(community_profiles)`)
	if err != nil {
		return err
	}
	hasAvatar := false
	hasCooldown := false
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			_ = rows.Close()
			return err
		}
		if name == "avatar" {
			hasAvatar = true
		}
		if name == "cooldown_until" {
			hasCooldown = true
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()
	if !hasAvatar {
		if _, err := db.Exec(`ALTER TABLE community_profiles ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	if !hasCooldown {
		if _, err := db.Exec(`ALTER TABLE community_profiles ADD COLUMN cooldown_until TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	return nil
}

func (s *CommunityStore) seedCircles(ctx context.Context) error {
	for _, c := range DefaultSeedCircles() {
		if _, err := s.db.ExecContext(ctx, `
			INSERT OR IGNORE INTO community_circles (id, name, description, color, sort_order)
			VALUES (?, ?, ?, ?, ?)`,
			c.ID, c.Name, c.Description, c.Color, c.SortOrder,
		); err != nil {
			return err
		}
	}
	return nil
}

func (s *CommunityStore) circleExistsLocked(ctx context.Context, circleID string) (bool, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM community_circles WHERE id = ?`, circleID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (s *CommunityStore) loadRestrictionCache(ctx context.Context, now time.Time) {
	nowTS := now.UTC().Format(time.RFC3339)
	banned := make(map[string]struct{})
	cooldown := make(map[string]time.Time)
	if rows, err := s.db.QueryContext(ctx, `SELECT device_id, banned, COALESCE(cooldown_until, '') FROM community_profiles WHERE banned != 0 OR cooldown_until > ?`, nowTS); err == nil {
		for rows.Next() {
			var dev, untilStr string
			var b int
			if rows.Scan(&dev, &b, &untilStr) == nil {
				dev = strings.ToLower(strings.TrimSpace(dev))
				if b != 0 {
					banned[dev] = struct{}{}
				}
				if ts, perr := time.Parse(time.RFC3339, untilStr); perr == nil && ts.After(now) {
					cooldown[dev] = ts
				}
			}
		}
		_ = rows.Close()
	}
	since := now.UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	if rows, err := s.db.QueryContext(ctx, `
		SELECT r.target_id, MAX(r.created_at) FROM community_reports r
		JOIN community_profiles rep ON rep.device_id = r.reporter_device_id AND rep.banned = 0
		WHERE r.target_type = 'profile' AND r.created_at >= ?
		GROUP BY r.target_id HAVING COUNT(DISTINCT r.reporter_device_id) >= ?`,
		since, CommunityAutoCooldownReports,
	); err == nil {
		for rows.Next() {
			var dev, latest string
			if rows.Scan(&dev, &latest) == nil {
				dev = strings.ToLower(strings.TrimSpace(dev))
				if ts, perr := time.Parse(time.RFC3339, latest); perr == nil {
					until := ts.Add(CommunityAutoCooldownHours * time.Hour)
					if until.After(cooldown[dev]) {
						cooldown[dev] = until
					}
				}
			}
		}
		_ = rows.Close()
	}
	s.cacheMu.Lock()
	s.bannedCache = banned
	s.cooldownCache = cooldown
	s.cacheMu.Unlock()
}

func (s *CommunityStore) normalizeCirclesLocked(ctx context.Context, raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		cid := strings.TrimSpace(item)
		if cid == "" {
			continue
		}
		if _, dup := seen[cid]; dup {
			continue
		}
		ok, err := s.circleExistsLocked(ctx, cid)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		seen[cid] = struct{}{}
		out = append(out, cid)
		if len(out) >= CommunityMaxCirclesPerUser {
			break
		}
	}
	return out, nil
}

// ListCircles returns all circles with 7-day active device counts, 7-day new card counts, and member counts.
func (s *CommunityStore) ListCircles(ctx context.Context, now time.Time) ([]CommunityCircle, error) {
	if s == nil {
		return nil, ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, ErrCommunityDisabled
	}

	rows, err := s.db.QueryContext(ctx, `SELECT id, name, description, color, sort_order FROM community_circles ORDER BY sort_order ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	var circles []CommunityCircle
	byID := make(map[string]int)
	for rows.Next() {
		var c CommunityCircle
		if err := rows.Scan(&c.ID, &c.Name, &c.Description, &c.Color, &c.SortOrder); err != nil {
			_ = rows.Close()
			return nil, err
		}
		byID[c.ID] = len(circles)
		circles = append(circles, c)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	cutoff := now.UTC().Add(-7 * 24 * time.Hour).Format(time.RFC3339)
	activeSets := make(map[string]map[string]struct{}, len(circles))
	for _, c := range circles {
		activeSets[c.ID] = make(map[string]struct{})
	}

	// Members & recently refreshed profiles.
	pRows, err := s.db.QueryContext(ctx, `SELECT device_id, circles_json, now_updated_at FROM community_profiles WHERE banned = 0`)
	if err != nil {
		return nil, err
	}
	for pRows.Next() {
		var devID, cJSON, nowUpd string
		if err := pRows.Scan(&devID, &cJSON, &nowUpd); err != nil {
			_ = pRows.Close()
			return nil, err
		}
		var cids []string
		_ = json.Unmarshal([]byte(cJSON), &cids)
		recent := nowUpd >= cutoff
		for _, cid := range cids {
			if idx, ok := byID[cid]; ok {
				circles[idx].Members++
				if recent {
					activeSets[cid][devID] = struct{}{}
				}
			}
		}
	}
	if err := pRows.Err(); err != nil {
		_ = pRows.Close()
		return nil, err
	}
	_ = pRows.Close()

	// Posts in last 7 days.
	postRows, err := s.db.QueryContext(ctx, `
		SELECT p.circle_id, p.device_id
		FROM community_posts p
		LEFT JOIN community_profiles pr ON pr.device_id = p.device_id
		WHERE p.hidden = 0 AND COALESCE(pr.banned, 0) = 0 AND p.created_at >= ?`, cutoff)
	if err != nil {
		return nil, err
	}
	for postRows.Next() {
		var cid, devID string
		if err := postRows.Scan(&cid, &devID); err != nil {
			_ = postRows.Close()
			return nil, err
		}
		if idx, ok := byID[cid]; ok {
			circles[idx].Cards7d++
			activeSets[cid][devID] = struct{}{}
		}
	}
	if err := postRows.Err(); err != nil {
		_ = postRows.Close()
		return nil, err
	}
	_ = postRows.Close()

	// Comments in last 7 days.
	cRows, err := s.db.QueryContext(ctx, `
		SELECT p.circle_id, c.device_id
		FROM community_comments c
		JOIN community_posts p ON p.id = c.post_id
		LEFT JOIN community_profiles pr ON pr.device_id = c.device_id
		WHERE c.hidden = 0 AND p.hidden = 0 AND COALESCE(pr.banned, 0) = 0 AND c.created_at >= ?`, cutoff)
	if err != nil {
		return nil, err
	}
	for cRows.Next() {
		var cid, devID string
		if err := cRows.Scan(&cid, &devID); err != nil {
			_ = cRows.Close()
			return nil, err
		}
		if set, ok := activeSets[cid]; ok {
			set[devID] = struct{}{}
		}
	}
	if err := cRows.Err(); err != nil {
		_ = cRows.Close()
		return nil, err
	}
	_ = cRows.Close()

	for i := range circles {
		circles[i].Active7d = len(activeSets[circles[i].ID])
	}
	return circles, nil
}

// UpsertProfile publishes or updates a device's public cat profile card.
func (s *CommunityStore) UpsertProfile(ctx context.Context, deviceID, signPub string, in CommunityProfileInput, now time.Time) (CommunityProfile, error) {
	if s == nil {
		return CommunityProfile{}, ErrCommunityDisabled
	}
	name, ok := cleanCommunityText(in.DisplayName, CommunityMaxDisplayNameRunes)
	if !ok || name == "" {
		return CommunityProfile{}, fmt.Errorf("%w: displayName required (<= %d chars)", ErrCommunityInvalid, CommunityMaxDisplayNameRunes)
	}
	bio, ok := cleanCommunityText(in.Bio, CommunityMaxBioRunes)
	if !ok {
		return CommunityProfile{}, fmt.Errorf("%w: bio too long", ErrCommunityInvalid)
	}
	nowText, ok := cleanCommunityText(in.NowText, CommunityMaxNowRunes)
	if !ok {
		return CommunityProfile{}, fmt.Errorf("%w: nowText too long", ErrCommunityInvalid)
	}
	looking, ok := cleanCommunityText(in.LookingFor, CommunityMaxLookingForRunes)
	if !ok {
		return CommunityProfile{}, fmt.Errorf("%w: lookingFor too long", ErrCommunityInvalid)
	}
	tags := NormalizeCommunityTags(in.Tags)
	gate := normalizeCommunityGate(in.GateMode)
	avatar := store.SanitizeUserAvatarLenient(in.Avatar)

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return CommunityProfile{}, ErrCommunityDisabled
	}
	if banned, err := s.isRestrictedAtLocked(ctx, deviceID, now); err != nil {
		return CommunityProfile{}, err
	} else if banned {
		return CommunityProfile{}, ErrCommunityBanned
	}

	circles, err := s.normalizeCirclesLocked(ctx, in.Circles)
	if err != nil {
		return CommunityProfile{}, err
	}
	nowTS := now.UTC().Format(time.RFC3339)
	nowUpdatedAt := nowTS

	var prevNow, prevNowUpdated string
	err = s.db.QueryRowContext(ctx, `SELECT now_text, now_updated_at FROM community_profiles WHERE device_id = ?`, deviceID).Scan(&prevNow, &prevNowUpdated)
	if err == nil && prevNow == nowText && prevNowUpdated != "" {
		nowUpdatedAt = prevNowUpdated
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return CommunityProfile{}, err
	}

	tagsBytes, _ := json.Marshal(tags)
	circlesBytes, _ := json.Marshal(circles)
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO community_profiles (
			device_id, sign_pub, display_name, avatar, bio, now_text, now_updated_at,
			looking_for, tags_json, circles_json, gate_mode, updated_at, banned
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
		ON CONFLICT(device_id) DO UPDATE SET
			sign_pub = excluded.sign_pub,
			display_name = excluded.display_name,
			avatar = excluded.avatar,
			bio = excluded.bio,
			now_text = excluded.now_text,
			now_updated_at = excluded.now_updated_at,
			looking_for = excluded.looking_for,
			tags_json = excluded.tags_json,
			circles_json = excluded.circles_json,
			gate_mode = excluded.gate_mode,
			updated_at = excluded.updated_at`,
		deviceID, signPub, name, avatar, bio, nowText, nowUpdatedAt,
		looking, string(tagsBytes), string(circlesBytes), gate, nowTS,
	)
	if err != nil {
		return CommunityProfile{}, err
	}

	return CommunityProfile{
		DeviceID:     deviceID,
		SignPub:      signPub,
		DisplayName:  name,
		Avatar:       avatar,
		Bio:          bio,
		NowText:      nowText,
		NowUpdatedAt: nowUpdatedAt,
		LookingFor:   looking,
		Tags:         tags,
		Circles:      circles,
		GateMode:     gate,
		Stale:        isCommunityProfileStale(nowUpdatedAt, now),
		UpdatedAt:    nowTS,
	}, nil
}

// DeleteProfile permanently removes a device's public profile card (blocked while banned or cooling down).
func (s *CommunityStore) DeleteProfile(ctx context.Context, deviceID string) error {
	return s.DeleteProfileAt(ctx, deviceID, time.Now().UTC())
}

// DeleteProfileAt removes a device's public profile card unless restricted at now.
func (s *CommunityStore) DeleteProfileAt(ctx context.Context, deviceID string, now time.Time) error {
	if s == nil {
		return ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ErrCommunityDisabled
	}
	if restricted, err := s.isRestrictedAtLocked(ctx, deviceID, now); err != nil {
		return err
	} else if restricted {
		return ErrCommunityBanned
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM community_profiles WHERE device_id = ?`, deviceID)
	return err
}

// GetProfile fetches a single public profile by device ID (stripping signPub when gateMode is closed).
func (s *CommunityStore) GetProfile(ctx context.Context, deviceID string, now time.Time) (CommunityProfile, error) {
	return s.GetProfileForViewer(ctx, "", deviceID, now)
}

// GetProfileForViewer fetches a single public profile, preserving signPub only for self or non-closed gates.
func (s *CommunityStore) GetProfileForViewer(ctx context.Context, viewerDeviceID, deviceID string, now time.Time) (CommunityProfile, error) {
	if s == nil {
		return CommunityProfile{}, ErrCommunityDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return CommunityProfile{}, ErrCommunityDisabled
	}
	nowTS := now.UTC().Format(time.RFC3339)
	var p CommunityProfile
	var tagsJSON, circlesJSON string
	err := s.db.QueryRowContext(ctx, `
		SELECT device_id, sign_pub, display_name, COALESCE(avatar, ''), bio, now_text, now_updated_at,
		       looking_for, tags_json, circles_json, gate_mode, updated_at
		FROM community_profiles
		WHERE device_id = ? AND banned = 0 AND (COALESCE(cooldown_until, '') = '' OR cooldown_until <= ?)`, deviceID, nowTS).Scan(
		&p.DeviceID, &p.SignPub, &p.DisplayName, &p.Avatar, &p.Bio, &p.NowText, &p.NowUpdatedAt,
		&p.LookingFor, &tagsJSON, &circlesJSON, &p.GateMode, &p.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CommunityProfile{}, ErrCommunityNotFound
	}
	if err != nil {
		return CommunityProfile{}, err
	}
	if p.GateMode == "closed" && strings.TrimSpace(viewerDeviceID) != p.DeviceID {
		p.SignPub = ""
	}
	_ = json.Unmarshal([]byte(tagsJSON), &p.Tags)
	_ = json.Unmarshal([]byte(circlesJSON), &p.Circles)
	if p.Tags == nil {
		p.Tags = []string{}
	}
	if p.Circles == nil {
		p.Circles = []string{}
	}
	p.Stale = isCommunityProfileStale(p.NowUpdatedAt, now)
	return p, nil
}

// ListMembers returns the first page of published member cards filtered by optional circle and query.
func (s *CommunityStore) ListMembers(ctx context.Context, circleID, query string, limit int, now time.Time) ([]CommunityProfile, error) {
	return s.ListMembersPage(ctx, circleID, query, limit, 0, now)
}

// ListMembersPage returns paginated published member cards, omitting cooling-down devices and stripping signPub for closed gates.
func (s *CommunityStore) ListMembersPage(ctx context.Context, circleID, query string, limit, offset int, now time.Time) ([]CommunityProfile, error) {
	if s == nil {
		return nil, ErrCommunityDisabled
	}
	if limit <= 0 {
		limit = CommunityDefaultMembersLimit
	} else if limit > CommunityMaxMembersLimit {
		limit = CommunityMaxMembersLimit
	}
	if offset < 0 {
		offset = 0
	}
	circleID = strings.TrimSpace(circleID)
	q := strings.ToLower(strings.TrimSpace(query))

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, ErrCommunityDisabled
	}

	nowTS := now.UTC().Format(time.RFC3339)
	rows, err := s.db.QueryContext(ctx, `
		SELECT device_id, sign_pub, display_name, COALESCE(avatar, ''), bio, now_text, now_updated_at,
		       looking_for, tags_json, circles_json, gate_mode, updated_at
		FROM community_profiles
		WHERE banned = 0 AND (COALESCE(cooldown_until, '') = '' OR cooldown_until <= ?)
		ORDER BY now_updated_at DESC, updated_at DESC
		LIMIT 500`, nowTS)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CommunityProfile, 0, limit)
	matched := 0
	for rows.Next() {
		var p CommunityProfile
		var tagsJSON, circlesJSON string
		if err := rows.Scan(
			&p.DeviceID, &p.SignPub, &p.DisplayName, &p.Avatar, &p.Bio, &p.NowText, &p.NowUpdatedAt,
			&p.LookingFor, &tagsJSON, &circlesJSON, &p.GateMode, &p.UpdatedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(tagsJSON), &p.Tags)
		_ = json.Unmarshal([]byte(circlesJSON), &p.Circles)
		if p.Tags == nil {
			p.Tags = []string{}
		}
		if p.Circles == nil {
			p.Circles = []string{}
		}
		if circleID != "" && !sliceContainsString(p.Circles, circleID) {
			continue
		}
		if q != "" && !profileMatchesQuery(p, q) {
			continue
		}
		if matched < offset {
			matched++
			continue
		}
		matched++
		if p.GateMode == "closed" {
			p.SignPub = ""
		}
		p.Stale = isCommunityProfileStale(p.NowUpdatedAt, now)
		out = append(out, p)
		if len(out) >= limit {
			break
		}
	}
	return out, rows.Err()
}

func isCommunityProfileStale(nowUpdatedAt string, now time.Time) bool {
	ts, err := time.Parse(time.RFC3339, strings.TrimSpace(nowUpdatedAt))
	if err != nil {
		return false
	}
	return now.UTC().Sub(ts) > CommunityProfileStaleDays*24*time.Hour
}

func sliceContainsString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func profileMatchesQuery(p CommunityProfile, q string) bool {
	if strings.Contains(strings.ToLower(p.DisplayName), q) ||
		strings.Contains(strings.ToLower(p.Bio), q) ||
		strings.Contains(strings.ToLower(p.NowText), q) ||
		strings.Contains(strings.ToLower(p.LookingFor), q) {
		return true
	}
	for _, t := range p.Tags {
		if strings.Contains(strings.ToLower(t), q) {
			return true
		}
	}
	return false
}
