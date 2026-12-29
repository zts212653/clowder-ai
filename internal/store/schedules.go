package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

const scheduleSelectCols = `
	id, name, cron_expr, timezone, prompt, check_cmd, check_timeout_sec,
	agent_ids_json, project_paths_json,
	topic_mode, topic_id, fresh_session, silent, enabled, last_run_at, last_status, last_error,
	last_topic_id, last_check_at, last_check_status, last_check_summary,
	next_run_at, created_at, updated_at`

const scheduleRunsSummaryQuery = `
	WITH target_runs AS (
		SELECT
			m.id,
			m.topic_id,
			m.seq,
			COALESCE(t.title, '') AS topic_title,
			COALESCE(t.status, 'idle') AS topic_status,
			m.schedule_meta_json,
			m.created_at,
			COALESCE((
				SELECT MIN(n.seq) FROM messages n
				WHERE n.topic_id = m.topic_id
				  AND n.seq > m.seq
				  AND n.sender_type = 'schedule'
			), 0) AS next_sched_seq
		FROM messages m
		JOIN topics t ON t.id = m.topic_id
		WHERE m.sender_type = 'schedule'
		  AND json_valid(m.schedule_meta_json)
		  AND json_extract(m.schedule_meta_json, '$.scheduleId') = ?
		ORDER BY m.created_at DESC, m.seq DESC
		LIMIT ?
	)
	SELECT
		tr.id,
		tr.topic_id,
		tr.topic_title,
		tr.topic_status,
		tr.schedule_meta_json,
		tr.created_at,
		tr.next_sched_seq,
		(
			SELECT COUNT(*) FROM messages r
			WHERE r.topic_id = tr.topic_id
			  AND r.seq > tr.seq
			  AND (tr.next_sched_seq = 0 OR r.seq < tr.next_sched_seq)
			  AND (r.channel = '' OR r.channel = 'public')
			  AND r.sender_type = 'agent'
		) AS reply_count,
		(
			SELECT COUNT(*) FROM messages r
			WHERE r.topic_id = tr.topic_id
			  AND r.seq > tr.seq
			  AND (tr.next_sched_seq = 0 OR r.seq < tr.next_sched_seq)
			  AND (r.channel = '' OR r.channel = 'public')
			  AND r.sender_type = 'agent'
			  AND r.status = 'streaming'
		) AS streaming_count,
		COALESCE((
			SELECT r.status FROM messages r
			WHERE r.topic_id = tr.topic_id
			  AND r.seq > tr.seq
			  AND (tr.next_sched_seq = 0 OR r.seq < tr.next_sched_seq)
			  AND (r.channel = '' OR r.channel = 'public')
			  AND r.sender_type = 'agent'
			ORDER BY r.seq DESC
			LIMIT 1
		), '') AS last_reply_status,
		COALESCE((
			SELECT r.content FROM messages r
			WHERE r.topic_id = tr.topic_id
			  AND r.seq > tr.seq
			  AND (tr.next_sched_seq = 0 OR r.seq < tr.next_sched_seq)
			  AND (r.channel = '' OR r.channel = 'public')
			  AND r.sender_type = 'agent'
			  AND trim(r.content) != ''
			ORDER BY r.seq DESC
			LIMIT 1
		), '') AS last_reply_content,
		COALESCE((
			SELECT r.error_text FROM messages r
			WHERE r.topic_id = tr.topic_id
			  AND r.seq > tr.seq
			  AND (tr.next_sched_seq = 0 OR r.seq < tr.next_sched_seq)
			  AND (r.channel = '' OR r.channel = 'public')
			  AND r.sender_type = 'agent'
			  AND r.status = 'error'
			  AND trim(r.error_text) != ''
			ORDER BY r.seq DESC
			LIMIT 1
		), '') AS last_error_text
	FROM target_runs tr
	ORDER BY tr.created_at DESC, tr.seq DESC`

func scanSchedule(r scanner) (Schedule, error) {
	var s Schedule
	var agentIDsRaw, projectPathsRaw, topicModeRaw string
	var freshInt, silentInt, enabledInt int
	var lastRunRaw, lastCheckRaw, nextRunRaw, createdRaw, updatedRaw string

	err := r.Scan(
		&s.ID, &s.Name, &s.CronExpr, &s.Timezone, &s.Prompt, &s.CheckCmd, &s.CheckTimeoutSec,
		&agentIDsRaw, &projectPathsRaw,
		&topicModeRaw, &s.TopicID, &freshInt, &silentInt, &enabledInt, &lastRunRaw, &s.LastStatus, &s.LastError,
		&s.LastTopicID, &lastCheckRaw, &s.LastCheckStatus, &s.LastCheckSummary,
		&nextRunRaw, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return Schedule{}, err
	}
	s.AgentIDs = []string{}
	s.ProjectPaths = []string{}
	unmarshalJSON(agentIDsRaw, &s.AgentIDs)
	unmarshalJSON(projectPathsRaw, &s.ProjectPaths)
	if topicModeRaw == string(ScheduleTopicNew) {
		s.TopicMode = ScheduleTopicNew
	} else {
		s.TopicMode = ScheduleTopicReuse
	}
	if s.CheckTimeoutSec <= 0 {
		s.CheckTimeoutSec = 30
	}
	s.FreshSession = freshInt != 0
	s.Silent = silentInt != 0
	s.Enabled = enabledInt != 0
	if lastRunRaw != "" {
		if t, pErr := time.Parse(time.RFC3339Nano, lastRunRaw); pErr == nil {
			s.LastRunAt = &t
		}
	}
	if lastCheckRaw != "" {
		if t, pErr := time.Parse(time.RFC3339Nano, lastCheckRaw); pErr == nil {
			s.LastCheckAt = &t
		}
	}
	if nextRunRaw != "" {
		if t, pErr := time.Parse(time.RFC3339Nano, nextRunRaw); pErr == nil {
			s.NextRunAt = &t
		}
	}
	s.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	s.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return s, nil
}

func formatOptTime(t *time.Time) string {
	if t == nil || t.IsZero() {
		return ""
	}
	return formatSortableTimestamp(*t)
}

func normalizeScheduleDefaults(s *Schedule) {
	if strings.TrimSpace(s.Timezone) == "" {
		s.Timezone = "Asia/Shanghai"
	}
	if s.TopicMode != ScheduleTopicNew {
		s.TopicMode = ScheduleTopicReuse
	}
	s.TopicID = strings.TrimSpace(s.TopicID)
	if s.TopicMode == ScheduleTopicNew {
		s.TopicID = ""
	}
	s.CheckCmd = strings.TrimSpace(s.CheckCmd)
	if s.CheckTimeoutSec <= 0 {
		s.CheckTimeoutSec = 30
	} else if s.CheckTimeoutSec > 300 {
		s.CheckTimeoutSec = 300
	}
	if s.AgentIDs == nil {
		s.AgentIDs = []string{}
	}
	if s.ProjectPaths == nil {
		s.ProjectPaths = []string{}
	}
}

func validateScheduleFields(sched Schedule) error {
	if err := CheckMaxRunes("name", sched.Name, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxBytes("prompt", sched.Prompt, MaxSchedulePromptBytes); err != nil {
		return err
	}
	if err := CheckMaxBytes("checkCmd", sched.CheckCmd, MaxCheckCmdBytes); err != nil {
		return err
	}
	return nil
}

func (s *Store) CreateSchedule(ctx context.Context, sched Schedule) (Schedule, error) {
	if err := validateScheduleFields(sched); err != nil {
		return Schedule{}, err
	}
	now := s.nowUTC()
	if strings.TrimSpace(sched.ID) == "" {
		sched.ID = uuid.NewString()
	}
	normalizeScheduleDefaults(&sched)
	sched.CreatedAt = now
	sched.UpdatedAt = now

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO schedules (
			id, name, cron_expr, timezone, prompt, check_cmd, check_timeout_sec,
			agent_ids_json, project_paths_json,
			topic_mode, topic_id, fresh_session, silent, enabled, last_run_at, last_status, last_error,
			last_topic_id, last_check_at, last_check_status, last_check_summary,
			next_run_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		sched.ID, strings.TrimSpace(sched.Name), strings.TrimSpace(sched.CronExpr), strings.TrimSpace(sched.Timezone),
		sched.Prompt, sched.CheckCmd, sched.CheckTimeoutSec,
		marshalJSON(sched.AgentIDs, "[]"), marshalJSON(sched.ProjectPaths, "[]"),
		string(sched.TopicMode), strings.TrimSpace(sched.TopicID), boolToInt(sched.FreshSession), boolToInt(sched.Silent), boolToInt(sched.Enabled),
		formatOptTime(sched.LastRunAt), sched.LastStatus, sched.LastError, strings.TrimSpace(sched.LastTopicID),
		formatOptTime(sched.LastCheckAt), sched.LastCheckStatus, sched.LastCheckSummary,
		formatOptTime(sched.NextRunAt), formatSortableTimestamp(now), formatSortableTimestamp(now),
	)
	if err != nil {
		return Schedule{}, err
	}
	return s.GetSchedule(ctx, sched.ID)
}

func (s *Store) GetSchedule(ctx context.Context, id string) (Schedule, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+scheduleSelectCols+` FROM schedules WHERE id = ?`, id)
	sched, err := scanSchedule(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Schedule{}, ErrNotFound
	}
	return sched, err
}

func (s *Store) ListSchedules(ctx context.Context) ([]Schedule, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+scheduleSelectCols+` FROM schedules ORDER BY enabled DESC, created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Schedule{}
	for rows.Next() {
		sc, err := scanSchedule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sc)
	}
	return out, rows.Err()
}

func (s *Store) UpdateSchedule(ctx context.Context, sched Schedule) (Schedule, error) {
	if err := validateScheduleFields(sched); err != nil {
		return Schedule{}, err
	}
	normalizeScheduleDefaults(&sched)
	sched.UpdatedAt = s.nowUTC()

	_, err := s.db.ExecContext(ctx, `
		UPDATE schedules SET
			name = ?, cron_expr = ?, timezone = ?, prompt = ?, check_cmd = ?, check_timeout_sec = ?,
			agent_ids_json = ?, project_paths_json = ?,
			topic_mode = ?, topic_id = ?, fresh_session = ?, silent = ?, enabled = ?,
			last_check_status = CASE WHEN check_cmd != '' AND ? = '' THEN '' ELSE last_check_status END,
			last_check_summary = CASE WHEN check_cmd != '' AND ? = '' THEN '' ELSE last_check_summary END,
			next_run_at = ?, updated_at = ?
		WHERE id = ?`,
		strings.TrimSpace(sched.Name), strings.TrimSpace(sched.CronExpr), strings.TrimSpace(sched.Timezone),
		sched.Prompt, sched.CheckCmd, sched.CheckTimeoutSec,
		marshalJSON(sched.AgentIDs, "[]"), marshalJSON(sched.ProjectPaths, "[]"),
		string(sched.TopicMode), strings.TrimSpace(sched.TopicID), boolToInt(sched.FreshSession), boolToInt(sched.Silent), boolToInt(sched.Enabled),
		sched.CheckCmd, sched.CheckCmd, formatOptTime(sched.NextRunAt), formatSortableTimestamp(sched.UpdatedAt), sched.ID,
	)
	if err != nil {
		return Schedule{}, err
	}
	return s.GetSchedule(ctx, sched.ID)
}

func (s *Store) ClearScheduleError(ctx context.Context, id string) (Schedule, error) {
	_, err := s.db.ExecContext(ctx, `
		UPDATE schedules SET
			last_status = CASE WHEN last_status = 'error' THEN '' ELSE last_status END,
			last_error = CASE WHEN last_status = 'error' THEN '' ELSE last_error END,
			last_check_status = CASE WHEN last_check_status = 'error' THEN '' ELSE last_check_status END,
			last_check_summary = CASE WHEN last_check_status = 'error' THEN '' ELSE last_check_summary END,
			updated_at = ?
		WHERE id = ? AND last_status != 'running' AND (last_status = 'error' OR last_check_status = 'error')`,
		formatSortableTimestamp(s.nowUTC()), id)
	if err != nil {
		return Schedule{}, err
	}
	return s.GetSchedule(ctx, id)
}

// ClaimScheduleTick atomically advances next_run_at from prevNextRun to newNextRun
// when enabled = 1 so duplicate ticks never fire the same slot twice.
func (s *Store) ClaimScheduleTick(ctx context.Context, id string, prevNextRun, newNextRun time.Time) (bool, error) {
	now := s.nowUTC()
	res, err := s.db.ExecContext(ctx, `
		UPDATE schedules
		SET next_run_at = ?, updated_at = ?
		WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
		formatSortableTimestamp(newNextRun), formatSortableTimestamp(now),
		id, formatSortableTimestamp(prevNextRun),
	)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) UpdateScheduleRunState(ctx context.Context, id string, lastRunAt *time.Time, lastStatus, lastError, lastTopicID, boundTopicID string) error {
	now := formatSortableTimestamp(s.nowUTC())
	if lastRunAt != nil {
		_, err := s.db.ExecContext(ctx, `
			UPDATE schedules
			SET last_run_at = ?, last_status = ?, last_error = ?, last_topic_id = ?,
				topic_id = CASE WHEN ? != '' THEN ? ELSE topic_id END,
				updated_at = ?
			WHERE id = ?`,
			formatOptTime(lastRunAt), lastStatus, lastError, lastTopicID,
			boundTopicID, boundTopicID, now, id,
		)
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE schedules
		SET last_status = ?, last_error = ?, last_topic_id = CASE WHEN ? != '' THEN ? ELSE last_topic_id END,
			topic_id = CASE WHEN ? != '' THEN ? ELSE topic_id END,
			updated_at = ?
		WHERE id = ?`,
		lastStatus, lastError, lastTopicID, lastTopicID,
		boundTopicID, boundTopicID, now, id,
	)
	return err
}

// SettleRunningScheduleByTopic atomically transitions schedules currently in
// last_status = 'running' for topicID to 'ok', 'interrupted', or 'error' only
// when the topic's persisted status in the topics table is no longer 'working'.
func (s *Store) SettleRunningScheduleByTopic(ctx context.Context, topicID string) (int64, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return 0, nil
	}
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE schedules
		SET last_status = CASE
				WHEN (SELECT status FROM topics WHERE id = schedules.last_topic_id) = ? THEN 'error'
				WHEN (
					SELECT r.status FROM messages r
					WHERE r.topic_id = schedules.last_topic_id
					  AND (r.channel = '' OR r.channel = 'public')
					  AND r.sender_type = 'agent'
					  AND r.seq > COALESCE((
							SELECT MAX(sm.seq) FROM messages sm
							WHERE sm.topic_id = schedules.last_topic_id
							  AND sm.sender_type = 'schedule'
							  AND json_valid(sm.schedule_meta_json)
							  AND json_extract(sm.schedule_meta_json, '$.scheduleId') = schedules.id
					  ), 0)
					ORDER BY r.seq DESC
					LIMIT 1
				) = ? THEN 'interrupted'
				ELSE 'ok'
			END,
			last_error = CASE
				WHEN (SELECT status FROM topics WHERE id = schedules.last_topic_id) = ? THEN COALESCE((SELECT status_note FROM topics WHERE id = schedules.last_topic_id), '')
				ELSE ''
			END,
			updated_at = ?
		WHERE last_status = 'running'
		  AND last_topic_id = ?
		  AND NOT EXISTS (
				SELECT 1 FROM topics t
				WHERE t.id = schedules.last_topic_id
				  AND t.status = ?
		  )`,
		string(TopicError),
		string(StatusInterrupted),
		string(TopicError),
		now,
		topicID,
		string(TopicWorking),
	)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// SettleUnboundRunningSchedule atomically settles an orphaned running schedule
// only when it is still in last_status = 'running' with an empty last_topic_id,
// preventing a stale pre-bind snapshot from overwriting an actively bound run.
func (s *Store) SettleUnboundRunningSchedule(ctx context.Context, id string) (int64, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return 0, nil
	}
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE schedules
		SET last_status = 'ok', last_error = '', updated_at = ?
		WHERE id = ?
		  AND last_status = 'running'
		  AND COALESCE(last_topic_id, '') = ''`,
		now, id,
	)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *Store) UpdateScheduleCheckState(ctx context.Context, id string, checkAt time.Time, status, summary string) error {
	now := formatSortableTimestamp(s.nowUTC())
	t := checkAt.UTC()
	_, err := s.db.ExecContext(ctx, `
		UPDATE schedules
		SET last_check_at = ?, last_check_status = ?, last_check_summary = ?, updated_at = ?
		WHERE id = ?`,
		formatOptTime(&t), status, summary, now, id,
	)
	return err
}

func (s *Store) DeleteSchedule(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, `DELETE FROM schedules WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	if _, err := tx.ExecContext(ctx, `UPDATE topics SET schedule_id = '' WHERE schedule_id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

// ListScheduleRuns returns recent triggers for a schedule derived directly from persisted messages & topics.
func (s *Store) ListScheduleRuns(ctx context.Context, scheduleID string, limit int) ([]ScheduleRunSummary, error) {
	if limit <= 0 {
		limit = 15
	}
	if limit > 50 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx, scheduleRunsSummaryQuery, scheduleID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ScheduleRunSummary{}
	for rows.Next() {
		item, err := scanScheduleRunSummary(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func scanScheduleRunSummary(rows *sql.Rows) (ScheduleRunSummary, error) {
	var item ScheduleRunSummary
	var metaRaw, createdRaw, lastReplyStatus, lastReplyContent, lastErrorText string
	var topicStatusRaw string
	var nextSchedSeq, replyCount, streamingCount int
	if err := rows.Scan(
		&item.MessageID, &item.TopicID, &item.TopicTitle, &topicStatusRaw,
		&metaRaw, &createdRaw, &nextSchedSeq, &replyCount, &streamingCount,
		&lastReplyStatus, &lastReplyContent, &lastErrorText,
	); err != nil {
		return ScheduleRunSummary{}, err
	}
	item.TopicState = TopicStatus(topicStatusRaw)
	if metaRaw != "" {
		var sm ScheduleMeta
		unmarshalJSON(metaRaw, &sm)
		item.Manual = sm.Manual
	}
	item.TriggeredAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	isLatestInTopic := nextSchedSeq == 0
	switch {
	case streamingCount > 0 || (replyCount == 0 && isLatestInTopic && item.TopicState == TopicWorking):
		item.Status = "running"
		item.Summary = "成员正在执行…"
	case lastReplyStatus == string(StatusError) || (replyCount == 0 && isLatestInTopic && item.TopicState == TopicError):
		item.Status = "error"
		item.Summary = firstLineExcerpt(lastErrorText, 120)
		if item.Summary == "" {
			item.Summary = "执行出错，请在话题中查看"
		}
	case lastReplyStatus == string(StatusInterrupted):
		item.Status = "interrupted"
		excerpt := firstLineExcerpt(lastReplyContent, 110)
		if excerpt != "" {
			item.Summary = "已中断 · " + excerpt
		} else {
			item.Summary = "执行已中断"
		}
	default:
		item.Status = "ok"
		item.Summary = firstLineExcerpt(lastReplyContent, 120)
		if item.Summary == "" {
			item.Summary = "已触发"
		}
	}
	return item, nil
}

func firstLineExcerpt(text string, maxRunes int) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		runes := []rune(line)
		if len(runes) > maxRunes {
			return string(runes[:maxRunes]) + "…"
		}
		return line
	}
	return ""
}
