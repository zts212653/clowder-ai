package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type evolutionUndoCheck struct {
	Undoable    bool
	Reason      string
	Result      evolutionExecResult
	State       evolutionTargetState
	TargetFound bool
}

// checkEvolutionUndo is the single source of truth shared by /undo and the
// /evolution detail undoable flag so UI never promises an impossible rollback.
func (s *Server) checkEvolutionUndo(ctx context.Context, approval store.Approval) (evolutionUndoCheck, error) {
	var out evolutionUndoCheck
	if approval.ActionType != engine.ActionEvolutionApply ||
		approval.Status != store.ApprovalApproved || approval.ExecStatus != store.ApprovalExecSucceeded {
		out.Reason = "approval_not_undoable"
		return out, nil
	}
	if err := json.Unmarshal([]byte(approval.ExecResultJSON), &out.Result); err != nil || out.Result.TargetType == "" {
		return out, errors.New("审批执行结果无法解析")
	}
	if out.Result.Deleted {
		out.Reason = "delete_not_undoable"
		return out, nil
	}
	if out.Result.Undone {
		out.Reason = "already_undone"
		return out, nil
	}
	if out.Result.Created && relay.IsRestrictedRemoteTunnel(ctx) {
		out.Reason = "remote_delete_forbidden"
		return out, nil
	}
	if approval.DecidedBy == engine.EvolutionAutoDecider {
		payload, err := parseEvolutionPayload(approval.PayloadJSON)
		if err != nil {
			return out, errors.New("审批载荷无法解析")
		}
		latest, ok, err := s.store.LatestAutoEvolutionApproval(ctx, engine.EvolutionAutoDecider, payload.TargetType, payload.TargetID)
		if err != nil {
			return out, err
		}
		if !ok || latest.ID != approval.ID {
			out.Reason = "auto_rollback_not_latest"
			return out, nil
		}
	}
	state, err := s.readEvolutionTarget(ctx, out.Result.TargetType, out.Result.TargetID, out.Result.Field)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			out.Reason = "evolution_target_missing"
			return out, nil
		}
		return out, err
	}
	out.State, out.TargetFound = state, true
	if state.Version != out.Result.AfterVersion {
		if approval.DecidedBy == engine.EvolutionAutoDecider {
			out.Reason = "auto_rollback_manual_override"
		} else {
			out.Reason = "undo_version_conflict"
		}
		return out, nil
	}
	if !out.Result.BeforeEmpty {
		exists, err := s.evolutionUndoSnapshotExists(ctx, out.Result)
		if err != nil {
			return out, err
		}
		if !exists {
			out.Reason = "snapshot_missing"
			return out, nil
		}
	}
	out.Undoable = true
	return out, nil
}

func (s *Server) evolutionUndoSnapshotExists(ctx context.Context, result evolutionExecResult) (bool, error) {
	switch result.TargetType {
	case "profile":
		view, err := s.store.GetAgentProfileHistory(ctx, result.TargetID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return false, nil
			}
			return false, err
		}
		for _, snap := range view.History {
			if snap.Version == result.BeforeSnapshotVersion {
				return true, nil
			}
		}
		return false, nil
	case "memory":
		mgr, err := s.companionMgr()
		if err != nil {
			return false, err
		}
		view, err := mgr.GetMemoryHistory(ctx, result.TargetID)
		if err != nil {
			if errors.Is(err, companion.ErrMemoryNotFound) {
				return false, nil
			}
			return false, err
		}
		for _, snap := range view.History {
			if snap.Version == result.BeforeSnapshotVersion {
				return true, nil
			}
		}
		return false, nil
	default:
		return false, nil
	}
}

func (s *Server) handleUndoApproval(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "撤回进化提案仅限人类界面操作，Agent/CLI 不能自行操作") {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	approval, err := s.store.GetApproval(r.Context(), id)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusNotFound, err, "审批单不存在")
		return
	}
	check, err := s.checkEvolutionUndo(r.Context(), approval)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	switch check.Reason {
	case "":
	case "approval_not_undoable":
		writeErrWithFields(w, http.StatusConflict, errors.New("仅已批准并成功执行的进化提案可撤回"), map[string]any{"code": "approval_not_undoable"})
		return
	case "delete_not_undoable":
		writeErrWithFields(w, http.StatusConflict, errors.New("永久删除活记忆无法撤回"), map[string]any{"code": "delete_not_undoable"})
		return
	case "remote_delete_forbidden":
		writeErrWithFields(w, http.StatusForbidden, errors.New("撤回新建将永久删除活记忆，手机端不允许执行，请回本机电脑操作"), map[string]any{"code": "remote_delete_forbidden"})
		return
	case "already_undone":
		writeErrWithFields(w, http.StatusConflict, errors.New("该进化提案已撤回"), map[string]any{"code": "already_undone"})
		return
	case "auto_rollback_not_latest":
		writeErrWithFields(w, http.StatusConflict, errors.New("仅允许撤回最近一次自动写入"), map[string]any{"code": "auto_rollback_not_latest"})
		return
	case "evolution_target_missing":
		writeErrWithFields(w, http.StatusNotFound, errors.New("提案目标已不存在，无法撤回"), map[string]any{"code": "evolution_target_missing"})
		return
	case "auto_rollback_manual_override", "undo_version_conflict":
		writeErrWithFields(w, http.StatusConflict, errors.New("目标内容已变化，无法撤回"), map[string]any{
			"code": check.Reason, "currentVersion": check.State.Version, "currentContent": check.State.Text,
		})
		return
	case "snapshot_missing":
		writeErrWithFields(w, http.StatusConflict, errors.New("改前快照不存在，无法安全撤回"), map[string]any{"code": "snapshot_missing"})
		return
	}
	if !check.Undoable {
		writeErrWithFields(w, http.StatusConflict, errors.New("仅已批准并成功执行的进化提案可撤回"), map[string]any{"code": "approval_not_undoable"})
		return
	}
	result := check.Result
	exp := result.AfterVersion
	var newVersion int64
	if result.TargetType == "profile" {
		snap := result.BeforeSnapshotVersion
		updated, uErr := s.store.RestoreAgentProfile(r.Context(), result.TargetID, store.ProfileRestoreRequest{SnapshotVersion: &snap, ExpectedVersion: exp, Field: result.Field})
		if errors.Is(uErr, store.ErrNotFound) && result.BeforeEmpty {
			patch := store.AgentProfilePatch{ExpectedVersion: &exp, Clear: result.Field == ""}
			if result.Field != "" {
				setProfilePatchField(&patch, result.Field, new(string))
			}
			updated, uErr = s.store.UpdateAgentProfile(r.Context(), result.TargetID, patch)
			newVersion = updated.Profile.Version
		} else if uErr == nil {
			newVersion = updated.Profile.Version
		}
		err = uErr
	} else if result.Created {
		if mgr, mErr := s.companionMgr(); mErr != nil {
			err = mErr
		} else {
			err = mgr.DeleteMemoryChecked(r.Context(), result.TargetID, &exp, false)
		}
	} else {
		if mgr, mErr := s.companionMgr(); mErr != nil {
			err = mErr
		} else {
			snap := result.BeforeSnapshotVersion
			updated, uErr := mgr.RestoreMemory(r.Context(), result.TargetID, companion.RestoreMemoryInput{SnapshotVersion: &snap, ExpectedVersion: &exp})
			if errors.Is(uErr, companion.ErrMemorySnapshotNotFound) && result.BeforeEmpty {
				empty := ""
				updated, uErr = mgr.UpdateMemory(r.Context(), result.TargetID, companion.UpdateMemoryInput{Content: &empty, ExpectedVersion: &exp})
			}
			if uErr == nil {
				newVersion = updated.Version
			}
			err = uErr
		}
	}
	if err != nil {
		if errors.Is(err, store.ErrAgentProfileConflict) || errors.Is(err, companion.ErrMemoryVersionConflict) {
			fields := map[string]any{"code": "undo_version_conflict"}
			if st, sErr := s.readEvolutionTarget(r.Context(), result.TargetType, result.TargetID, result.Field); sErr == nil {
				fields["currentVersion"], fields["currentContent"] = st.Version, st.Text
			}
			writeErrWithFields(w, http.StatusConflict, errors.New("目标内容已变化，无法撤回"), fields)
		} else if errors.Is(err, companion.ErrMemoryNotFound) {
			writeErrWithFields(w, http.StatusNotFound, errors.New("提案目标已不存在，无法撤回"), map[string]any{"code": "evolution_target_missing"})
		} else if errors.Is(err, store.ErrNotFound) || errors.Is(err, companion.ErrMemorySnapshotNotFound) {
			writeErrWithFields(w, http.StatusConflict, errors.New("改前快照不存在，无法安全撤回"), map[string]any{"code": "snapshot_missing"})
		} else {
			writeErr(w, http.StatusInternalServerError, err)
		}
		return
	}
	result.Undone, result.UndoVersion = true, newVersion
	nextResult, err := json.Marshal(result)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedApproval, changed, err := s.store.UpdateApprovalResultCAS(r.Context(), id, approval.ExecResultJSON, string(nextResult))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if !changed {
		writeErrWithFields(w, http.StatusConflict, errors.New("审批状态已变化，撤回未记录"), map[string]any{"code": "approval_changed"})
		return
	}
	if s.engine != nil {
		s.engine.PublishApprovalUpdated(updatedApproval)
	}
	writeJSON(w, http.StatusOK, map[string]any{"approval": engine.SanitizeApprovalForPublic(updatedApproval), "undoVersion": newVersion})
}
