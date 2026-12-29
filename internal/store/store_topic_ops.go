package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// ConsumeTopicReturnHook atomically reads and clears the one-shot spawn return
// callback fields (return_topic_id, return_agent_id) on topicID.
func (s *Store) ConsumeTopicReturnHook(ctx context.Context, topicID string) (returnTopicID, returnAgentID string, ok bool, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", "", false, err
	}
	defer func() { _ = tx.Rollback() }()

	err = tx.QueryRowContext(ctx,
		`SELECT return_topic_id, return_agent_id FROM topics WHERE id = ?`,
		topicID,
	).Scan(&returnTopicID, &returnAgentID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	returnTopicID = strings.TrimSpace(returnTopicID)
	returnAgentID = strings.TrimSpace(returnAgentID)
	if returnTopicID == "" || returnAgentID == "" {
		return "", "", false, nil
	}
	res, err := tx.ExecContext(ctx,
		`UPDATE topics SET return_topic_id = '', return_agent_id = '' WHERE id = ? AND return_topic_id = ? AND return_agent_id = ?`,
		topicID, returnTopicID, returnAgentID,
	)
	if err != nil {
		return "", "", false, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return "", "", false, nil
	}
	if err := tx.Commit(); err != nil {
		return "", "", false, err
	}
	return returnTopicID, returnAgentID, true, nil
}

// SetTopicEndlessGoalIfEmpty writes endless_goal with active-mode/lead CAS and optional agent-draft overwrite.
func (s *Store) SetTopicEndlessGoalIfEmpty(ctx context.Context, topicID, goal, source, expectedLeadID string, allowOverwriteAgent bool) (Topic, bool, error) {
	goal = strings.TrimSpace(goal)
	source = strings.TrimSpace(source)
	if goal == "" || source == "" {
		return Topic{}, false, nil
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET endless_goal = ?, endless_goal_source = ?, updated_at = ? WHERE id = ? AND endless_mode = 1 AND archived_at = '' AND lead_agent_id = ? AND ((endless_goal = '' AND endless_goal_source = '') OR (? = 1 AND endless_goal_source = 'agent'))`,
		goal, source, formatSortableTimestamp(s.nowUTC()), topicID, expectedLeadID, boolToInt(allowOverwriteAgent),
	)
	if err != nil {
		return Topic{}, false, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}

// IncrementTopicEndlessRound atomically increments endless_rounds for an active endless topic.
// Returns (topic, true, nil) when endless_mode is still active, or (zero, false, nil) if disabled concurrently.
func (s *Store) IncrementTopicEndlessRound(ctx context.Context, topicID, expectedLeadID string) (Topic, bool, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET endless_rounds = endless_rounds + 1, updated_at = ? WHERE id = ? AND endless_mode = 1 AND archived_at = '' AND lead_agent_id = ?`,
		formatSortableTimestamp(s.nowUTC()), topicID, expectedLeadID,
	)
	if err != nil {
		return Topic{}, false, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}
func (s *Store) SetTopicEndlessMode(ctx context.Context, topicID string, enabled bool) (Topic, error) {
	now := formatSortableTimestamp(s.nowUTC())
	query := `UPDATE topics SET endless_mode = 0, updated_at = ? WHERE id = ?`
	if enabled {
		query = `UPDATE topics SET endless_mode = 1, updated_at = ? WHERE id = ? AND lead_agent_id != '' AND archived_at = ''`
	}
	res, err := s.db.ExecContext(ctx, query, now, topicID)
	if err != nil {
		return Topic{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		if !enabled {
			return Topic{}, ErrNotFound
		}
		var lead, archived string
		qErr := s.db.QueryRowContext(ctx, `SELECT lead_agent_id, archived_at FROM topics WHERE id = ?`, topicID).Scan(&lead, &archived)
		if errors.Is(qErr, sql.ErrNoRows) {
			return Topic{}, ErrNotFound
		}
		if qErr != nil {
			return Topic{}, qErr
		}
		if strings.TrimSpace(archived) != "" {
			return Topic{}, errors.New("话题已归档，无法开启 RSI 模式")
		}
		return Topic{}, errors.New("开启 RSI 模式必须先指定统筹成员")
	}
	return s.GetTopic(ctx, topicID)
}
func (s *Store) SetTopicEndlessGoalManual(ctx context.Context, topicID, goal string) (Topic, error) {
	goal = strings.TrimSpace(goal)
	source := ""
	if goal != "" {
		source = EndlessGoalSourceManual
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE topics SET endless_goal = ?, endless_goal_source = ?, updated_at = ? WHERE id = ?`,
		goal, source, formatSortableTimestamp(s.nowUTC()), topicID,
	); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}
func (s *Store) PauseEndlessTopicIfActive(ctx context.Context, topicID, expectedLeadID string, afterSeq int64, note string) (Topic, bool, error) {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET endless_mode = 0, status = ?, status_note = ?, needs_reply_note = ?, updated_at = ? WHERE id = ? AND endless_mode = 1 AND lead_agent_id = ? AND archived_at = '' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.topic_id = topics.id AND m.seq > ? AND m.sender_type = 'user' AND m.agent_id = '' AND m.channel IN ('', 'public'))`,
		string(TopicNeedsReply), note, note, now, topicID, expectedLeadID, afterSeq,
	)
	if err != nil {
		return Topic{}, false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}
func (s *Store) CountPendingReturnSubtopics(ctx context.Context, parentTopicID string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM topics c WHERE c.return_topic_id = ? AND c.return_agent_id != '' AND c.archived_at = '' AND (c.status = 'working' OR EXISTS(SELECT 1 FROM queue_entries q WHERE q.topic_id = c.id))`,
		parentTopicID,
	).Scan(&n)
	return n, err
}

// UpdateTopicStatus atomically updates only status, status_note, needs_reply_note and updated_at
// without overwriting concurrent configuration edits (like endlessMode, leadAgentId, or title).
func (s *Store) UpdateTopicStatus(ctx context.Context, topicID string, status TopicStatus, statusNote, needsReplyNote string) (Topic, error) {
	if err := ValidateTopicStatus(status); err != nil {
		return Topic{}, err
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE topics SET status = ?, status_note = ?, needs_reply_note = ?, updated_at = ? WHERE id = ?`,
		string(status), statusNote, needsReplyNote, formatSortableTimestamp(s.nowUTC()), topicID,
	); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

// ClearTopicAttentionQuiet resets a topic's attention status (`needs_reply` / `error`)
// and clears `needs_reply_note` / `status_note` without bumping `updated_at` or `last_activity_at`
// (used when viewing a cat-group topic auto-acknowledges its group alert on read).
func (s *Store) ClearTopicAttentionQuiet(ctx context.Context, topicID string, nextStatus TopicStatus) (Topic, error) {
	if err := ValidateTopicStatus(nextStatus); err != nil {
		return Topic{}, err
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE topics SET status = ?, status_note = '', needs_reply_note = '' WHERE id = ?`,
		string(nextStatus), topicID,
	); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

// UpdateTopicStatusIfEndless atomically updates status only if endless_mode is still active and non-archived.
func (s *Store) UpdateTopicStatusIfEndless(ctx context.Context, topicID string, status TopicStatus, statusNote string) (Topic, bool, error) {
	if err := ValidateTopicStatus(status); err != nil {
		return Topic{}, false, err
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET status = ?, status_note = ?, needs_reply_note = '', updated_at = ? WHERE id = ? AND endless_mode = 1 AND archived_at = ''`,
		string(status), statusNote, formatSortableTimestamp(s.nowUTC()), topicID,
	)
	if err != nil {
		return Topic{}, false, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return Topic{}, false, nil
	}
	tp, err := s.GetTopic(ctx, topicID)
	return tp, err == nil, err
}

// ListActiveEndlessTopics returns all non-archived topics with endless_mode enabled and a coordinator assigned.
func (s *Store) ListActiveEndlessTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at = '' AND t.endless_mode = 1 AND t.lead_agent_id != ''`, `ORDER BY t.updated_at DESC`, TopicListOptions{}, topicAttentionPrefetchCap)
}

// TouchTopicActivity bumps a topic's last_activity_at (and updated_at) on real human/public
// interactions that do not immediately insert a message row (e.g. deferred queued submission).
func (s *Store) TouchTopicActivity(ctx context.Context, topicID string) (Topic, error) {
	now := s.nowUTC()
	if _, err := s.db.ExecContext(
		ctx,
		`UPDATE topics SET updated_at = ?, last_activity_at = ? WHERE id = ?`,
		formatSortableTimestamp(now),
		formatSortableTimestamp(now),
		topicID,
	); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

// ReorderTopics persists a user-defined display order across active topics (governing pinned
// topic order) without mutating updated_at or last_activity_at timestamps.
func (s *Store) ReorderTopics(ctx context.Context, topicIDs []string) ([]Topic, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `SELECT t.id FROM topics t WHERE t.archived_at = '' `+topicActiveOrderClause)
	if err != nil {
		return nil, err
	}
	var existingIDs []string
	activeSet := make(map[string]struct{})
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		existingIDs = append(existingIDs, id)
		activeSet[id] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	finalOrder := make([]string, 0, len(existingIDs))
	seen := make(map[string]struct{}, len(existingIDs))
	for _, rawID := range topicIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, ok := activeSet[id]; !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		finalOrder = append(finalOrder, id)
	}
	for _, id := range existingIDs {
		if _, ok := seen[id]; ok {
			continue
		}
		finalOrder = append(finalOrder, id)
	}

	for idx, id := range finalOrder {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET sort_order = ? WHERE id = ?`, int64(idx+1), id); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.ListTopics(ctx)
}

// MarkTopicRead monotonically advances last_read_seq (clamped to the topic's current
// maximum non-streaming message seq) and clears manual_unread without bumping updated_at
// so reading a topic clears its unread badge without reordering the sidebar.
func (s *Store) MarkTopicRead(ctx context.Context, topicID string, upToSeq int64) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	if upToSeq > 0 {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = MIN(
				MAX(last_read_seq, ?),
				COALESCE((SELECT MAX(seq) FROM messages WHERE topic_id = ? AND status != ?), 0)
			),
			    manual_unread = 0
			WHERE id = ?`, upToSeq, topicID, string(StatusStreaming), topicID)
		if err != nil {
			return Topic{}, err
		}
	} else {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = COALESCE((SELECT MAX(seq) FROM messages WHERE topic_id = ? AND status != ?), 0),
			    manual_unread = 0
			WHERE id = ?`, topicID, string(StatusStreaming), topicID)
		if err != nil {
			return Topic{}, err
		}
	}
	return s.GetTopic(ctx, topicID)
}

// MarkTopicsRead batch-marks the given topics as read in a single transaction
// without bumping updated_at or last_activity_at, returning all matched updated topics.
func (s *Store) MarkTopicsRead(ctx context.Context, topicIDs []string) ([]Topic, error) {
	uniqueIDs := make([]string, 0, len(topicIDs))
	seen := make(map[string]struct{}, len(topicIDs))
	for _, rawID := range topicIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return []Topic{}, nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	for start := 0; start < len(uniqueIDs); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(uniqueIDs))
		chunk := uniqueIDs[start:end]
		args := make([]any, 0, len(chunk)+1)
		args = append(args, string(StatusStreaming))
		for _, id := range chunk {
			args = append(args, id)
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		if _, err := tx.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = COALESCE((SELECT MAX(seq) FROM messages WHERE topic_id = topics.id AND status != ?), 0),
			    manual_unread = 0
			WHERE id IN (`+placeholders(len(chunk))+`)`, args...); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	topics := make([]Topic, 0, len(uniqueIDs))
	for start := 0; start < len(uniqueIDs); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(uniqueIDs))
		chunk := uniqueIDs[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `SELECT `+topicSelectCols+` FROM topics t WHERE t.id IN (`+placeholders(len(chunk))+`)`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			tp, err := scanTopic(rows)
			if err != nil {
				_ = rows.Close()
				return nil, err
			}
			topics = append(topics, tp)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	if err := s.hydrateTopicsMeta(ctx, topics); err != nil {
		return nil, err
	}
	return topics, nil
}

// MarkTopicUnread marks a topic as unread without bumping updated_at or last_activity_at.
// If the topic has completed public agent/event/schedule messages, last_read_seq is also
// rolled back by 1 below the latest such message so subsequent arrivals increment cleanly.
func (s *Store) MarkTopicUnread(ctx context.Context, topicID string) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	var latestSeq int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(seq), 0) FROM messages
		WHERE topic_id = ?
		  AND (channel = '' OR channel = 'public')
		  AND sender_type IN ('agent', 'event', 'schedule')
		  AND status = 'complete'`, topicID).Scan(&latestSeq); err != nil {
		return Topic{}, err
	}
	if latestSeq > 0 {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET last_read_seq = CASE WHEN last_read_seq >= ? THEN ? ELSE last_read_seq END,
			    manual_unread = 1
			WHERE id = ?`, latestSeq, latestSeq-1, topicID)
		if err != nil {
			return Topic{}, err
		}
	} else {
		_, err := s.db.ExecContext(ctx, `
			UPDATE topics
			SET manual_unread = 1
			WHERE id = ?`, topicID)
		if err != nil {
			return Topic{}, err
		}
	}
	return s.GetTopic(ctx, topicID)
}

func (s *Store) SetTopicProjects(ctx context.Context, topicID string, projectIDs []string) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	now := formatSortableTimestamp(s.nowUTC())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var oldPrimary sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT `+primaryProject+` FROM topics t WHERE id = ?`, topicID).Scan(&oldPrimary); err != nil {
		return Topic{}, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM topic_projects WHERE topic_id = ?`, topicID); err != nil {
		return Topic{}, err
	}
	newPrimary, err := insertTopicProjects(ctx, tx, topicID, projectIDs, now)
	if err != nil {
		return Topic{}, err
	}
	if oldPrimary.String != newPrimary {
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET group_name = '' WHERE id = ? AND group_name <> ''`, topicID); err != nil {
			return Topic{}, err
		}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, now, topicID); err != nil {
		return Topic{}, err
	}
	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

func insertTopicProjects(ctx context.Context, tx *sql.Tx, topicID string, projectIDs []string, addedAt string) (string, error) {
	seen := make(map[string]struct{}, len(projectIDs))
	pos := 0
	firstInserted := ""
	for _, rawPID := range projectIDs {
		pid := strings.TrimSpace(rawPID)
		if pid == "" {
			continue
		}
		if _, dup := seen[pid]; dup {
			continue
		}
		seen[pid] = struct{}{}
		// Filter against projects in the same statement: SQLite's INSERT OR IGNORE
		// suppresses UNIQUE/PK conflicts but still fails with SQLITE_CONSTRAINT_FOREIGNKEY (787)
		// when a stale or deleted project ID is supplied.
		res, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO topic_projects (topic_id, project_id, position, added_at)
			 SELECT ?, id, ?, ? FROM projects WHERE id = ?`,
			topicID, pos, addedAt, pid,
		)
		if err != nil {
			return "", err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			if firstInserted == "" {
				firstInserted = pid
			}
			pos++
		}
	}
	return firstInserted, nil
}

func resolveArchivedAtRaw(t, existing Topic) string {
	if !t.Archived {
		return ""
	}
	if t.ArchivedAt != nil && !t.ArchivedAt.IsZero() {
		return formatSortableTimestamp(*t.ArchivedAt)
	}
	if existing.ArchivedAt != nil && !existing.ArchivedAt.IsZero() {
		return formatSortableTimestamp(*existing.ArchivedAt)
	}
	return formatSortableTimestamp(t.UpdatedAt)
}

type topicAttentionTarget struct {
	messageID string
	agentID   string
	at        *time.Time
}

func needsAttentionTarget(t Topic) bool {
	if t.Archived {
		return false
	}
	return t.Status == TopicNeedsReply || t.Status == TopicError || strings.TrimSpace(t.NeedsReplyNote) != ""
}

func (s *Store) hydrateTopicAttentionTargets(ctx context.Context, topics []Topic) error {
	attentionByTopic, err := s.listTopicAttentionTargetsByIDs(ctx, topics)
	if err != nil {
		return err
	}
	for i := range topics {
		if target, ok := attentionByTopic[topics[i].ID]; ok {
			topics[i].AttentionMessageID = target.messageID
			topics[i].AttentionAgentID = target.agentID
			topics[i].AttentionAt = target.at
		}
	}
	return nil
}

func (s *Store) hydrateTopicAttentionTarget(ctx context.Context, t *Topic) error {
	if t == nil || !needsAttentionTarget(*t) {
		return nil
	}
	attentionByTopic, err := s.listTopicAttentionTargetsByIDs(ctx, []Topic{*t})
	if err != nil {
		return err
	}
	if target, ok := attentionByTopic[t.ID]; ok {
		t.AttentionMessageID = target.messageID
		t.AttentionAgentID = target.agentID
		t.AttentionAt = target.at
	}
	return nil
}

func (s *Store) listTopicAttentionTargetsByIDs(ctx context.Context, topics []Topic) (map[string]topicAttentionTarget, error) {
	statusByTopic := make(map[string]TopicStatus)
	attentionIDs := make([]string, 0)
	for i := range topics {
		if needsAttentionTarget(topics[i]) {
			statusByTopic[topics[i].ID] = topics[i].Status
			attentionIDs = append(attentionIDs, topics[i].ID)
		}
	}
	out := make(map[string]topicAttentionTarget, len(attentionIDs))
	if len(attentionIDs) == 0 {
		return out, nil
	}
	for start := 0; start < len(attentionIDs); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(attentionIDs))
		chunk := attentionIDs[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `
			SELECT topic_id, id, channel, agent_id, sender_type, status, ping_reason, routing_note, updated_at, created_at
			FROM messages
			WHERE topic_id IN (`+placeholders(len(chunk))+`)
			  AND (
				(+channel != 'dm' AND (ping_reason != '' OR status IN ('error', 'interrupted') OR (sender_type = 'event' AND routing_note != '')))
				OR (+channel = 'dm' AND status IN ('error', 'interrupted'))
			  )
			ORDER BY topic_id ASC, seq DESC`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var topicID, msgID, channelRaw, agentID, senderRaw, statusRaw, pingReason, routingNote, updatedAtRaw, createdAtRaw string
			if err := rows.Scan(&topicID, &msgID, &channelRaw, &agentID, &senderRaw, &statusRaw, &pingReason, &routingNote, &updatedAtRaw, &createdAtRaw); err != nil {
				_ = rows.Close()
				return nil, err
			}
			if _, resolved := out[topicID]; resolved {
				continue
			}
			isDM := MessageChannel(channelRaw) == ChannelDM
			wantError := statusByTopic[topicID] == TopicError
			if wantError {
				if MessageStatus(statusRaw) != StatusError && MessageStatus(statusRaw) != StatusInterrupted {
					continue
				}
			} else {
				if isDM {
					continue
				}
				isSignal := strings.TrimSpace(pingReason) != "" ||
					MessageStatus(statusRaw) == StatusInterrupted ||
					(SenderType(senderRaw) == SenderEvent && strings.TrimSpace(routingNote) != "")
				if !isSignal {
					continue
				}
			}
			// Keep DM error summaries privacy-safe (ADR 006): never expose DM message IDs.
			targetMsgID := msgID
			if isDM {
				targetMsgID = ""
			}
			tsRaw := strings.TrimSpace(updatedAtRaw)
			if tsRaw == "" {
				tsRaw = strings.TrimSpace(createdAtRaw)
			}
			var atPtr *time.Time
			if parsed := parseStoreTime(tsRaw); !parsed.IsZero() {
				atPtr = &parsed
			}
			out[topicID] = topicAttentionTarget{
				messageID: targetMsgID,
				agentID:   strings.TrimSpace(agentID),
				at:        atPtr,
			}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}

const (
	socialPreviewContentMaxRunes = 100
	socialPreviewSenderMaxRunes  = 32
)

type topicLastMessagePreview struct {
	preview string
	sender  string
}

func formatSocialPreview(senderTypeRaw, senderName, agentID, contentHead, attachmentsJSON string) (sender, preview string) {
	text := strings.Join(strings.Fields(contentHead), " ")
	if text != "" {
		preview, _ = ClipRunes(text, socialPreviewContentMaxRunes)
	} else if trimmedAtt := strings.TrimSpace(attachmentsJSON); trimmedAtt != "" && trimmedAtt != "[]" {
		var atts []struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal([]byte(trimmedAtt), &atts); err == nil && len(atts) > 0 {
			if name := strings.TrimSpace(atts[0].Name); name != "" {
				clippedName, _ := ClipRunes(name, 48)
				preview = "📎 " + clippedName
			} else {
				preview = "📎"
			}
		}
	}
	if preview == "" {
		return "", ""
	}
	switch SenderType(senderTypeRaw) {
	case SenderEvent, SenderAgent:
		who := strings.TrimSpace(senderName)
		if who == "" {
			who = strings.TrimSpace(agentID)
		}
		if who != "" {
			sender, _ = ClipRunes(who, socialPreviewSenderMaxRunes)
		}
	}
	return sender, preview
}

func (s *Store) hydrateSocialTopicPreviews(ctx context.Context, topics []Topic) error {
	socialIDs := make([]string, 0)
	for i := range topics {
		if !topics[i].Archived && IsExternalPeerTopicKey(topics[i].ExternalKey) {
			socialIDs = append(socialIDs, topics[i].ID)
		}
	}
	if len(socialIDs) == 0 {
		return nil
	}
	previews, err := s.listSocialTopicPreviewsByIDs(ctx, socialIDs)
	if err != nil {
		return err
	}
	for i := range topics {
		if p, ok := previews[topics[i].ID]; ok {
			topics[i].LastMessagePreview = p.preview
			topics[i].LastMessageSender = p.sender
		}
	}
	return nil
}

func (s *Store) hydrateSocialTopicPreview(ctx context.Context, t *Topic) error {
	if t == nil || t.Archived || !IsExternalPeerTopicKey(t.ExternalKey) {
		return nil
	}
	previews, err := s.listSocialTopicPreviewsByIDs(ctx, []string{t.ID})
	if err != nil {
		return err
	}
	if p, ok := previews[t.ID]; ok {
		t.LastMessagePreview = p.preview
		t.LastMessageSender = p.sender
	}
	return nil
}

func (s *Store) listSocialTopicPreviewsByIDs(ctx context.Context, topicIDs []string) (map[string]topicLastMessagePreview, error) {
	out := make(map[string]topicLastMessagePreview, len(topicIDs))
	if len(topicIDs) == 0 {
		return out, nil
	}
	for start := 0; start < len(topicIDs); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(topicIDs))
		chunk := topicIDs[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `
			SELECT t.id, m.sender_type, m.sender_name, m.agent_id,
			       SUBSTR(m.content, 1, 512), m.attachments_json
			FROM topics t
			JOIN messages m
			  ON m.topic_id = t.id
			 AND m.seq = (
			     SELECT m2.seq FROM messages m2
			     WHERE m2.topic_id = t.id
			       AND (m2.channel = '' OR m2.channel = 'public')
			       AND m2.status = 'complete'
			       AND m2.sender_type IN ('user', 'agent', 'event', 'system')
			       AND (TRIM(m2.content) != '' OR (m2.attachments_json != '' AND m2.attachments_json != '[]'))
			     ORDER BY m2.seq DESC
			     LIMIT 1
			 )
			WHERE t.id IN (`+placeholders(len(chunk))+`)`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var topicID, senderType, senderName, agentID, contentHead, attachmentsJSON string
			if err := rows.Scan(&topicID, &senderType, &senderName, &agentID, &contentHead, &attachmentsJSON); err != nil {
				_ = rows.Close()
				return nil, err
			}
			sender, preview := formatSocialPreview(senderType, senderName, agentID, contentHead, attachmentsJSON)
			if preview != "" {
				out[topicID] = topicLastMessagePreview{preview: preview, sender: sender}
			}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}
