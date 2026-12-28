package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const DefaultMaxWakesPerHour = 10

var (
	ErrAlreadyExists = errors.New("already exists")
	ingressIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
)

// NormalizeIngressSourceID trims and lowercases an ingress source slug and validates its charset.
func NormalizeIngressSourceID(raw string) (string, error) {
	id := strings.ToLower(strings.TrimSpace(raw))
	if !ingressIDPattern.MatchString(id) {
		return "", fmt.Errorf("invalid source id %q (must match ^[a-z0-9][a-z0-9_-]{0,47}$)", raw)
	}
	return id, nil
}

// NormalizeEventMode validates and defaults an event delivery mode.
func NormalizeEventMode(raw EventMode) (EventMode, error) {
	m := EventMode(strings.ToLower(strings.TrimSpace(string(raw))))
	if m == "" {
		return EventModeWake, nil
	}
	switch m {
	case EventModeWake, EventModeRecord, EventModeNotify:
		return m, nil
	default:
		return "", fmt.Errorf("invalid event mode %q (expected wake, record, or notify)", raw)
	}
}

// MaxReplyCommandArgs caps the argv length of an ingress source's reply command.
const MaxReplyCommandArgs = 32

// normalizeReplyCommand trims each argv token and drops empty ones; an all-empty
// or single-token list collapses to nil (a command needs an executable plus room for args).
func normalizeReplyCommand(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, tok := range raw {
		tok = strings.TrimSpace(tok)
		if tok != "" {
			out = append(out, tok)
		}
	}
	if len(out) < 2 {
		return nil
	}
	return out
}

func (s *Store) GetTopicByExternalKey(ctx context.Context, externalKey string) (Topic, error) {
	externalKey = strings.TrimSpace(externalKey)
	if externalKey == "" {
		return Topic{}, ErrNotFound
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+topicSelectCols+` FROM topics t WHERE t.external_key = ?`, externalKey)
	t, err := scanTopic(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Topic{}, ErrNotFound
	}
	if err != nil {
		return Topic{}, err
	}
	projs, err := s.listTopicProjects(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.Projects = projs
	return t, nil
}

const ingressSelectCols = `
	id, name, token_prefix, token_hash, hmac_secret,
	default_project_id, default_topic_id, default_targets_json, default_mode,
	max_wakes_per_hour, reply_command, enabled, last_event_at, created_at, updated_at`

func scanIngressSourceSecret(r scanner) (IngressSourceSecret, error) {
	var src IngressSourceSecret
	var targetsRaw, modeRaw, replyCmdRaw, lastEventRaw, createdRaw, updatedRaw string
	var enabledInt int
	err := r.Scan(
		&src.ID, &src.Name, &src.TokenPrefix, &src.TokenHash, &src.HMACSecret,
		&src.DefaultProjectID, &src.DefaultTopicID, &targetsRaw, &modeRaw,
		&src.MaxWakesPerHour, &replyCmdRaw, &enabledInt, &lastEventRaw, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return IngressSourceSecret{}, err
	}
	src.HasToken = strings.TrimSpace(src.TokenHash) != ""
	src.HasHMACSecret = strings.TrimSpace(src.HMACSecret) != ""
	src.DefaultTargets = []string{}
	unmarshalJSON(targetsRaw, &src.DefaultTargets)
	if strings.TrimSpace(replyCmdRaw) != "" && replyCmdRaw != "[]" {
		src.ReplyCommand = []string{}
		unmarshalJSON(replyCmdRaw, &src.ReplyCommand)
	}
	if m, mErr := NormalizeEventMode(EventMode(modeRaw)); mErr == nil {
		src.DefaultMode = m
	} else {
		src.DefaultMode = EventModeWake
	}
	src.Enabled = enabledInt != 0
	if strings.TrimSpace(lastEventRaw) != "" {
		if t, pErr := time.Parse(time.RFC3339Nano, lastEventRaw); pErr == nil {
			src.LastEventAt = &t
		}
	}
	src.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	src.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return src, nil
}

func (s *Store) ListIngressSources(ctx context.Context) ([]IngressSource, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+ingressSelectCols+` FROM ingress_sources ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []IngressSource{}
	for rows.Next() {
		sec, err := scanIngressSourceSecret(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sec.IngressSource)
	}
	return out, rows.Err()
}

func (s *Store) GetIngressSource(ctx context.Context, id string) (IngressSourceSecret, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	if id == "" {
		return IngressSourceSecret{}, ErrNotFound
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+ingressSelectCols+` FROM ingress_sources WHERE id = ?`, id)
	sec, err := scanIngressSourceSecret(row)
	if errors.Is(err, sql.ErrNoRows) {
		return IngressSourceSecret{}, ErrNotFound
	}
	return sec, err
}

func (s *Store) CreateIngressSource(ctx context.Context, src IngressSourceSecret) (IngressSource, error) {
	id, err := NormalizeIngressSourceID(src.ID)
	if err != nil {
		return IngressSource{}, err
	}
	mode, err := NormalizeEventMode(src.DefaultMode)
	if err != nil {
		return IngressSource{}, err
	}
	name := strings.TrimSpace(src.Name)
	if name == "" {
		name = id
	}
	if err := CheckMaxRunes("name", name, MaxTitleRunes); err != nil {
		return IngressSource{}, err
	}
	maxWakes := src.MaxWakesPerHour
	if maxWakes == 0 {
		maxWakes = DefaultMaxWakesPerHour
	}
	if src.DefaultTargets == nil {
		src.DefaultTargets = []string{}
	}
	src.ReplyCommand = normalizeReplyCommand(src.ReplyCommand)
	now := formatSortableTimestamp(time.Now())
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO ingress_sources (
			id, name, token_prefix, token_hash, hmac_secret,
			default_project_id, default_topic_id, default_targets_json, default_mode,
			max_wakes_per_hour, reply_command, enabled, last_event_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
		id, name, strings.TrimSpace(src.TokenPrefix), strings.TrimSpace(src.TokenHash), strings.TrimSpace(src.HMACSecret),
		strings.TrimSpace(src.DefaultProjectID), strings.TrimSpace(src.DefaultTopicID), marshalJSON(src.DefaultTargets, "[]"),
		string(mode), maxWakes, marshalJSON(src.ReplyCommand, "[]"), boolToInt(src.Enabled), now, now,
	)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return IngressSource{}, ErrAlreadyExists
		}
		return IngressSource{}, err
	}
	got, err := s.GetIngressSource(ctx, id)
	if err != nil {
		return IngressSource{}, err
	}
	return got.IngressSource, nil
}

func (s *Store) UpdateIngressSource(ctx context.Context, src IngressSourceSecret, updateToken bool, updateHMAC bool) (IngressSource, error) {
	existing, err := s.GetIngressSource(ctx, src.ID)
	if err != nil {
		return IngressSource{}, err
	}
	mode, err := NormalizeEventMode(src.DefaultMode)
	if err != nil {
		return IngressSource{}, err
	}
	name := strings.TrimSpace(src.Name)
	if name == "" {
		name = existing.Name
	}
	if err := CheckMaxRunes("name", name, MaxTitleRunes); err != nil {
		return IngressSource{}, err
	}
	tokenPrefix := existing.TokenPrefix
	tokenHash := existing.TokenHash
	if updateToken {
		tokenPrefix = strings.TrimSpace(src.TokenPrefix)
		tokenHash = strings.TrimSpace(src.TokenHash)
	}
	hmacSecret := existing.HMACSecret
	if updateHMAC {
		hmacSecret = strings.TrimSpace(src.HMACSecret)
	}
	targets := src.DefaultTargets
	if targets == nil {
		targets = existing.DefaultTargets
	}
	replyCommand := src.ReplyCommand
	if replyCommand == nil {
		replyCommand = existing.ReplyCommand
	}
	replyCommand = normalizeReplyCommand(replyCommand)
	maxWakes := src.MaxWakesPerHour
	if maxWakes == 0 {
		maxWakes = DefaultMaxWakesPerHour
	}
	now := formatSortableTimestamp(time.Now())
	_, err = s.db.ExecContext(ctx, `
		UPDATE ingress_sources SET
			name = ?, token_prefix = ?, token_hash = ?, hmac_secret = ?,
			default_project_id = ?, default_topic_id = ?, default_targets_json = ?,
			default_mode = ?, max_wakes_per_hour = ?, reply_command = ?, enabled = ?, updated_at = ?
		WHERE id = ?`,
		name, tokenPrefix, tokenHash, hmacSecret,
		strings.TrimSpace(src.DefaultProjectID), strings.TrimSpace(src.DefaultTopicID), marshalJSON(targets, "[]"),
		string(mode), maxWakes, marshalJSON(replyCommand, "[]"), boolToInt(src.Enabled), now, existing.ID,
	)
	if err != nil {
		return IngressSource{}, err
	}
	got, err := s.GetIngressSource(ctx, existing.ID)
	if err != nil {
		return IngressSource{}, err
	}
	return got.IngressSource, nil
}

func (s *Store) DeleteIngressSource(ctx context.Context, id string) error {
	id = strings.ToLower(strings.TrimSpace(id))
	res, err := s.db.ExecContext(ctx, `DELETE FROM ingress_sources WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) TouchIngressSourceLastEvent(ctx context.Context, id string, at time.Time) error {
	id = strings.ToLower(strings.TrimSpace(id))
	if id == "" {
		return nil
	}
	if at.IsZero() {
		at = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `UPDATE ingress_sources SET last_event_at = ? WHERE id = ?`, formatSortableTimestamp(at), id)
	return err
}

// LatestEventMessage returns the most recent external event message in the topic
// with seq below beforeSeq (0 = no bound). ErrNotFound when the topic has none.
func (s *Store) LatestEventMessage(ctx context.Context, topicID string, beforeSeq int64) (Message, error) {
	if beforeSeq <= 0 {
		beforeSeq = 1 << 62
	}
	return s.querySingleMessage(ctx, s.db, func(cols string) string {
		return `SELECT ` + cols + ` FROM messages
			WHERE topic_id = ? AND sender_type = 'event' AND event_meta_json != '' AND seq < ?
			ORDER BY seq DESC LIMIT 1`
	}, topicID, beforeSeq)
}

const (
	// DefaultEventReceiptRetention bounds webhook idempotency/rate-limit receipts to 30 days.
	DefaultEventReceiptRetention = 30 * 24 * time.Hour
	eventReceiptPruneInterval    = 6 * time.Hour
)

// PruneEventReceipts removes event_receipts rows created strictly before cutoff.
func (s *Store) PruneEventReceipts(ctx context.Context, before time.Time) (int64, error) {
	if before.IsZero() {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM event_receipts WHERE created_at < ?`, formatSortableTimestamp(before))
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// ClaimEventReceipt atomically reserves (sourceID, idempotencyKey) to prevent concurrent webhook
// retries from bypassing deduplication. If already present, it returns the existing receipt and claimed=false.
func (s *Store) ClaimEventReceipt(ctx context.Context, sourceID, idempotencyKey string) (*EventReceipt, bool, error) {
	sourceID = strings.ToLower(strings.TrimSpace(sourceID))
	idempotencyKey = strings.TrimSpace(idempotencyKey)
	if sourceID == "" || idempotencyKey == "" {
		return nil, false, errors.New("sourceID and idempotencyKey are required")
	}
	nowTime := time.Now().UTC()
	now := formatSortableTimestamp(nowTime)
	res, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO event_receipts (source_id, idempotency_key, created_at)
		VALUES (?, ?, ?)`, sourceID, idempotencyKey, now)
	if err != nil {
		return nil, false, err
	}
	n, _ := res.RowsAffected()
	if n == 1 {
		if shouldRunPeriodicPrune(&s.lastReceiptPruneUnix, nowTime, eventReceiptPruneInterval) {
			_, _ = s.PruneEventReceipts(ctx, nowTime.Add(-DefaultEventReceiptRetention))
		}
		return nil, true, nil
	}
	existing, err := s.GetEventReceipt(ctx, sourceID, idempotencyKey)
	if err != nil {
		return nil, false, err
	}
	return &existing, false, nil
}

func (s *Store) GetEventReceipt(ctx context.Context, sourceID, idempotencyKey string) (EventReceipt, error) {
	var rec EventReceipt
	var wokeInt int
	var createdRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT source_id, idempotency_key, topic_id, message_id, action, woke, created_at
		FROM event_receipts
		WHERE source_id = ? AND idempotency_key = ?`,
		strings.ToLower(strings.TrimSpace(sourceID)), strings.TrimSpace(idempotencyKey),
	).Scan(&rec.SourceID, &rec.IdempotencyKey, &rec.TopicID, &rec.MessageID, &rec.Action, &wokeInt, &createdRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return EventReceipt{}, ErrNotFound
	}
	if err != nil {
		return EventReceipt{}, err
	}
	rec.Woke = wokeInt != 0
	rec.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	return rec, nil
}

func (s *Store) CompleteEventReceipt(ctx context.Context, rec EventReceipt) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE event_receipts
		SET topic_id = ?, message_id = ?, action = ?, woke = ?
		WHERE source_id = ? AND idempotency_key = ?`,
		strings.TrimSpace(rec.TopicID), strings.TrimSpace(rec.MessageID), strings.TrimSpace(rec.Action),
		boolToInt(rec.Woke), strings.ToLower(strings.TrimSpace(rec.SourceID)), strings.TrimSpace(rec.IdempotencyKey),
	)
	return err
}

func (s *Store) DeleteEventReceipt(ctx context.Context, sourceID, idempotencyKey string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM event_receipts WHERE source_id = ? AND idempotency_key = ?`,
		strings.ToLower(strings.TrimSpace(sourceID)), strings.TrimSpace(idempotencyKey))
	return err
}

func (s *Store) CountRecentEventWakes(ctx context.Context, sourceID string, since time.Time) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM event_receipts
		WHERE source_id = ? AND woke = 1 AND created_at >= ?`,
		strings.ToLower(strings.TrimSpace(sourceID)), formatSortableTimestamp(since),
	).Scan(&count)
	return count, err
}
