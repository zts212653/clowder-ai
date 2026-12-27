package server

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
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
	if approval.DecidedBy == engine.EvolutionAutoDecider {
		payload, err := parseEvolutionPayload(approval.PayloadJSON)
		if err != nil {
			return out, errors.New("审批载荷无法解析")
		}
		latest, ok, err := s.store.LatestAutoEvolutionApproval(ctx, engine.EvolutionAutoDecider, payload.TargetType, payload.TargetID, payload.Field)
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
