package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

const approvalSelectCols = `
	a.id, a.topic_id, COALESCE(t.title, ''), a.source_message_id, a.card_message_id,
	a.agent_id, a.agent_name, a.kind, a.action_type, a.action_label,
	a.title, a.summary, a.payload_json, a.preview_json, a.options_json,
	a.allow_note, a.status, a.chosen_option, a.decision_reason,
	a.decided_by, a.decided_at, a.exec_status, a.exec_result_json,
	a.exec_summary, a.exec_error, a.exec_error_code, a.wake_policy, a.created_at, a.updated_at`

func validateApprovalFields(a Approval) error {
	if err := CheckMaxRunes("title", a.Title, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("actionType", a.ActionType, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("actionLabel", a.ActionLabel, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("summary", a.Summary, MaxPromptRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("decisionReason", a.DecisionReason, MaxSummaryRunes); err != nil {
		return err
	}
	for _, opt := range a.Options {
		if err := CheckMaxRunes("options.label", opt.Label, MaxTitleRunes); err != nil {
			return err
		}
		if err := CheckMaxRunes("options.description", opt.Description, MaxSummaryRunes); err != nil {
			return err
		}
	}
	for _, row := range a.Preview {
		if err := CheckMaxRunes("preview.label", row.Label, MaxTitleRunes); err != nil {
			return err
		}
		if err := CheckMaxRunes("preview.value", row.Value, MaxSummaryRunes); err != nil {
			return err
		}
	}
	return nil
}

// ActionFeedbackDraft is the built-in approval action for proposing a redacted
// feedback draft that opens the existing Settings → Feedback dialog for human review.
const ActionFeedbackDraft = "feedback.draft"

// ActionWindowsElevate is the built-in approval action for running a Windows
// command with UAC administrator privileges (single-shot or short-lived session).
const ActionWindowsElevate = "windows.elevate"

var (
	ErrApprovalPendingDuplicate = errors.New("pending approval already exists for topic")
	ErrApprovalTopicRejected    = errors.New("approval previously rejected for topic")
)

func (s *Store) CreateApproval(ctx context.Context, a Approval) (Approval, error) {
	if err := validateApprovalFields(a); err != nil {
		return Approval{}, err
	}
	now := s.nowUTC()
	if strings.TrimSpace(a.ID) == "" {
		a.ID = "apr_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	}
	if a.Kind == "" {
		a.Kind = ApprovalKindDecision
	}
	if a.Status == "" {
		a.Status = ApprovalPending
	}
	if a.ExecStatus == "" {
		a.ExecStatus = ApprovalExecNone
	}
	if a.WakePolicy == "" {
		if a.Kind == ApprovalKindDecision {
			a.WakePolicy = ApprovalWakeAlways
		} else {
			a.WakePolicy = ApprovalWakeOnReject
		}
	}
	if strings.TrimSpace(a.PayloadJSON) == "" {
		a.PayloadJSON = "{}"
	}
	if a.Preview == nil {
		a.Preview = []ApprovalPreviewRow{}
	}
	if a.Options == nil {
		a.Options = []ApprovalOption{}
	}
	a.CreatedAt = now
	a.UpdatedAt = now

	const insertCols = `
		INSERT INTO approvals (
			id, topic_id, source_message_id, card_message_id,
			agent_id, agent_name, kind, action_type, action_label,
			title, summary, payload_json, preview_json, options_json,
			allow_note, status, chosen_option, decision_reason,
			decided_by, decided_at, exec_status, exec_result_json,
			exec_summary, exec_error, wake_policy, created_at, updated_at
		)`
	args := []any{
		a.ID, a.TopicID, a.SourceMessageID, a.CardMessageID,
		a.AgentID, a.AgentName, string(a.Kind), a.ActionType, a.ActionLabel,
		a.Title, a.Summary, a.PayloadJSON, marshalJSON(a.Preview, "[]"), marshalJSON(a.Options, "[]"),
		boolToInt(a.AllowNote), string(a.Status), a.ChosenOption, a.DecisionReason,
		a.DecidedBy, "", string(a.ExecStatus), a.ExecResultJSON,
		a.ExecSummary, a.ExecError, string(a.WakePolicy),
		formatSortableTimestamp(now), formatSortableTimestamp(now),
	}
	var query string
	if a.ActionType == ActionFeedbackDraft {
		query = insertCols + `
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
			WHERE NOT EXISTS (
				SELECT 1 FROM approvals WHERE topic_id = ? AND action_type = ? AND status = 'pending'
			) AND NOT EXISTS (
				SELECT 1 FROM approvals WHERE topic_id = ? AND action_type = ? AND status = 'rejected'
			)`
		args = append(args, a.TopicID, ActionFeedbackDraft, a.TopicID, ActionFeedbackDraft)
	} else {
		query = insertCols + ` VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	}

	res, err := s.db.ExecContext(ctx, query, args...)
	if err != nil {
		return Approval{}, err
	}
	if a.ActionType == ActionFeedbackDraft {
		if n, _ := res.RowsAffected(); n == 0 {
			var pendingCount int
			if qErr := s.db.QueryRowContext(ctx,
				`SELECT COUNT(*) FROM approvals WHERE topic_id = ? AND action_type = ? AND status = 'pending'`,
				a.TopicID, ActionFeedbackDraft,
			).Scan(&pendingCount); qErr != nil {
				return Approval{}, qErr
			}
			if pendingCount > 0 {
				return Approval{}, ErrApprovalPendingDuplicate
			}
			return Approval{}, ErrApprovalTopicRejected
		}
	}
	return s.GetApproval(ctx, a.ID)
}

func (s *Store) GetApproval(ctx context.Context, id string) (Approval, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+approvalSelectCols+`
		FROM approvals a
		LEFT JOIN topics t ON t.id = a.topic_id
		WHERE a.id = ?`, id)
	a, err := scanApproval(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Approval{}, ErrNotFound
	}
	return a, err
}

// LatestAutoEvolutionApproval returns the newest successful auto evolution record
// for one target using the status/created index and bounded LIMIT 1.
func (s *Store) LatestAutoEvolutionApproval(ctx context.Context, actor, targetType, targetID string) (Approval, bool, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+approvalSelectCols+`
		FROM approvals a
		LEFT JOIN topics t ON t.id = a.topic_id
		WHERE a.status = 'approved' AND a.action_type = 'evolution.apply' AND a.decided_by = ?
		  AND a.exec_status = 'succeeded'
		  AND json_extract(a.payload_json, '$.targetType') = ?
		  AND json_extract(a.payload_json, '$.targetId') = ?
		ORDER BY a.created_at DESC, a.id DESC
		LIMIT 1`, actor, targetType, targetID)
	a, err := scanApproval(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Approval{}, false, nil
	}
	return a, err == nil, err
}

func (s *Store) SetApprovalCardMessage(ctx context.Context, id, cardMessageID string) error {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE approvals
		SET card_message_id = ?, updated_at = ?
		WHERE id = ?`, cardMessageID, now, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) ListApprovals(ctx context.Context, f ApprovalFilter) ([]Approval, error) {
	var conds []string
	var args []any

	if strings.TrimSpace(f.TopicID) != "" {
		conds = append(conds, "a.topic_id = ?")
		args = append(args, strings.TrimSpace(f.TopicID))
	}
	switch strings.TrimSpace(f.Status) {
	case "":
		conds = append(conds, "a.status != 'deferred'")
	case "pending":
		conds = append(conds, "a.status = 'pending'")
	case "handled":
		conds = append(conds, "a.status NOT IN ('pending', 'deferred')")
	default:
		conds = append(conds, "a.status = ?")
		args = append(args, strings.TrimSpace(f.Status))
	}
	if f.Kind != "" {
		conds = append(conds, "a.kind = ?")
		args = append(args, string(f.Kind))
	}

	q := `SELECT ` + approvalSelectCols + `
		FROM approvals a
		LEFT JOIN topics t ON t.id = a.topic_id`
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	if strings.TrimSpace(f.Status) == "handled" {
		q += " ORDER BY COALESCE(NULLIF(a.decided_at, ''), a.updated_at) DESC, a.created_at DESC"
	} else {
		q += " ORDER BY a.created_at DESC"
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 200
	}
	q += " LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := []Approval{}
	for rows.Next() {
		a, err := scanApproval(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// IsSkippedDecision also recognizes skips recorded by older clients.
func (a Approval) IsSkippedDecision() bool {
	return a.Kind == ApprovalKindDecision && (a.Status == ApprovalSkipped ||
		(a.Status == ApprovalRejected && strings.TrimSpace(a.DecisionReason) == ""))
}

// ResolveApprovalCAS atomically settles a pending approval.
// Returns changed=false when another caller already settled it.
func (s *Store) ResolveApprovalCAS(
	ctx context.Context,
	id string,
	nextStatus ApprovalStatus,
	chosenOption string,
	reason string,
	decidedBy, attention string,
) (Approval, bool, error) {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE approvals
		SET status = ?, chosen_option = ?, decision_reason = ?, decided_by = ?, decided_at = ?, updated_at = ?, attention_json = ?
		WHERE id = ? AND status = 'pending'`,
		string(nextStatus), strings.TrimSpace(chosenOption), strings.TrimSpace(reason),
		strings.TrimSpace(decidedBy), now, now, attention, id,
	)
	if err != nil {
		return Approval{}, false, err
	}
	n, _ := res.RowsAffected()
	a, err := s.GetApproval(ctx, id)
	if err != nil {
		return Approval{}, false, err
	}
	return a, n > 0, nil
}

// ActionEvolutionApply is the approval action type for protected memory/profile drafts.
// Mirrors engine.ActionEvolutionApply; defined here so store-level predicates do not import engine.
const ActionEvolutionApply = "evolution.apply"

// ExecErrorCodeVersionConflict marks an approved-but-failed card whose failure was a target
// version conflict (draft baseline went stale). Only these cards are reopenable.
const ExecErrorCodeVersionConflict = "version_conflict"

// legacyVersionConflictErrorMarkers are the human-readable error fragments the evolution
// handler and the profile/memory stores have always produced for version conflicts. They are
// used only when exec_error_code is empty (failures recorded before the column existed), so
// old cards are classified without relying on the code having been back-filled.
var legacyVersionConflictErrorMarkers = []string{
	"起草基线已过期",
	"成员画像已被更新",
	"记忆已被更新",
}

// IsVersionConflictFailure reports whether an approved-but-failed card failed because of a
// target version conflict. It prefers the structured ExecErrorCode and falls back to the known
// legacy error markers for rows written before the code column existed. Non-version failures
// (generic errors, missing targets, already-applied drafts) are never version conflicts.
func IsVersionConflictFailure(a Approval) bool {
	if a.Status != ApprovalApproved || a.ExecStatus != ApprovalExecFailed {
		return false
	}
	if code := strings.TrimSpace(a.ExecErrorCode); code != "" {
		return code == ExecErrorCodeVersionConflict
	}
	err := strings.TrimSpace(a.ExecError)
	for _, marker := range legacyVersionConflictErrorMarkers {
		if strings.Contains(err, marker) {
			return true
		}
	}
	return false
}

// IsReopenableEvolutionApproval reports whether an approval is an evolution.apply card that was
// approved but failed because of a version conflict. Only these cards are reopenable: the draft
// was never applied, re-applying it is idempotent, and the human must re-confirm against the
// latest target. Other failures (generic errors, already-applied drafts) and other action types
// (which may have side effects) keep the terminal "execution failed" state. The caller still
// needs the handler's eligibility check (target present, draft not applied) before reopening.
func IsReopenableEvolutionApproval(a Approval) bool {
	return a.Kind == ApprovalKindAction &&
		a.ActionType == ActionEvolutionApply &&
		IsVersionConflictFailure(a)
}

// IsReopenable reports whether a client may offer "review latest & re-confirm" for this card.
// It is derived on the server (never trusted from the client) and feeds the Reopenable JSON flag
// the UI uses for inbox placement, chips, counters and the reopen entry, so the client never has
// to parse exec_error (which is stripped for evolution cards anyway).
func (a Approval) IsReopenable() bool { return IsReopenableEvolutionApproval(a) }

// ReopenFailedApprovalCAS moves an approved-but-version-conflict evolution approval back to
// pending so a human can review the latest target state and re-confirm it. The CAS guard only
// matches evolution cards whose failure is a version conflict, so concurrent reopen/resolve
// attempts cannot both win and non-reopenable rows are never touched.
func (s *Store) ReopenFailedApprovalCAS(ctx context.Context, id string) (Approval, bool, error) {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE approvals
		SET status = 'pending',
		    chosen_option = '',
		    decision_reason = '',
		    decided_by = '',
		    decided_at = '',
		    exec_status = 'none',
		    exec_result_json = '',
		    exec_summary = '',
		    exec_error = '',
		    exec_error_code = '',
		    attention_json = '',
		    updated_at = ?
		WHERE id = ? AND status = 'approved' AND exec_status = 'failed' AND kind = 'action'
		  AND action_type = ?
		  AND (exec_error_code = ? OR (exec_error_code = '' AND (
		        exec_error LIKE '%起草基线已过期%' OR exec_error LIKE '%成员画像已被更新%' OR exec_error LIKE '%记忆已被更新%')))`,
		now, id, ActionEvolutionApply, ExecErrorCodeVersionConflict,
	)
	if err != nil {
		return Approval{}, false, err
	}
	n, _ := res.RowsAffected()
	a, err := s.GetApproval(ctx, id)
	if err != nil {
		return Approval{}, false, err
	}
	return a, n > 0, nil
}

// ListReopenableEvolutionApprovals returns every approved-but-version-conflict evolution card
// regardless of age, so old cards are never lost behind a recent-history LIMIT. Archived or
// deleted topics are excluded because their cards cannot be acted on. The predicate is the
// same one IsReopenableEvolutionApproval uses (structured code, or legacy error markers), so
// non-version failures never occupy the pending list.
func (s *Store) ListReopenableEvolutionApprovals(ctx context.Context) ([]Approval, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+approvalSelectCols+`
		FROM approvals a
		LEFT JOIN topics t ON t.id = a.topic_id
		WHERE a.status = 'approved' AND a.exec_status = 'failed' AND a.kind = 'action'
		  AND a.action_type = ?
		  AND COALESCE(t.archived_at, '') = ''
		  AND (a.exec_error_code = ? OR (a.exec_error_code = '' AND (
		        a.exec_error LIKE '%起草基线已过期%' OR a.exec_error LIKE '%成员画像已被更新%' OR a.exec_error LIKE '%记忆已被更新%')))
		ORDER BY a.created_at DESC`,
		ActionEvolutionApply, ExecErrorCodeVersionConflict)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []Approval
	for rows.Next() {
		a, err := scanApproval(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// CancelApprovalCAS atomically cancels a still-pending or deferred approval.
func (s *Store) CancelApprovalCAS(ctx context.Context, id, reason string) (Approval, bool, error) {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE approvals
		SET status = 'canceled', decision_reason = ?, decided_at = ?, updated_at = ?
		WHERE id = ? AND status IN ('pending', 'deferred')`,
		strings.TrimSpace(reason), now, now, id,
	)
	if err != nil {
		return Approval{}, false, err
	}
	n, _ := res.RowsAffected()
	a, err := s.GetApproval(ctx, id)
	if err != nil {
		return Approval{}, false, err
	}
	return a, n > 0, nil
}

// UpdateApprovalExecution records the outcome of running an action handler after approval.
func (s *Store) UpdateApprovalExecution(
	ctx context.Context,
	id string,
	execStatus ApprovalExecStatus,
	resultJSON string,
	execSummary string,
	execErr string,
) (Approval, error) {
	return s.UpdateApprovalExecutionWithCode(ctx, id, execStatus, resultJSON, execSummary, execErr, "")
}

// UpdateApprovalExecutionWithCode is UpdateApprovalExecution plus a machine-readable failure
// class (ExecErrorCode) so reopenability can be decided without parsing ExecError.
func (s *Store) UpdateApprovalExecutionWithCode(
	ctx context.Context,
	id string,
	execStatus ApprovalExecStatus,
	resultJSON string,
	execSummary string,
	execErr string,
	execErrCode string,
) (Approval, error) {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `
		UPDATE approvals
		SET exec_status = ?, exec_result_json = ?, exec_summary = ?, exec_error = ?, exec_error_code = ?, updated_at = ?
		WHERE id = ?`,
		string(execStatus), resultJSON, strings.TrimSpace(execSummary), strings.TrimSpace(execErr),
		strings.TrimSpace(execErrCode), now, id,
	)
	if err != nil {
		return Approval{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Approval{}, ErrNotFound
	}
	return s.GetApproval(ctx, id)
}

const ApprovalArchivedTopicCancelReason = "所属话题已归档，审批已自动取消"

// ArchiveTopicTx atomically archives a topic, clears its pending queue entries,
// resets queue pause state, advances its read watermark, and cancels all pending
// approvals belonging to the topic in one SQLite transaction. Any failure rolls
// back the entire transition so approvals are never canceled on a failed archive.
func (s *Store) ArchiveTopicTx(ctx context.Context, topicID string, archivedAt time.Time, cancelReason string) (Topic, []Approval, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return Topic{}, nil, ErrNotFound
	}
	if archivedAt.IsZero() {
		archivedAt = s.nowUTC()
	} else {
		archivedAt = archivedAt.UTC()
	}
	ts := formatSortableTimestamp(archivedAt)
	reason := strings.TrimSpace(cancelReason)
	if reason == "" {
		reason = ApprovalArchivedTopicCancelReason
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, `
		UPDATE topics
		SET archived_at = ?,
		    pinned = 0,
		    endless_mode = 0,
		    needs_reply_note = '',
		    status = ?,
		    status_note = '',
		    queue_paused = 0,
		    queue_pause_reason = '',
		    queue_revision = queue_revision + 1,
		    last_read_seq = COALESCE((SELECT MAX(seq) FROM messages WHERE topic_id = ? AND status != ?), 0),
		    manual_unread = 0,
		    updated_at = ?
		WHERE id = ?`,
		ts, string(TopicIdle), topicID, string(StatusStreaming), ts, topicID,
	)
	if err != nil {
		return Topic{}, nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Topic{}, nil, ErrNotFound
	}

	if _, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE topic_id = ?`, topicID); err != nil {
		return Topic{}, nil, err
	}

	updRes, err := tx.ExecContext(ctx, `
		UPDATE approvals
		SET status = 'canceled',
		    decision_reason = ?,
		    decided_by = 'system',
		    decided_at = ?,
		    updated_at = ?
		WHERE topic_id = ? AND status IN ('pending', 'deferred')`,
		reason, ts, ts, topicID,
	)
	if err != nil {
		return Topic{}, nil, err
	}
	canceledCount, _ := updRes.RowsAffected()

	if err := tx.Commit(); err != nil {
		return Topic{}, nil, err
	}

	updatedTopic, err := s.GetTopic(ctx, topicID)
	if err != nil {
		return Topic{}, nil, err
	}

	var canceledApprovals []Approval
	if canceledCount > 0 {
		rows, qErr := s.db.QueryContext(ctx, `
			SELECT `+approvalSelectCols+`
			FROM approvals a
			LEFT JOIN topics t ON t.id = a.topic_id
			WHERE a.topic_id = ? AND a.status = 'canceled' AND a.decided_at = ?
			ORDER BY a.created_at ASC`,
			topicID, ts,
		)
		if qErr == nil {
			defer rows.Close()
			for rows.Next() {
				if apr, sErr := scanApproval(rows); sErr == nil {
					canceledApprovals = append(canceledApprovals, apr)
				}
			}
		}
	}
	return updatedTopic, canceledApprovals, nil
}

func (s *Store) CountPendingApprovalsByTopic(ctx context.Context, topicID string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM approvals WHERE topic_id = ? AND status = 'pending'`, topicID).Scan(&n)
	return n, err
}

func sqlInPlaceholders(ids []string) (string, []any) {
	args := make([]any, 0, len(ids))
	for _, s := range ids {
		if t := strings.TrimSpace(s); t != "" {
			args = append(args, t)
		}
	}
	if len(args) == 0 {
		return "", nil
	}
	return strings.Repeat("?,", len(args)-1) + "?", args
}

func (s *Store) ListDeferredApprovalIDsByMessages(ctx context.Context, topicID, agentID string, sourceMsgIDs []string) ([]string, error) {
	ph, idArgs := sqlInPlaceholders(sourceMsgIDs)
	if topicID == "" || ph == "" {
		return nil, nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id FROM approvals
		WHERE topic_id = ? AND agent_id = ? AND status = 'deferred'
		  AND source_message_id IN (`+ph+`)
		ORDER BY created_at ASC, id ASC`, append([]any{topicID, agentID}, idArgs...)...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// PublishDeferredApprovalCAS atomically promotes a staged deferred decision card to pending
// only while the approval is still deferred and its topic is neither archived nor in endless mode.
func (s *Store) PublishDeferredApprovalCAS(ctx context.Context, id, finalSourceMsgID string) (Approval, bool, error) {
	now := formatSortableTimestamp(s.nowUTC())
	src := strings.TrimSpace(finalSourceMsgID)
	res, err := s.db.ExecContext(ctx, `
		UPDATE approvals
		SET status = 'pending',
		    source_message_id = CASE WHEN ? != '' THEN ? ELSE source_message_id END,
		    updated_at = ?
		WHERE id = ? AND status = 'deferred'
		  AND EXISTS (
		    SELECT 1 FROM topics WHERE id = approvals.topic_id AND archived_at = '' AND endless_mode = 0
		  )`, src, src, now, id)
	if err != nil {
		return Approval{}, false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Approval{}, false, nil
	}
	a, err := s.GetApproval(ctx, id)
	return a, true, err
}

func (s *Store) DeleteDeferredApprovalsByMessages(ctx context.Context, topicID string, sourceMsgIDs []string) error {
	ph, idArgs := sqlInPlaceholders(sourceMsgIDs)
	if topicID == "" || ph == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `
		DELETE FROM approvals
		WHERE topic_id = ? AND status = 'deferred'
		  AND source_message_id IN (`+ph+`)`, append([]any{topicID}, idArgs...)...)
	return err
}

func (s *Store) DeleteOrphanDeferredApprovals(ctx context.Context, keepSourceMsgIDs []string) error {
	q := `DELETE FROM approvals WHERE status = 'deferred'
		AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = approvals.source_message_id AND m.status = 'streaming')`
	ph, args := sqlInPlaceholders(keepSourceMsgIDs)
	if ph != "" {
		q += ` AND source_message_id NOT IN (` + ph + `)`
	}
	_, err := s.db.ExecContext(ctx, q, args...)
	return err
}

func scanApproval(r scanner) (Approval, error) {
	var a Approval
	var kindRaw, statusRaw, execRaw, wakeRaw, previewRaw, optionsRaw, decidedRaw, createdRaw, updatedRaw string
	var allowNote int
	err := r.Scan(
		&a.ID, &a.TopicID, &a.TopicTitle, &a.SourceMessageID, &a.CardMessageID,
		&a.AgentID, &a.AgentName, &kindRaw, &a.ActionType, &a.ActionLabel,
		&a.Title, &a.Summary, &a.PayloadJSON, &previewRaw, &optionsRaw,
		&allowNote, &statusRaw, &a.ChosenOption, &a.DecisionReason,
		&a.DecidedBy, &decidedRaw, &execRaw, &a.ExecResultJSON,
		&a.ExecSummary, &a.ExecError, &a.ExecErrorCode, &wakeRaw, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return Approval{}, err
	}
	a.Kind = ApprovalKind(kindRaw)
	a.Status = ApprovalStatus(statusRaw)
	a.ExecStatus = ApprovalExecStatus(execRaw)
	a.WakePolicy = ApprovalWakePolicy(wakeRaw)
	a.AllowNote = allowNote != 0
	a.Preview = []ApprovalPreviewRow{}
	if previewRaw != "" && previewRaw != "[]" {
		unmarshalJSON(previewRaw, &a.Preview)
	}
	a.Options = []ApprovalOption{}
	if optionsRaw != "" && optionsRaw != "[]" {
		unmarshalJSON(optionsRaw, &a.Options)
	}
	if strings.TrimSpace(decidedRaw) != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, decidedRaw); pErr == nil {
			a.DecidedAt = &parsed
		}
	}
	a.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	a.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return a, nil
}

// UpdateApprovalResultCAS replaces exec_result_json when the approval is still
// approved + succeeded and its result JSON is unchanged.
func (s *Store) UpdateApprovalResultCAS(ctx context.Context, id, expectedResultJSON, nextResultJSON string) (Approval, bool, error) {
	now := formatSortableTimestamp(s.nowUTC())
	res, err := s.db.ExecContext(ctx, `UPDATE approvals SET exec_result_json = ?, updated_at = ?
		WHERE id = ? AND status = 'approved' AND exec_status = 'succeeded' AND exec_result_json = ?`,
		nextResultJSON, now, id, expectedResultJSON)
	if err != nil {
		return Approval{}, false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Approval{}, false, nil
	}
	approval, err := s.GetApproval(ctx, id)
	return approval, true, err
}

// CoveredEvolutionApprovals returns only pending drafts whose entire field set is replaced.
func (s *Store) CoveredEvolutionApprovals(ctx context.Context, raw string) ([]string, error) {
	type target struct {
		TargetType, TargetID, Field string
		Changes                     map[string]json.RawMessage
	}
	var next target
	if err := json.Unmarshal([]byte(raw), &next); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, payload_json FROM approvals
		WHERE status = 'pending' AND action_type = 'evolution.apply'
		  AND json_extract(payload_json, '$.targetType') = ?
		  AND json_extract(payload_json, '$.targetId') = ?`, next.TargetType, next.TargetID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id, payload string
		if err := rows.Scan(&id, &payload); err != nil {
			return nil, err
		}
		var old target
		if err := json.Unmarshal([]byte(payload), &old); err != nil {
			return nil, err
		}
		if len(old.Changes) == 0 {
			old.Changes = map[string]json.RawMessage{old.Field: nil}
		}
		matched := 0
		for field := range old.Changes {
			if field == next.Field || next.Changes[field] != nil {
				matched++
			}
		}
		if matched == len(old.Changes) {
			ids = append(ids, id)
		} else if matched > 0 {
			return nil, errors.New("与待批画像部分重叠，请合并原稿后重新提交")
		}
	}
	return ids, rows.Err()
}

type ApprovalAttention struct {
	VisibleMS        *int64 `json:"visibleMs"`
	WorkOpened       *bool  `json:"workOpened,omitempty"`
	ActiveTopics     int    `json:"activeTopics"`
	PendingApprovals int    `json:"pendingApprovals"`
}

func (s *Store) CountOtherPendingApprovals(ctx context.Context, id string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM approvals WHERE status='pending' AND id<>?`, id).Scan(&n)
	return n, err
}

type ApprovalAttentionSummary struct {
	Kind, Load                                                string
	Total, Valid, Unknown, Short, Recommended, Hits, Unopened int
}

func (s *Store) SummarizeApprovalAttention(ctx context.Context, days, limit int) ([]ApprovalAttentionSummary, error) {
	// A read-only CLI can be newer than the running server.
	sample := "NULL"
	if s.hasTableColumn(ctx, "approvals", "attention_json") {
		sample = "nullif(attention_json,'')"
	}
	rows, err := s.db.QueryContext(ctx, `WITH recent AS (
 SELECT kind, preview_json, options_json, chosen_option, `+sample+` AS sample FROM approvals
 WHERE decided_at >= ? AND status NOT IN ('pending','deferred','canceled') AND decided_by <> 'system:evolution-auto'
 ORDER BY decided_at DESC LIMIT ?
 ), cards AS (
 SELECT CASE WHEN kind='action' THEN 'action'
 WHEN EXISTS (SELECT 1 FROM json_each(preview_json) WHERE value->>'tone'='risk') THEN 'risk' ELSE 'decision' END AS bucket,
 sample->>'visibleMs' AS ms, sample->>'activeTopics' AS active, sample->>'workOpened' AS opened,
 EXISTS (SELECT 1 FROM json_each(options_json) WHERE value->>'recommended'=1) AS rec,
 EXISTS (SELECT 1 FROM json_each(options_json) WHERE value->>'recommended'=1 AND value->>'label'=chosen_option) AS hit
 FROM recent)
 SELECT bucket, CASE WHEN active IS NULL THEN '?' WHEN active>=4 THEN '4+' ELSE '0-3' END,
 count(*),count(ms),count(*)-count(ms),count(*) FILTER(WHERE ms<3000),sum(rec),sum(hit),count(*) FILTER(WHERE opened=0)
 FROM cards GROUP BY 1,2 ORDER BY 1,2`, formatSortableTimestamp(s.nowUTC().AddDate(0, 0, -days)), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []ApprovalAttentionSummary{}
	for rows.Next() {
		var r ApprovalAttentionSummary
		if err := rows.Scan(&r.Kind, &r.Load, &r.Total, &r.Valid, &r.Unknown, &r.Short, &r.Recommended, &r.Hits, &r.Unopened); err != nil {
			return nil, err
		}
		result = append(result, r)
	}
	return result, rows.Err()
}
