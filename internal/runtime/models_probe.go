package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const modelProbeTimeout = 12 * time.Second

// ModelOption describes one selectable model returned by a CLI harness.
type ModelOption struct {
	// Preserve an explicit empty list (known unsupported) versus missing metadata.
	ServiceTiers  []string `json:"serviceTiers,omitzero"`
	ResolvedModel string   `json:"resolvedModel,omitempty"`
	ID            string   `json:"id"`
	Label         string   `json:"label,omitempty"`
	Group         string   `json:"group,omitempty"`
	Description   string   `json:"description,omitempty"`
	IsDefault     bool     `json:"isDefault,omitempty"`
	EffortLevels  []string `json:"effortLevels,omitempty"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
}

// ProbedModelsResult is the exported model probing result returned by built-in and plugin harnesses.
type ProbedModelsResult = probedModelsResult

type probedModelsResult struct {
	Options             []ModelOption
	DefaultModel        string
	DefaultModelLabel   string
	DefaultEffortLevels []string
	DefaultEffort       string
}

type claudeInitResponse struct {
	Type     string `json:"type"`
	Response struct {
		Subtype   string `json:"subtype"`
		RequestID string `json:"request_id"`
		Response  struct {
			Models []struct {
				Value                 string   `json:"value"`
				ResolvedModel         string   `json:"resolvedModel"`
				DisplayName           string   `json:"displayName"`
				Description           string   `json:"description"`
				SupportsEffort        bool     `json:"supportsEffort"`
				SupportedEffortLevels []string `json:"supportedEffortLevels"`
			} `json:"models"`
		} `json:"response"`
	} `json:"response"`
}

// ProbeEnvOverrides supplies isolated account environment variables for
// harness auth and model probes without mutating process-wide environment.
type ProbeEnvOverrides struct {
	ExtraEnv map[string]string
	StripEnv []string
}

type probeEnvContextKey struct{}

// withProbeEnv attaches isolated environment overrides to ctx for ProbeModels / CheckAuth.
func withProbeEnv(ctx context.Context, env ProbeEnvOverrides) context.Context {
	if len(env.ExtraEnv) == 0 && len(env.StripEnv) == 0 {
		return ctx
	}
	return context.WithValue(ctx, probeEnvContextKey{}, env)
}

func probeEnvOverrides(ctx context.Context) ProbeEnvOverrides {
	if ctx == nil {
		return ProbeEnvOverrides{}
	}
	env, _ := ctx.Value(probeEnvContextKey{}).(ProbeEnvOverrides)
	return env
}

func probeEnvLookup(ctx context.Context, key string) string {
	ov := probeEnvOverrides(ctx)
	for k, v := range ov.ExtraEnv {
		if strings.EqualFold(k, key) {
			return v
		}
	}
	for _, s := range ov.StripEnv {
		if strings.EqualFold(s, key) {
			return ""
		}
	}
	return os.Getenv(key)
}

func probeGetenv(ctx context.Context) func(string) string {
	return func(key string) string { return probeEnvLookup(ctx, key) }
}

func probeEnvForContext(ctx context.Context) []string {
	env := append(procutil.WithNonInteractiveProbeEnv(nil), "NO_COLOR=1", "TERM=dumb")
	ov := probeEnvOverrides(ctx)
	if len(ov.ExtraEnv) > 0 || len(ov.StripEnv) > 0 {
		env = procutil.WithNonInteractiveProbeEnv(ApplyExtraEnv(env, ov.ExtraEnv, ov.StripEnv...))
	}
	return env
}

// ProbeACPModels queries a standard ACP stdio CLI via `initialize` + `session/new` to discover
// available models and the active default model. Used as the zero-code fallback for ACP plugins.
func ProbeACPModels(ctx context.Context, binPath string, args []string, initTimeout time.Duration) (ProbedModelsResult, bool) {
	if strings.TrimSpace(binPath) == "" {
		return ProbedModelsResult{}, false
	}
	timeout := initTimeout
	if timeout <= 0 {
		timeout = modelProbeTimeout
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cwd, _ := os.Getwd()
	if cwd == "" {
		cwd = os.TempDir()
	}
	conn, err := startJSONRPCConn(tctx, binPath, args, cwd, probeEnvForContext(tctx), nil, jsonrpcHandlers{})
	if err != nil {
		return ProbedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)
	if _, err := conn.Call(tctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "clowder-probe", "version": "2.0"},
	}); err != nil {
		return ProbedModelsResult{}, false
	}
	raw, err := conn.Call(tctx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": []any{},
	})
	if err != nil {
		return ProbedModelsResult{}, false
	}
	var meta acpSessionMeta
	if json.Unmarshal(raw, &meta) != nil || meta.Models == nil || len(meta.Models.AvailableModels) == 0 {
		return ProbedModelsResult{}, false
	}
	var res ProbedModelsResult
	appendACPFlatModelOptions(&res, meta.Models, nil, "")
	return res, len(res.Options) > 0
}

// startProbeCmd launches a short-lived CLI probe in its own process group so
// cancelling/cleaning up never leaks orphaned child processes.
func startProbeCmd(ctx context.Context, binPath string, args ...string) (*exec.Cmd, func()) {
	execBin, execArgs := ResolveProbeCommand(binPath, args...)
	cmd := exec.CommandContext(ctx, execBin, execArgs...)
	cmd.Env = WithAgyAutoUpdateDisabledIfAgy(binPath, probeEnvForContext(ctx))
	configureProcessGroup(cmd)
	cleanup := func() {
		killProcessTreeNow(cmd)
		_ = cmd.Wait()
	}
	return cmd, cleanup
}

func runProbeOutput(ctx context.Context, combineStderr bool, binPath string, args ...string) ([]byte, bool) {
	cmd, _ := startProbeCmd(ctx, binPath, args...)
	var buf bytes.Buffer
	cmd.Stdout = &buf
	if combineStderr {
		cmd.Stderr = &buf
	}
	if err := cmd.Start(); err != nil {
		return nil, false
	}
	if goruntime.GOOS == "windows" {
		// CommandContext owns cancellation and Wait drains the inherited pipes.
		err := cmd.Wait()
		return buf.Bytes(), err == nil
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return buf.Bytes(), err == nil
	case <-ctx.Done():
		// Kill the whole process group, then wait for the single Wait() goroutine
		// to finish draining pipes before reading buf.
		killProcessTreeNow(cmd)
		<-done
		return buf.Bytes(), false
	}
}

// runProbeStdout executes a short-lived probe command in its own process group
// and guarantees the entire process group is killed on timeout/cancellation.
func runProbeStdout(ctx context.Context, binPath string, args ...string) ([]byte, bool) {
	return runProbeOutput(ctx, false, binPath, args...)
}

// runProbeCombinedOutput is like runProbeStdout but merges stderr into output
// (used for `--version` checks that print to stderr).
func runProbeCombinedOutput(ctx context.Context, binPath string, args ...string) ([]byte, bool) {
	return runProbeOutput(ctx, true, binPath, args...)
}

// probeClaudeModels sends the Claude stream-json `initialize` control request
// to obtain the live account/config-resolved model list and effort levels.
func probeClaudeModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cmd, cleanup := startProbeCmd(
		tctx, binPath,
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return probedModelsResult{}, false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return probedModelsResult{}, false
	}
	cmd.Stderr = nil

	if err := cmd.Start(); err != nil {
		return probedModelsResult{}, false
	}
	defer cleanup()

	req := `{"type":"control_request","request_id":"clowder-probe-init","request":{"subtype":"initialize"}}` + "\n"
	if _, err := stdin.Write([]byte(req)); err != nil {
		return probedModelsResult{}, false
	}

	lineCh := make(chan []byte, 16)
	go func() {
		defer close(lineCh)
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			cp := append([]byte(nil), scanner.Bytes()...)
			select {
			case lineCh <- cp:
			case <-tctx.Done():
				return
			}
		}
	}()

	for {
		select {
		case <-tctx.Done():
			return probedModelsResult{}, false
		case line, ok := <-lineCh:
			if !ok {
				return probedModelsResult{}, false
			}
			res, parsed := parseClaudeInitResponse(line)
			if parsed {
				_ = stdin.Close()
				return res, true
			}
		}
	}
}

func parseClaudeInitResponse(line []byte) (probedModelsResult, bool) {
	var env claudeInitResponse
	if err := json.Unmarshal(bytes.TrimSpace(line), &env); err != nil {
		return probedModelsResult{}, false
	}
	if env.Type != "control_response" || env.Response.Subtype != "success" {
		return probedModelsResult{}, false
	}
	rawModels := env.Response.Response.Models
	if len(rawModels) == 0 {
		return probedModelsResult{}, false
	}

	var res probedModelsResult
	seen := map[string]bool{}
	for _, m := range rawModels {
		id := strings.TrimSpace(m.Value)
		if id == "" {
			continue
		}
		var efforts []string
		if m.SupportsEffort && len(m.SupportedEffortLevels) > 0 {
			efforts = normalizeEffortLevels(m.SupportedEffortLevels)
		}
		if id == "default" {
			res.DefaultModel = strings.TrimSpace(m.ResolvedModel)
			if res.DefaultModel != "" {
				res.DefaultModelLabel = res.DefaultModel
			}
			if len(efforts) > 0 {
				res.DefaultEffortLevels = efforts
			}
			continue
		}
		if seen[id] {
			continue
		}
		seen[id] = true

		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = id
		}
		desc := strings.TrimSpace(m.Description)
		resolved := strings.TrimSpace(m.ResolvedModel)
		if resolved != "" && resolved != id && resolved != label && !strings.Contains(desc, resolved) {
			if desc == "" {
				desc = resolved
			} else {
				desc = resolved + " · " + desc
			}
		}

		res.Options = append(res.Options, ModelOption{
			ID:            id,
			ResolvedModel: resolved,
			Label:         label,
			Description:   desc,
			EffortLevels:  efforts,
		})
	}
	if res.DefaultModel != "" {
		for _, opt := range res.Options {
			if strings.EqualFold(opt.ResolvedModel, res.DefaultModel) {
				res.DefaultModelLabel = opt.Label
				break
			}
		}
	}
	if len(res.DefaultEffortLevels) == 0 {
		for _, opt := range res.Options {
			if len(opt.EffortLevels) > 0 {
				res.DefaultEffortLevels = append([]string{}, opt.EffortLevels...)
				break
			}
		}
	}
	if len(res.Options) == 0 && res.DefaultModel == "" {
		return probedModelsResult{}, false
	}
	return res, true
}

func normalizeEffortLevels(levels []string) []string {
	return uniqueModelValues(levels)
}

func uniqueModelValues(levels []string) []string {
	out := make([]string, 0, len(levels))
	seen := map[string]bool{}
	for _, lv := range levels {
		s := strings.TrimSpace(lv)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func fallbackModelOptions(ids []string, efforts []string) []ModelOption {
	out := make([]ModelOption, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		out = append(out, ModelOption{
			ID:           id,
			Label:        id,
			EffortLevels: append([]string{}, efforts...),
		})
	}
	return out
}

func modelIDsFromOptions(opts []ModelOption) []string {
	out := make([]string, 0, len(opts))
	for _, opt := range opts {
		if opt.ID != "" {
			out = append(out, opt.ID)
		}
	}
	return out
}

// ResolvedHarnessModel holds the authoritative resolution of an agent's effective
// model ID, canonical (de-aliased) model ID, and matched ModelOption.
type ResolvedHarnessModel struct {
	ModelID     string
	CanonicalID string
	Option      *ModelOption
}

// FallbackDefaultModel returns the adapter's primary fallback model ID from FindSpec.
func FallbackDefaultModel(adapter string) string {
	if spec, ok := FindSpec(adapter); ok && len(spec.FallbackModels) > 0 {
		return strings.TrimSpace(spec.FallbackModels[0])
	}
	return ""
}

// ResolveEffectiveModel resolves explicitModel (or this harness's live default /
// spec fallback when empty) together with its canonical ResolvedModel and ModelOption.
func (h DetectedHarness) ResolveEffectiveModel(explicitModel string) ResolvedHarnessModel {
	modelID := strings.TrimSpace(explicitModel)
	if modelID != "" {
		return ResolvedHarnessModel{
			ModelID:     modelID,
			CanonicalID: ResolveCanonicalModel(h.ModelOptions, modelID),
			Option:      ResolveModelOption(h.ModelOptions, modelID),
		}
	}

	var opt *ModelOption
	if def := strings.TrimSpace(h.DefaultModel); def != "" {
		modelID = def
		opt = ResolveModelOption(h.ModelOptions, def)
	}
	if opt == nil {
		for i := range h.ModelOptions {
			if h.ModelOptions[i].IsDefault {
				opt = &h.ModelOptions[i]
				if modelID == "" {
					modelID = strings.TrimSpace(opt.ID)
				}
				break
			}
		}
	}
	if modelID == "" {
		modelID = FallbackDefaultModel(h.ID)
		if modelID != "" && opt == nil {
			opt = ResolveModelOption(h.ModelOptions, modelID)
		}
	}
	canonical := modelID
	if opt != nil {
		if rm := strings.TrimSpace(opt.ResolvedModel); rm != "" {
			canonical = rm
		}
	}
	return ResolvedHarnessModel{ModelID: modelID, CanonicalID: canonical, Option: opt}
}

// ResolveEffectiveModel looks up adapter (case-insensitively) in cached harnesses
// and resolves explicitModel (or the adapter's effective default) to its canonical model & option.
func ResolveEffectiveModel(cached []DetectedHarness, adapter, explicitModel string) (DetectedHarness, ResolvedHarnessModel, bool) {
	adp := strings.TrimSpace(adapter)
	if adp != "" {
		for _, h := range cached {
			if strings.EqualFold(strings.TrimSpace(h.ID), adp) {
				return h, h.ResolveEffectiveModel(explicitModel), true
			}
		}
	}
	modelID := strings.TrimSpace(explicitModel)
	if modelID == "" {
		modelID = FallbackDefaultModel(adp)
	}
	return DetectedHarness{}, ResolvedHarnessModel{ModelID: modelID, CanonicalID: modelID}, false
}

// matchUniqueModelOptionBySlug finds the unique option whose normalized ID slug
// (or, when includeResolved is true, ResolvedModel slug) equals raw's slug with
// compatible provider prefixes (at least one side unprefixed, or identical prefix).
// Ambiguous multi-provider collisions (e.g. A/fast vs B/fast) return nil instead of
// picking an arbitrary slice-order winner.
func matchUniqueModelOptionBySlug(options []ModelOption, raw string, includeResolved bool) *ModelOption {
	queryPrefix, slug := splitModelProviderAndSlug(raw)
	if slug == "" {
		return nil
	}
	compatible := func(candidate string) bool {
		candPrefix, candSlug := splitModelProviderAndSlug(candidate)
		if candSlug != slug {
			return false
		}
		return queryPrefix == "" || candPrefix == "" || queryPrefix == candPrefix
	}
	var match *ModelOption
	for i := range options {
		if compatible(options[i].ID) {
			if match != nil {
				return nil
			}
			match = &options[i]
		}
	}
	if match != nil || !includeResolved {
		return match
	}
	for i := range options {
		if rm := strings.TrimSpace(options[i].ResolvedModel); rm != "" && compatible(rm) {
			if match != nil {
				return nil
			}
			match = &options[i]
		}
	}
	return match
}

// ResolveCanonicalModel maps a configured model ID / alias (such as a profile hash or
// shortcut, including uniquely matching provider-prefixed slugs) to its underlying
// ResolvedModel when declared by a probed ModelOption.
func ResolveCanonicalModel(options []ModelOption, modelID string) string {
	clean := strings.TrimSpace(modelID)
	if clean == "" || len(options) == 0 {
		return clean
	}
	resolve := func(opt ModelOption) string {
		if rm := strings.TrimSpace(opt.ResolvedModel); rm != "" {
			return rm
		}
		return clean
	}
	for i := range options {
		if strings.TrimSpace(options[i].ID) == clean {
			return resolve(options[i])
		}
	}
	lower := strings.ToLower(clean)
	base := stripModelContextSuffix(lower)
	for i := range options {
		optID := strings.ToLower(strings.TrimSpace(options[i].ID))
		if optID == lower || (base != lower && stripModelContextSuffix(optID) == base) {
			return resolve(options[i])
		}
	}
	if opt := matchUniqueModelOptionBySlug(options, clean, false); opt != nil {
		return resolve(*opt)
	}
	return clean
}

// ResolveModelOption finds the best matching ModelOption for modelID, preferring exact
// and case-insensitive ID matches before falling back to context-suffix-stripped,
// ResolvedModel, and unambiguous provider-agnostic slug matches (e.g. "provider/model" vs "model").
func ResolveModelOption(options []ModelOption, modelID string) *ModelOption {
	clean := strings.TrimSpace(modelID)
	if clean == "" || len(options) == 0 {
		return nil
	}
	for i := range options {
		if strings.TrimSpace(options[i].ID) == clean {
			return &options[i]
		}
	}
	for i := range options {
		if strings.EqualFold(strings.TrimSpace(options[i].ID), clean) {
			return &options[i]
		}
	}
	base := stripModelContextSuffix(strings.ToLower(clean))
	for i := range options {
		if stripModelContextSuffix(strings.ToLower(strings.TrimSpace(options[i].ID))) == base {
			return &options[i]
		}
	}
	for i := range options {
		if rm := strings.TrimSpace(options[i].ResolvedModel); rm != "" && strings.EqualFold(rm, clean) {
			return &options[i]
		}
	}
	for i := range options {
		if rm := strings.TrimSpace(options[i].ResolvedModel); rm != "" && stripModelContextSuffix(strings.ToLower(rm)) == base {
			return &options[i]
		}
	}
	return matchUniqueModelOptionBySlug(options, clean, true)
}

func stripModelContextSuffix(lower string) string {
	if !strings.HasSuffix(lower, "]") {
		return lower
	}
	open := strings.LastIndexByte(lower, '[')
	if open < 0 || open+2 >= len(lower)-1 {
		return lower
	}
	unit := lower[len(lower)-2]
	if unit != 'k' && unit != 'm' {
		return lower
	}
	digits := lower[open+1 : len(lower)-2]
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return lower
		}
	}
	return lower[:open]
}

func splitModelProviderAndSlug(raw string) (provider, slug string) {
	s := strings.TrimSpace(raw)
	if strings.HasPrefix(s, "[") {
		var tuple []string
		if json.Unmarshal([]byte(s), &tuple) == nil && len(tuple) == 2 {
			return strings.ToLower(strings.TrimSpace(tuple[0])), stripModelContextSuffix(strings.ToLower(strings.TrimSpace(tuple[1])))
		}
	}
	if slash := strings.LastIndexByte(s, '/'); slash >= 0 {
		return strings.ToLower(strings.TrimSpace(s[:slash])), stripModelContextSuffix(strings.ToLower(strings.TrimSpace(s[slash+1:])))
	}
	return "", stripModelContextSuffix(strings.ToLower(s))
}
