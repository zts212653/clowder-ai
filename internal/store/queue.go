package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

var (
	ErrQueueRevisionConflict = errors.New("queue revision conflict")
	ErrQueueOrderMismatch    = errors.New("queue order entries mismatch")
	ErrQueueBatchConflict    = errors.New("queue batch entries conflict")
)

const queueOrderByClause = `
ORDER BY
	CASE WHEN manual_position IS NULL THEN 1 ELSE 0 END ASC,
	manual_position ASC,
	priority DESC,
	created_at ASC,
	id ASC`

func scanQueueEntry(scan func(dest ...any) error) (QueueEntry, error) {
	var e QueueEntry
	var sourceType string
	var attsJSON, targetsJSON, createdStr string
	var critiqueInt int
	var manualPos sql.NullInt64

	if err := scan(
		&e.ID, &e.TopicID, &sourceType, &e.SourceMessageID, &e.SenderName,
		&e.Content, &attsJSON, &targetsJSON, &e.Mode, &critiqueInt,
		&e.HandoffGoal, &e.RoutingNote, &e.HopDepth, &e.ThenNotify,
		&e.Priority, &manualPos, &createdStr,
	); err != nil {
		return QueueEntry{}, err
	}
	e.SourceType = QueueSourceType(sourceType)
	if e.SourceType == "" {
		e.SourceType = QueueSourceUser
	}
	e.Critique = critiqueInt != 0
	if manualPos.Valid {
		v := int(manualPos.Int64)
		e.ManualPosition = &v
	}
	_ = json.Unmarshal([]byte(attsJSON), &e.Attachments)
	_ = json.Unmarshal([]byte(targetsJSON), &e.PendingTargets)
	if e.PendingTargets == nil {
		e.PendingTargets = []string{}
	}
	e.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	return e, nil
}

func dedupeStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func (s *Store) EnqueueTopicEntry(ctx context.Context, entry QueueEntry) (QueueEntry, int64, error) {
	if strings.TrimSpace(entry.TopicID) == "" {
		return QueueEntry{}, 0, errors.New("topicId is required")
	}
	entry.PendingTargets = dedupeStrings(entry.PendingTargets)
	if len(entry.PendingTargets) == 0 {
		return QueueEntry{}, 0, errors.New("pendingTargets cannot be empty")
	}
	if entry.ID == "" {
		entry.ID = "q_" + uuid.NewString()[:12]
	}
	if entry.SourceType == "" {
		entry.SourceType = QueueSourceUser
	}
	if entry.Mode == "" {
		entry.Mode = "execute"
	}
	if entry.CreatedAt.IsZero() {
		entry.CreatedAt = s.nowUTC()
	}

	attsJSON, err := json.Marshal(entry.Attachments)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	if entry.Attachments == nil {
		attsJSON = []byte("[]")
	}
	targetsJSON, err := json.Marshal(entry.PendingTargets)
	if err != nil {
		return QueueEntry{}, 0, err
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var manualPos any
	if entry.ManualPosition != nil {
		manualPos = *entry.ManualPosition
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO queue_entries (
			id, topic_id, source_type, source_message_id, sender_name,
			content, attachments_json, pending_targets_json, mode, critique,
			handoff_goal, routing_note, hop_depth, then_notify, priority,
			manual_position, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		entry.ID, entry.TopicID, string(entry.SourceType), entry.SourceMessageID, entry.SenderName,
		entry.Content, string(attsJSON), string(targetsJSON), entry.Mode, boolToInt(entry.Critique),
		entry.HandoffGoal, entry.RoutingNote, entry.HopDepth, entry.ThenNotify, entry.Priority,
		manualPos, formatSortableTimestamp(entry.CreatedAt),
	)
	if err != nil {
		return QueueEntry{}, 0, fmt.Errorf("insert queue entry: %w", err)
	}

	rev, err := bumpQueueRevisionTx(ctx, tx, entry.TopicID)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	if err := tx.Commit(); err != nil {
		return QueueEntry{}, 0, err
	}
	return entry, rev, nil
}

func bumpQueueRevisionTx(ctx context.Context, tx *sql.Tx, topicID string) (int64, error) {
	res, err := tx.ExecContext(ctx, `UPDATE topics SET queue_revision = queue_revision + 1 WHERE id = ?`, topicID)
	if err != nil {
		return 0, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return 0, ErrNotFound
	}
	var rev int64
	if err := tx.QueryRowContext(ctx, `SELECT queue_revision FROM topics WHERE id = ?`, topicID).Scan(&rev); err != nil {
		return 0, err
	}
	return rev, nil
}

// IsTopicQueuePaused reports whether the topic's persistent queue is paused.
// It reads only the topic's pause flag and returns the raw store error when the
// topic cannot be read, so callers can fail closed instead of treating a read
// failure as "not paused".
func (s *Store) IsTopicQueuePaused(ctx context.Context, topicID string) (bool, error) {
	var pausedInt int
	err := s.db.QueryRowContext(ctx,
		`SELECT queue_paused FROM topics WHERE id = ?`, topicID,
	).Scan(&pausedInt)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound
	}
	if err != nil {
		return false, err
	}
	return pausedInt != 0, nil
}

func (s *Store) GetTopicQueueState(ctx context.Context, topicID string) (TopicQueueState, error) {
	var st TopicQueueState
	st.TopicID = topicID
	var pausedInt int
	err := s.db.QueryRowContext(ctx,
		`SELECT queue_revision, queue_paused, queue_pause_reason FROM topics WHERE id = ?`,
		topicID,
	).Scan(&st.Revision, &pausedInt, &st.PauseReason)
	if errors.Is(err, sql.ErrNoRows) {
		return TopicQueueState{}, ErrNotFound
	}
	if err != nil {
		return TopicQueueState{}, err
	}
	st.Paused = pausedInt != 0

	rows, err := s.db.QueryContext(ctx, `
		SELECT id, topic_id, source_type, source_message_id, sender_name,
		       content, attachments_json, pending_targets_json, mode, critique,
		       handoff_goal, routing_note, hop_depth, then_notify, priority,
		       manual_position, created_at
		FROM queue_entries
		WHERE topic_id = ? `+queueOrderByClause, topicID)
	if err != nil {
		return TopicQueueState{}, err
	}
	defer rows.Close()

	st.Items = []QueueEntry{}
	for rows.Next() {
		entry, err := scanQueueEntry(rows.Scan)
		if err != nil {
			return TopicQueueState{}, err
		}
		st.Items = append(st.Items, entry)
	}
	if err := rows.Err(); err != nil {
		return TopicQueueState{}, err
	}
	return st, nil
}

func (s *Store) GetQueueEntry(ctx context.Context, topicID, entryID string) (QueueEntry, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, topic_id, source_type, source_message_id, sender_name,
		       content, attachments_json, pending_targets_json, mode, critique,
		       handoff_goal, routing_note, hop_depth, then_notify, priority,
		       manual_position, created_at
		FROM queue_entries
		WHERE topic_id = ? AND id = ?`, topicID, entryID)
	entry, err := scanQueueEntry(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return QueueEntry{}, ErrNotFound
	}
	return entry, err
}

func (s *Store) ReorderTopicQueue(ctx context.Context, topicID string, expectedRevision int64, orderedIDs []string) (TopicQueueState, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return TopicQueueState{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var curRev int64
	if err := tx.QueryRowContext(ctx, `SELECT queue_revision FROM topics WHERE id = ?`, topicID).Scan(&curRev); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TopicQueueState{}, ErrNotFound
		}
		return TopicQueueState{}, err
	}
	if expectedRevision >= 0 && curRev != expectedRevision {
		return TopicQueueState{}, ErrQueueRevisionConflict
	}

	rows, err := tx.QueryContext(ctx, `SELECT id FROM queue_entries WHERE topic_id = ?`, topicID)
	if err != nil {
		return TopicQueueState{}, err
	}
	existing := map[string]struct{}{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return TopicQueueState{}, err
		}
		existing[id] = struct{}{}
	}
	rows.Close()

	deduped := dedupeStrings(orderedIDs)
	if len(deduped) != len(existing) {
		return TopicQueueState{}, ErrQueueOrderMismatch
	}
	for _, id := range deduped {
		if _, ok := existing[id]; !ok {
			return TopicQueueState{}, ErrQueueOrderMismatch
		}
	}

	for idx, id := range deduped {
		if _, err := tx.ExecContext(ctx,
			`UPDATE queue_entries SET manual_position = ? WHERE topic_id = ? AND id = ?`,
			idx, topicID, id,
		); err != nil {
			return TopicQueueState{}, err
		}
	}
	if _, err := bumpQueueRevisionTx(ctx, tx, topicID); err != nil {
		return TopicQueueState{}, err
	}
	if err := tx.Commit(); err != nil {
		return TopicQueueState{}, err
	}
	return s.GetTopicQueueState(ctx, topicID)
}

func (s *Store) DeleteQueueEntry(ctx context.Context, topicID, entryID string) (QueueEntry, int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `
		SELECT id, topic_id, source_type, source_message_id, sender_name,
		       content, attachments_json, pending_targets_json, mode, critique,
		       handoff_goal, routing_note, hop_depth, then_notify, priority,
		       manual_position, created_at
		FROM queue_entries
		WHERE topic_id = ? AND id = ?`, topicID, entryID)
	entry, err := scanQueueEntry(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return QueueEntry{}, 0, ErrNotFound
	}
	if err != nil {
		return QueueEntry{}, 0, err
	}

	if _, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE topic_id = ? AND id = ?`, topicID, entryID); err != nil {
		return QueueEntry{}, 0, err
	}
	rev, err := bumpQueueRevisionTx(ctx, tx, topicID)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	if err := tx.Commit(); err != nil {
		return QueueEntry{}, 0, err
	}
	return entry, rev, nil
}

func (s *Store) ClearTopicQueue(ctx context.Context, topicID string) (int64, int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE topic_id = ?`, topicID)
	if err != nil {
		return 0, 0, err
	}
	deleted, _ := res.RowsAffected()
	rev, err := bumpQueueRevisionTx(ctx, tx, topicID)
	if err != nil {
		return 0, 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return deleted, rev, nil
}

func (s *Store) SetTopicQueuePaused(ctx context.Context, topicID string, paused bool, reason string) (TopicQueueState, error) {
	if !paused {
		reason = ""
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return TopicQueueState{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx,
		`UPDATE topics SET queue_paused = ?, queue_pause_reason = ?, queue_revision = queue_revision + 1 WHERE id = ?`,
		boolToInt(paused), strings.TrimSpace(reason), topicID,
	)
	if err != nil {
		return TopicQueueState{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return TopicQueueState{}, ErrNotFound
	}
	if err := tx.Commit(); err != nil {
		return TopicQueueState{}, err
	}
	return s.GetTopicQueueState(ctx, topicID)
}

// ClaimQueueEntryTargets atomically consumes consumeAgentIDs from an entry's pending_targets
// (and optionally binds source_message_id if it wasn't bound yet). When no pending targets
// remain, the row is deleted.
func (s *Store) ClaimQueueEntryTargets(
	ctx context.Context,
	topicID, entryID string,
	consumeAgentIDs []string,
	bindSourceMessageID string,
) (QueueEntry, bool, int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return QueueEntry{}, false, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `
		SELECT id, topic_id, source_type, source_message_id, sender_name,
		       content, attachments_json, pending_targets_json, mode, critique,
		       handoff_goal, routing_note, hop_depth, then_notify, priority,
		       manual_position, created_at
		FROM queue_entries
		WHERE topic_id = ? AND id = ?`, topicID, entryID)
	entry, err := scanQueueEntry(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return QueueEntry{}, false, 0, ErrNotFound
	}
	if err != nil {
		return QueueEntry{}, false, 0, err
	}

	if entry.SourceMessageID == "" && bindSourceMessageID != "" {
		entry.SourceMessageID = bindSourceMessageID
	}
	drop := make(map[string]struct{}, len(consumeAgentIDs))
	for _, id := range consumeAgentIDs {
		drop[id] = struct{}{}
	}
	remaining := make([]string, 0, len(entry.PendingTargets))
	for _, id := range entry.PendingTargets {
		if _, ok := drop[id]; !ok {
			remaining = append(remaining, id)
		}
	}
	entry.PendingTargets = remaining

	deleted := false
	if len(remaining) == 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE topic_id = ? AND id = ?`, topicID, entryID); err != nil {
			return QueueEntry{}, false, 0, err
		}
		deleted = true
	} else {
		targetsJSON, err := json.Marshal(remaining)
		if err != nil {
			return QueueEntry{}, false, 0, err
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE queue_entries SET pending_targets_json = ?, source_message_id = ? WHERE topic_id = ? AND id = ?`,
			string(targetsJSON), entry.SourceMessageID, topicID, entryID,
		); err != nil {
			return QueueEntry{}, false, 0, err
		}
	}

	rev, err := bumpQueueRevisionTx(ctx, tx, topicID)
	if err != nil {
		return QueueEntry{}, false, 0, err
	}
	if err := tx.Commit(); err != nil {
		return QueueEntry{}, false, 0, err
	}
	return entry, deleted, rev, nil
}

// CompactQueueEntriesBatch atomically replaces a batch of consecutive, unmaterialized,
// single-target execute-mode system queue entries with one new compacted carrier entry.
// The carrier gets a brand-new queue ID and preserves the first entry's ordering metadata
// so stale delete/dispatch requests for old IDs fail instead of affecting the merged row.
// It validates the topic revision, pause state and every entry invariant inside one
// transaction and bumps queue_revision exactly once; messages/topic timestamps are untouched.
func (s *Store) CompactQueueEntriesBatch(
	ctx context.Context,
	topicID string,
	expectedRevision int64,
	entryIDs []string,
	targetAgentID string,
	compacted QueueEntry,
) (QueueEntry, int64, error) {
	if strings.TrimSpace(topicID) == "" || strings.TrimSpace(targetAgentID) == "" || len(entryIDs) < 2 {
		return QueueEntry{}, 0, ErrQueueBatchConflict
	}
	oldIDs := make(map[string]struct{}, len(entryIDs))
	for _, id := range entryIDs {
		if strings.TrimSpace(id) == "" {
			return QueueEntry{}, 0, ErrQueueBatchConflict
		}
		if _, dup := oldIDs[id]; dup {
			return QueueEntry{}, 0, ErrQueueBatchConflict
		}
		oldIDs[id] = struct{}{}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var pausedInt int
	var curRev int64
	if err := tx.QueryRowContext(ctx, `SELECT queue_paused, queue_revision FROM topics WHERE id = ?`, topicID).Scan(&pausedInt, &curRev); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return QueueEntry{}, 0, ErrNotFound
		}
		return QueueEntry{}, 0, err
	}
	if pausedInt != 0 || curRev != expectedRevision {
		return QueueEntry{}, 0, ErrQueueRevisionConflict
	}

	placeholders := "?" + strings.Repeat(",?", len(entryIDs)-1)
	args := make([]any, 0, len(entryIDs)+1)
	args = append(args, topicID)
	for _, id := range entryIDs {
		args = append(args, id)
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT id, topic_id, source_type, source_message_id, sender_name,
		       content, attachments_json, pending_targets_json, mode, critique,
		       handoff_goal, routing_note, hop_depth, then_notify, priority,
		       manual_position, created_at
		FROM queue_entries
		WHERE topic_id = ? AND id IN (`+placeholders+`)`, args...)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	matched := make(map[string]QueueEntry, len(entryIDs))
	for rows.Next() {
		entry, scanErr := scanQueueEntry(rows.Scan)
		if scanErr != nil {
			rows.Close()
			return QueueEntry{}, 0, scanErr
		}
		if entry.SourceType != QueueSourceSystem ||
			entry.SourceMessageID != "" ||
			strings.TrimSpace(entry.Mode) != "execute" ||
			entry.Critique ||
			len(entry.Attachments) != 0 ||
			len(entry.PendingTargets) != 1 ||
			entry.PendingTargets[0] != targetAgentID ||
			entry.HopDepth != 0 ||
			strings.TrimSpace(entry.ThenNotify) != "" ||
			entry.Priority != 0 {
			rows.Close()
			return QueueEntry{}, 0, ErrQueueBatchConflict
		}
		matched[entry.ID] = entry
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return QueueEntry{}, 0, err
	}
	rows.Close()
	if len(matched) != len(entryIDs) {
		return QueueEntry{}, 0, ErrNotFound
	}
	first, ok := matched[entryIDs[0]]
	if !ok {
		return QueueEntry{}, 0, ErrNotFound
	}

	res, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE topic_id = ? AND id IN (`+placeholders+`)`, args...)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	if n, _ := res.RowsAffected(); n != int64(len(entryIDs)) {
		return QueueEntry{}, 0, ErrQueueBatchConflict
	}

	newID := ""
	for {
		candidate := "q_" + uuid.NewString()[:12]
		if _, exists := oldIDs[candidate]; !exists {
			newID = candidate
			break
		}
	}
	senderName := strings.TrimSpace(compacted.SenderName)
	if senderName == "" {
		senderName = strings.TrimSpace(first.SenderName)
	}
	var manualPos any
	if first.ManualPosition != nil {
		manualPos = *first.ManualPosition
	}
	targetsJSON, err := json.Marshal([]string{targetAgentID})
	if err != nil {
		return QueueEntry{}, 0, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO queue_entries (
			id, topic_id, source_type, source_message_id, sender_name,
			content, attachments_json, pending_targets_json, mode, critique,
			handoff_goal, routing_note, hop_depth, then_notify, priority,
			manual_position, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		newID, topicID, string(QueueSourceSystem), "", senderName,
		compacted.Content, "[]", string(targetsJSON), "execute", 0,
		compacted.HandoffGoal, compacted.RoutingNote, 0, "", 0,
		manualPos, formatSortableTimestamp(first.CreatedAt),
	); err != nil {
		return QueueEntry{}, 0, err
	}
	rev, err := bumpQueueRevisionTx(ctx, tx, topicID)
	if err != nil {
		return QueueEntry{}, 0, err
	}
	if err := tx.Commit(); err != nil {
		return QueueEntry{}, 0, err
	}
	return QueueEntry{
		ID:             newID,
		TopicID:        topicID,
		SourceType:     QueueSourceSystem,
		SenderName:     senderName,
		Content:        compacted.Content,
		PendingTargets: []string{targetAgentID},
		Mode:           "execute",
		HandoffGoal:    compacted.HandoffGoal,
		RoutingNote:    compacted.RoutingNote,
		ManualPosition: first.ManualPosition,
		CreatedAt:      first.CreatedAt,
	}, rev, nil
}

// PausePendingQueuesOnCrash pauses every unpaused topic that still has pending queue rows
// after an unexpected restart so queued tasks never auto-fire unattended.
func (s *Store) PausePendingQueuesOnCrash(ctx context.Context, reason string) ([]string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `
		SELECT DISTINCT t.id
		FROM topics t
		INNER JOIN queue_entries q ON q.topic_id = t.id
		WHERE t.queue_paused = 0`)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()

	reason = strings.TrimSpace(reason)
	for _, id := range ids {
		if _, err := tx.ExecContext(ctx,
			`UPDATE topics SET queue_paused = 1, queue_pause_reason = ?, queue_revision = queue_revision + 1 WHERE id = ?`,
			reason, id,
		); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return ids, nil
}

// ListTopicsWithActivePendingQueue returns topic IDs that have pending queue rows and are not paused.
func (s *Store) ListTopicsWithActivePendingQueue(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT t.id
		FROM topics t
		INNER JOIN queue_entries q ON q.topic_id = t.id
		WHERE t.queue_paused = 0`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
