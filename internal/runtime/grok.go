package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"sort"
	"strings"
)

// GrokRunner invokes Grok Build (`grok`) over ACP (`grok agent --no-leader --always-approve stdio`)
// via ACPRunner, supporting session creation/resume (`session/load`), model and reasoning-effort
// selection, streaming updates, usage reporting, and clean cancellation (`session/cancel`).
type GrokRunner struct {
	Binary string // defaults to "grok"
}

type grokACPModelMeta struct {
	SupportsReasoningEffort bool   `json:"supportsReasoningEffort"`
	ReasoningEffort         string `json:"reasoningEffort"`
	ReasoningEfforts        []struct {
		ID      string `json:"id"`
		Value   string `json:"value"`
		Default bool   `json:"default"`
	} `json:"reasoningEfforts"`
}

type grokACPInitResponse struct {
	Meta *struct {
		ModelState *struct {
			CurrentModelID  string `json:"currentModelId"`
			AvailableModels []struct {
				ModelID     string            `json:"modelId"`
				ID          string            `json:"id"`
				Name        string            `json:"name"`
				Description string            `json:"description"`
				Meta        *grokACPModelMeta `json:"_meta"`
			} `json:"availableModels"`
		} `json:"modelState"`
	} `json:"_meta"`
}

func buildGrokACPArgs(req RunRequest) []string {
	args := []string{
		"agent",
		"--no-leader",
		"--always-approve",
	}
	if model := strings.TrimSpace(req.Model); model != "" {
		args = append(args, "--model", model)
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		args = append(args, "--reasoning-effort", effort)
	}
	args = append(args, "stdio")
	return args
}

func (r *GrokRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := strings.TrimSpace(r.Binary)
	if bin == "" {
		bin = "grok"
	}
	acp := &ACPRunner{
		Binary:    bin,
		BuildArgs: buildGrokACPArgs,
	}
	return acp.Run(ctx, req)
}

// probeGrokModels queries Grok's live model catalog and per-model reasoning effort levels.
// It prefers a single ACP `initialize` handshake against `grok agent --no-leader stdio`
// (which returns full `_meta.modelState` with per-model `reasoningEfforts` without needing
// authentication or creating a session), and falls back to parsing `grok models`.
func probeGrokModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	if res, ok := probeGrokModelsViaACPInit(ctx, binPath); ok {
		return res, true
	}
	return probeGrokModelsViaCLI(ctx, binPath)
}

func probeGrokModelsViaACPInit(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cwd, cleanupDir, err := newProbeWorkDir()
	if err != nil {
		return probedModelsResult{}, false
	}
	defer cleanupDir()

	conn, err := startJSONRPCConn(tctx, binPath, []string{"agent", "--no-leader", "stdio"}, cwd, probeEnvForContext(tctx), nil, jsonrpcHandlers{})
	if err != nil {
		return probedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)

	raw, err := conn.Call(tctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "clowder-probe", "version": "2.0"},
	})
	if err != nil {
		return probedModelsResult{}, false
	}
	return parseGrokACPInitModels(raw)
}

func parseGrokACPInitModels(raw json.RawMessage) (probedModelsResult, bool) {
	var initResp grokACPInitResponse
	if err := json.Unmarshal(raw, &initResp); err != nil {
		return probedModelsResult{}, false
	}
	if initResp.Meta == nil || initResp.Meta.ModelState == nil {
		return probedModelsResult{}, false
	}

	ms := initResp.Meta.ModelState
	cur := strings.TrimSpace(ms.CurrentModelID)
	seen := map[string]bool{}
	var res probedModelsResult

	for _, m := range ms.AvailableModels {
		id := firstNonEmptyStr(m.ModelID, m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true

		label := firstNonEmptyStr(m.Name, id)
		efforts, defaultEffort := parseGrokModelEfforts(m.Meta)
		isDef := cur != "" && id == cur
		opt := ModelOption{
			ID:            id,
			Label:         label,
			Description:   strings.TrimSpace(m.Description),
			IsDefault:     isDef,
			EffortLevels:  efforts,
			DefaultEffort: defaultEffort,
		}
		res.Options = append(res.Options, opt)

		if isDef {
			res.DefaultModel = id
			res.DefaultModelLabel = label
			if len(efforts) > 0 {
				res.DefaultEffortLevels = append([]string{}, efforts...)
			}
			if defaultEffort != "" {
				res.DefaultEffort = defaultEffort
			}
		}
	}

	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	if res.DefaultModel == "" {
		res.DefaultModel = res.Options[0].ID
		res.DefaultModelLabel = res.Options[0].Label
		res.Options[0].IsDefault = true
	}
	if len(res.DefaultEffortLevels) == 0 {
		for _, o := range res.Options {
			if len(o.EffortLevels) > 0 {
				res.DefaultEffortLevels = append([]string{}, o.EffortLevels...)
				if res.DefaultEffort == "" {
					res.DefaultEffort = o.DefaultEffort
				}
				break
			}
		}
	}
	return res, true
}

func parseGrokModelEfforts(meta *grokACPModelMeta) ([]string, string) {
	if meta == nil {
		return nil, ""
	}
	defaultEffort := strings.TrimSpace(meta.ReasoningEffort)
	var efforts []string
	for _, eff := range meta.ReasoningEfforts {
		v := firstNonEmptyStr(eff.Value, eff.ID)
		if v == "" {
			continue
		}
		efforts = append(efforts, v)
		if eff.Default && defaultEffort == "" {
			defaultEffort = v
		}
	}
	return sortEffortLevelsAsc(normalizeEffortLevels(efforts)), defaultEffort
}

func sortEffortLevelsAsc(levels []string) []string {
	if len(levels) <= 1 {
		return levels
	}
	order := map[string]int{
		"none": 0, "off": 1, "minimal": 2, "low": 3,
		"medium": 4, "high": 5, "xhigh": 6, "max": 7,
	}
	out := append([]string{}, levels...)
	sort.SliceStable(out, func(i, j int) bool {
		ri, oki := order[strings.ToLower(out[i])]
		rj, okj := order[strings.ToLower(out[j])]
		if oki && okj {
			return ri < rj
		}
		if oki != okj {
			return oki
		}
		return false
	})
	return out
}

func probeGrokModelsViaCLI(ctx context.Context, binPath string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	out, _ := runProbeStdout(tctx, binPath, "models")
	if len(out) == 0 {
		return probedModelsResult{}, false
	}
	return parseGrokModelsOutput(string(out))
}

func parseGrokModelsOutput(raw string) (probedModelsResult, bool) {
	clean := ansiEscapeRe.ReplaceAllString(raw, "")
	var (
		defaultModel string
		options      []ModelOption
		seen         = map[string]bool{}
		inList       bool
	)

	scanner := bufio.NewScanner(strings.NewReader(clean))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "default model:") {
			defaultModel = strings.TrimSpace(line[len("default model:"):])
			continue
		}
		if strings.HasPrefix(lower, "available models") {
			inList = true
			continue
		}
		if !inList && !strings.HasPrefix(line, "* ") && !strings.HasPrefix(line, "- ") {
			continue
		}
		isStar := strings.HasPrefix(line, "* ")
		if isStar || strings.HasPrefix(line, "- ") {
			item := strings.TrimSpace(line[2:])
			if item == "" {
				continue
			}
			isDef := isStar
			if strings.HasSuffix(strings.ToLower(item), "(default)") {
				isDef = true
				item = strings.TrimSpace(item[:len(item)-len("(default)")])
			}
			fields := strings.Fields(item)
			if len(fields) == 0 {
				continue
			}
			id := fields[0]
			if seen[id] {
				continue
			}
			seen[id] = true
			if isDef && defaultModel == "" {
				defaultModel = id
			}
			options = append(options, ModelOption{
				ID:        id,
				Label:     id,
				IsDefault: isDef,
			})
		}
	}

	if len(options) == 0 {
		return probedModelsResult{}, false
	}
	var defLabel string
	for i := range options {
		if defaultModel != "" && options[i].ID == defaultModel {
			options[i].IsDefault = true
			defLabel = options[i].Label
		}
	}
	return probedModelsResult{
		Options:           options,
		DefaultModel:      defaultModel,
		DefaultModelLabel: defLabel,
	}, true
}
