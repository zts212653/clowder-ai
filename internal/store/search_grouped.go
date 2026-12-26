package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	maxTitleHistoryEntries = 7
	maxTitleHistoryRunes   = 512

	settingTopicTitleHistoryBackfillV1 = "maintenance_topic_title_history_backfill_v1"
)

// isPlaceholderTopicTitle reports whether title is empty or a default placeholder
// that should not pollute historical topic title search records.
func isPlaceholderTopicTitle(title string) bool {
	s := strings.TrimSpace(title)
	if s == "" {
		return true
	}
	switch strings.ToLower(s) {
	case "新话题", "new topic", "untitled", "未命名话题":
		return true
	default:
		return false
	}
}

func flattenTopicTitle(raw string) string {
	return strings.Join(strings.Fields(raw), " ")
}

func parseTitleHistory(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	lines := strings.Split(raw, "\n")
	out := make([]string, 0, len(lines))
	seen := make(map[string]struct{}, len(lines))
	for _, line := range lines {
		t := flattenTopicTitle(line)
		if isPlaceholderTopicTitle(t) {
			continue
		}
		key := strings.ToLower(t)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, t)
	}
	return out
}

// appendTitleHistory records oldTitle into a bounded newline-separated history string.
// It keeps the earliest non-placeholder title plus the most recent distinct titles
// (excluding currentTitle), capped at maxTitleHistoryEntries and maxTitleHistoryRunes.
func appendTitleHistory(rawHistory, oldTitle, currentTitle string) string {
	entries := parseTitleHistory(rawHistory)
	oldClean := flattenTopicTitle(oldTitle)
	curKey := strings.ToLower(flattenTopicTitle(currentTitle))

	// Append oldTitle if meaningful and not identical to the new current title.
	if !isPlaceholderTopicTitle(oldClean) {
		entries = append(entries, oldClean)
	}

	// Deduplicate preserving first-seen order for earliest, while moving any later
	// duplicate of non-earliest entries to the end.
	var dedup []string
	seen := make(map[string]int, len(entries))
	for _, item := range entries {
		key := strings.ToLower(item)
		if key == curKey {
			continue
		}
		if idx, ok := seen[key]; ok {
			if idx == 0 {
				// Always keep the earliest title pinned at slot 0.
				continue
			}
			// Refresh recency for middle duplicates.
			copy(dedup[idx:], dedup[idx+1:])
			dedup[len(dedup)-1] = item
			for i := idx; i < len(dedup); i++ {
				seen[strings.ToLower(dedup[i])] = i
			}
			continue
		}
		seen[key] = len(dedup)
		dedup = append(dedup, item)
	}

	// Cap entry count while preserving slot 0 (earliest non-placeholder title).
	if len(dedup) > maxTitleHistoryEntries {
		keepTail := maxTitleHistoryEntries - 1
		trimmed := make([]string, 0, maxTitleHistoryEntries)
		trimmed = append(trimmed, dedup[0])
		trimmed = append(trimmed, dedup[len(dedup)-keepTail:]...)
		dedup = trimmed
	}

	// Cap total rune budget while preserving slot 0 when possible.
	for len(dedup) > 1 && utf8.RuneCountInString(strings.Join(dedup, "\n")) > maxTitleHistoryRunes {
		// Drop the oldest non-earliest entry (slot 1).
		dedup = append(dedup[:1], dedup[2:]...)
	}
	if len(dedup) == 1 && utf8.RuneCountInString(dedup[0]) > maxTitleHistoryRunes {
		r := []rune(dedup[0])
		dedup[0] = string(r[:maxTitleHistoryRunes])
	}
	return strings.Join(dedup, "\n")
}

// matchOldTitle returns the first historical title that matches all search terms.
func matchOldTitle(rawHistory string, terms []string) string {
	for _, candidate := range parseTitleHistory(rawHistory) {
		lower := strings.ToLower(candidate)
		matched := true
		for _, term := range terms {
			if !strings.Contains(lower, strings.ToLower(term)) {
				matched = false
				break
			}
		}
		if matched {
			return candidate
		}
	}
	return ""
}

func termsMatchAll(text string, terms []string) bool {
	lower := strings.ToLower(text)
	for _, term := range terms {
		if !strings.Contains(lower, strings.ToLower(term)) {
			return false
		}
	}
	return true
}

func titleConds(terms []string) []string {
	conds := make([]string, len(terms))
	for i := range terms {
		conds[i] = `LOWER(t.title) LIKE ? ESCAPE '\'`
	}
	return conds
}

func historyConds(terms []string) []string {
	conds := make([]string, len(terms))
	for i := range terms {
		conds[i] = `LOWER(t.title_history) LIKE ? ESCAPE '\'`
	}
	return conds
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
	type updateItem struct {
		topicID string
		history string
	}
	histories := make(map[string]string)
	initial := make(map[string]string)
	for rows.Next() {
		var tid, workTopicTitle, curTitle, curHistory string
		if err := rows.Scan(&tid, &workTopicTitle, &curTitle, &curHistory); err != nil {
			_ = rows.Close()
			return err
		}
		if _, ok := initial[tid]; !ok {
			initial[tid] = curHistory
			histories[tid] = curHistory
		}
		histories[tid] = appendTitleHistory(histories[tid], workTopicTitle, curTitle)
	}
	err = rows.Err()
	_ = rows.Close()
	if err != nil {
		return err
	}

	var updates []updateItem
	for tid, next := range histories {
		if next != initial[tid] {
			updates = append(updates, updateItem{topicID: tid, history: next})
		}
	}
	if len(updates) > 0 {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		for _, u := range updates {
			if _, err := tx.ExecContext(ctx, `UPDATE topics SET title_history = ? WHERE id = ?`, u.history, u.topicID); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return s.SetSetting(ctx, settingTopicTitleHistoryBackfillV1, "1")
}

func (s *Store) buildMessageRowIDUnionSQL(ctx context.Context, terms []string, hasAttCol bool) (unionSQL string, args []any, useUnion bool) {
	var ftsTerms, likeTerms []string
	for _, t := range terms {
		if utf8.RuneCountInString(t) >= 3 {
			ftsTerms = append(ftsTerms, t)
		} else {
			likeTerms = append(likeTerms, t)
		}
	}
	useFTS := len(ftsTerms) > 0 && s.hasMessagesFTS(ctx)

	var contentSelect string
	var contentArgs []any
	if useFTS {
		if len(likeTerms) == 0 {
			contentSelect = `SELECT rowid AS rid FROM messages_fts WHERE messages_fts MATCH ?`
			contentArgs = append(contentArgs, buildFTSTrigramQuery(ftsTerms))
		} else {
			likeConds := make([]string, 0, len(likeTerms))
			contentArgs = append(contentArgs, buildFTSTrigramQuery(ftsTerms))
			for _, lt := range likeTerms {
				likeConds = append(likeConds, `LOWER(m2.content) LIKE ? ESCAPE '\'`)
				contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(lt))+"%")
			}
			contentSelect = `SELECT f.rowid AS rid FROM messages_fts f JOIN messages m2 ON m2.rowid = f.rowid WHERE f.messages_fts MATCH ? AND ` + strings.Join(likeConds, " AND ")
		}
	} else {
		likeConds := make([]string, 0, len(terms))
		for _, t := range terms {
			likeConds = append(likeConds, `LOWER(content) LIKE ? ESCAPE '\'`)
			contentArgs = append(contentArgs, "%"+escapeLike(strings.ToLower(t))+"%")
		}
		contentSelect = `SELECT rowid AS rid FROM messages WHERE content != '' AND ` + strings.Join(likeConds, " AND ")
	}

	if !hasAttCol {
		return contentSelect, contentArgs, useFTS
	}

	attConds := []string{`attachments_json != '' AND attachments_json != '[]'`}
	attArgs := make([]any, 0, len(terms))
	for _, t := range terms {
		attConds = append(attConds, `LOWER(attachments_json) LIKE ? ESCAPE '\'`)
		attArgs = append(attArgs, "%"+escapeLike(strings.ToLower(t))+"%")
	}
	attSelect := `SELECT rowid AS rid FROM messages WHERE ` + strings.Join(attConds, " AND ")
	args = append(contentArgs, attArgs...)
	return contentSelect + ` UNION ` + attSelect, args, true
}

func (s *Store) searchMessagesGrouped(ctx context.Context, terms []string, opts SearchOptions, limit, perTopic int, hasAttCol, hasArchived bool) ([]MessageSearchHit, error) {
	if perTopic > 5 {
		perTopic = 5
	}
	unionSQL, unionArgs, _ := s.buildMessageRowIDUnionSQL(ctx, terms, hasAttCol)

	var filterWhere []string
	var filterArgs []any
	if hasAttCol {
		filterWhere = append(filterWhere, `(m.content != '' OR (m.attachments_json != '' AND m.attachments_json != '[]'))`)
	} else {
		filterWhere = append(filterWhere, `m.content != ''`)
	}
	filterWhere, filterArgs = s.appendMessageSearchFilters(ctx, filterWhere, filterArgs, opts, hasArchived)

	attSelect := `'[]'`
	if hasAttCol {
		attSelect = `m.attachments_json`
	}
	archivedSelect := `''`
	if hasArchived {
		archivedSelect = `t.archived_at`
	}

	sqlQuery := `WITH ids AS (` + unionSQL + `),
	ranked AS (
		SELECT m.rowid AS rid, m.topic_id, m.created_at, m.seq,
			COUNT(*) OVER w AS hit_count,
			ROW_NUMBER() OVER w AS rn,
			MAX(m.created_at) OVER (PARTITION BY m.topic_id) AS topic_latest_at
		FROM ids
		CROSS JOIN messages m ON m.rowid = ids.rid
		JOIN topics t ON t.id = m.topic_id
		WHERE ` + strings.Join(filterWhere, " AND ") + `
		WINDOW w AS (
			PARTITION BY m.topic_id
			ORDER BY m.created_at DESC, m.seq DESC, m.rowid DESC
			ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
		)
	),
	picked AS (
		SELECT rid, hit_count, rn, topic_latest_at, created_at, seq
		FROM ranked
		WHERE rn <= ?
		ORDER BY topic_latest_at DESC, created_at DESC, seq DESC, rid DESC
		LIMIT ?
	)
	SELECT m.topic_id, t.title, ` + archivedSelect + `, m.id, m.seq, m.channel, m.sender_type, m.sender_name,
		m.agent_id, m.recipient_agent_id, m.content, ` + attSelect + `, m.created_at, picked.hit_count
	FROM picked
	JOIN messages m ON m.rowid = picked.rid
	JOIN topics t ON t.id = m.topic_id
	ORDER BY picked.topic_latest_at DESC, picked.created_at DESC, picked.seq DESC, picked.rid DESC`

	args := make([]any, 0, len(unionArgs)+len(filterArgs)+2)
	args = append(args, unionArgs...)
	args = append(args, filterArgs...)
	args = append(args, perTopic, limit)

	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	hits, err := scanMessageSearchHitsWithCount(rows, terms)
	if err != nil {
		return nil, err
	}
	s.hydrateSearchHitProjects(ctx, hits)
	return hits, nil
}

func scanMessageSearchHitsWithCount(rows *sql.Rows, terms []string) ([]MessageSearchHit, error) {
	hits := []MessageSearchHit{}
	for rows.Next() {
		var h MessageSearchHit
		var archivedRaw, ch, st, content, attRaw, created string
		if err := rows.Scan(
			&h.TopicID, &h.TopicTitle, &archivedRaw, &h.MessageID, &h.Seq, &ch, &st, &h.SenderName,
			&h.AgentID, &h.RecipientAgentID, &content, &attRaw, &created, &h.TopicHitCount,
		); err != nil {
			return nil, err
		}
		h.Archived = strings.TrimSpace(archivedRaw) != ""
		if ch == "" {
			ch = string(ChannelPublic)
		}
		h.Channel = MessageChannel(ch)
		h.SenderType = SenderType(st)
		h.CreatedAt, _ = parseSearchTimestamp(created)
		h.Snippet = BuildSearchSnippet(formatSearchSnippetSource(content, attRaw), terms, 140)
		hits = append(hits, h)
	}
	return hits, rows.Err()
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
