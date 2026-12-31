package store

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

// RecentCrossTopicMessage is a lightweight cross-topic public message slice used by the
// companion organizer to detect delta activity and extract living memories / follow-ups.
type RecentCrossTopicMessage struct {
	MessageID   string
	TopicID     string
	TopicTitle  string
	Seq         int64
	SenderType  SenderType
	SenderName  string
	AgentID     string
	Content     string
	CreatedAt   time.Time
	UpdatedAt   time.Time
	EffectiveAt time.Time
}

const publicMessageEffectiveTSExpr = `COALESCE(NULLIF(m.updated_at, ''), m.created_at)`

// publicCollaborationSenderFilter selects user/agent messages plus settled local
// approval/decision receipts (SenderSystem with a known receipt marker) while
// excluding unrelated system noise and unsolicited proactive companion relays.
const publicCollaborationSenderFilter = `((m.sender_type = 'user' OR (m.sender_type = 'agent' AND NOT (LOWER(TRIM(COALESCE(m.routing_note, ''))) = 'proactive' OR LOWER(TRIM(COALESCE(m.routing_note, ''))) LIKE 'proactive:%'))) OR (m.sender_type = 'system' AND (TRIM(m.content) LIKE '【拍板回执】%' OR TRIM(m.content) LIKE '【审批回执】%' OR TRIM(m.content) LIKE '[Decision Receipt]%' OR TRIM(m.content) LIKE '[Approval Receipt]%')))`

// nonDMTopicScopeFilter rejects external-context topics (friend, friend-thread,
// cat-group, and plugin-bridged channels) from cross-topic reads (companion organizer,
// long-term memory ingestion, evidence lookup). Derived directly from
// externalContextTopicKeyPrefixes so Go and SQL scope checks share one source of truth.
var nonDMTopicScopeFilter = strings.Repeat(` AND COALESCE(t.external_key, '') NOT LIKE ?`, len(externalContextTopicKeyPrefixes))

func topicScopeFilterArgs() []any {
	args := make([]any, len(externalContextTopicKeyPrefixes))
	for i, prefix := range externalContextTopicKeyPrefixes {
		args[i] = prefix + "%"
	}
	return args
}

// MessagePageOptions configures SQL-level pagination and channel filtering for topic messages.
type MessagePageOptions struct {
	AfterSeq      int64
	BeforeSeq     int64
	Limit         int
	ExcludeDM     bool
	RawToolEvents bool // skip decoding tool_events_json on completed rows and expose RawToolEvents for HTTP passthrough
}

// MessagePage holds a chronological (seq ASC) page of messages and whether older matching rows exist.
type MessagePage struct {
	Messages []Message
	HasMore  bool
}

func (s *Store) ListMessages(ctx context.Context, topicID string, afterSeq int64) ([]Message, error) {
	rows, err := s.queryMessageRows(ctx, s.db, func(cols string) string {
		return `SELECT ` + cols + ` FROM messages WHERE topic_id = ? AND seq > ? ORDER BY seq ASC`
	}, topicID, afterSeq)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// TopicAttachmentMessage is a slim projection of a public message carrying attachments,
// omitting message content/thinking/tool events so long chats stay tiny when listing files.
type TopicAttachmentMessage struct {
	MessageID   string
	Seq         int64
	SenderType  SenderType
	SenderName  string
	AgentID     string
	Attachments []Attachment
	CreatedAt   time.Time
}

// ListPublicAttachmentMessages returns only public messages with non-empty attachments in ascending seq order.
func (s *Store) ListPublicAttachmentMessages(ctx context.Context, topicID string) ([]TopicAttachmentMessage, error) {
	if !s.hasAttachmentsCol.Load() {
		return []TopicAttachmentMessage{}, nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, seq, sender_type, sender_name, agent_id, attachments_json, created_at
		FROM messages
		WHERE topic_id = ?
		  AND (channel = '' OR channel = 'public')
		  AND attachments_json != '' AND attachments_json != '[]'
		ORDER BY seq ASC
	`, strings.TrimSpace(topicID))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []TopicAttachmentMessage{}
	for rows.Next() {
		var m TopicAttachmentMessage
		var senderRaw, attRaw, createdRaw string
		if err := rows.Scan(&m.MessageID, &m.Seq, &senderRaw, &m.SenderName, &m.AgentID, &attRaw, &createdRaw); err != nil {
			return nil, err
		}
		m.SenderType = SenderType(senderRaw)
		m.CreatedAt = parseStoreTime(createdRaw)
		unmarshalJSON(attRaw, &m.Attachments)
		if len(m.Attachments) > 0 {
			out = append(out, m)
		}
	}
	return out, rows.Err()
}

// ListTopicsByPeerTopic reports lightweight topics containing messages with peer_topic_id
// matching peerPattern (exact when exact=true, prefix LIKE otherwise), honoring DM visibility.
func (s *Store) ListTopicsByPeerTopic(ctx context.Context, peerPattern string, exact bool, viewerAgentID string, since time.Time, limit int) ([]Topic, error) {
	where := []string{`m.status != 'streaming'`}
	var args []any
	if exact {
		where = append(where, `m.peer_topic_id = ?`)
		args = append(args, peerPattern)
	} else {
		where = append(where, `m.peer_topic_id LIKE ?`)
		args = append(args, peerPattern+"%")
	}
	if viewer := strings.TrimSpace(viewerAgentID); viewer != "" {
		where = append(where, `(m.channel != 'dm' OR m.agent_id = ? OR m.recipient_agent_id = ?)`)
		args = append(args, viewer, viewer)
	}
	if !since.IsZero() {
		where = append(where, `m.created_at >= ?`)
		args = append(args, formatSortableTimestamp(since))
	}
	archivedCol := `''`
	if s.hasTopicArchivedCol.Load() {
		archivedCol = `t.archived_at`
	}
	query := `SELECT t.id, t.title, t.external_key, t.status_note, ` + archivedCol + `, MAX(m.created_at) AS last_at, MAX(m.created_at)
		FROM messages m JOIN topics t ON t.id = m.topic_id
		WHERE ` + strings.Join(where, " AND ") + ` GROUP BY t.id ORDER BY last_at DESC, t.id ASC`
	if limit > 0 {
		query += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanLightTopics(rows)
}

// ListMessagesPage queries a topic's messages with SQL-level channel filtering and DESC LIMIT N+1 pagination.
// Channel/DM filtering is applied in SQL BEFORE LIMIT so filtered rows never shrink the page or skew HasMore.
// When opts.Limit <= 0, all matching messages are returned in ascending seq order with HasMore=false.
func (s *Store) ListMessagesPage(ctx context.Context, topicID string, opts MessagePageOptions) (MessagePage, error) {
	where := []string{"topic_id = ?"}
	args := []any{topicID}
	if opts.AfterSeq > 0 {
		where = append(where, "seq > ?")
		args = append(args, opts.AfterSeq)
	}
	if opts.BeforeSeq > 0 {
		where = append(where, "seq < ?")
		args = append(args, opts.BeforeSeq)
	}
	if opts.ExcludeDM {
		where = append(where, "channel != ?")
		args = append(args, string(ChannelDM))
	}

	whereClause := strings.Join(where, " AND ")
	orderClause := ` ORDER BY seq ASC`
	if opts.Limit > 0 {
		orderClause = ` ORDER BY seq DESC LIMIT ?`
		args = append(args, int64(opts.Limit)+1)
	}

	rows, err := s.queryMessageRows(ctx, s.db, func(cols string) string {
		return `SELECT ` + cols + ` FROM messages WHERE ` + whereClause + orderClause
	}, args...)
	if err != nil {
		return MessagePage{}, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessageWithOpts(rows, opts.RawToolEvents)
		if err != nil {
			return MessagePage{}, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return MessagePage{}, err
	}

	hasMore := false
	if opts.Limit > 0 {
		if len(out) > opts.Limit {
			hasMore = true
			out = out[:opts.Limit]
		}
		for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
			out[l], out[r] = out[r], out[l]
		}
	}
	return MessagePage{Messages: out, HasMore: hasMore}, nil
}

// ListRecentMessages returns up to `limit` latest messages of a topic in ascending seq order.
func (s *Store) ListRecentMessages(ctx context.Context, topicID string, limit int) ([]Message, error) {
	if limit <= 0 {
		limit = 10
	}
	rows, err := s.queryMessageRows(ctx, s.db, func(cols string) string {
		return `SELECT ` + cols + ` FROM messages WHERE topic_id = ? ORDER BY seq DESC LIMIT ?`
	}, topicID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out, nil
}

// WorktreeSignalToolUse carries only the tool_use fields needed to extract candidate paths.
type WorktreeSignalToolUse struct {
	ToolName string `json:"toolName"`
	Input    string `json:"input"`
}

// WorktreeSignalMessage is the slim projection of an agent message for worktree attribution,
// skipping thinking, tool_result payloads, attachments, and non-agent rows.
type WorktreeSignalMessage struct {
	AgentID   string
	Content   string
	ToolUses  []WorktreeSignalToolUse
	CreatedAt time.Time
}

// ListRecentWorktreeSignalMessages scans the newest limit messages of a topic via
// idx_messages_topic_seq, filters to agent rows, and extracts only tool_use entries in SQL.
func (s *Store) ListRecentWorktreeSignalMessages(ctx context.Context, topicID string, limit int) ([]WorktreeSignalMessage, error) {
	if limit <= 0 {
		limit = 16
	}
	rows, err := s.db.QueryContext(ctx, `
		WITH recent AS (
			SELECT seq, sender_type, agent_id, content, tool_events_json, created_at
			FROM messages
			WHERE topic_id = ?
			ORDER BY seq DESC
			LIMIT ?
		)
		SELECT r.agent_id, r.content,
			CASE
				WHEN r.tool_events_json != '' AND r.tool_events_json != '[]'
				 AND instr(r.tool_events_json, '"tool_use"') > 0
				 AND json_valid(r.tool_events_json)
				 AND json_type(r.tool_events_json) = 'array'
				THEN COALESCE((
					SELECT json_group_array(json_object(
						'toolName', COALESCE(j.value->>'toolName', ''),
						'input', COALESCE(j.value->>'input', '')
					))
					FROM json_each(r.tool_events_json) j
					WHERE j.type = 'object'
					  AND j.value->>'type' = 'tool_use'
					  AND COALESCE(j.value->>'input', '') != ''
				), '[]')
				ELSE '[]'
			END,
			r.created_at
		FROM recent r
		WHERE r.sender_type = 'agent' AND r.agent_id != ''
		ORDER BY r.seq ASC`, topicID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []WorktreeSignalMessage{}
	for rows.Next() {
		var m WorktreeSignalMessage
		var toolUsesRaw, createdRaw string
		if err := rows.Scan(&m.AgentID, &m.Content, &toolUsesRaw, &createdRaw); err != nil {
			return nil, err
		}
		m.CreatedAt = parseStoreTime(createdRaw)
		if toolUsesRaw != "" && toolUsesRaw != "[]" {
			unmarshalJSON(toolUsesRaw, &m.ToolUses)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// RoutingHistoryMessage is the slim routing projection of a topic's message history:
// routing decisions only need channel / sender / agent / status, and the raw content is
// loaded solely for non-DM user messages (for `@` mention fallback). Thinking, tool events,
// attachments and all other JSON columns are never read.
type RoutingHistoryMessage struct {
	ID         string
	TopicID    string
	Seq        int64
	Channel    MessageChannel
	SenderType SenderType
	AgentID    string
	Content    string
	Status     MessageStatus
}

// ListRoutingHistory returns a topic's routing-relevant message columns in ascending seq order.
// Legacy DBs without stream_rev are supported because stream_rev is not selected.
func (s *Store) ListRoutingHistory(ctx context.Context, topicID string) ([]RoutingHistoryMessage, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, topic_id, seq, channel, sender_type, agent_id, status,
		       CASE WHEN sender_type = 'user' AND channel != 'dm' THEN content ELSE '' END
		FROM messages
		WHERE topic_id = ?
		ORDER BY seq ASC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []RoutingHistoryMessage{}
	for rows.Next() {
		var m RoutingHistoryMessage
		var channelRaw, senderRaw, statusRaw string
		if err := rows.Scan(&m.ID, &m.TopicID, &m.Seq, &channelRaw, &senderRaw, &m.AgentID, &statusRaw, &m.Content); err != nil {
			return nil, err
		}
		if channelRaw == "" {
			m.Channel = ChannelPublic
		} else {
			m.Channel = MessageChannel(channelRaw)
		}
		m.SenderType = SenderType(senderRaw)
		m.Status = MessageStatus(statusRaw)
		out = append(out, m)
	}
	return out, rows.Err()
}

// LatestPublicMessagesByTopic returns the latest non-empty completed public message per topic.
func (s *Store) LatestPublicMessagesByTopic(ctx context.Context) (map[string]Message, error) {
	rows, err := s.queryMessageRows(ctx, s.db, func(cols string) string {
		// Seek per topic: topics drive an indexed DESC scan on idx_messages_topic_seq
		// to pick the latest eligible rowid, then fetch that row by INTEGER PRIMARY KEY.
		// This avoids both the full-table ROW_NUMBER() window sort and per-topic full scans.
		return `SELECT ` + cols + `
		FROM messages m
		WHERE m.rowid IN (
			SELECT (
				SELECT m2.rowid
				FROM messages m2
				WHERE m2.topic_id = t.id
				  AND (m2.channel = '' OR m2.channel = 'public')
				  AND m2.status != 'streaming'
				  AND TRIM(m2.content) != ''
				ORDER BY m2.seq DESC
				LIMIT 1
			)
			FROM topics t
		)`
	})
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out[m.TopicID] = m
	}
	return out, rows.Err()
}

// HasUserMessageSince reports whether any topic received a user message after since.
func (s *Store) HasUserMessageSince(ctx context.Context, since time.Time) (bool, error) {
	sinceStr := ""
	if !since.IsZero() {
		sinceStr = formatSortableTimestamp(since)
	}
	var count int
	var err error
	if sinceStr == "" {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE m.sender_type = 'user' AND (m.channel = '' OR m.channel = 'public') AND TRIM(m.content) != ''`,
		).Scan(&count)
	} else {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			WHERE m.sender_type = 'user' AND (m.channel = '' OR m.channel = 'public')
			  AND TRIM(m.content) != '' AND `+publicMessageEffectiveTSExpr+` > ?`,
			sinceStr,
		).Scan(&count)
	}
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

// CountCompletedPublicMessagesSince counts non-empty completed public messages (user or agent)
// across all topics whose effective completion time (updated_at fallback created_at) is after since.
func (s *Store) CountCompletedPublicMessagesSince(ctx context.Context, since time.Time) (int, error) {
	var count int
	var err error
	if since.IsZero() {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND `+publicCollaborationSenderFilter+`
			  AND TRIM(m.content) != ''`+nonDMTopicScopeFilter,
			topicScopeFilterArgs()...,
		).Scan(&count)
	} else {
		err = s.db.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND `+publicCollaborationSenderFilter+`
			  AND TRIM(m.content) != ''`+nonDMTopicScopeFilter+`
			  AND `+publicMessageEffectiveTSExpr+` > ?`,
			append(topicScopeFilterArgs(), formatSortableTimestamp(since))...,
		).Scan(&count)
	}
	return count, err
}

func scanCrossTopicMessages(rows *sql.Rows) ([]RecentCrossTopicMessage, error) {
	out := []RecentCrossTopicMessage{}
	for rows.Next() {
		var item RecentCrossTopicMessage
		var senderRaw, createdRaw, updatedRaw, effectiveRaw string
		if err := rows.Scan(
			&item.MessageID, &item.TopicID, &item.TopicTitle, &item.Seq,
			&senderRaw, &item.SenderName, &item.AgentID, &item.Content,
			&createdRaw, &updatedRaw, &effectiveRaw,
		); err != nil {
			return nil, err
		}
		item.SenderType = SenderType(senderRaw)
		item.CreatedAt = parseStoredTime(createdRaw)
		if strings.TrimSpace(updatedRaw) != "" {
			item.UpdatedAt = parseStoredTime(updatedRaw)
		}
		item.EffectiveAt = parseStoredTime(effectiveRaw)
		if item.EffectiveAt.IsZero() {
			item.EffectiveAt = item.CreatedAt
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListRecentPublicMessagesSince returns up to limit non-empty completed public messages
// across all topics in chronological (oldest-first) order.
// When since is non-zero, it consumes the oldest batch strictly after since (ASC LIMIT)
// so watermarks advance incrementally without ever skipping middle messages.
// When since is zero (initial lookback / manual fallback), it takes the latest limit messages
// and reverses them to chronological order.
func (s *Store) ListRecentPublicMessagesSince(ctx context.Context, since time.Time, limit int) ([]RecentCrossTopicMessage, error) {
	if limit <= 0 {
		limit = 40
	}
	// Long-term memory / companion cross-topic reads must never ingest friend or
	// group conversation topics (their contents belong to DM-like scopes).
	var rows *sql.Rows
	var err error
	reverseResult := false
	if since.IsZero() {
		reverseResult = true
		rows, err = s.db.QueryContext(ctx, `
			SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
			       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
			FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND `+publicCollaborationSenderFilter+`
			  AND TRIM(m.content) != ''`+nonDMTopicScopeFilter+`
			ORDER BY effective_ts DESC, m.id DESC
			LIMIT ?`, append(topicScopeFilterArgs(), limit)...)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
			       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
			FROM messages m
			LEFT JOIN topics t ON t.id = m.topic_id
			WHERE (m.channel = '' OR m.channel = 'public')
			  AND m.status != 'streaming'
			  AND `+publicCollaborationSenderFilter+`
			  AND TRIM(m.content) != ''`+nonDMTopicScopeFilter+`
			  AND `+publicMessageEffectiveTSExpr+` > ?
			ORDER BY effective_ts ASC, m.id ASC
			LIMIT ?`, append(topicScopeFilterArgs(), formatSortableTimestamp(since), limit)...)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out, err := scanCrossTopicMessages(rows)
	if err != nil {
		return nil, err
	}
	if reverseResult {
		for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
			out[l], out[r] = out[r], out[l]
		}
	}
	return out, nil
}

// TopicTitlesByIDs returns the live title for each requested topic ID that is an ordinary
// local topic (not a friend or cat-group conversation). Missing/other IDs are absent from the
// result so callers can treat a missing title as "do not show a stored title". One batched
// query per 200 IDs; no full topic hydration.
func (s *Store) TopicTitlesByIDs(ctx context.Context, topicIDs []string) (map[string]string, error) {
	dedup := make([]string, 0, len(topicIDs))
	seen := make(map[string]struct{}, len(topicIDs))
	for _, raw := range topicIDs {
		tid := strings.TrimSpace(raw)
		if tid == "" {
			continue
		}
		if _, ok := seen[tid]; ok {
			continue
		}
		seen[tid] = struct{}{}
		dedup = append(dedup, tid)
	}
	out := make(map[string]string, len(dedup))
	if len(dedup) == 0 {
		return out, nil
	}
	for start := 0; start < len(dedup); start += topicActivityQueryBatchSize {
		end := min(start+topicActivityQueryBatchSize, len(dedup))
		batch := dedup[start:end]
		placeholders := strings.Repeat("?,", len(batch))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, 0, len(batch)+len(externalContextTopicKeyPrefixes))
		for _, tid := range batch {
			args = append(args, tid)
		}
		args = append(args, topicScopeFilterArgs()...)
		// perf:allow chunked IN-clause batch query (max topicActivityQueryBatchSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `
			SELECT t.id, COALESCE(t.title, '')
			FROM topics t
			WHERE t.id IN (`+placeholders+`)`+nonDMTopicScopeFilter, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, title string
			if err := rows.Scan(&id, &title); err != nil {
				_ = rows.Close()
				return nil, err
			}
			out[id] = title
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}

// TopicPublicCompletionActivity summarizes finalized public-message completion activity
// and live streaming state for a single topic.
type TopicPublicCompletionActivity struct {
	TopicID           string
	HasStreaming      bool
	LatestEffectiveAt time.Time
}

const topicActivityQueryBatchSize = 200

// GetTopicPublicCompletionActivity returns streaming status and the latest finalized non-empty
// public-message effective completion time for each requested topic ID.
// Queries filter strictly by m.topic_id so SQLite hits idx_messages_topic_seq(topic_id, seq)
// in O(K) without full-table scans.
func (s *Store) GetTopicPublicCompletionActivity(ctx context.Context, topicIDs []string) (map[string]TopicPublicCompletionActivity, error) {
	dedup := make([]string, 0, len(topicIDs))
	seen := make(map[string]struct{}, len(topicIDs))
	for _, raw := range topicIDs {
		tid := strings.TrimSpace(raw)
		if tid == "" {
			continue
		}
		if _, ok := seen[tid]; ok {
			continue
		}
		seen[tid] = struct{}{}
		dedup = append(dedup, tid)
	}
	out := make(map[string]TopicPublicCompletionActivity, len(dedup))
	if len(dedup) == 0 {
		return out, nil
	}

	for start := 0; start < len(dedup); start += topicActivityQueryBatchSize {
		end := min(start+topicActivityQueryBatchSize, len(dedup))
		batch := dedup[start:end]
		placeholders := strings.Repeat("?,", len(batch))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, 0, len(batch)+len(externalContextTopicKeyPrefixes))
		for _, tid := range batch {
			args = append(args, tid)
		}
		args = append(args, topicScopeFilterArgs()...)
		query := `
			SELECT t.id,
			       MAX(CASE WHEN m.status = 'streaming' THEN 1 ELSE 0 END) AS has_streaming,
			       COALESCE(MAX(CASE
			           WHEN (m.channel = '' OR m.channel = 'public')
			            AND m.status != 'streaming'
			            AND m.sender_type IN ('user', 'agent')
			            AND TRIM(m.content) != ''
			           THEN ` + publicMessageEffectiveTSExpr + `
			       END), '') AS latest_effective_ts
			FROM topics t
			JOIN messages m ON m.topic_id = t.id
			WHERE t.id IN (` + placeholders + `)` + nonDMTopicScopeFilter + `
			GROUP BY t.id`
		// perf:allow chunked IN-clause batch query (max topicActivityQueryBatchSize IDs per query)
		rows, err := s.db.QueryContext(ctx, query, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var tid string
			var hasStreamingInt int
			var latestRaw string
			if err := rows.Scan(&tid, &hasStreamingInt, &latestRaw); err != nil {
				_ = rows.Close()
				return nil, err
			}
			act := TopicPublicCompletionActivity{
				TopicID:      tid,
				HasStreaming: hasStreamingInt != 0,
			}
			if strings.TrimSpace(latestRaw) != "" {
				act.LatestEffectiveAt = parseStoredTime(latestRaw)
			}
			out[tid] = act
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ListLatestPublicMessagesForTopic returns up to limit most recently finalized non-empty
// public messages (user or agent) for a single topic, ordered oldest-first within the slice.
func (s *Store) ListLatestPublicMessagesForTopic(ctx context.Context, topicID string, limit int) ([]RecentCrossTopicMessage, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 2
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.seq, m.sender_type, m.sender_name, m.agent_id, m.content,
		       m.created_at, m.updated_at, `+publicMessageEffectiveTSExpr+` AS effective_ts
		FROM messages m
		LEFT JOIN topics t ON t.id = m.topic_id
		WHERE m.topic_id = ?
		  AND (m.channel = '' OR m.channel = 'public')
		  AND m.status != 'streaming'
		  AND `+publicCollaborationSenderFilter+`
		  AND TRIM(m.content) != ''`+nonDMTopicScopeFilter+`
		ORDER BY effective_ts DESC, m.seq DESC
		LIMIT ?`, append([]any{topicID}, append(topicScopeFilterArgs(), limit)...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out, err := scanCrossTopicMessages(rows)
	if err != nil {
		return nil, err
	}
	for l, r := 0, len(out)-1; l < r; l, r = l+1, r-1 {
		out[l], out[r] = out[r], out[l]
	}
	return out, nil
}
