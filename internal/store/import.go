package store

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
)

// CreateImportedTopic atomically creates one imported topic and all of its
// messages in a single transaction, pinning last_read_seq to the final seq so
// imported history lands as read (ADR 002). Callers check GetTopicByExternalKey
// first; the unique external_key index backstops concurrent imports.
func (s *Store) CreateImportedTopic(ctx context.Context, t Topic, msgs []Message) (int, error) {
	if strings.TrimSpace(t.ID) != "" {
		return 0, errors.New("imported topic ID must be left empty so the store generates it")
	}
	if strings.TrimSpace(t.ExternalKey) == "" {
		return 0, errors.New("imported topic requires external_key")
	}
	if err := validateTopicFields(t); err != nil {
		return 0, err
	}
	now := s.nowUTC()
	t.ID = uuid.NewString()
	t.Title = strings.TrimSpace(t.Title)
	if t.Title == "" {
		t.Title = "导入话题"
	}
	if t.Status == "" {
		t.Status = TopicIdle
	}
	if t.TitleSource == "" {
		t.TitleSource = TitleSourceAuto
	}
	lastSeq := int64(len(msgs))
	t.LastReadSeq = lastSeq
	t.CreatedAt = now
	t.UpdatedAt = now
	t.LastActivityAt = now

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := insertTopicRowTx(ctx, tx, t, "", now); err != nil {
		return 0, err
	}
	for i, m := range msgs {
		m = normalizeMessageForWrite(m, now)
		m.TopicID = t.ID
		m.Seq = int64(i + 1)
		if err := insertMessageRowTx(ctx, tx, m, now); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	if lastSeq > 0 {
		s.NotifyVisiblePublicSeq(t.ID, lastSeq)
	}
	return len(msgs), nil
}
