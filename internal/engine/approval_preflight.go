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
	ExpectedDigest  string
	BackupCurrent   bool
}
type ApprovalPreflightHandler interface {
	Preflight(ctx context.Context, approval store.Approval, req ApprovalPreflightRequest) error
}
type ApprovalPreflightError struct {
	Code, Message, TargetType, TargetID, Field, CurrentContent string
	ExpectedVersion, CurrentVersion                            int64
}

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
		ExpectedVersion: in.ExpectedVersion, ExpectedDigest: strings.TrimSpace(in.ExpectedDigest), BackupCurrent: in.BackupCurrent,
	})
}
func ResolveOptionsFromContext(ctx context.Context) ApprovalPreflightRequest {
	opts, _ := ctx.Value(approvalResolveOptionsKey{}).(ApprovalPreflightRequest)
	return opts
}

// SanitizeApprovalForPublic strips private evolution/feedback payload fields for list/SSE.
func SanitizeApprovalForPublic(a store.Approval) store.Approval {
	switch a.ActionType {
	case ActionEvolutionApply:
		a.ExecError = ""
		a.PayloadJSON = filterJSONFields(a.PayloadJSON, "targetType", "targetId", "field", "baseVersion")
		if strings.TrimSpace(a.ExecResultJSON) != "" {
			a.ExecResultJSON = filterJSONFields(a.ExecResultJSON, "targetType", "targetId", "field",
				"beforeSnapshotVersion", "afterVersion", "beforeEmpty", "deleted", "moveId", "moveRetained", "undone", "undoVersion")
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
