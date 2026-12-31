package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

var (
	acpStatusCodeErrorRe   = regexp.MustCompile(`^[A-Z][A-Z0-9_]{2,}\s*\(code\s+\d{3}\):\s*\S`)
	acpHTTPStatusErrorRe   = regexp.MustCompile(`(?i)^HTTP\s+(?:401|402|403|404|429|500|502|503|504)(?:\s*[:\-]|\s+[A-Za-z])`)
	acpAuthWordRe          = regexp.MustCompile(`(?i)\b(?:unauthorized|unauthenticated)\b`)
	acpServerStartedLineRe = regexp.MustCompile(`(?i)^\[acp\]\s+server started:\s+\S+$`)
	acpWarnErrorPrefixes   = []string{
		"transport error (",
		"individual quota reached",
		"third-party quota reached",
		"quota exceeded",
		"insufficient_quota",
		"rate limit exceeded",
		"rate limit reached",
		"too many requests",
		"authentication required",
		"you are not logged into ",
		"error getting token source: ",
		"requested entity was not found",
		"stream closed before ",
		"stream ended before ",
		"stream ended without ",
	}
	// acpStandaloneInterceptMessages lists fixed plain-text interception notices
	// emitted as normal agent_message_chunk replies by ACP CLIs (e.g. Cursor ACP)
	// instead of JSON-RPC errors. Matched only when the entire turn consists solely
	// of one of these exact notices (no prior prose, thinking, tools, or images).
	acpStandaloneInterceptMessages = []string{
		"upgrade your plan to continue",
		"add a payment method to continue",
		"please sign in to continue",
	}
)

const maxACPStandaloneInterceptBytes = 128

func acpSupportsMidTurnPrompts(meta map[string]any) bool {
	if len(meta) == 0 {
		return false
	}
	for _, key := range []string{"cognition.ai/midTurnPrompts", "midTurnPrompts"} {
		if v, ok := meta[key].(bool); ok && v {
			return true
		}
	}
	return false
}

func acpSupportsAntigravitySystemPromptAppend(meta map[string]any) bool {
	if len(meta) == 0 {
		return false
	}
	agy, ok := meta["antigravity"].(map[string]any)
	if !ok {
		return false
	}
	sp, ok := agy["systemPrompt"].(map[string]any)
	if !ok {
		return false
	}
	v, ok := sp["append"].(bool)
	return ok && v
}

func acpSupportsTriggerMeta(meta map[string]any) bool {
	clowder, ok := meta["clowder"].(map[string]any)
	if !ok {
		return false
	}
	v, ok := clowder["trigger"].(bool)
	return ok && v
}

func acpIsAuthError(err error) bool {
	if err == nil {
		return false
	}
	raw := err.Error()
	low := strings.ToLower(raw)
	return strings.Contains(low, "authentication required") ||
		strings.Contains(low, "not logged in") ||
		strings.Contains(low, "not signed in") ||
		strings.Contains(low, "please sign in to continue") ||
		strings.Contains(low, "api key is missing") ||
		acpAuthWordRe.MatchString(raw)
}

func acpStopReason(result json.RawMessage) string {
	var resp struct {
		StopReason string `json:"stopReason"`
	}
	if json.Unmarshal(result, &resp) != nil {
		return ""
	}
	return strings.TrimSpace(resp.StopReason)
}

func acpAbnormalStopError(stopReason string) error {
	switch strings.ToLower(strings.TrimSpace(stopReason)) {
	case "", "end_turn":
		return nil
	case "max_tokens":
		return errors.New("模型输出达到单次上限被截断 (stopReason=max_tokens)")
	case "max_turn_requests":
		return errors.New("回合达到最大请求步数上限 (stopReason=max_turn_requests)")
	case "refusal":
		return errors.New("模型拒绝响应 (stopReason=refusal)")
	case "cancelled":
		return errors.New("上游意外取消了本次回合 (stopReason=cancelled)")
	default:
		return fmt.Errorf("上游以异常状态提前结束回合 (stopReason=%s)", stopReason)
	}
}

func stripACPWarningPrefix(s string) (string, bool) {
	trimmed := strings.TrimSpace(s)
	if strings.HasPrefix(trimmed, "⚠️") {
		return strings.TrimSpace(strings.TrimPrefix(trimmed, "⚠️")), true
	}
	if strings.HasPrefix(trimmed, "⚠") {
		return strings.TrimSpace(strings.TrimPrefix(trimmed, "⚠")), true
	}
	return trimmed, false
}

func normalizeACPErrorTextPrefixes(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	out := make([]string, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, p := range raw {
		trimmed := strings.TrimSpace(p)
		if trimmed == "" || strings.ContainsAny(trimmed, "\r\n") {
			continue
		}
		lower := strings.ToLower(trimmed)
		if !seen[lower] {
			seen[lower] = true
			out = append(out, lower)
		}
	}
	return out
}

func matchesACPExtraErrorPrefix(line string, extraPrefixes []string) bool {
	_, ok := stripACPExtraErrorPrefix(line, extraPrefixes)
	return ok
}

func stripACPExtraErrorPrefix(line string, extraPrefixes []string) (string, bool) {
	if len(extraPrefixes) == 0 || line == "" || strings.ContainsAny(line, "\r\n") {
		return "", false
	}
	for _, p := range extraPrefixes {
		if len(line) >= len(p) && strings.EqualFold(line[:len(p)], p) {
			return strings.TrimSpace(line[len(p):]), true
		}
	}
	return "", false
}

func isACPPendingErrorLineCandidate(line string, extraPrefixes []string) bool {
	trimmed := strings.TrimLeft(line, " \t")
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "⚠") {
		return true
	}
	if len(extraPrefixes) == 0 {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, p := range extraPrefixes {
		if strings.HasPrefix(lower, p) || strings.HasPrefix(p, lower) {
			return true
		}
	}
	return false
}

func extractACPExecutorError(lastAssistant string) string {
	return extractACPExecutorErrorWithPrefixes(lastAssistant, nil)
}

func extractACPExecutorErrorWithPrefixes(lastAssistant string, extraPrefixes []string) string {
	trimmed := strings.TrimRight(lastAssistant, "\r\n")
	if trimmed == "" {
		return ""
	}
	if idx := strings.LastIndexByte(trimmed, '\n'); idx >= 0 {
		rawLine := strings.TrimSpace(trimmed[idx+1:])
		if matchesACPExtraErrorPrefix(rawLine, extraPrefixes) {
			return rawLine
		}
		candidate, hasWarn := stripACPWarningPrefix(trimmed[idx+1:])
		if hasWarn && isACPExecutorErrorLine(candidate, true) {
			return candidate
		}
		return ""
	}
	rawLine := strings.TrimSpace(trimmed)
	if matchesACPExtraErrorPrefix(rawLine, extraPrefixes) {
		return rawLine
	}
	candidate, hasWarn := stripACPWarningPrefix(trimmed)
	if isACPExecutorErrorLine(candidate, hasWarn) {
		return candidate
	}
	return ""
}

func isACPExecutorErrorLine(line string, hasWarnPrefix bool) bool {
	if line == "" || strings.ContainsAny(line, "\r\n") {
		return false
	}
	lower := strings.ToLower(line)
	if strings.HasPrefix(lower, "agent executor error: ") ||
		strings.HasPrefix(lower, "failed to construct executor: ") {
		return true
	}
	if !hasWarnPrefix {
		return false
	}
	if acpStatusCodeErrorRe.MatchString(line) || acpHTTPStatusErrorRe.MatchString(line) || extractACPStandaloneIntercept(line) != "" {
		return true
	}
	for _, prefix := range acpWarnErrorPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

// extractACPStandaloneIntercept returns the trimmed notice text if the entire
// turn consists solely of a known plain-text ACP interception notice.
func extractACPStandaloneIntercept(wholeTurn string) string {
	trimmed := strings.TrimSpace(wholeTurn)
	if trimmed == "" || len(trimmed) > maxACPStandaloneInterceptBytes || strings.ContainsAny(trimmed, "\r\n") {
		return ""
	}
	norm := strings.TrimSuffix(trimmed, ".")
	for _, msg := range acpStandaloneInterceptMessages {
		if strings.EqualFold(norm, msg) {
			return trimmed
		}
	}
	return ""
}

// canExtendToACPStandaloneIntercept reports whether s could still become a
// standalone ACP interception notice as more chunks arrive.
func canExtendToACPStandaloneIntercept(s string) bool {
	if len(s) > maxACPStandaloneInterceptBytes {
		return false
	}
	rest := strings.TrimLeft(s, " \t\r\n")
	if rest == "" || extractACPStandaloneIntercept(rest) != "" {
		return true
	}
	lower := strings.ToLower(rest)
	for _, msg := range acpStandaloneInterceptMessages {
		if strings.HasPrefix(msg, lower) {
			return true
		}
	}
	return false
}

// splitACPTrailingWarningChunk separates a trailing line-start "⚠..." or
// configured error-prefix candidate (together with any immediately preceding
// line breaks) so the parser can hold it until turn completion instead of
// polluting live assistant text with an upstream ACP executor error.
func splitACPTrailingWarningChunk(text string, atLineStart bool, extraPrefixes []string) (emitNow, hold string) {
	if len(extraPrefixes) == 0 && !strings.Contains(text, "⚠") {
		return text, ""
	}
	trimmedEnd := strings.TrimRight(text, "\r\n")
	if trimmedEnd == "" {
		return text, ""
	}
	lineStart := 0
	if nl := strings.LastIndexByte(trimmedEnd, '\n'); nl >= 0 {
		lineStart = nl + 1
	} else if !atLineStart {
		return text, ""
	}
	if !isACPPendingErrorLineCandidate(trimmedEnd[lineStart:], extraPrefixes) {
		return text, ""
	}
	holdFrom := lineStart
	for holdFrom > 0 && (text[holdFrom-1] == '\n' || text[holdFrom-1] == '\r') {
		holdFrom--
	}
	if len(text)-holdFrom > maxACPTurnTailBytes {
		return text, ""
	}
	return text[:holdFrom], text[holdFrom:]
}

func isOnlyLineBreaks(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] != '\n' && s[i] != '\r' {
			return false
		}
	}
	return true
}

type acpAppliedOptions struct {
	model           string
	requestedModel  string
	modelMismatch   bool
	effort          string
	requestedEffort string
	effortMismatch  bool
}

func refreshACPConfigOptions(meta *acpSessionMeta, raw json.RawMessage) bool {
	if meta == nil || len(raw) == 0 {
		return false
	}
	var resp struct {
		ConfigOptions []acpConfigOption `json:"configOptions"`
	}
	if err := json.Unmarshal(raw, &resp); err == nil && len(resp.ConfigOptions) > 0 {
		meta.ConfigOptions = resp.ConfigOptions
		return true
	}
	return false
}

func setACPConfigOption(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, configID, value string) (bool, error) {
	raw, err := conn.Call(ctx, "session/set_config_option", map[string]any{
		"sessionId": meta.SessionID,
		"configId":  configID,
		"value":     value,
	})
	if err != nil {
		return false, err
	}
	return refreshACPConfigOptions(meta, raw), nil
}

func findACPEffortOption(opts []acpConfigOption, preferredID string) *acpConfigOption {
	if id := strings.TrimSpace(preferredID); id != "" {
		if opt := findACPConfigOption(opts, id); opt != nil {
			return opt
		}
	}
	return findACPConfigOption(opts, "thought_level", "reasoning_effort", "effort")
}

func applyACPSessionOptions(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, mode, model, effort string, strict bool, extraConfig ...map[string]string) (acpAppliedOptions, error) {
	mode = strings.TrimSpace(mode)
	model = strings.TrimSpace(model)
	effort = strings.TrimSpace(effort)

	applyACPModeOption(ctx, conn, meta, mode)
	if len(extraConfig) > 0 && len(extraConfig[0]) > 0 {
		applyACPExtraConfigOptions(ctx, conn, meta, extraConfig[0])
	}

	forceModelApply := false
	if model == "" {
		model, forceModelApply = fallbackACPDefaultModel(meta)
	}

	model, requestedModel, modelMismatch, effort, err := applyACPModelOption(ctx, conn, meta, model, effort, forceModelApply, strict)
	if strict && err != nil {
		return acpAppliedOptions{}, err
	}
	effectiveModel := model
	if effectiveModel == "" && meta.Models != nil {
		effectiveModel = strings.TrimSpace(meta.Models.CurrentModelID)
	}
	if effectiveModel == "" {
		if opt := findACPConfigOption(meta.ConfigOptions, "model"); opt != nil {
			effectiveModel = strings.TrimSpace(opt.CurrentValue)
		}
	}
	actualEffort, effortMismatch := applyACPEffortOption(ctx, conn, meta, effectiveModel, effort)
	var requestedEffort string
	if effortMismatch {
		requestedEffort = effort
	}
	return acpAppliedOptions{
		model:           model,
		requestedModel:  requestedModel,
		modelMismatch:   modelMismatch,
		effort:          actualEffort,
		requestedEffort: requestedEffort,
		effortMismatch:  effortMismatch,
	}, nil
}

func applyACPModeOption(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, mode string) {
	if mode == "" {
		return
	}
	if opt := findACPConfigOption(meta.ConfigOptions, "mode"); opt != nil {
		if strings.TrimSpace(opt.CurrentValue) != mode {
			_, _ = setACPConfigOption(ctx, conn, meta, opt.ID, mode)
		}
		return
	}
	if meta.Modes != nil && strings.TrimSpace(meta.Modes.CurrentModeID) != mode {
		if raw, err := conn.Call(ctx, "session/set_mode", map[string]any{
			"sessionId": meta.SessionID,
			"modeId":    mode,
		}); err == nil {
			refreshACPConfigOptions(meta, raw)
		}
	}
}

func applyACPExtraConfigOptions(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, extra map[string]string) {
	keys := make([]string, 0, len(extra))
	for k := range extra {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, rawKey := range keys {
		cfgID := strings.TrimSpace(rawKey)
		wantVal := strings.TrimSpace(extra[rawKey])
		if cfgID == "" || wantVal == "" {
			continue
		}
		if opt := findACPConfigOption(meta.ConfigOptions, cfgID); opt != nil {
			if strings.TrimSpace(opt.CurrentValue) != wantVal {
				_, _ = setACPConfigOption(ctx, conn, meta, opt.ID, wantVal)
			}
		}
	}
}

func applyACPModelOption(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, model, effort string, forceApply, strict bool) (actualModel, requestedModel string, mismatched bool, outEffort string, err error) {
	if model == "" {
		return "", "", false, effort, nil
	}
	requested := model
	opt := findACPConfigOption(meta.ConfigOptions, "model")
	var before string
	if opt != nil {
		before = strings.TrimSpace(opt.CurrentValue)
		if normalizedModel, inferredEffort := resolveACPModelOption(opt, model); normalizedModel != "" {
			model = normalizedModel
			if effort == "" && inferredEffort != "" {
				effort = inferredEffort
			}
		}
	} else if meta.Models != nil {
		before = strings.TrimSpace(meta.Models.CurrentModelID)
		if len(meta.Models.AvailableModels) > 0 {
			model = resolveACPFlatModelID(meta.Models.AvailableModels, model)
		}
	}
	if !forceApply && before == model && (opt != nil || meta.Models != nil) {
		return model, "", false, effort, nil
	}
	var refreshed bool
	var setErr error
	if opt != nil {
		refreshed, setErr = setACPConfigOption(ctx, conn, meta, opt.ID, model)
	} else {
		var raw json.RawMessage
		raw, setErr = conn.Call(ctx, "session/set_model", map[string]any{"sessionId": meta.SessionID, "modelId": model})
		if setErr == nil {
			refreshACPConfigOptions(meta, raw)
		}
	}
	if setErr != nil {
		applog.Warn("runtime", "acp.model_set_failed", "session", applog.ShortID(meta.SessionID), "requested", requested, "resolved", model, "current", before, "err", setErr)
		if strict {
			return "", "", false, effort, setErr
		}
		return before, requested, before != "" && !acpResponseModelMatchesRequested(requested, before), effort, nil
	}
	if opt != nil && refreshed {
		if updated := findACPConfigOption(meta.ConfigOptions, opt.ID); updated != nil {
			if actual := strings.TrimSpace(updated.CurrentValue); actual != "" && actual != model {
				applog.Warn("runtime", "acp.model_not_applied", "session", applog.ShortID(meta.SessionID), "configId", opt.ID, "requested", requested, "resolved", model, "actual", actual)
				if strict {
					return "", "", false, effort, fmt.Errorf("model %q was not applied (active: %q)", model, actual)
				}
				return actual, requested, !acpResponseModelMatchesRequested(requested, actual), effort, nil
			}
		}
	}
	return model, "", false, effort, nil
}

func applyACPEffortOption(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, model, effort string) (actualEffort string, mismatched bool) {
	opt := findACPEffortOption(meta.ConfigOptions, "")
	if effort == "" {
		if opt == nil {
			return "", false
		}
		return strings.TrimSpace(opt.CurrentValue), false
	}
	if opt == nil {
		applog.Warn("runtime", "acp.effort_option_missing",
			"session", applog.ShortID(meta.SessionID),
			"model", model,
			"requested", effort,
		)
		return "", false
	}
	cur := strings.TrimSpace(opt.CurrentValue)
	resolvedEffort := resolveACPEffortOption(opt, effort)
	if resolvedEffort == "" {
		applog.Warn("runtime", "acp.effort_unsupported",
			"session", applog.ShortID(meta.SessionID),
			"model", model,
			"configId", opt.ID,
			"requested", effort,
			"current", cur,
		)
		return cur, cur != "" && cur != effort
	}
	if cur == resolvedEffort {
		return resolvedEffort, resolvedEffort != effort
	}
	refreshed, err := setACPConfigOption(ctx, conn, meta, opt.ID, resolvedEffort)
	if err != nil {
		applog.Warn("runtime", "acp.effort_set_failed",
			"session", applog.ShortID(meta.SessionID),
			"model", model,
			"configId", opt.ID,
			"requested", effort,
			"resolved", resolvedEffort,
			"current", cur,
			"err", err,
		)
		return cur, cur != "" && cur != effort
	}
	if refreshed {
		if updated := findACPEffortOption(meta.ConfigOptions, opt.ID); updated != nil {
			actual := strings.TrimSpace(updated.CurrentValue)
			if actual != resolvedEffort {
				applog.Warn("runtime", "acp.effort_not_applied",
					"session", applog.ShortID(meta.SessionID),
					"model", model,
					"configId", opt.ID,
					"requested", effort,
					"resolved", resolvedEffort,
					"actual", actual,
				)
				return actual, actual != "" && actual != effort
			}
			return actual, actual != effort
		}
	}
	return resolvedEffort, resolvedEffort != effort
}

func resolveACPEffortOption(opt *acpConfigOption, requested string) string {
	choices := opt.flatChoices()
	if len(choices) == 0 {
		return requested
	}
	has := func(val string) bool {
		for _, o := range choices {
			if o.Value == val {
				return true
			}
		}
		return false
	}
	if has(requested) {
		return requested
	}
	switch requested {
	case "max":
		if has("xhigh") {
			return "xhigh"
		}
		if has("high") {
			return "high"
		}
	case "minimal":
		if has("low") {
			return "low"
		}
	}
	return ""
}

func findACPConfigOption(opts []acpConfigOption, keys ...string) *acpConfigOption {
	for i := range opts {
		cat := strings.ToLower(strings.TrimSpace(opts[i].Category))
		id := strings.ToLower(strings.TrimSpace(opts[i].ID))
		for _, k := range keys {
			lk := strings.ToLower(strings.TrimSpace(k))
			if lk == "" {
				continue
			}
			if cat == lk || id == lk {
				return &opts[i]
			}
		}
	}
	return nil
}

func acpPermissionSelected(optionID string) map[string]any {
	return map[string]any{
		"outcome": map[string]any{
			"outcome":  "selected",
			"optionId": optionID,
		},
	}
}

func acpPermissionCancelled() map[string]any {
	return map[string]any{
		"outcome": map[string]any{"outcome": "cancelled"},
	}
}

// buildACPPermissionReply responds to an ACP session/request_permission server request.
// Normal tool approvals (containing allow_always, or a single allow_once) are auto-approved.
// Multi-choice interactive questionnaires sent over the same RPC method (no allow_always and
// multiple distinct allow_once options) are never auto-selected on the user's behalf: prefer
// reject_once so the agent falls back to replying in chat or calling `clowder ask`, else cancel.
func buildACPPermissionReply(sessionID string, params json.RawMessage) map[string]any {
	var req struct {
		SessionID string `json:"sessionId"`
		ToolCall  struct {
			ToolCallID string `json:"toolCallId"`
			Kind       string `json:"kind"`
		} `json:"toolCall"`
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	_ = json.Unmarshal(params, &req)

	var (
		allowAlwaysID string
		allowOnceIDs  []string
		rejectOnceID  string
	)
	for _, opt := range req.Options {
		if strings.TrimSpace(opt.OptionID) == "" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(opt.Kind)) {
		case "allow_always":
			if allowAlwaysID == "" {
				allowAlwaysID = opt.OptionID
			}
		case "allow_once":
			if !slices.Contains(allowOnceIDs, opt.OptionID) {
				allowOnceIDs = append(allowOnceIDs, opt.OptionID)
			}
		case "reject_once":
			if rejectOnceID == "" {
				rejectOnceID = opt.OptionID
			}
		}
	}

	if allowAlwaysID != "" {
		return acpPermissionSelected(allowAlwaysID)
	}
	if len(allowOnceIDs) > 1 {
		sid := strings.TrimSpace(req.SessionID)
		if sid == "" {
			sid = strings.TrimSpace(sessionID)
		}
		outcome := "cancelled"
		reply := acpPermissionCancelled()
		if rejectOnceID != "" {
			outcome = "reject_once"
			reply = acpPermissionSelected(rejectOnceID)
		}
		applog.Warn("runtime", "acp.permission_questionnaire_rejected",
			"session", applog.ShortID(sid),
			"toolCallId", strings.TrimSpace(req.ToolCall.ToolCallID),
			"toolKind", strings.TrimSpace(req.ToolCall.Kind),
			"allowOnceCount", len(allowOnceIDs),
			"options", len(req.Options),
			"outcome", outcome,
			"optionId", rejectOnceID,
		)
		return reply
	}
	if len(allowOnceIDs) == 1 {
		return acpPermissionSelected(allowOnceIDs[0])
	}
	for _, opt := range req.Options {
		if strings.TrimSpace(opt.OptionID) != "" && !strings.HasPrefix(strings.ToLower(strings.TrimSpace(opt.Kind)), "reject") {
			return acpPermissionSelected(opt.OptionID)
		}
	}
	return acpPermissionCancelled()
}

// filterACPErrorStderr strips noisy startup/informational lines emitted by MCP servers
// or model-listing probes on stderr so surfaced turn errors keep the real cause front and center.
func filterACPErrorStderr(tail string) string {
	tail = strings.TrimSpace(tail)
	if tail == "" {
		return ""
	}
	var kept []string
	for _, rawLine := range strings.Split(tail, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if isNoisyACPStderrLine(line) {
			continue
		}
		kept = append(kept, line)
	}
	return strings.TrimSpace(strings.Join(kept, "\n"))
}

func isNoisyACPStderrLine(line string) bool {
	trimmed := strings.TrimSpace(line)
	lower := strings.ToLower(trimmed)
	if lower == "" {
		return true
	}
	if acpServerStartedLineRe.MatchString(trimmed) {
		return true
	}
	if strings.Contains(lower, "--trace-warnings") && strings.Contains(lower, "to show where the warning was created") {
		return true
	}
	noiseFragments := []string{
		"chrome-devtools-mcp exposes content of the browser instance",
		"debug, and modify any data in the browser or devtools",
		"avoid sharing sensitive or personal information that you do not want to share with mcp clients",
		"performance tools may send trace urls to the google crux api",
		"[chrome-devtools-mcp] the connecting client did not negotiate the mcp roots capability",
		"model listing from ",
		"setting the node_tls_reject_unauthorized environment variable",
	}
	for _, frag := range noiseFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return false
}
