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
	// RefreshRequired marks a conflict whose latest target state could not be read (the target
	// vanished or its store read failed while reporting the conflict). CurrentVersion and
	// CurrentContent are then unknown and must not be presented as "latest"; the UI should ask
	// the user to refresh and only offer re-confirmation after a successful refresh.
	RefreshRequired bool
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

// SanitizeApprovalForPublic strips private evolution/feedback payload fields for list/SSE and
// derives the client-facing Reopenable flag, so every outbound approval (inbox, detail, list,
// SSE, resolve/reopen responses) carries the same server-decided actionability.
func SanitizeApprovalForPublic(a store.Approval) store.Approval {
	a.Reopenable = a.IsReopenable()
	switch a.ActionType {
	case ActionEvolutionApply:
		a.ExecError = ""
		a.ExecErrorCode = ""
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
