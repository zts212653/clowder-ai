package runtime

import (
	"context"
	"encoding/json"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ApplyExtraEnv removes inherited keys before applying explicit probe overrides.
func ApplyExtraEnv(base []string, extra map[string]string, strip ...string) []string {
	if len(extra) == 0 && len(strip) == 0 {
		return base
	}
	drop := make(map[string]bool, len(extra)+len(strip))
	for k := range extra {
		drop[strings.ToUpper(k)] = true
	}
	for _, k := range strip {
		if t := strings.TrimSpace(k); t != "" {
			drop[strings.ToUpper(t)] = true
		}
	}
	out := make([]string, 0, len(base)+len(extra))
	for _, kv := range base {
		k, _, ok := strings.Cut(kv, "=")
		if ok && drop[strings.ToUpper(k)] {
			continue
		}
		out = append(out, kv)
	}
	for k, v := range extra {
		if strings.TrimSpace(k) != "" {
			out = append(out, k+"="+v)
		}
	}
	return out
}

// probeACPModels connects to a stdio ACP agent, creates a disposable session,
// and parses advertised model / effort options from session/new metadata.
func probeACPModels(ctx context.Context, binary string, args []string, extraEnv ...map[string]string) (probedModelsResult, bool) {
	tctx, cancel := context.WithTimeout(ctx, modelProbeTimeout)
	defer cancel()

	cwd, _ := os.Getwd()
	if cwd == "" {
		cwd = os.TempDir()
	}

	env := probeEnvForContext(ctx)
	if len(extraEnv) > 0 && len(extraEnv[0]) > 0 {
		env = procutil.WithNonInteractiveProbeEnv(ApplyExtraEnv(env, extraEnv[0]))
	}

	conn, err := startJSONRPCConn(tctx, binary, args, cwd, env, nil, jsonrpcHandlers{})
	if err != nil {
		return probedModelsResult{}, false
	}
	defer closeJSONRPCProbe(conn, cancel)

	if _, err := conn.Call(tctx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "clowder-probe", "version": "2.0"},
	}); err != nil {
		return probedModelsResult{}, false
	}

	raw, err := conn.Call(tctx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": []any{},
	})
	if err != nil {
		return probedModelsResult{}, false
	}

	return parseACPSessionModels(raw)
}

func parseACPSessionModels(raw json.RawMessage) (probedModelsResult, bool) {
	var meta acpSessionMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return probedModelsResult{}, false
	}

	var res probedModelsResult
	efforts, defaultEffort := extractACPEffortOptions(meta.ConfigOptions)
	res.DefaultEffortLevels = efforts
	res.DefaultEffort = defaultEffort

	if modelOpt := findACPConfigOption(meta.ConfigOptions, "model"); modelOpt != nil {
		appendACPConfigModelOptions(&res, modelOpt, efforts, defaultEffort)
	} else if meta.Models != nil {
		appendACPFlatModelOptions(&res, meta.Models, efforts, defaultEffort)
	}

	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}

func extractACPEffortOptions(opts []acpConfigOption) ([]string, string) {
	effOpt := findACPConfigOption(opts, "thought_level", "reasoning_effort", "effort")
	if effOpt == nil {
		return nil, ""
	}
	var efforts []string
	for _, o := range effOpt.flatChoices() {
		if v := strings.TrimSpace(o.Value); v != "" {
			efforts = append(efforts, v)
		}
	}
	return normalizeEffortLevels(efforts), strings.TrimSpace(effOpt.CurrentValue)
}

func appendACPConfigModelOptions(res *probedModelsResult, modelOpt *acpConfigOption, efforts []string, defaultEffort string) {
	seen := map[string]bool{}
	cur := strings.TrimSpace(modelOpt.CurrentValue)
	choices := modelOpt.flatChoices()
	distinctGroups := map[string]bool{}
	for _, o := range choices {
		if o.GroupName != "" {
			distinctGroups[o.GroupName] = true
		}
	}
	multiGroup := len(distinctGroups) > 1
	for _, o := range choices {
		id := strings.TrimSpace(o.Value)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(o.Name)
		if label == "" {
			label = id
		}
		if multiGroup && o.GroupName != "" && !strings.HasPrefix(strings.ToLower(label), strings.ToLower(o.GroupName)) {
			label = o.GroupName + " · " + label
		}
		isDef := cur != "" && id == cur
		res.Options = append(res.Options, ModelOption{
			ID:            id,
			Label:         label,
			Group:         strings.TrimSpace(o.GroupName),
			Description:   strings.TrimSpace(o.Description),
			IsDefault:     isDef,
			EffortLevels:  append([]string{}, efforts...),
			DefaultEffort: defaultEffort,
		})
		if isDef {
			res.DefaultModel = id
			res.DefaultModelLabel = label
		}
	}
}

func appendACPFlatModelOptions(res *probedModelsResult, models *struct {
	CurrentModelID  string         `json:"currentModelId"`
	AvailableModels []acpFlatModel `json:"availableModels"`
}, efforts []string, defaultEffort string) {
	seen := map[string]bool{}
	cur := strings.TrimSpace(models.CurrentModelID)
	for _, m := range models.AvailableModels {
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
			ID:            id,
			Label:         label,
			Description:   strings.TrimSpace(m.Description),
			IsDefault:     isDef,
			EffortLevels:  append([]string{}, efforts...),
			DefaultEffort: defaultEffort,
		})
		if isDef {
			res.DefaultModel = id
			res.DefaultModelLabel = label
		}
	}
}
