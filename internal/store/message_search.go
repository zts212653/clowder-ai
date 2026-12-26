package store

import (
	"context"
	"strings"
	"time"
)

const (
	defaultTopicSearchLimit = 30
	maxTopicSearchLimit     = 100
	defaultContextWindow    = 12
	maxContextWindow        = 30
	defaultContextPageSize  = 20
	maxContextPageSize      = 50
)

// TopicMessageSearchOptions filters public, finalized messages within a single topic.
type TopicMessageSearchOptions struct {
	TopicID    string
	SenderType string // optional: "user" | "agent"
	AgentID    string // optional: specific agent id
	Query      string // optional: empty lists all matching messages in seq DESC order
	BeforeSeq  int64  // optional: strictly smaller than this seq
	Limit      int
}

// TopicMessageAttachmentSummary is a lightweight attachment projection for finder results.
type TopicMessageAttachmentSummary struct {
	ID       string `json:"id,omitempty"`
	Name     string `json:"name"`
	Kind     string `json:"kind"` // "image" | "file"
	MimeType string `json:"mimeType,omitempty"`
}

// TopicSpeaker describes a local agent who has spoken publicly in a topic.
type TopicSpeaker struct {
	AgentID    string `json:"agentId"`
	SenderName string `json:"senderName,omitempty"`
	LastSeq    int64  `json:"lastSeq"`
}

// TopicMessageSearchHit is a lightweight message match inside one topic.
type TopicMessageSearchHit struct {
	MessageID   string                          `json:"messageId"`
	Seq         int64                           `json:"seq"`
	SenderType  SenderType                      `json:"senderType"`
	AgentID     string                          `json:"agentId,omitempty"`
	SenderName  string                          `json:"senderName,omitempty"`
	CreatedAt   time.Time                       `json:"createdAt"`
	Snippet     string                          `json:"snippet"`
	Attachments []TopicMessageAttachmentSummary `json:"attachments,omitempty"`
}

// TopicMessageSearchResult holds one page of topic-scoped message search results.
type TopicMessageSearchResult struct {
	Hits     []TopicMessageSearchHit `json:"hits"`
	HasMore  bool                    `json:"hasMore"`
	Speakers []TopicSpeaker          `json:"speakers,omitempty"`
}

// TopicMessageContextOptions fetches bounded public context around or adjacent to a seq.
type TopicMessageContextOptions struct {
	TopicID   string
	AroundSeq int64
	BeforeSeq int64
	AfterSeq  int64
	Window    int
}

// TopicMessageContextItem is a public message projection for the in-panel context viewer.
// It preserves full message text while omitting thinking traces and tool events.
type TopicMessageContextItem struct {
	MessageID   string                          `json:"messageId"`
	Seq         int64                           `json:"seq"`
	SenderType  SenderType                      `json:"senderType"`
	AgentID     string                          `json:"agentId,omitempty"`
	SenderName  string                          `json:"senderName,omitempty"`
	CreatedAt   time.Time                       `json:"createdAt"`
	Content     string                          `json:"content"`
	Attachments []TopicMessageAttachmentSummary `json:"attachments,omitempty"`
}

// TopicMessageContextResult holds chronological context messages with paging flags.
type TopicMessageContextResult struct {
	Messages  []TopicMessageContextItem `json:"messages"`
	TargetSeq int64                     `json:"targetSeq,omitempty"`
	HasOlder  bool                      `json:"hasOlder"`
	HasNewer  bool                      `json:"hasNewer"`
}

// SearchTopicMessages lists finalized public messages in a single topic, ordered by seq DESC.
// Empty Query is supported directly without FTS. DM and streaming rows are always excluded.
func (s *Store) SearchTopicMessages(ctx context.Context, opts TopicMessageSearchOptions) (TopicMessageSearchResult, error) {
	topicID := strings.TrimSpace(opts.TopicID)
	res := TopicMessageSearchResult{
		Hits: []TopicMessageSearchHit{},
	}
	if topicID == "" {
		return res, nil
	}

	limit := opts.Limit
	if limit <= 0 {
		limit = defaultTopicSearchLimit
	}
	if limit > maxTopicSearchLimit {
		limit = maxTopicSearchLimit
	}

	hasAttCol := s.hasAttachmentsColumn(ctx)
	attSelect := `'[]'`
	if hasAttCol {
		attSelect = `m.attachments_json`
	}

	q := strings.TrimSpace(opts.Query)
	terms := splitSearchTerms(q)

	where := []string{
		`m.topic_id = ?`,
		`m.channel != 'dm'`,
		`m.status != 'streaming'`,
		nonEmptyMessagePredicate(hasAttCol, "m."),
	}
	args := []any{topicID}

	if st := strings.TrimSpace(opts.SenderType); st != "" {
		where = append(where, `m.sender_type = ?`)
		args = append(args, st)
		if st == string(SenderUser) && strings.TrimSpace(opts.AgentID) == "" {
			where = append(where, `m.agent_id = ''`)
		}
	}
	if aid := strings.TrimSpace(opts.AgentID); aid != "" {
		where = append(where, `m.agent_id = ?`)
		args = append(args, aid)
	}
	if opts.BeforeSeq > 0 {
		where = append(where, `m.seq < ?`)
		args = append(args, opts.BeforeSeq)
	}

	if len(terms) > 0 {
		unionSQL, unionArgs, _ := s.buildMessageRowIDUnionSQL(ctx, terms, hasAttCol)
		where = append(where, `m.rowid IN (`+unionSQL+`)`)
		args = append(args, unionArgs...)
	}

	sqlQuery := `SELECT m.id, m.seq, m.sender_type, m.agent_id, m.sender_name, m.content, ` + attSelect + `, m.created_at
		FROM messages m
		WHERE ` + strings.Join(where, " AND ") + `
		ORDER BY m.seq DESC
		LIMIT ?`
	args = append(args, limit+1)

	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return res, err
	}
	defer rows.Close()

	for rows.Next() {
		var h TopicMessageSearchHit
		var st, content, attRaw, created string
		if err := rows.Scan(
			&h.MessageID, &h.Seq, &st, &h.AgentID, &h.SenderName, &content, &attRaw, &created,
		); err != nil {
			return res, err
		}
		h.SenderType = SenderType(st)
		h.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
		h.Attachments = summarizeAttachmentsJSON(attRaw)
		h.Snippet = BuildSearchSnippet(formatTopicFinderSnippetSource(content, h.Attachments), terms, 140)
		res.Hits = append(res.Hits, h)
	}
	if err := rows.Err(); err != nil {
		return res, err
	}

	if len(res.Hits) > limit {
		res.HasMore = true
		res.Hits = res.Hits[:limit]
	}

	if opts.BeforeSeq <= 0 {
		speakers, err := s.ListTopicPublicSpeakers(ctx, topicID)
		if err != nil {
			return res, err
		}
		res.Speakers = speakers
	}
	return res, nil
}

func nonEmptyMessagePredicate(hasAttCol bool, prefix string) string {
	if hasAttCol {
		return `(TRIM(` + prefix + `content) != '' OR (` + prefix + `attachments_json != '' AND ` + prefix + `attachments_json != '[]'))`
	}
	return `TRIM(` + prefix + `content) != ''`
}

// ListTopicPublicSpeakers returns distinct local agent speakers who posted finalized public messages.
// Uses a single aggregate query scoped strictly to the topic.
func (s *Store) ListTopicPublicSpeakers(ctx context.Context, topicID string) ([]TopicSpeaker, error) {
	hasAttCol := s.hasAttachmentsColumn(ctx)
	rows, err := s.db.QueryContext(ctx, `
		SELECT agent_id, sender_name, MAX(seq) AS last_seq
		FROM messages
		WHERE topic_id = ?
		  AND channel != 'dm'
		  AND status != 'streaming'
		  AND sender_type = 'agent'
		  AND agent_id != ''
		  AND `+nonEmptyMessagePredicate(hasAttCol, "")+`
		GROUP BY agent_id
		ORDER BY last_seq DESC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	speakers := []TopicSpeaker{}
	for rows.Next() {
		var sp TopicSpeaker
		if err := rows.Scan(&sp.AgentID, &sp.SenderName, &sp.LastSeq); err != nil {
			return nil, err
		}
		speakers = append(speakers, sp)
	}
	return speakers, rows.Err()
}

// GetTopicMessageContext returns a bounded chronological slice of finalized public messages.
// Sender and keyword filters are intentionally cleared, while topic_id, non-DM, and non-streaming boundaries remain strict.
func (s *Store) GetTopicMessageContext(ctx context.Context, opts TopicMessageContextOptions) (TopicMessageContextResult, error) {
	topicID := strings.TrimSpace(opts.TopicID)
	res := TopicMessageContextResult{
		Messages:  []TopicMessageContextItem{},
		TargetSeq: opts.AroundSeq,
	}
	if topicID == "" {
		return res, nil
	}

	hasAttCol := s.hasAttachmentsColumn(ctx)
	attSelect := `'[]'`
	if hasAttCol {
		attSelect = `attachments_json`
	}

	switch {
	case opts.AroundSeq > 0:
		window := clampInt(opts.Window, defaultContextWindow, maxContextWindow)
		older, hasOlder, err := s.queryTopicContextSide(ctx, topicID, attSelect, "<=", opts.AroundSeq, "DESC", window+1)
		if err != nil {
			return res, err
		}
		reverseContextItems(older)
		newer, hasNewer, err := s.queryTopicContextSide(ctx, topicID, attSelect, ">", opts.AroundSeq, "ASC", window)
		if err != nil {
			return res, err
		}
		res.Messages = append(older, newer...)
		res.HasOlder = hasOlder
		res.HasNewer = hasNewer
		return res, nil

	case opts.BeforeSeq > 0:
		limit := clampInt(opts.Window, defaultContextPageSize, maxContextPageSize)
		items, hasOlder, err := s.queryTopicContextSide(ctx, topicID, attSelect, "<", opts.BeforeSeq, "DESC", limit)
		if err != nil {
			return res, err
		}
		reverseContextItems(items)
		res.Messages = items
		res.HasOlder = hasOlder
		return res, nil

	case opts.AfterSeq > 0:
		limit := clampInt(opts.Window, defaultContextPageSize, maxContextPageSize)
		items, hasNewer, err := s.queryTopicContextSide(ctx, topicID, attSelect, ">", opts.AfterSeq, "ASC", limit)
		if err != nil {
			return res, err
		}
		res.Messages = items
		res.HasNewer = hasNewer
		return res, nil

	default:
		return res, nil
	}
}

func (s *Store) queryTopicContextSide(
	ctx context.Context,
	topicID, attSelect, op string,
	seq int64,
	order string,
	limit int,
) ([]TopicMessageContextItem, bool, error) {
	query := `SELECT id, seq, sender_type, agent_id, sender_name, content, ` + attSelect + `, created_at
		FROM messages
		WHERE topic_id = ?
		  AND channel != 'dm'
		  AND status != 'streaming'
		  AND seq ` + op + ` ?
		ORDER BY seq ` + order + `
		LIMIT ?`
	rows, err := s.db.QueryContext(ctx, query, topicID, seq, limit+1)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()

	items := []TopicMessageContextItem{}
	for rows.Next() {
		var item TopicMessageContextItem
		var st, attRaw, created string
		if err := rows.Scan(
			&item.MessageID, &item.Seq, &st, &item.AgentID, &item.SenderName, &item.Content, &attRaw, &created,
		); err != nil {
			return nil, false, err
		}
		item.SenderType = SenderType(st)
		item.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
		item.Attachments = summarizeAttachmentsJSON(attRaw)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}

	hasMore := false
	if len(items) > limit {
		hasMore = true
		items = items[:limit]
	}
	return items, hasMore, nil
}

func summarizeAttachmentsJSON(attRaw string) []TopicMessageAttachmentSummary {
	if attRaw == "" || attRaw == "[]" {
		return nil
	}
	var atts []Attachment
	unmarshalJSON(attRaw, &atts)
	if len(atts) == 0 {
		return nil
	}
	out := make([]TopicMessageAttachmentSummary, 0, len(atts))
	for _, a := range atts {
		name := strings.TrimSpace(a.Name)
		if name == "" {
			if strings.HasPrefix(strings.ToLower(a.MimeType), "image/") {
				name = "image"
			} else {
				name = "file"
			}
		}
		kind := "file"
		if strings.HasPrefix(strings.ToLower(a.MimeType), "image/") {
			kind = "image"
		}
		out = append(out, TopicMessageAttachmentSummary{
			ID:       a.ID,
			Name:     name,
			Kind:     kind,
			MimeType: a.MimeType,
		})
	}
	return out
}

func formatTopicFinderSnippetSource(content string, atts []TopicMessageAttachmentSummary) string {
	if len(atts) == 0 {
		return content
	}
	names := make([]string, 0, len(atts))
	allImages := true
	for _, a := range atts {
		if a.Kind != "image" {
			allImages = false
		}
		if a.Name != "" {
			names = append(names, a.Name)
		}
	}
	if len(names) == 0 {
		return content
	}
	label := "附件"
	if allImages {
		label = "图片"
	}
	summary := "[" + label + ": " + strings.Join(names, ", ") + "]"
	if strings.TrimSpace(content) == "" {
		return summary
	}
	return content + " " + summary
}

func reverseContextItems(items []TopicMessageContextItem) {
	for l, r := 0, len(items)-1; l < r; l, r = l+1, r-1 {
		items[l], items[r] = items[r], items[l]
	}
}

func clampInt(val, def, maxVal int) int {
	if val <= 0 {
		return def
	}
	if val > maxVal {
		return maxVal
	}
	return val
}
