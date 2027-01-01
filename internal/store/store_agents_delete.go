package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

// ApprovalDeletedAgentCancelReason is recorded on pending approvals automatically
// canceled when their proposing agent is deleted.
const ApprovalDeletedAgentCancelReason = "发起成员已删除，审批已自动取消"

// AgentDeleteCleanup reports which active references were cleaned up atomically
// when deleting an agent so runtime/SSE/file-backed subsystems can synchronize.
type AgentDeleteCleanup struct {
	UpdatedTopicIDs         []string
	EndlessDisabledIDs      []string
	UpdatedQueueTopicIDs    []string
	CanceledApprovalIDs     []string
	UpdatedApprovalTopicIDs []string
	SchedulesAffected       bool
	IngressAffected         bool
}

func removeStringExact(list []string, target string) ([]string, bool) {
	if len(list) == 0 {
		return list, false
	}
	changed := false
	out := make([]string, 0, len(list))
	for _, item := range list {
		if strings.TrimSpace(item) == target {
			changed = true
			continue
		}
		out = append(out, item)
	}
	return out, changed
}

func (s *Store) DeleteAgent(ctx context.Context, id string) error {
	_, err := s.DeleteAgentWithCleanup(ctx, id)
	return err
}

// DeleteAgentWithCleanup deletes an agent and atomically clears all active config/runtime
// references across topics, schedules, ingress_sources, queue_entries, agent_sessions, and
// agent_seen_messages, and cancels any still-pending approvals proposed by the deleted agent
// within a single SQLite transaction, while preserving historical audit records
// (messages, works, work_versions, and already-settled approvals).
func (s *Store) DeleteAgentWithCleanup(ctx context.Context, id string) (AgentDeleteCleanup, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return AgentDeleteCleanup{}, ErrNotFound
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return AgentDeleteCleanup{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, `DELETE FROM agents WHERE id = ?`, id)
	if err != nil {
		return AgentDeleteCleanup{}, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return AgentDeleteCleanup{}, ErrNotFound
	}

	if _, err := tx.ExecContext(ctx, `DELETE FROM agent_seen_messages WHERE agent_id = ?`, id); err != nil {
		return AgentDeleteCleanup{}, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM agent_sessions WHERE agent_id = ?`, id); err != nil {
		return AgentDeleteCleanup{}, err
	}

	now := formatSortableTimestamp(time.Now().UTC())
	var cleanup AgentDeleteCleanup

	if err := cleanupTopicsForDeletedAgentTx(ctx, tx, id, now, &cleanup); err != nil {
		return AgentDeleteCleanup{}, err
	}
	if err := cleanupSchedulesForDeletedAgentTx(ctx, tx, id, now, &cleanup); err != nil {
		return AgentDeleteCleanup{}, err
	}
	if err := cleanupIngressForDeletedAgentTx(ctx, tx, id, now, &cleanup); err != nil {
		return AgentDeleteCleanup{}, err
	}
	if err := cleanupQueueEntriesForDeletedAgentTx(ctx, tx, id, &cleanup); err != nil {
		return AgentDeleteCleanup{}, err
	}
	if err := cleanupApprovalsForDeletedAgentTx(ctx, tx, id, now, &cleanup); err != nil {
		return AgentDeleteCleanup{}, err
	}

	if err := tx.Commit(); err != nil {
		return AgentDeleteCleanup{}, err
	}
	return cleanup, nil
}

func cleanupTopicsForDeletedAgentTx(ctx context.Context, tx *sql.Tx, id, now string, cleanup *AgentDeleteCleanup) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, lead_agent_id, endless_mode, endless_rounds, fresh_loop_mode, return_topic_id, return_agent_id,
		       preferred_agent_ids_json, agent_efforts_json
		FROM topics
		WHERE lead_agent_id = ?
		   OR return_agent_id = ?
		   OR instr(preferred_agent_ids_json, ?) > 0
		   OR instr(agent_efforts_json, ?) > 0`,
		id, id, id, id,
	)
	if err != nil {
		return err
	}
	type topicRow struct {
		id            string
		leadID        string
		endlessMode   int
		endlessRounds int
		freshLoopMode int
		returnTopicID string
		returnAgentID string
		prefRaw       string
		effortsRaw    string
	}
	var candidates []topicRow
	for rows.Next() {
		var r topicRow
		if err := rows.Scan(
			&r.id, &r.leadID, &r.endlessMode, &r.endlessRounds, &r.freshLoopMode,
			&r.returnTopicID, &r.returnAgentID, &r.prefRaw, &r.effortsRaw,
		); err != nil {
			_ = rows.Close()
			return err
		}
		candidates = append(candidates, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	for _, r := range candidates {
		changed := false
		if r.leadID == id {
			r.leadID = ""
			changed = true
			if r.endlessMode != 0 || r.freshLoopMode != 0 {
				r.endlessMode = 0
				r.freshLoopMode = 0
				cleanup.EndlessDisabledIDs = append(cleanup.EndlessDisabledIDs, r.id)
			}
		}
		if r.returnAgentID == id {
			r.returnAgentID = ""
			r.returnTopicID = ""
			changed = true
		}

		pref := []string{}
		unmarshalJSON(r.prefRaw, &pref)
		if nextPref, prefChanged := removeStringExact(pref, id); prefChanged {
			pref = nextPref
			changed = true
		}

		efforts := map[string]string{}
		unmarshalJSON(r.effortsRaw, &efforts)
		if _, hasKey := efforts[id]; hasKey {
			delete(efforts, id)
			changed = true
		}

		if !changed {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE topics
			SET lead_agent_id = ?, endless_mode = ?, endless_rounds = ?, fresh_loop_mode = ?,
			    return_topic_id = ?, return_agent_id = ?,
			    preferred_agent_ids_json = ?, agent_efforts_json = ?,
			    updated_at = ?
			WHERE id = ?`,
			r.leadID, r.endlessMode, r.endlessRounds, r.freshLoopMode,
			r.returnTopicID, r.returnAgentID,
			marshalJSON(pref, "[]"), marshalJSON(efforts, "{}"),
			now, r.id,
		); err != nil {
			return err
		}
		cleanup.UpdatedTopicIDs = append(cleanup.UpdatedTopicIDs, r.id)
	}
	return nil
}

func cleanupSchedulesForDeletedAgentTx(ctx context.Context, tx *sql.Tx, id, now string, cleanup *AgentDeleteCleanup) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, agent_ids_json
		FROM schedules
		WHERE instr(agent_ids_json, ?) > 0`, id)
	if err != nil {
		return err
	}
	type schedRow struct {
		id         string
		agentIDRaw string
	}
	var candidates []schedRow
	for rows.Next() {
		var r schedRow
		if err := rows.Scan(&r.id, &r.agentIDRaw); err != nil {
			_ = rows.Close()
			return err
		}
		candidates = append(candidates, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	for _, r := range candidates {
		ids := []string{}
		unmarshalJSON(r.agentIDRaw, &ids)
		nextIDs, changed := removeStringExact(ids, id)
		if !changed {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE schedules SET agent_ids_json = ?, updated_at = ? WHERE id = ?`,
			marshalJSON(nextIDs, "[]"), now, r.id,
		); err != nil {
			return err
		}
		cleanup.SchedulesAffected = true
	}
	return nil
}

func cleanupIngressForDeletedAgentTx(ctx context.Context, tx *sql.Tx, id, now string, cleanup *AgentDeleteCleanup) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, default_targets_json
		FROM ingress_sources
		WHERE instr(default_targets_json, ?) > 0`, id)
	if err != nil {
		return err
	}
	type ingressRow struct {
		id         string
		targetsRaw string
	}
	var candidates []ingressRow
	for rows.Next() {
		var r ingressRow
		if err := rows.Scan(&r.id, &r.targetsRaw); err != nil {
			_ = rows.Close()
			return err
		}
		candidates = append(candidates, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	for _, r := range candidates {
		targets := []string{}
		unmarshalJSON(r.targetsRaw, &targets)
		nextTargets, changed := removeStringExact(targets, id)
		if !changed {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE ingress_sources SET default_targets_json = ?, updated_at = ? WHERE id = ?`,
			marshalJSON(nextTargets, "[]"), now, r.id,
		); err != nil {
			return err
		}
		cleanup.IngressAffected = true
	}
	return nil
}

func cleanupQueueEntriesForDeletedAgentTx(ctx context.Context, tx *sql.Tx, id string, cleanup *AgentDeleteCleanup) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, topic_id, pending_targets_json, then_notify
		FROM queue_entries
		WHERE then_notify = ? OR instr(pending_targets_json, ?) > 0`, id, id)
	if err != nil {
		return err
	}
	type queueRow struct {
		id         string
		topicID    string
		targetsRaw string
		thenNotify string
	}
	var candidates []queueRow
	for rows.Next() {
		var r queueRow
		if err := rows.Scan(&r.id, &r.topicID, &r.targetsRaw, &r.thenNotify); err != nil {
			_ = rows.Close()
			return err
		}
		candidates = append(candidates, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	affectedTopics := map[string]bool{}
	for _, r := range candidates {
		targets := []string{}
		unmarshalJSON(r.targetsRaw, &targets)
		nextTargets, targetsChanged := removeStringExact(targets, id)
		nextThen := r.thenNotify
		thenChanged := false
		if strings.TrimSpace(nextThen) == id {
			nextThen = ""
			thenChanged = true
		}
		if !targetsChanged && !thenChanged {
			continue
		}
		if len(nextTargets) == 0 {
			if _, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE id = ?`, r.id); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, `
				UPDATE queue_entries SET pending_targets_json = ?, then_notify = ? WHERE id = ?`,
				marshalJSON(nextTargets, "[]"), nextThen, r.id,
			); err != nil {
				return err
			}
		}
		if !affectedTopics[r.topicID] {
			affectedTopics[r.topicID] = true
			cleanup.UpdatedQueueTopicIDs = append(cleanup.UpdatedQueueTopicIDs, r.topicID)
		}
	}

	for _, topicID := range cleanup.UpdatedQueueTopicIDs {
		if _, err := bumpQueueRevisionTx(ctx, tx, topicID); err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
	}
	return nil
}

func cleanupApprovalsForDeletedAgentTx(ctx context.Context, tx *sql.Tx, id, now string, cleanup *AgentDeleteCleanup) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, topic_id
		FROM approvals
		WHERE agent_id = ? AND status IN ('pending', 'deferred')`, id)
	if err != nil {
		return err
	}
	type approvalRow struct {
		id      string
		topicID string
	}
	var pending []approvalRow
	for rows.Next() {
		var r approvalRow
		if err := rows.Scan(&r.id, &r.topicID); err != nil {
			_ = rows.Close()
			return err
		}
		pending = append(pending, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()
	if len(pending) == 0 {
		return nil
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE approvals
		SET status = 'canceled', decision_reason = ?, decided_at = ?, updated_at = ?
		WHERE agent_id = ? AND status IN ('pending', 'deferred')`,
		ApprovalDeletedAgentCancelReason, now, now, id,
	); err != nil {
		return err
	}

	seenTopics := map[string]bool{}
	for _, r := range pending {
		cleanup.CanceledApprovalIDs = append(cleanup.CanceledApprovalIDs, r.id)
		if tid := strings.TrimSpace(r.topicID); tid != "" && !seenTopics[tid] {
			seenTopics[tid] = true
			cleanup.UpdatedApprovalTopicIDs = append(cleanup.UpdatedApprovalTopicIDs, tid)
		}
	}
	return nil
}
