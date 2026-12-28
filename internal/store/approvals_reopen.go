package store

import (
	"context"
	"strings"
)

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
	"memory version conflict",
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
		  AND `+versionConflictSQL(""),
		append([]any{now, id, ActionEvolutionApply}, versionConflictSQLArgs()...)...,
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

// versionConflictSQL renders the version-conflict predicate for the approvals table aliased as
// `alias`: the structured code, or (for rows predating the column) any known legacy error
// marker. It mirrors IsVersionConflictFailure so SQL CAS guards and Go classification agree.
// Placeholders are in the order returned by versionConflictSQLArgs.
func versionConflictSQL(alias string) string {
	col := func(name string) string {
		if alias == "" {
			return name
		}
		return alias + "." + name
	}
	likes := make([]string, 0, len(legacyVersionConflictErrorMarkers))
	for range legacyVersionConflictErrorMarkers {
		likes = append(likes, col("exec_error")+" LIKE ?")
	}
	legacy := col("exec_error_code") + " = '' AND (" + strings.Join(likes, " OR ") + ")"
	return "(" + col("exec_error_code") + " = ? OR " + legacy + ")"
}

func versionConflictSQLArgs() []any {
	args := []any{ExecErrorCodeVersionConflict}
	for _, m := range legacyVersionConflictErrorMarkers {
		args = append(args, "%"+m+"%")
	}
	return args
}

// ListInboxCandidates limits normal pending cards separately so older failed proposals
// remain discoverable. Keep one query and one scan; classify legacy errors in Go.
func (s *Store) ListInboxCandidates(ctx context.Context) ([]Approval, error) {
	const q = `SELECT ` + approvalSelectCols + ` FROM (
		SELECT * FROM (SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 200)
		UNION ALL
		SELECT * FROM approvals WHERE status = 'approved' AND kind = 'action'
		 AND exec_status = 'failed' AND action_type = 'evolution.apply'
	) a JOIN topics t ON t.id = a.topic_id
	WHERE a.status = 'pending' OR t.archived_at = '' ORDER BY a.created_at DESC`
	return s.queryApprovals(ctx, q)
}
