package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

// SearchOptions filters Clowder-internal topic & message search.
type SearchOptions struct {
	SenderType      string
	AgentID         string
	IncludeSpeakers bool

	Query                   string
	ProjectID               string
	ProjectPath             string
	TopicID                 string
	TopicKind               string   // optional: ""|"all"|"topic"|"friend"|"friend_thread"|"group"|"device"
	DirectGroupExternalKeys []string // optional: clowder:group:<id> keys that are 1v1 direct rooms (not multi-person groups)
	Channel                 string   // optional: "public" | "dm"
	Archived                string   // optional: "" (all) | "only" | "exclude"
	ViewerAgentID           string   // non-empty restricts DM rows to sender/recipient == ViewerAgentID
	Since                   time.Time
	Limit                   int
	Offset                  int  // optional zero-based message pagination offset
	PerTopic                int  // 0 = flat (legacy default), 1..5 = cap hits per topic (ignored when TopicID != "")
	IncludeWorks            bool // true = include up to 5 matched works in SearchResult.Works
}

// TopicSearchHit represents a topic matched by its title.
type TopicSearchHit struct {
	TopicID         string    `json:"topicId"`
	Title           string    `json:"title"`
	ExternalKey     string    `json:"externalKey,omitempty"`
	MatchedOldTitle string    `json:"matchedOldTitle,omitempty"`
	Status          string    `json:"status"`
	Archived        bool      `json:"archived,omitempty"`
	Projects        []Project `json:"projects,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// MessageSearchHit represents a single matched message in Clowder's SQLite store.
type MessageSearchHit struct {
	TopicID          string         `json:"topicId"`
	TopicTitle       string         `json:"topicTitle"`
	ExternalKey      string         `json:"externalKey,omitempty"`
	Archived         bool           `json:"archived,omitempty"`
	Projects         []Project      `json:"projects,omitempty"`
	MessageID        string         `json:"messageId"`
	Seq              int64          `json:"seq"`
	Channel          MessageChannel `json:"channel"`
	SenderType       SenderType     `json:"senderType"`
	SenderName       string         `json:"senderName,omitempty"`
	AgentID          string         `json:"agentId,omitempty"`
	RecipientAgentID string         `json:"recipientAgentId,omitempty"`
	PeerTopicID      string         `json:"peerTopicId,omitempty"`
	Snippet          string         `json:"snippet"`
	TopicHitCount    int            `json:"topicHitCount,omitempty"`
	CreatedAt        time.Time      `json:"createdAt"`
}

// SearchResult holds matching topics (by title) and messages (by content).
type SearchResult struct {
	Speakers        []TopicSpeaker     `json:"speakers,omitempty"`
	Query           string             `json:"query"`
	Topics          []TopicSearchHit   `json:"topics"`
	Messages        []MessageSearchHit `json:"messages"`
	Works           []WorkSearchHit    `json:"works,omitempty"`
	HasMoreMessages bool               `json:"hasMoreMessages,omitempty"`
}

// OpenReadOnly opens an existing SQLite database in read-only mode without running migrations.
// Useful for short-lived CLI subcommands (e.g. `clowder session`) so they never contend for write locks.
func OpenReadOnly(dbPath string) (*Store, error) {
	if _, err := os.Stat(dbPath); err != nil {
		return nil, err
	}
	db, err := sqliteutil.OpenReadOnly("file:"+dbPath, 3000)
	if err != nil {
		return nil, fmt.Errorf("open sqlite read-only: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	s := &Store{db: db, path: dbPath}
	s.rev.Store(initialTopicRev())
	s.initSchemaCapabilities()
	return s, nil
}

func (s *Store) hasTableColumn(ctx context.Context, table, col string) bool {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err == nil && name == col {
			return true
		}
	}
	return false
}

func (s *Store) hasMessageColumn(ctx context.Context, col string) bool {
	return s.hasTableColumn(ctx, "messages", col)
}

func (s *Store) inspectFTSTriggers(ctx context.Context) (allCurrent, aiSkipsStreaming bool, err error) {
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT name, COALESCE(sql, '') FROM sqlite_master WHERE type='trigger' AND name IN ('messages_fts_ai', 'messages_fts_ad', 'messages_fts_au')`,
	)
	if err != nil {
		return false, false, err
	}
	defer rows.Close()

	defs := make(map[string]string, 3)
	for rows.Next() {
		var name, def string
		if err := rows.Scan(&name, &def); err != nil {
			return false, false, err
		}
		defs[name] = def
	}
	if err := rows.Err(); err != nil {
		return false, false, err
	}

	ai := defs["messages_fts_ai"]
	ad := defs["messages_fts_ad"]
	au := defs["messages_fts_au"]
	aiSkipsStreaming = strings.Contains(ai, "new.status != 'streaming'")
	adOK := strings.Contains(ad, "old.status != 'streaming'")
	auOK := strings.Contains(au, "UPDATE OF content, status") &&
		strings.Contains(au, "old.status != 'streaming'") &&
		strings.Contains(au, "new.status != 'streaming'")
	return aiSkipsStreaming && adOK && auOK, aiSkipsStreaming, nil
}

func (s *Store) migrateSearchFTS(ctx context.Context) error {
	var existed int
	if err := s.db.QueryRowContext(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages_fts')`,
	).Scan(&existed); err != nil {
		return fmt.Errorf("check messages_fts: %w", err)
	}

	allCurrent, aiSkipsStreaming, err := s.inspectFTSTriggers(ctx)
	if err != nil {
		return fmt.Errorf("inspect messages_fts triggers: %w", err)
	}
	if existed == 1 && allCurrent {
		return nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin migrate messages_fts: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	const ftsPrepDDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
	content,
	content='messages',
	content_rowid='rowid',
	tokenize='trigram'
);
DROP TRIGGER IF EXISTS messages_fts_ai;
DROP TRIGGER IF EXISTS messages_fts_ad;
DROP TRIGGER IF EXISTS messages_fts_au;
`
	if _, err := tx.ExecContext(ctx, ftsPrepDDL); err != nil {
		return fmt.Errorf("prepare messages_fts: %w", err)
	}

	if existed == 0 {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO messages_fts(rowid, content)
			SELECT rowid, content FROM messages WHERE status != 'streaming'`); err != nil {
			return fmt.Errorf("populate messages_fts: %w", err)
		}
	} else if !aiSkipsStreaming {
		// Remove legacy streaming rows previously indexed by unconditional FTS triggers.
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO messages_fts(messages_fts, rowid, content)
			SELECT 'delete', rowid, content FROM messages WHERE status = 'streaming'`); err != nil {
			return fmt.Errorf("prune legacy streaming messages_fts: %w", err)
		}
	}

	const ftsTriggersDDL = `
CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages
WHEN new.status != 'streaming'
BEGIN
	INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages
WHEN old.status != 'streaming'
BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER messages_fts_au AFTER UPDATE OF content, status ON messages
WHEN old.status != 'streaming' OR new.status != 'streaming'
BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, content)
	SELECT 'delete', old.rowid, old.content
	WHERE old.status != 'streaming'
	  AND (new.status = 'streaming' OR old.content IS NOT new.content);

	INSERT INTO messages_fts(rowid, content)
	SELECT new.rowid, new.content
	WHERE new.status != 'streaming'
	  AND (old.status = 'streaming' OR old.content IS NOT new.content);
END;
`
	if _, err := tx.ExecContext(ctx, ftsTriggersDDL); err != nil {
		return fmt.Errorf("create messages_fts triggers: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit migrate messages_fts: %w", err)
	}
	return nil
}

func (s *Store) hasMessagesFTS(ctx context.Context) bool {
	var ok int
	if err := s.db.QueryRowContext(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages_fts')`,
	).Scan(&ok); err != nil {
		return false
	}
	return ok == 1
}

// ListAllCLISessionIDs returns cli_session_id -> topic_id for every recorded agent session.
// Used by cross-CLI session search to deduplicate native CLI transcripts already stored in Clowder.
func (s *Store) ListAllCLISessionIDs(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT cli_session_id, topic_id FROM agent_sessions WHERE cli_session_id != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]string)
	for rows.Next() {
		var sid, tid string
		if err := rows.Scan(&sid, &tid); err != nil {
			return nil, err
		}
		out[sid] = tid
	}
	return out, rows.Err()
}

// Search queries Clowder topics (title) and messages (content) using FTS5 trigram when eligible,
// falling back seamlessly to escaped case-insensitive LIKE for 1-2 rune terms or read-only legacy DBs.
func (s *Store) Search(ctx context.Context, opts SearchOptions) (SearchResult, error) {
	q := strings.TrimSpace(opts.Query)
	res := SearchResult{
		Query:    q,
		Topics:   []TopicSearchHit{},
		Messages: []MessageSearchHit{},
	}
	if q == "" && opts.TopicID == "" {
		return res, nil
	}

	limit := opts.Limit
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}
	if opts.Offset < 0 {
		opts.Offset = 0
	}

	terms := splitSearchTerms(q)

	// 1. Topic title hits (only when not restricting to a single topic).
	if opts.TopicID == "" {
		topicLimit := limit
		if topicLimit > 10 {
			topicLimit = 10
		}
		topics, err := s.searchTopics(ctx, terms, opts, topicLimit)
		if err != nil {
			return res, err
		}
		res.Topics = topics
	}

	// 2. Message content hits.
	msgs, hasMore, err := s.searchMessages(ctx, terms, opts, limit)
	if err != nil {
		return res, err
	}
	if opts.IncludeSpeakers && opts.TopicID != "" && opts.Offset == 0 {
		res.Speakers, err = s.listTopicPublicSpeakers(ctx, opts.TopicID)
		if err != nil {
			return res, err
		}
	}
	res.Messages = msgs
	res.HasMoreMessages = hasMore
	// 3. Optional works library hits (explicit opt-in to keep default query budget unchanged).
	if opts.IncludeWorks && opts.TopicID == "" {
		works, err := s.searchWorks(ctx, terms, opts, 5)
		if err != nil {
			return res, err
		}
		res.Works = works
	}
	return res, nil
}

func (s *Store) findLegacyProjectIDsByPathKey(ctx context.Context, pathKey string) []string {
	if pathKey == "" {
		return nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id, path FROM projects WHERE path_key = ''`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id, path string
		if err := rows.Scan(&id, &path); err != nil {
			return ids
		}
		if s.projectPathKey(path) == pathKey {
			ids = append(ids, id)
		}
	}
	return ids
}

func (s *Store) appendProjectPathPredicate(ctx context.Context, where []string, args []any, topicIDExpr, rawProjectPath string) ([]string, []any) {
	trimmed := strings.TrimSpace(rawProjectPath)
	if trimmed == "" {
		return where, args
	}
	cleanPath := filepath.Clean(trimmed)
	pathKey := s.projectPathKey(cleanPath)
	if s.hasProjectPathKeyCol.Load() && pathKey != "" {
		if legacyIDs := s.findLegacyProjectIDsByPathKey(ctx, pathKey); len(legacyIDs) > 0 {
			placeholders := strings.Repeat("?,", len(legacyIDs))
			placeholders = placeholders[:len(placeholders)-1]
			where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp JOIN projects p ON p.id = tp.project_id WHERE tp.topic_id = `+topicIDExpr+` AND (p.path_key = ? OR (p.path_key = '' AND p.path = ?) OR p.id IN (`+placeholders+`)))`)
			args = append(args, pathKey, cleanPath)
			for _, id := range legacyIDs {
				args = append(args, id)
			}
			return where, args
		}
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp JOIN projects p ON p.id = tp.project_id WHERE tp.topic_id = `+topicIDExpr+` AND (p.path_key = ? OR (p.path_key = '' AND p.path = ?)))`)
		args = append(args, pathKey, cleanPath)
		return where, args
	}
	where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp JOIN projects p ON p.id = tp.project_id WHERE tp.topic_id = `+topicIDExpr+` AND p.path = ?)`)
	args = append(args, cleanPath)
	return where, args
}

func (s *Store) searchTopics(ctx context.Context, terms []string, opts SearchOptions, limit int) ([]TopicSearchHit, error) {
	hasArchived := s.hasTopicArchivedCol.Load()
	if !hasArchived && opts.Archived == "only" {
		return []TopicSearchHit{}, nil
	}
	hasHistory := s.hasTitleHistoryCol.Load()
	rawExpr := `t.title || char(10) || t.group_name`
	historySelect := `''`
	if hasHistory {
		rawExpr = `t.title || char(10) || t.group_name || char(10) || t.title_history`
		historySelect = `t.title_history`
	}

	var where []string
	var args []any

	for _, term := range terms {
		where = append(where, sqliteutil.LowerFunc(term)+`(`+rawExpr+`) LIKE ? ESCAPE '\'`)
		args = append(args, "%"+escapeLike(strings.ToLower(term))+"%")
	}
	if opts.ProjectID != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp WHERE tp.topic_id = t.id AND tp.project_id = ?)`)
		args = append(args, opts.ProjectID)
	}
	if opts.ProjectPath != "" {
		where, args = s.appendProjectPathPredicate(ctx, where, args, "t.id", opts.ProjectPath)
	}
	if !opts.Since.IsZero() {
		where = append(where, `t.updated_at >= ?`)
		args = append(args, formatSortableTimestamp(opts.Since))
	}
	if hasArchived {
		switch opts.Archived {
		case "only":
			where = append(where, `t.archived_at != ''`)
		case "exclude":
			where = append(where, `t.archived_at = ''`)
		}
	}
	where, args = appendTopicKindPredicate(where, args, opts.TopicKind, opts.DirectGroupExternalKeys, false)

	archivedSelect := `''`
	if hasArchived {
		archivedSelect = `t.archived_at`
	}
	sqlQuery := `SELECT t.id, t.title, t.external_key, t.group_name, ` + historySelect + `, t.status, ` + archivedSelect + `, t.updated_at FROM topics t WHERE ` +
		strings.Join(where, " AND ") + ` ORDER BY t.updated_at DESC`

	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	hits := []TopicSearchHit{}
	for rows.Next() {
		var h TopicSearchHit
		var groupName, historyRaw, archivedRaw, updated string
		if err := rows.Scan(&h.TopicID, &h.Title, &h.ExternalKey, &groupName, &historyRaw, &h.Status, &archivedRaw, &updated); err != nil {
			return nil, err
		}
		if hasHistory && !termsMatchText(h.Title+"\n"+groupName, terms) {
			if h.MatchedOldTitle = matchOldTitle(historyRaw, terms); h.MatchedOldTitle == "" {
				continue
			}
		}
		h.Archived = strings.TrimSpace(archivedRaw) != ""
		h.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updated)
		hits = append(hits, h)
		if len(hits) >= limit {
			break
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(hits) > 0 {
		ids := make([]string, len(hits))
		for i := range hits {
			ids[i] = hits[i].TopicID
		}
		if projsByTopic, err := s.listProjectsForTopicIDs(ctx, ids); err == nil {
			for i := range hits {
				if projs := projsByTopic[hits[i].TopicID]; len(projs) > 0 {
					hits[i].Projects = projs
				} else {
					hits[i].Projects = []Project{}
				}
			}
		}
	}
	return hits, nil
}

func (s *Store) searchMessages(ctx context.Context, terms []string, opts SearchOptions, limit int) ([]MessageSearchHit, bool, error) {
	hasAttCol := s.hasAttachmentsCol.Load()
	hasArchived := s.hasTopicArchivedCol.Load()
	if !hasArchived && opts.Archived == "only" {
		return []MessageSearchHit{}, false, nil
	}
	if opts.PerTopic > 0 && opts.TopicID == "" {
		return s.searchMessagesGrouped(ctx, terms, opts, limit, hasAttCol, hasArchived)
	}
	attSelect, archivedSelect := searchHitColumnExprs(hasAttCol, hasArchived)
	fetchLimit, checkMore := limit, opts.TopicID != "" || opts.Offset > 0
	if checkMore {
		fetchLimit = limit + 1
	}
	var sqlQuery string
	var args []any
	if opts.TopicID == "" {
		if unionSQL, unionArgs, ok := s.buildMessageRowIDUnionSQL(ctx, terms, hasAttCol); ok {
			filters, fargs := s.messageFilterPredicates(ctx, opts, hasAttCol, hasArchived)
			sqlQuery = `WITH ids AS (` + unionSQL + `)
				SELECT ` + messageHitSelect(attSelect, archivedSelect) + `, 0
				FROM ids
				CROSS JOIN messages m ON m.rowid = ids.rid
				JOIN topics t ON t.id = m.topic_id
				WHERE ` + strings.Join(filters, " AND ") +
				` ORDER BY m.created_at DESC, m.seq DESC LIMIT ? OFFSET ?`
			args = append(unionArgs, fargs...)
		}
	}
	if sqlQuery == "" {
		order := "m.created_at DESC, m.seq DESC"
		if opts.TopicID != "" {
			order = "m.seq DESC"
		}
		where, wargs := s.buildMessageSearchPredicates(ctx, terms, opts, hasAttCol, hasArchived)
		sqlQuery = `SELECT ` + messageHitSelect(attSelect, archivedSelect) + `, 0
			FROM messages m
			JOIN topics t ON t.id = m.topic_id
			WHERE ` + strings.Join(where, " AND ") +
			` ORDER BY ` + order + ` LIMIT ? OFFSET ?`
		args = wargs
	}
	args = append(args, fetchLimit, opts.Offset)
	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()

	hits, err := scanMessageSearchHits(rows, terms)
	if err != nil {
		return nil, false, err
	}
	if err := rows.Close(); err != nil {
		return nil, false, err
	}
	hasMore := false
	if len(hits) > limit {
		hits, hasMore = hits[:limit], true
	}
	s.hydrateSearchHitProjects(ctx, hits)
	return hits, hasMore, nil
}

func (s *Store) buildMessageSearchPredicates(ctx context.Context, terms []string, opts SearchOptions, hasAttCol, hasArchived bool) ([]string, []any) {
	if len(terms) == 0 {
		return s.messageFilterPredicates(ctx, opts, hasAttCol, hasArchived)
	}
	where, args := s.buildMessageTermPredicates(ctx, terms, hasAttCol)
	filters, fargs := s.messageFilterPredicates(ctx, opts, hasAttCol, hasArchived)
	return append(where, filters...), append(args, fargs...)
}

func (s *Store) buildMessageTermPredicates(ctx context.Context, terms []string, hasAttCol bool) ([]string, []any) {
	ftsTerms, likeTerms := classifySearchTerms(terms)
	useFTS := len(ftsTerms) > 0 && s.hasMessagesFTS(ctx)

	var contentConds []string
	var contentArgs []any
	if useFTS {
		contentConds = append(contentConds, `m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)`)
		contentArgs = append(contentArgs, buildFTSTrigramQuery(ftsTerms))
		for _, lt := range likeTerms {
			contentConds = append(contentConds, sqliteutil.LowerFunc(lt)+`(m.content) LIKE ? ESCAPE '\'`)
			contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(lt))+"%")
		}
	} else {
		for _, t := range terms {
			contentConds = append(contentConds, sqliteutil.LowerFunc(t)+`(m.content) LIKE ? ESCAPE '\'`)
			contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(t))+"%")
		}
	}

	if hasAttCol {
		attConds := []string{`m.attachments_json != '' AND m.attachments_json != '[]'`}
		var attArgs []any
		for _, t := range terms {
			attConds = append(attConds, sqliteutil.LowerFunc(t)+`(m.attachments_json) LIKE ? ESCAPE '\'`)
			attArgs = append(attArgs, "%"+escapeLike(strings.ToLower(t))+"%")
		}
		args := append(contentArgs, attArgs...)
		return []string{"((" + strings.Join(contentConds, " AND ") + ") OR (" + strings.Join(attConds, " AND ") + "))"}, args
	}
	return contentConds, contentArgs
}

func (s *Store) appendMessageSearchFilters(ctx context.Context, where []string, args []any, opts SearchOptions, hasArchived bool) ([]string, []any) {
	// Keep 1-2 rune LIKE search consistent with FTS5: exclude still-streaming partial drafts until finalized.
	where = append(where, `m.status != 'streaming'`)
	if opts.TopicID != "" {
		where = append(where, `m.topic_id = ?`)
		args = append(args, opts.TopicID)
	}
	if opts.ProjectID != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp WHERE tp.topic_id = m.topic_id AND tp.project_id = ?)`)
		args = append(args, opts.ProjectID)
	}
	if opts.ProjectPath != "" {
		where, args = s.appendProjectPathPredicate(ctx, where, args, "m.topic_id", opts.ProjectPath)
	}
	// Spawn prompts retain user turn semantics. Older rows only carry the generated byline.
	const dispatch = `(m.seq = 1 AND m.channel != 'dm' AND (
		m.sender_name GLOB '?*（派生任务）' OR m.sender_name GLOB '?*（伙伴转派）' OR m.sender_name GLOB '?*（转派任务）'
		OR m.sender_name GLOB '?* (Spawned)' OR m.sender_name GLOB '?* (Companion handoff)' OR m.sender_name GLOB '?* (Delegated)'))`
	switch opts.SenderType {
	case "user":
		where = append(where, `m.sender_type = 'user' AND NOT `+dispatch)
	case "agent":
		where = append(where, `(m.sender_type = 'agent' OR (m.sender_type = 'user'
			AND m.agent_id NOT IN ('', 'system:agent-spawn') AND `+dispatch+`))`)
	case "":
	default:
		where = append(where, `m.sender_type = ?`)
		args = append(args, opts.SenderType)
	}
	if opts.AgentID != "" || opts.SenderType == "user" {
		where = append(where, `m.agent_id = ?`)
		args = append(args, opts.AgentID)
	}
	if opts.Channel == "public" {
		where = append(where, `m.channel != 'dm'`)
	} else if opts.Channel != "" {
		where = append(where, `m.channel = ?`)
		args = append(args, opts.Channel)
	}
	if opts.ViewerAgentID != "" {
		where = append(where, `(m.channel != 'dm' OR m.agent_id = ? OR m.recipient_agent_id = ?)`)
		args = append(args, opts.ViewerAgentID, opts.ViewerAgentID)
	}
	if !opts.Since.IsZero() {
		where = append(where, `m.created_at >= ?`)
		args = append(args, formatSortableTimestamp(opts.Since))
	}
	if hasArchived {
		switch opts.Archived {
		case "only":
			where = append(where, `t.archived_at != ''`)
		case "exclude":
			where = append(where, `t.archived_at = ''`)
		}
	}
	where, args = appendTopicKindPredicate(where, args, opts.TopicKind, opts.DirectGroupExternalKeys, true)
	return where, args
}

func scanMessageSearchHits(rows *sql.Rows, terms []string) ([]MessageSearchHit, error) {
	hits := []MessageSearchHit{}
	for rows.Next() {
		var h MessageSearchHit
		var archivedRaw, ch, st, content, attRaw, created string
		if err := rows.Scan(
			&h.TopicID, &h.TopicTitle, &h.ExternalKey, &archivedRaw, &h.MessageID, &h.Seq, &ch, &st, &h.SenderName,
			&h.AgentID, &h.RecipientAgentID, &h.PeerTopicID, &content, &attRaw, &created, &h.TopicHitCount,
		); err != nil {
			return nil, err
		}
		h.Archived = strings.TrimSpace(archivedRaw) != ""
		if ch == "" {
			ch = string(ChannelPublic)
		}
		h.Channel = MessageChannel(ch)
		h.SenderType = SenderType(st)
		h.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
		h.Snippet = BuildSearchSnippet(formatSearchSnippetSource(content, attRaw), terms, 140)
		hits = append(hits, h)
	}
	return hits, rows.Err()
}

func formatSearchSnippetSource(content, attRaw string) string {
	if attRaw == "" || attRaw == "[]" {
		return content
	}
	var atts []Attachment
	unmarshalJSON(attRaw, &atts)
	names := make([]string, 0, len(atts))
	for _, a := range atts {
		if a.Name != "" {
			names = append(names, a.Name)
		}
	}
	if len(names) == 0 {
		return content
	}
	attSummary := "[附件: " + strings.Join(names, ", ") + "]"
	if strings.TrimSpace(content) == "" {
		return attSummary
	}
	return content + " " + attSummary
}

func (s *Store) hydrateSearchHitProjects(ctx context.Context, hits []MessageSearchHit) {
	if len(hits) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(hits))
	ids := make([]string, 0, len(hits))
	for i := range hits {
		tid := hits[i].TopicID
		if _, ok := seen[tid]; !ok {
			seen[tid] = struct{}{}
			ids = append(ids, tid)
		}
	}
	projsByTopic, err := s.listProjectsForTopicIDs(ctx, ids)
	if err != nil {
		return
	}
	for i := range hits {
		if projs := projsByTopic[hits[i].TopicID]; len(projs) > 0 {
			hits[i].Projects = projs
		} else {
			hits[i].Projects = []Project{}
		}
	}
}

func splitSearchTerms(q string) []string {
	fields := strings.Fields(q)
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		f = strings.TrimSpace(f)
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

func buildFTSTrigramQuery(terms []string) string {
	quoted := make([]string, 0, len(terms))
	for _, t := range terms {
		escaped := strings.ReplaceAll(t, `"`, `""`)
		quoted = append(quoted, `"`+escaped+`"`)
	}
	return strings.Join(quoted, " AND ")
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

// BuildSearchSnippet extracts a compact single-line excerpt around the first matched term.
func BuildSearchSnippet(content string, terms []string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 140
	}
	normalized := strings.Join(strings.Fields(content), " ")
	if normalized == "" {
		return ""
	}
	runes := []rune(normalized)
	if len(runes) <= maxRunes {
		return normalized
	}

	lower := strings.ToLower(normalized)
	matchByteIdx := -1
	for _, term := range terms {
		if idx := strings.Index(lower, strings.ToLower(term)); idx >= 0 {
			if matchByteIdx < 0 || idx < matchByteIdx {
				matchByteIdx = idx
			}
		}
	}

	startRune := 0
	if matchByteIdx > 0 {
		matchRuneIdx := utf8.RuneCountInString(lower[:matchByteIdx])
		contextBefore := maxRunes / 3
		if matchRuneIdx > contextBefore {
			startRune = matchRuneIdx - contextBefore
		}
	}
	endRune := startRune + maxRunes
	if endRune > len(runes) {
		endRune = len(runes)
		if endRune-maxRunes > 0 {
			startRune = endRune - maxRunes
		} else {
			startRune = 0
		}
	}

	var b strings.Builder
	if startRune > 0 {
		b.WriteString("…")
	}
	b.WriteString(string(runes[startRune:endRune]))
	if endRune < len(runes) {
		b.WriteString("…")
	}
	return b.String()
}
