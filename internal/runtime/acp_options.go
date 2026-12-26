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
)

var acpModelEffortSuffixes = []string{
	"-persistent", "-minimal", "-medium", "-xhigh", "-ultra", "-high", "-none", "-low", "-max", "-off",
}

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

func extractACPExecutorError(lastAssistant string) string {
	trimmed := strings.TrimRight(lastAssistant, "\r\n")
	if trimmed == "" {
		return ""
	}
	if idx := strings.LastIndexByte(trimmed, '\n'); idx >= 0 {
		candidate, hasWarn := stripACPWarningPrefix(trimmed[idx+1:])
		if hasWarn && isACPExecutorErrorLine(candidate, true) {
			return candidate
		}
		return ""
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
	if acpStatusCodeErrorRe.MatchString(line) || acpHTTPStatusErrorRe.MatchString(line) {
		return true
	}
	for _, prefix := range acpWarnErrorPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

// splitACPTrailingWarningChunk separates a trailing line-start "⚠..." candidate
// (together with any immediately preceding line breaks) so the parser can hold
// it until turn completion instead of polluting live assistant text with an
// upstream ACP executor error.
func splitACPTrailingWarningChunk(text string, atLineStart bool) (emitNow, hold string) {
	if !strings.Contains(text, "⚠") {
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
	lastLine := strings.TrimLeft(trimmedEnd[lineStart:], " \t")
	if !strings.HasPrefix(lastLine, "⚠") {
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

	if model == "" && meta.Models != nil && strings.TrimSpace(meta.Models.CurrentModelID) == "" && len(meta.Models.AvailableModels) > 0 {
		if firstID := strings.TrimSpace(meta.Models.AvailableModels[0].ModelID); firstID != "" {
			model = firstID
		} else if firstID := strings.TrimSpace(meta.Models.AvailableModels[0].ID); firstID != "" {
			model = firstID
		}
	}

	model, effort, err := applyACPModelOption(ctx, conn, meta, model, effort)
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

func applyACPModelOption(ctx context.Context, conn *jsonrpcConn, meta *acpSessionMeta, model, effort string) (string, string, error) {
	var err error
	if model == "" {
		return model, effort, err
	}
	if opt := findACPConfigOption(meta.ConfigOptions, "model"); opt != nil {
		normalizedModel, inferredEffort := resolveACPModelOption(opt, model)
		if normalizedModel != "" {
			model = normalizedModel
			if effort == "" && inferredEffort != "" {
				effort = inferredEffort
			}
		}
		if strings.TrimSpace(opt.CurrentValue) != model {
			_, err = setACPConfigOption(ctx, conn, meta, opt.ID, model)
		}
		return model, effort, err
	}
	if meta.Models != nil && len(meta.Models.AvailableModels) > 0 {
		model = resolveACPFlatModelID(meta.Models.AvailableModels, model)
	}
	if meta.Models == nil || strings.TrimSpace(meta.Models.CurrentModelID) != model {
		var raw json.RawMessage
		raw, err = conn.Call(ctx, "session/set_model", map[string]any{
			"sessionId": meta.SessionID,
			"modelId":   model,
		})
		if err == nil {
			refreshACPConfigOptions(meta, raw)
		}
	}
	return model, effort, err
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

func resolveACPFlatModelID(available []struct {
	ModelID     string `json:"modelId"`
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}, requested string) string {
	req := strings.TrimSpace(requested)
	if req == "" || len(available) == 0 {
		return requested
	}
	var ciMatches, slugMatches []string
	reqSlug := normalizeACPModelSlug(req)
	for _, m := range available {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" {
			continue
		}
		if id == req {
			return id
		}
		if strings.EqualFold(id, req) {
			ciMatches = append(ciMatches, id)
		} else if reqSlug != "" && normalizeACPModelSlug(id) == reqSlug {
			slugMatches = append(slugMatches, id)
		}
	}
	if len(ciMatches) == 1 {
		return ciMatches[0]
	}
	if len(slugMatches) == 1 {
		return slugMatches[0]
	}
	return requested
}

func resolveACPModelOption(opt *acpConfigOption, requested string) (model string, inferredEffort string) {
	choices := opt.flatChoices()
	if len(choices) == 0 {
		return requested, ""
	}
	for _, o := range choices {
		if o.Value == requested {
			return requested, ""
		}
	}
	// Support matching bare model IDs (or "provider/model") against JSON-tuple
	// ACP model values such as DeepSeek DSH's `["deepseek-official","deepseek-v4-flash"]`
	// when the match is unambiguous.
	var tupleMatches []string
	for _, o := range choices {
		var pair []string
		if json.Unmarshal([]byte(o.Value), &pair) == nil && len(pair) == 2 {
			if pair[1] == requested || pair[0]+"/"+pair[1] == requested {
				tupleMatches = append(tupleMatches, o.Value)
			}
		}
	}
	if len(tupleMatches) == 1 {
		return tupleMatches[0], ""
	}
	// Legacy Antigravity model IDs combined model + effort (e.g. "gemini-4-hydrogen-high").
	// When the ACP catalog exposes base models + separate thought_level, split cleanly.
	for _, suffix := range []string{"xhigh", "high", "medium", "low", "minimal", "none", "max"} {
		dash := "-" + suffix
		if strings.HasSuffix(requested, dash) {
			base := strings.TrimSuffix(requested, dash)
			for _, o := range choices {
				if o.Value == base {
					return base, suffix
				}
			}
		}
	}
	return requested, ""
}

func normalizeACPModelSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	return s
}

func stripACPModelDateSuffix(slug string) (string, bool) {
	if len(slug) > 9 && slug[len(slug)-9] == '-' {
		tail := slug[len(slug)-8:]
		if tail[0] == '2' && tail[1] == '0' {
			allDigits := true
			for i := 2; i < 8; i++ {
				if tail[i] < '0' || tail[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				return slug[:len(slug)-9], true
			}
		}
	}
	return slug, false
}

func stripACPModelEffortSuffix(slug string) (string, bool) {
	for _, suffix := range acpModelEffortSuffixes {
		if len(slug) > len(suffix) && strings.HasSuffix(slug, suffix) {
			return slug[:len(slug)-len(suffix)], true
		}
	}
	return slug, false
}

// acpResponseModelMatchesRequested reports whether a backend-returned response model
// represents the same underlying model as the requested model ID.
// Tolerates provider prefixes, `-YYYYMMDD` date snapshot suffixes, and an effort suffix
// present on one side only (e.g. requested `gemini-4-neon-high` vs response `gemini-4-neon`),
// while still treating canary/variant suffixes (e.g. `gemini-4-neon-r`, `gemini-4-neon-d`,
// `gemini-4-hydrogen-tiered-high`) and effort mismatches as distinct models.
func acpResponseModelMatchesRequested(requested, actual string) bool {
	reqSlug := normalizeACPModelSlug(requested)
	actSlug := normalizeACPModelSlug(actual)
	if reqSlug == "" || actSlug == "" {
		return true
	}
	if reqSlug == actSlug {
		return true
	}
	reqNoDate, reqHasDate := stripACPModelDateSuffix(reqSlug)
	actNoDate, actHasDate := stripACPModelDateSuffix(actSlug)
	if (reqHasDate || actHasDate) && reqNoDate == actNoDate {
		return true
	}
	reqNoEffort, reqHasEffort := stripACPModelEffortSuffix(reqNoDate)
	actNoEffort, actHasEffort := stripACPModelEffortSuffix(actNoDate)
	if reqHasEffort != actHasEffort && reqNoEffort == actNoEffort {
		return true
	}
	return false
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
