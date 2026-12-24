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
	conn, err := startJSONRPCConn(tctx, binPath, args, cwd, probeEnv(), nil, jsonrpcHandlers{})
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
	cur := strings.TrimSpace(meta.Models.CurrentModelID)
	var res ProbedModelsResult
	seen := map[string]bool{}
	for _, m := range meta.Models.AvailableModels {
		id := strings.TrimSpace(m.ModelID)
		if id == "" {
			id = strings.TrimSpace(m.ID)
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(m.Name)
		if label == "" {
			label = id
		}
		isDef := cur != "" && id == cur
		res.Options = append(res.Options, ModelOption{
			ID:          id,
			Label:       label,
			Description: strings.TrimSpace(m.Description),
			IsDefault:   isDef,
		})
		if isDef {
			res.DefaultModel = id
			res.DefaultModelLabel = label
		}
	}
	return res, len(res.Options) > 0
}

func probeEnv() []string {
	return append(procutil.WithNonInteractiveProbeEnv(nil), "NO_COLOR=1", "TERM=dumb")
}

// startProbeCmd launches a short-lived CLI probe in its own process group so
// cancelling/cleaning up never leaks orphaned child processes.
func startProbeCmd(ctx context.Context, binPath string, args ...string) (*exec.Cmd, func()) {
	cmd := exec.CommandContext(ctx, binPath, args...)
	cmd.Env = WithAgyAutoUpdateDisabledIfAgy(binPath, probeEnv())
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
