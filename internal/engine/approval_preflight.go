package engine

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const ActionEvolutionApply = "evolution.apply"

type ApprovalPreflightRequest struct {
	ExpectedVersion *int64
	Option          string
}
type ApprovalPreflightHandler interface {
	Preflight(ctx context.Context, approval store.Approval, req ApprovalPreflightRequest) error
}

// ApprovalReopenEligibilityHandler lets a handler veto reopening an approved-but-failed card
// when the failure is not a recoverable version conflict (target missing, draft already
// applied). ResolveApproval/ReopenFailedApproval consult it before moving a card back to pending.
type ApprovalReopenEligibilityHandler interface {
	// ReopenBlockReason returns a human-readable reason the card cannot be re-confirmed, or ""
	// when it can.
	ReopenBlockReason(ctx context.Context, approval store.Approval) (string, error)
}
type ApprovalPreflightError struct {
	Code, Message, TargetType, TargetID, Field, CurrentContent string
	ExpectedVersion, CurrentVersion                            int64
}

// ApprovalExecFailedNeedsReopenCode is returned by ResolveApproval when the human tries to
// re-approve an approved-but-execution-failed card directly. The card must be reopened
// (POST /approvals/{id}/reopen) so the latest target diff is reviewed before re-confirmation.
const ApprovalExecFailedNeedsReopenCode = "approval_exec_failed_needs_reopen"

func (e *ApprovalPreflightError) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return e.Code
}

type approvalResolveOptionsKey struct{}

func withApprovalResolveOptions(ctx context.Context, in ResolveApprovalInput) context.Context {
	return context.WithValue(ctx, approvalResolveOptionsKey{}, ApprovalPreflightRequest{
		ExpectedVersion: in.ExpectedVersion,
		Option:          strings.TrimSpace(in.Option),
	})
}

func ResolveOptionsFromContext(ctx context.Context) ApprovalPreflightRequest {
	opts, _ := ctx.Value(approvalResolveOptionsKey{}).(ApprovalPreflightRequest)
	return opts
}

// recoverableConflictKey lets an action handler surface a structured, recoverable conflict
// (ApprovalPreflightError) from Execute back to ResolveApproval. Execute keeps its contract of
// returning (approval, nil) after recording the failure; ResolveApproval reads the conflict
// afterwards so the HTTP layer can answer 409 and skip receipt/wake side effects.
type recoverableConflictKey struct{}

func withRecoverableConflictSink(ctx context.Context, sink *error) context.Context {
	return context.WithValue(ctx, recoverableConflictKey{}, sink)
}

// ReportRecoverableConflict records a structured conflict observed during handler execution.
// No-op when ResolveApproval did not install a sink (e.g. handler unit tests).
func ReportRecoverableConflict(ctx context.Context, err error) {
	if err == nil {
		return
	}
	if sink, ok := ctx.Value(recoverableConflictKey{}).(*error); ok && sink != nil && *sink == nil {
		*sink = err
	}
}

func recoverableConflictFromContext(ctx context.Context) error {
	sink, _ := ctx.Value(recoverableConflictKey{}).(*error)
	if sink == nil {
		return nil
	}
	return *sink
}

// SanitizeApprovalForPublic strips private evolution/feedback payload fields for list/SSE.
func SanitizeApprovalForPublic(a store.Approval) store.Approval {
	switch a.ActionType {
	case ActionEvolutionApply:
		a.ExecError = ""
		a.PayloadJSON = filterJSONFields(a.PayloadJSON, "targetType", "targetId", "field", "fields", "baseVersion")
		if strings.TrimSpace(a.ExecResultJSON) != "" {
			a.ExecResultJSON = filterJSONFields(a.ExecResultJSON, "targetType", "targetId", "field",
				"beforeSnapshotVersion", "afterVersion", "beforeEmpty", "deleted", "undone", "undoVersion")
		}
		return a
	case store.ActionFeedbackDraft:
		a.PayloadJSON = filterJSONFields(a.PayloadJSON, "type", "title")
		return a
	default:
		return a
	}
}
func filterJSONFields(raw string, keys ...string) string {
	var obj map[string]json.RawMessage
	if json.Unmarshal([]byte(strings.TrimSpace(raw)), &obj) != nil || obj == nil {
		return "{}"
	}
	out := map[string]json.RawMessage{}
	for _, k := range keys {
		if v, ok := obj[k]; ok {
			out[k] = v
		}
	}
	encoded, err := json.Marshal(out)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}
