package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

const subtopicPredicateSQL = `EXISTS (SELECT 1 FROM topics p WHERE p.id = t.source_topic_id AND p.external_key = '' AND p.archived_at = '')`

const topicSelectCols = `
	t.group_name, t.id, t.title, t.title_source, t.external_key, t.schedule_id, t.status, t.status_note, t.needs_reply_note, t.last_read_seq,
	MAX(
		(SELECT COUNT(*) FROM messages m
		 WHERE m.topic_id = t.id
		   AND (m.channel = '' OR m.channel = 'public')
		   AND m.sender_type IN ('agent', 'event', 'schedule')
		   AND m.status = 'complete'
		   AND m.seq > t.last_read_seq),
		CASE WHEN t.manual_unread != 0 THEN 1 ELSE 0 END
	) AS unread_count,
	t.lead_agent_id, t.endless_mode, t.endless_rounds, t.endless_goal, t.endless_goal_source, t.fresh_loop_mode, t.fresh_loop_rounds, t.fresh_loop_prompt, t.fresh_loop_user_seq, t.source_topic_id, ` + subtopicPredicateSQL + ` AS is_subtopic, t.source_message_id, t.spawn_depth, t.return_topic_id, t.return_agent_id, t.preferred_agent_ids_json, t.agent_efforts_json, t.pinned, t.muted, t.sort_order, t.archived_at, t.created_at, t.updated_at, t.last_activity_at, t.last_message_preview, t.last_message_sender`

// topicActiveOrderClause keeps pinned topics anchored at the top in user-defined sort_order,
// while unpinned topics automatically float by most recent real public interaction (last_activity_at).
const topicActiveOrderClause = `ORDER BY t.pinned DESC, CASE WHEN t.pinned = 1 THEN t.sort_order ELSE 0 END ASC, COALESCE(NULLIF(t.last_activity_at, ''), t.updated_at) DESC, t.id ASC`

// --- Topics (M:N with Projects) ---

// TopicListOptions configures optional SQL-level pagination for topic queries.
// A zero Limit returns all matching topics for backward compatibility.
type TopicListOptions struct {
	Limit  int
	Offset int
}

// Bounded initial slice caps: full/paged lists start modest, Attention is a small indexed subset.
const (
	topicListPrefetchCap      = 64
	topicAttentionPrefetchCap = 8
)

func (s *Store) ListTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at = ''`, topicActiveOrderClause, TopicListOptions{}, topicListPrefetchCap)
}

// ListAttentionTopics returns active (non-archived) non-group/non-friend topics that need user
// attention (`needs_reply` or `error`), using an indexed filter so inbox refreshes do not scan
// all topics or full-table message history. Both cat-group topics and legacy friend topics
// surface their attention indicators in the sidebar "Friends & Groups" section rather than the
// Inbox (structured approvals raised inside them still surface via pendingApprovals).
func (s *Store) ListAttentionTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(
		ctx,
		`WHERE t.archived_at = '' AND t.muted = 0 AND (t.pinned = 1 OR NOT `+subtopicPredicateSQL+`) AND t.status IN ('needs_reply', 'error') AND t.external_key NOT LIKE ? AND t.external_key NOT LIKE ?`,
		topicActiveOrderClause,
		TopicListOptions{},
		topicAttentionPrefetchCap,
		GroupTopicExternalKeyPrefix+"%",
		FriendTopicExternalKeyPrefix+"%",
	)
}

func (s *Store) ListActiveChildren(ctx context.Context, id string) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at = '' AND t.source_topic_id = ?`, "", TopicListOptions{}, topicAttentionPrefetchCap, id)
}

func (s *Store) ListArchivedTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, `WHERE t.archived_at != ''`, `ORDER BY t.archived_at DESC, t.updated_at DESC, t.id ASC`, TopicListOptions{}, topicListPrefetchCap)
}

func (s *Store) ListAllTopics(ctx context.Context) ([]Topic, error) {
	return s.listTopicsQuery(ctx, ``, topicActiveOrderClause, TopicListOptions{}, topicListPrefetchCap)
}

func scanLightTopics(rows *sql.Rows) ([]Topic, error) {
	out := []Topic{}
	for rows.Next() {
		var t Topic
		var archivedRaw, updatedRaw, lastActRaw string
		if err := rows.Scan(&t.ID, &t.Title, &t.ExternalKey, &t.StatusNote, &archivedRaw, &updatedRaw, &lastActRaw); err != nil {
			return nil, err
		}
		t.Archived = strings.TrimSpace(archivedRaw) != ""
		t.UpdatedAt = parseStoreTime(updatedRaw)
		t.LastActivityAt = parseStoreTime(lastActRaw)
		if t.LastActivityAt.IsZero() {
			t.LastActivityAt = t.UpdatedAt
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ListKeyedTopics returns lightweight metadata for topics with non-empty external_key
// (optionally filtered by keyPrefix), using idx_topics_external_key without unread subqueries.
func (s *Store) ListKeyedTopics(ctx context.Context, keyPrefix string) ([]Topic, error) {
	archivedCol := `''`
	if s.hasTopicArchivedCol.Load() {
		archivedCol = `archived_at`
	}
	query := `SELECT id, title, external_key, status_note, ` + archivedCol + `, updated_at, last_activity_at FROM topics WHERE external_key != ''`
	var args []any
	if keyPrefix != "" {
		query += ` AND external_key LIKE ?`
		args = append(args, keyPrefix+"%")
	}
	rows, err := s.db.QueryContext(ctx, query+` ORDER BY COALESCE(NULLIF(last_activity_at, ''), updated_at) DESC, id ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanLightTopics(rows)
}

// ListTopicsPage returns topics filtered by archived mode ("", "only", "all")
// with optional SQL-level LIMIT/OFFSET pagination.
func (s *Store) ListTopicsPage(ctx context.Context, archived string, opts TopicListOptions) ([]Topic, error) {
	switch strings.TrimSpace(archived) {
	case "only":
		return s.listTopicsQuery(ctx, `WHERE t.archived_at != ''`, `ORDER BY t.archived_at DESC, t.updated_at DESC, t.id ASC`, opts, topicListPrefetchCap)
	case "all":
		return s.listTopicsQuery(ctx, ``, topicActiveOrderClause, opts, topicListPrefetchCap)
	default:
		return s.listTopicsQuery(ctx, `WHERE t.archived_at = ''`, topicActiveOrderClause, opts, topicListPrefetchCap)
	}
}

// CountArchivedTopics returns the total count of archived topics using the
// idx_topics_archived_status covering index without scanning topic rows or messages.
func (s *Store) CountArchivedTopics(ctx context.Context) (int, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM topics WHERE archived_at > ''`).Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *Store) listTopicsQuery(ctx context.Context, whereClause, orderClause string, opts TopicListOptions, prefetchCap int, whereArgs ...any) ([]Topic, error) {
	query := `SELECT ` + topicSelectCols + ` FROM topics t`
	if whereClause != "" {
		query += ` ` + whereClause
	}
	if orderClause != "" {
		query += ` ` + orderClause
	}
	args := make([]any, 0, len(whereArgs)+2)
	args = append(args, whereArgs...)
	switch {
	case opts.Limit > 0 && opts.Offset > 0:
		query += ` LIMIT ? OFFSET ?`
		args = append(args, opts.Limit, opts.Offset)
	case opts.Limit > 0:
		query += ` LIMIT ?`
		args = append(args, opts.Limit)
	case opts.Offset > 0:
		query += ` LIMIT -1 OFFSET ?`
		args = append(args, opts.Offset)
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	rev := s.rev.Load()

	// Scan directly into a single pre-sized []Topic once the adaptive active-list
	// row hint is warm; cold or paged queries collect pointers first to avoid
	// doubling copies of large Topic structs.
	var topics []Topic
	var scan topicScanScratch
	useCapHint := prefetchCap == topicListPrefetchCap && opts.Limit == 0
	if hint := int(s.topicListCapHint.Load()); useCapHint && hint > 0 {
		topics = make([]Topic, 0, hint)
		for rows.Next() {
			topics = append(topics, Topic{})
			tp := &topics[len(topics)-1]
			if err := scan.scanInto(rows, tp); err != nil {
				return nil, err
			}
			tp.Rev = rev
		}
	} else {
		var ptrs []*Topic
		capHint := prefetchCap
		if opts.Limit > 0 && opts.Limit < capHint {
			capHint = opts.Limit
		}
		for rows.Next() {
			t := &Topic{}
			if err := scan.scanInto(rows, t); err != nil {
				return nil, err
			}
			t.Rev = rev
			if ptrs == nil {
				ptrs = make([]*Topic, 0, capHint)
			}
			ptrs = append(ptrs, t)
		}
		topics = make([]Topic, len(ptrs))
		for i, t := range ptrs {
			topics[i] = *t
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if useCapHint && len(topics) > 0 {
		s.topicListCapHint.Store(int32(min(max(len(topics)+8, topicListPrefetchCap), 4096)))
	}
	if err := s.hydrateTopicsMeta(ctx, topics); err != nil {
		return nil, err
	}
	return topics, nil
}

func (s *Store) getTopicsByIDs(ctx context.Context, ids []string) ([]Topic, error) {
	topics := make([]Topic, 0, len(ids))
	for start := 0; start < len(ids); start += topicBatchQueryChunkSize {
		end := min(start+topicBatchQueryChunkSize, len(ids))
		chunk := ids[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		// perf:allow chunked IN-clause batch query (max topicBatchQueryChunkSize IDs per query)
		rows, err := s.db.QueryContext(ctx, `SELECT `+topicSelectCols+` FROM topics t WHERE t.id IN (`+placeholders(len(chunk))+`)`, args...)
		if err != nil {
			return nil, err
		}
		rev := s.rev.Load()
		var scan topicScanScratch
		for rows.Next() {
			topics = append(topics, Topic{})
			tp := &topics[len(topics)-1]
			if err := scan.scanInto(rows, tp); err != nil {
				_ = rows.Close()
				return nil, err
			}
			tp.Rev = rev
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

const topicBatchQueryChunkSize = 500

func (s *Store) hydrateTopicsMeta(ctx context.Context, topics []Topic) error {
	if len(topics) == 0 {
		return nil
	}
	topicIDs := make([]string, len(topics))
	for i := range topics {
		topicIDs[i] = topics[i].ID
	}
	projectsByTopic, err := s.listProjectsForTopicIDs(ctx, topicIDs)
	if err != nil {
		return err
	}
	participantsByTopic, err := s.listTopicMessageAgentsByIDs(ctx, topicIDs)
	if err != nil {
		return err
	}
	for i := range topics {
		if projs := projectsByTopic[topics[i].ID]; len(projs) > 0 {
			topics[i].Projects = projs
		} else {
			topics[i].Projects = []Project{}
		}
		topics[i].ParticipantAgentIDs = mergeTopicParticipantIDs(topics[i], participantsByTopic[topics[i].ID])
	}
	return s.hydrateTopicAttentionTargets(ctx, topics)
}

func (s *Store) GetTopic(ctx context.Context, id string) (Topic, error) {
	t, err := s.queryTopicRow(ctx, `SELECT `+topicSelectCols+` FROM topics t WHERE t.id = ?`, id)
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
	msgAgents, err := s.listTopicMessageAgents(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.ParticipantAgentIDs = mergeTopicParticipantIDs(t, msgAgents)
	if err := s.hydrateTopicAttentionTarget(ctx, &t); err != nil {
		return Topic{}, err
	}
	return t, nil
}

func (s *Store) listTopicMessageAgentsByIDs(ctx context.Context, topicIDs []string) (map[string][]string, error) {
	out := make(map[string][]string, len(topicIDs))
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
			SELECT topic_id, agent_id
			FROM messages
			WHERE topic_id IN (`+placeholders(len(chunk))+`)
			  AND +sender_type = 'agent' AND agent_id != ''
			GROUP BY topic_id, agent_id
			ORDER BY topic_id ASC, MIN(seq) ASC`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var topicID, agentID string
			if err := rows.Scan(&topicID, &agentID); err != nil {
				_ = rows.Close()
				return nil, err
			}
			out[topicID] = append(out[topicID], agentID)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}

func (s *Store) listProjectsForTopicIDs(ctx context.Context, topicIDs []string) (map[string][]Project, error) {
	out := make(map[string][]Project, len(topicIDs))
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
			SELECT tp.topic_id, p.id, p.name, p.path, p.created_at, p.topic_groups_json
			FROM topic_projects tp
			JOIN projects p ON p.id = tp.project_id
			WHERE tp.topic_id IN (`+placeholders(len(chunk))+`)
			ORDER BY tp.topic_id ASC, tp.position ASC, tp.added_at ASC, p.name ASC`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var topicID, createdRaw, groupsRaw string
			var p Project
			if err := rows.Scan(&topicID, &p.ID, &p.Name, &p.Path, &createdRaw, &groupsRaw); err != nil {
				_ = rows.Close()
				return nil, err
			}
			if groupsRaw == "" || groupsRaw == "[]" {
				p.TopicGroups = []string{}
			} else {
				unmarshalJSON(groupsRaw, &p.TopicGroups)
			}
			p.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
			out[topicID] = append(out[topicID], p)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return out, nil
}

func (s *Store) listTopicMessageAgents(ctx context.Context, topicID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT agent_id
		FROM messages
		WHERE topic_id = ? AND +sender_type = 'agent' AND agent_id != ''
		GROUP BY agent_id
		ORDER BY MIN(seq) ASC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var agentID string
		if err := rows.Scan(&agentID); err != nil {
			return nil, err
		}
		out = append(out, agentID)
	}
	return out, rows.Err()
}

func mergeTopicParticipantIDs(t Topic, msgAgents []string) []string {
	capHint := len(t.PreferredAgentIDs) + len(msgAgents)
	if t.LeadAgentID != "" {
		capHint++
	}
	if capHint == 0 {
		return []string{}
	}
	out := make([]string, 0, capHint)
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		for _, existing := range out {
			if existing == id {
				return
			}
		}
		out = append(out, id)
	}
	add(t.LeadAgentID)
	for _, id := range t.PreferredAgentIDs {
		add(id)
	}
	for _, id := range msgAgents {
		add(id)
	}
	return out
}

func (s *Store) listTopicProjects(ctx context.Context, topicID string) ([]Project, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT p.id, p.name, p.path, p.created_at, p.topic_groups_json
		FROM projects p
		JOIN topic_projects tp ON tp.project_id = p.id
		WHERE tp.topic_id = ?
		ORDER BY tp.position ASC, tp.added_at ASC, p.name ASC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		var p Project
		var createdRaw string
		if err := rows.Scan(&p.ID, &p.Name, &p.Path, &createdRaw, groupList{&p.TopicGroups}); err != nil {
			return nil, err
		}
		p.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
		out = append(out, p)
	}
	return out, rows.Err()
}

func validateTopicFields(t Topic) error {
	if t.Status != "" {
		if err := ValidateTopicStatus(t.Status); err != nil {
			return err
		}
	}
	if err := CheckMaxRunes("title", t.Title, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("statusNote", t.StatusNote, MaxSummaryRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("needsReplyNote", t.NeedsReplyNote, MaxSummaryRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("endlessGoal", t.EndlessGoal, MaxSummaryRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("freshLoopPrompt", t.FreshLoopPrompt, MaxPromptRunes); err != nil {
		return err
	}
	return nil
}

func (s *Store) CreateTopic(ctx context.Context, t Topic, projectIDs []string) (Topic, error) {
	if err := validateTopicFields(t); err != nil {
		return Topic{}, err
	}
	now := s.nowUTC()
	if strings.TrimSpace(t.ID) == "" {
		t.ID = uuid.NewString()
	}
	if strings.TrimSpace(t.Title) == "" {
		t.Title = "新话题"
		if strings.TrimSpace(t.TitleSource) == "" {
			t.TitleSource = TitleSourceAuto
		}
	}
	if t.Status == "" {
		t.Status = TopicIdle
	}
	t.CreatedAt = now
	t.UpdatedAt = now
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = now
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, err
	}
	defer func() { _ = tx.Rollback() }()

	archivedAtRaw := ""
	if t.Archived {
		if t.ArchivedAt != nil {
			archivedAtRaw = formatSortableTimestamp(*t.ArchivedAt)
		} else {
			archivedAtRaw = formatSortableTimestamp(now)
		}
	}
	if !t.Archived && t.Pinned && t.SortOrder == 0 {
		var minOrder int64
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MIN(sort_order), 0) FROM topics WHERE archived_at = '' AND pinned = 1`).Scan(&minOrder); err != nil {
			return Topic{}, err
		}
		t.SortOrder = minOrder - 1
	}

	if err := insertTopicRowTx(ctx, tx, t, archivedAtRaw, now); err != nil {
		return Topic{}, err
	}

	if _, err := insertTopicProjects(ctx, tx, t.ID, projectIDs, formatSortableTimestamp(now)); err != nil {
		return Topic{}, err
	}

	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, t.ID)
}

func insertTopicRowTx(ctx context.Context, tx *sql.Tx, t Topic, archivedAtRaw string, now time.Time) error {
	if t.PreferredAgentIDs == nil {
		t.PreferredAgentIDs = []string{}
	}
	t.AgentEfforts = normalizeAgentEfforts(t.AgentEfforts)
	_, err := tx.ExecContext(ctx, `
		INSERT INTO topics (
			id, title, title_source, external_key, schedule_id, status, status_note, needs_reply_note, last_read_seq, lead_agent_id, endless_mode, endless_rounds, endless_goal, endless_goal_source, fresh_loop_mode, fresh_loop_rounds, fresh_loop_prompt, fresh_loop_user_seq, source_topic_id, source_message_id, spawn_depth, return_topic_id, return_agent_id, preferred_agent_ids_json, agent_efforts_json, pinned, muted, sort_order, archived_at, created_at, updated_at, last_activity_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		t.ID, t.Title, strings.TrimSpace(t.TitleSource), strings.TrimSpace(t.ExternalKey), strings.TrimSpace(t.ScheduleID), string(t.Status), t.StatusNote, t.NeedsReplyNote, t.LastReadSeq, t.LeadAgentID, boolToInt(t.EndlessMode), t.EndlessRounds, strings.TrimSpace(t.EndlessGoal), strings.TrimSpace(t.EndlessGoalSource), boolToInt(t.FreshLoopMode), t.FreshLoopRounds, strings.TrimSpace(t.FreshLoopPrompt), t.FreshLoopUserSeq, strings.TrimSpace(t.SourceTopicID), strings.TrimSpace(t.SourceMessageID), max(0, t.SpawnDepth), strings.TrimSpace(t.ReturnTopicID), strings.TrimSpace(t.ReturnAgentID), marshalJSON(t.PreferredAgentIDs, "[]"), marshalJSON(t.AgentEfforts, "{}"),
		boolToInt(t.Pinned), boolToInt(t.Muted), t.SortOrder, archivedAtRaw, formatSortableTimestamp(now), formatSortableTimestamp(now), formatSortableTimestamp(t.LastActivityAt),
	)
	return err
}

func (s *Store) UpdateTopic(ctx context.Context, t Topic) (Topic, error) {
	if err := validateTopicFields(t); err != nil {
		return Topic{}, err
	}
	existing, err := s.GetTopic(ctx, t.ID)
	if err != nil {
		return Topic{}, err
	}
	t.Title = strings.TrimSpace(t.Title)
	if t.Title == "" {
		if existingTitle := strings.TrimSpace(existing.Title); existingTitle != "" {
			t.Title = existingTitle
		} else {
			t.Title = "新话题"
		}
	}
	t.CreatedAt = existing.CreatedAt
	t.UpdatedAt = s.nowUTC()
	if t.Status == "" {
		t.Status = existing.Status
	}
	if t.PreferredAgentIDs == nil {
		t.PreferredAgentIDs = existing.PreferredAgentIDs
	}
	if t.AgentEfforts == nil {
		t.AgentEfforts = existing.AgentEfforts
	}
	t.AgentEfforts = normalizeAgentEfforts(t.AgentEfforts)
	if strings.TrimSpace(t.ExternalKey) == "" {
		t.ExternalKey = existing.ExternalKey
	}
	if strings.TrimSpace(t.ScheduleID) == "" {
		t.ScheduleID = existing.ScheduleID
	}
	if strings.TrimSpace(t.TitleSource) == "" {
		t.TitleSource = existing.TitleSource
	}
	if strings.TrimSpace(t.SourceTopicID) == "" {
		t.SourceTopicID = existing.SourceTopicID
	}
	if strings.TrimSpace(t.SourceMessageID) == "" {
		t.SourceMessageID = existing.SourceMessageID
	}
	if t.SpawnDepth == 0 {
		t.SpawnDepth = existing.SpawnDepth
	}
	if t.LastReadSeq < existing.LastReadSeq {
		t.LastReadSeq = existing.LastReadSeq
	}
	t.LastActivityAt = existing.LastActivityAt
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = existing.UpdatedAt
	}
	if existing.Archived && !t.Archived {
		// Unarchiving brings the restored topic back to the top of the unpinned list.
		t.LastActivityAt = t.UpdatedAt
	}
	t.SortOrder = existing.SortOrder
	if !t.Archived && !existing.Pinned && t.Pinned {
		var minOrder int64
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MIN(sort_order), 0) FROM topics WHERE archived_at = '' AND pinned = 1`).Scan(&minOrder); err == nil {
			t.SortOrder = minOrder - 1
		}
	} else if existing.Pinned && !t.Pinned {
		t.SortOrder = 0
	}

	archivedAtRaw := resolveArchivedAtRaw(t, existing)
	setSQL := `title = ?, title_source = ?, external_key = ?, schedule_id = ?, status = ?, status_note = ?, needs_reply_note = ?, last_read_seq = ?,
		lead_agent_id = ?, source_topic_id = ?, source_message_id = ?, spawn_depth = ?, preferred_agent_ids_json = ?, agent_efforts_json = ?,
		pinned = ?, muted = ?, sort_order = ?, archived_at = ?, updated_at = ?, last_activity_at = ?`
	args := []any{
		t.Title, strings.TrimSpace(t.TitleSource), strings.TrimSpace(t.ExternalKey), strings.TrimSpace(t.ScheduleID), string(t.Status), t.StatusNote, t.NeedsReplyNote, t.LastReadSeq,
		t.LeadAgentID, strings.TrimSpace(t.SourceTopicID), strings.TrimSpace(t.SourceMessageID), max(0, t.SpawnDepth), marshalJSON(t.PreferredAgentIDs, "[]"), marshalJSON(t.AgentEfforts, "{}"),
		boolToInt(t.Pinned), boolToInt(t.Muted), t.SortOrder, archivedAtRaw, formatSortableTimestamp(t.UpdatedAt), formatSortableTimestamp(t.LastActivityAt),
	}
	if s.hasTitleHistoryCol.Load() && flattenTitle(existing.Title) != flattenTitle(t.Title) {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return Topic{}, err
		}
		defer func() { _ = tx.Rollback() }()
		var prevTitle, prevHistory string
		if err := tx.QueryRowContext(ctx, `SELECT title, title_history FROM topics WHERE id = ?`, t.ID).Scan(&prevTitle, &prevHistory); err != nil {
			return Topic{}, err
		}
		setSQL += `, title_history = ?`
		args = append(args, appendTitleHistory(prevHistory, prevTitle, t.Title))
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET `+setSQL+` WHERE id = ?`, append(args, t.ID)...); err != nil {
			return Topic{}, err
		}
		if err := tx.Commit(); err != nil {
			return Topic{}, err
		}
		return s.GetTopic(ctx, t.ID)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE topics SET `+setSQL+` WHERE id = ?`, append(args, t.ID)...); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, t.ID)
}

// SetTopicMuted atomically updates only muted and updated_at without bumping last_activity_at.
func (s *Store) SetTopicMuted(ctx context.Context, topicID string, muted bool) (Topic, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE topics SET muted = ?, updated_at = ? WHERE id = ?`,
		boolToInt(muted), formatSortableTimestamp(s.nowUTC()), topicID,
	)
	if err != nil {
		return Topic{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Topic{}, ErrNotFound
	}
	return s.GetTopic(ctx, topicID)
}

func (s *Store) DeleteTopic(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return ErrNotFound
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	childrenOf, err := loadTopicChildrenMapTx(ctx, tx)
	if err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM topics WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if err := detachDeletedTopicReferencesTx(ctx, tx, id, childrenOf); err != nil {
		return err
	}
	// Note: schedules.topic_id is intentionally preserved when a reuse target topic is
	// deleted so subsequent schedule runs fail loudly instead of silently creating a new topic.
	if _, err := tx.ExecContext(ctx, `UPDATE schedules SET last_topic_id = '' WHERE last_topic_id = ?`, id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE ingress_sources SET default_topic_id = '' WHERE default_topic_id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func normalizeAgentEfforts(in map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range in {
		ak := strings.TrimSpace(k)
		av := strings.TrimSpace(v)
		if ak == "" || av == "" {
			continue
		}
		out[ak] = av
	}
	return out
}

type topicScanScratch struct {
	statusRaw, prefRaw, effortsRaw, archivedRaw, createdRaw, updatedRaw, lastActivityRaw, lastMsgPreview, lastMsgSender string
	endlessMode, freshLoopMode, pinned, muted                                                                           int
	dest                                                                                                                [37]any
}

func (s *topicScanScratch) scanInto(r scanner, t *Topic) error {
	s.dest = [37]any{
		&t.GroupName, &t.ID, &t.Title, &t.TitleSource, &t.ExternalKey, &t.ScheduleID, &s.statusRaw, &t.StatusNote, &t.NeedsReplyNote, &t.LastReadSeq, &t.UnreadCount,
		&t.LeadAgentID, &s.endlessMode, &t.EndlessRounds, &t.EndlessGoal, &t.EndlessGoalSource, &s.freshLoopMode, &t.FreshLoopRounds, &t.FreshLoopPrompt, &t.FreshLoopUserSeq, &t.SourceTopicID, &t.IsSubtopic, &t.SourceMessageID, &t.SpawnDepth, &t.ReturnTopicID, &t.ReturnAgentID, &s.prefRaw, &s.effortsRaw, &s.pinned, &s.muted, &t.SortOrder, &s.archivedRaw, &s.createdRaw, &s.updatedRaw, &s.lastActivityRaw,
		&s.lastMsgPreview, &s.lastMsgSender,
	}
	if err := r.Scan(s.dest[:]...); err != nil {
		return err
	}
	t.Status = TopicStatus(s.statusRaw)
	t.EndlessMode = s.endlessMode != 0
	t.FreshLoopMode = s.freshLoopMode != 0
	t.PreferredAgentIDs = []string{}
	t.Projects = []Project{}
	if s.prefRaw != "" && s.prefRaw != "[]" {
		unmarshalJSON(s.prefRaw, &t.PreferredAgentIDs)
	}
	if s.effortsRaw == "" || s.effortsRaw == "{}" {
		t.AgentEfforts = map[string]string{}
	} else {
		var raw map[string]string
		unmarshalJSON(s.effortsRaw, &raw)
		t.AgentEfforts = normalizeAgentEfforts(raw)
	}
	t.Pinned = s.pinned != 0
	t.Muted = s.muted != 0
	if strings.TrimSpace(s.archivedRaw) != "" {
		t.Archived = true
		if parsed, pErr := time.Parse(time.RFC3339Nano, s.archivedRaw); pErr == nil {
			t.ArchivedAt = &parsed
		}
	} else {
		t.LastMessagePreview = s.lastMsgPreview
		t.LastMessageSender = s.lastMsgSender
	}
	t.CreatedAt, _ = time.Parse(time.RFC3339Nano, s.createdRaw)
	t.UpdatedAt, _ = time.Parse(time.RFC3339Nano, s.updatedRaw)
	if strings.TrimSpace(s.lastActivityRaw) != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, s.lastActivityRaw); pErr == nil {
			t.LastActivityAt = parsed
		}
	}
	if t.LastActivityAt.IsZero() {
		t.LastActivityAt = t.UpdatedAt
	}
	return nil
}

func scanTopic(r scanner) (Topic, error) {
	var t Topic
	var scan topicScanScratch
	if err := scan.scanInto(r, &t); err != nil {
		return Topic{}, err
	}
	return t, nil
}
