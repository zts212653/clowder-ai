package store

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

const (
	maxTitleHistoryEntries = 7
	maxTitleHistoryRunes   = 512

	settingTopicTitleHistoryBackfillV1 = "maintenance_topic_title_history_backfill_v1"
)

// IsPlaceholderTopicTitle reports whether title is empty or a default placeholder
// that must not pollute historical topic title search records.
func IsPlaceholderTopicTitle(raw string) bool {
	s := strings.TrimSpace(raw)
	switch s {
	case "", "新话题", "未命名话题", "新子话题", "未命名子话题":
		return true
	}
	switch strings.ToLower(s) {
	case "new topic", "untitled topic", "new subtopic", "untitled subtopic":
		return true
	}
	return false
}

func flattenTitle(raw string) string {
	return strings.Join(strings.Fields(raw), " ")
}

// appendTitleHistory records oldTitle into a bounded newline-separated history.
// It pins the earliest non-placeholder title at slot 0, then keeps the most recent
// distinct old titles (excluding currentTitle), capped at 7 entries / 512 runes.
func appendTitleHistory(rawHistory, oldTitle, currentTitle string) string {
	curKey := strings.ToLower(flattenTitle(currentTitle))
	var seq []string
	add := func(raw string) {
		t := flattenTitle(raw)
		if IsPlaceholderTopicTitle(t) || strings.ToLower(t) == curKey {
			return
		}
		seq = append(seq, t)
	}
	for _, line := range strings.Split(rawHistory, "\n") {
		add(line)
	}
	add(oldTitle)
	if len(seq) == 0 {
		return ""
	}
	firstKey := strings.ToLower(seq[0])
	seen := map[string]bool{firstKey: true}
	tail := make([]string, 0, len(seq)-1)
	for i := len(seq) - 1; i >= 1; i-- {
		k := strings.ToLower(seq[i])
		if seen[k] {
			continue
		}
		seen[k] = true
		tail = append(tail, seq[i])
	}
	out := []string{seq[0]}
	for i := len(tail) - 1; i >= 0; i-- {
		out = append(out, tail[i])
	}
	if len(out) > maxTitleHistoryEntries {
		out = append(out[:1], out[len(out)-(maxTitleHistoryEntries-1):]...)
	}
	for len(out) > 1 && utf8.RuneCountInString(strings.Join(out, "\n")) > maxTitleHistoryRunes {
		out = append(out[:1], out[2:]...)
	}
	if r := []rune(out[0]); len(r) > maxTitleHistoryRunes {
		out[0] = string(r[:maxTitleHistoryRunes])
	}
	return strings.Join(out, "\n")
}

// matchOldTitle returns the first single historical title line matching all terms.
func matchOldTitle(rawHistory string, terms []string) string {
	for _, line := range strings.Split(rawHistory, "\n") {
		t := flattenTitle(line)
		if IsPlaceholderTopicTitle(t) {
			continue
		}
		if termsMatchText(t, terms) {
			return t
		}
	}
	return ""
}

func termsMatchText(text string, terms []string) bool {
	lower := strings.ToLower(text)
	for _, term := range terms {
		if !strings.Contains(lower, strings.ToLower(term)) {
			return false
		}
	}
	return true
}

// migrateTopicTitleHistoryBackfill runs once to recover historical topic titles
// preserved in works.topic_title snapshots (e.g. topics renamed mid-conversation).
func (s *Store) migrateTopicTitleHistoryBackfill(ctx context.Context) error {
	val, err := s.GetSetting(ctx, settingTopicTitleHistoryBackfillV1)
	if err != nil || val == "1" {
		return err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT w.topic_id, w.topic_title, t.title, t.title_history
		FROM works w
		JOIN topics t ON t.id = w.topic_id
		WHERE w.topic_id != '' AND w.topic_title != ''
		ORDER BY w.updated_at ASC, w.rowid ASC`)
	if err != nil {
		return fmt.Errorf("query works topic_title backfill: %w", err)
	}
	type histState struct{ initial, next string }
	states := make(map[string]*histState)
	var order []string
	for rows.Next() {
		var tid, workTitle, curTitle, curHistory string
		if err := rows.Scan(&tid, &workTitle, &curTitle, &curHistory); err != nil {
			_ = rows.Close()
			return err
		}
		st, ok := states[tid]
		if !ok {
			st = &histState{initial: curHistory, next: curHistory}
			states[tid] = st
			order = append(order, tid)
		}
		st.next = appendTitleHistory(st.next, workTitle, curTitle)
	}
	err = rows.Err()
	_ = rows.Close()
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, tid := range order {
		st := states[tid]
		if st.next == st.initial {
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE topics SET title_history = ? WHERE id = ?`, st.next, tid); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return s.SetSetting(ctx, settingTopicTitleHistoryBackfillV1, "1")
}

func classifySearchTerms(terms []string) (ftsTerms, likeTerms []string) {
	for _, t := range terms {
		if utf8.RuneCountInString(t) >= 3 {
			ftsTerms = append(ftsTerms, t)
		} else {
			likeTerms = append(likeTerms, t)
		}
	}
	return ftsTerms, likeTerms
}

// buildMessageRowIDUnionSQL builds the global FTS rowid union (FTS content branch
// UNION attachment partial-index branch). It is only used when TopicID == "" and
// at least one term is eligible for trigram FTS.
func (s *Store) buildMessageRowIDUnionSQL(ctx context.Context, terms []string, hasAttCol bool) (string, []any, bool) {
	ftsTerms, likeTerms := classifySearchTerms(terms)
	if len(ftsTerms) == 0 || !s.hasMessagesFTS(ctx) {
		return "", nil, false
	}
	var contentSelect string
	var contentArgs []any
	if len(likeTerms) == 0 {
		contentSelect = `SELECT rowid AS rid FROM messages_fts WHERE messages_fts MATCH ?`
		contentArgs = append(contentArgs, buildFTSTrigramQuery(ftsTerms))
	} else {
		likeConds := make([]string, 0, len(likeTerms))
		for _, lt := range likeTerms {
			likeConds = append(likeConds, sqliteutil.LowerFunc(lt)+`(m2.content) LIKE ? ESCAPE '\'`)
		}
		contentSelect = `SELECT f.rowid AS rid FROM messages_fts f JOIN messages m2 ON m2.rowid = f.rowid WHERE f.messages_fts MATCH ? AND ` + strings.Join(likeConds, " AND ")
		contentArgs = append(contentArgs, buildFTSTrigramQuery(ftsTerms))
		for _, lt := range likeTerms {
			contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(lt))+"%")
		}
	}
	if !hasAttCol {
		return contentSelect, contentArgs, true
	}
	attConds := []string{`attachments_json != '' AND attachments_json != '[]'`}
	attArgs := make([]any, 0, len(terms))
	for _, t := range terms {
		attConds = append(attConds, sqliteutil.LowerFunc(t)+`(attachments_json) LIKE ? ESCAPE '\'`)
		attArgs = append(attArgs, "%"+escapeLike(strings.ToLower(t))+"%")
	}
	return contentSelect + ` UNION SELECT rowid AS rid FROM messages WHERE ` + strings.Join(attConds, " AND "), append(contentArgs, attArgs...), true
}

func (s *Store) messageFilterPredicates(ctx context.Context, opts SearchOptions, hasAttCol, hasArchived bool) ([]string, []any) {
	var where []string
	if hasAttCol {
		where = append(where, `(TRIM(m.content) != '' OR (m.attachments_json != '' AND m.attachments_json != '[]'))`)
	} else {
		where = append(where, `TRIM(m.content) != ''`)
	}
	return s.appendMessageSearchFilters(ctx, where, nil, opts, hasArchived)
}

func searchHitColumnExprs(hasAttCol, hasArchived bool) (attSelect, archivedSelect string) {
	attSelect, archivedSelect = `'[]'`, `''`
	if hasAttCol {
		attSelect = `m.attachments_json`
	}
	if hasArchived {
		archivedSelect = `t.archived_at`
	}
	return attSelect, archivedSelect
}

func messageHitSelect(attSelect, archivedSelect string) string {
	return `m.topic_id, t.title, t.external_key, ` + archivedSelect + `, m.id, m.seq, m.channel, m.sender_type, m.sender_name,
		m.agent_id, m.recipient_agent_id, m.peer_topic_id, m.content, ` + attSelect + `, m.created_at`
}

func appendTopicKindPredicate(where []string, args []any, rawKind string, directGroupKeys []string, forMessages bool) ([]string, []any) {
	switch strings.ToLower(strings.TrimSpace(rawKind)) {
	case "", "all":
		return where, args
	case "device":
		if forMessages {
			return append(where, `(t.external_key LIKE ? OR m.peer_topic_id LIKE ?)`),
				append(args, DeviceTopicExternalKeyPrefix+"%", "device:%")
		}
		return append(where, `t.external_key LIKE ?`), append(args, DeviceTopicExternalKeyPrefix+"%")
	case "friend_thread", "friend-thread":
		if forMessages {
			return append(where, `(t.external_key LIKE ? OR (m.peer_topic_id LIKE ? AND t.external_key NOT LIKE ? AND t.external_key NOT LIKE ?))`),
				append(args, FriendThreadTopicExternalKeyPrefix+"%", "friend:%", FriendTopicExternalKeyPrefix+"%", GroupTopicExternalKeyPrefix+"%")
		}
		return append(where, `t.external_key LIKE ?`), append(args, FriendThreadTopicExternalKeyPrefix+"%")
	case "friend":
		conds := []string{`t.external_key LIKE ?`, `t.external_key LIKE ?`}
		fargs := []any{FriendTopicExternalKeyPrefix + "%", FriendThreadTopicExternalKeyPrefix + "%"}
		if forMessages {
			conds = append(conds, `m.peer_topic_id LIKE ?`)
			fargs = append(fargs, "friend:%")
		}
		if len(directGroupKeys) > 0 {
			conds = append(conds, `t.external_key IN (`+placeholders(len(directGroupKeys))+`)`)
			for _, k := range directGroupKeys {
				fargs = append(fargs, k)
			}
		}
		return append(where, "("+strings.Join(conds, " OR ")+")"), append(args, fargs...)
	case "group":
		if len(directGroupKeys) == 0 {
			return append(where, `t.external_key LIKE ?`), append(args, GroupTopicExternalKeyPrefix+"%")
		}
		ph := placeholders(len(directGroupKeys))
		where = append(where, `(t.external_key LIKE ? AND t.external_key NOT IN (`+ph+`))`)
		args = append(args, GroupTopicExternalKeyPrefix+"%")
		for _, k := range directGroupKeys {
			args = append(args, k)
		}
		return where, args
	case "topic":
		conds := []string{`t.external_key NOT LIKE ?`, `t.external_key NOT LIKE ?`, `t.external_key NOT LIKE ?`, `t.external_key NOT LIKE ?`}
		targs := []any{
			FriendTopicExternalKeyPrefix + "%",
			FriendThreadTopicExternalKeyPrefix + "%",
			GroupTopicExternalKeyPrefix + "%",
			DeviceTopicExternalKeyPrefix + "%",
		}
		if forMessages {
			conds = append(conds, `m.peer_topic_id NOT LIKE ?`, `m.peer_topic_id NOT LIKE ?`)
			targs = append(targs, "friend:%", "device:%")
		}
		return append(where, "("+strings.Join(conds, " AND ")+")"), append(args, targs...)
	default:
		return where, args
	}
}

func (s *Store) searchMessagesGrouped(ctx context.Context, terms []string, opts SearchOptions, limit int, hasAttCol, hasArchived bool) ([]MessageSearchHit, bool, error) {
	perTopic := opts.PerTopic
	if perTopic > 5 {
		perTopic = 5
	}
	if perTopic <= 0 {
		perTopic = 1
	}
	idsSQL, idsArgs, ok := s.buildMessageRowIDUnionSQL(ctx, terms, hasAttCol)
	if !ok {
		termWhere, termArgs := s.buildMessageTermPredicates(ctx, terms, hasAttCol)
		idsSQL = `SELECT m.rowid AS rid FROM messages m WHERE ` + strings.Join(termWhere, " AND ")
		idsArgs = termArgs
	}
	filters, fargs := s.messageFilterPredicates(ctx, opts, hasAttCol, hasArchived)
	attSelect, archivedSelect := searchHitColumnExprs(hasAttCol, hasArchived)
	fetchLimit := limit + 1
	sqlQuery := `WITH ids AS (` + idsSQL + `),
	ranked AS (
		SELECT m.rowid AS rid, m.topic_id, m.created_at, m.seq,
			COUNT(*) OVER w AS hit_count,
			ROW_NUMBER() OVER w AS rn,
			MAX(m.created_at) OVER w AS topic_latest_at
		FROM ids
		CROSS JOIN messages m ON m.rowid = ids.rid
		JOIN topics t ON t.id = m.topic_id
		WHERE ` + strings.Join(filters, " AND ") + `
		WINDOW w AS (
			PARTITION BY m.topic_id
			ORDER BY m.created_at DESC, m.seq DESC, m.rowid DESC
			ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
		)
	),
	picked AS (
		SELECT rid, topic_id, hit_count, rn, topic_latest_at, created_at, seq
		FROM ranked
		WHERE rn <= ?
		ORDER BY topic_latest_at DESC, topic_id DESC, created_at DESC, seq DESC, rid DESC
		LIMIT ? OFFSET ?
	)
	SELECT ` + messageHitSelect(attSelect, archivedSelect) + `, picked.hit_count
	FROM picked
	JOIN messages m ON m.rowid = picked.rid
	JOIN topics t ON t.id = m.topic_id
	ORDER BY picked.topic_latest_at DESC, picked.topic_id DESC, picked.created_at DESC, picked.seq DESC, picked.rid DESC`
	args := make([]any, 0, len(idsArgs)+len(fargs)+3)
	args = append(args, idsArgs...)
	args = append(args, fargs...)
	args = append(args, perTopic, fetchLimit, opts.Offset)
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

// TopicSpeaker describes a local agent who has spoken publicly in a topic.
type TopicSpeaker struct {
	AgentID    string `json:"agentId"`
	SenderName string `json:"senderName,omitempty"`
	LastSeq    int64  `json:"lastSeq"`
}

func (s *Store) listTopicPublicSpeakers(ctx context.Context, topicID string) ([]TopicSpeaker, error) {
	where, args := s.messageFilterPredicates(ctx, SearchOptions{TopicID: topicID, Channel: "public", SenderType: "agent"}, s.hasAttachmentsCol.Load(), false)
	rows, err := s.db.QueryContext(ctx, `SELECT m.agent_id,m.sender_name,MAX(m.seq) FROM messages m WHERE m.agent_id != '' AND `+strings.Join(where, " AND ")+` GROUP BY m.agent_id ORDER BY MAX(m.seq) DESC`, args...)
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
