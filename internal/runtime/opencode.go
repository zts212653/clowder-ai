package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

type OpenCodeRunner struct{ Binary string }

func (r *OpenCodeRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "opencode"
	}
	return (&ACPRunner{Binary: bin, Args: []string{"acp"}}).Run(ctx, req)
}
func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// probeOpenCodeModels asks OpenCode itself over ACP, since its default model depends on the login and
// is usually absent from opencode.json; that file is only the fallback.
//
// The probe must leave no session in the user's history. 2.x can delete it, and must use the real
// database because logins live there. 1.x cannot delete, but keeps logins in auth.json, so an
// in-memory database is enough; it supports one since 1.3.3, and older versions use the config file.
func probeOpenCodeModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	if res, ok := probeACPModelsCore(ctx, binPath, []string{"acp"}, 0, nil, openCodeMemoryDBEnv); ok {
		normalizeOpenCodeModels(&res)
		return res, true
	}
	return readOpenCodeConfigModels(ctx)
}

func openCodeMemoryDBEnv(version string) map[string]string {
	v := parseNumericVersion(version)
	if slices.Compare(v[:], []int{1, 3, 3}) < 0 {
		return nil
	}
	return map[string]string{"OPENCODE_DB": ":memory:"}
}

// normalizeOpenCodeModels turns OpenCode's "Provider/Model" names into group + label. Reasoning levels
// are per model and only reported for the current one, so they stay on that option alone: a
// harness-wide default would leak to every model without its own.
func normalizeOpenCodeModels(res *probedModelsResult) {
	res.DefaultEffortLevels, res.DefaultEffort = nil, ""
	for i := range res.Options {
		opt := &res.Options[i]
		if provider, name, ok := strings.Cut(opt.Label, "/"); ok && opt.Group == "" && strings.TrimSpace(name) != "" {
			opt.Group, opt.Label = strings.TrimSpace(provider), strings.TrimSpace(name)
		}
		if opt.IsDefault {
			res.DefaultModelLabel = opt.Label
			opt.EffortLevels = slices.DeleteFunc(opt.EffortLevels, func(lv string) bool {
				return strings.EqualFold(lv, "default")
			})
			if strings.EqualFold(opt.DefaultEffort, "default") {
				opt.DefaultEffort = ""
			}
		} else {
			opt.EffortLevels, opt.DefaultEffort = nil, ""
		}
	}
}

func readOpenCodeConfigModels(ctx context.Context) (probedModelsResult, bool) {
	var paths []string
	if p := strings.TrimSpace(probeEnvLookup(ctx, "OPENCODE_CONFIG")); p != "" {
		paths = append(paths, p)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		paths = append(paths,
			filepath.Join(home, ".config", "opencode", "opencode.json"),
			filepath.Join(home, ".opencode", "opencode.json"),
		)
	}
	for _, p := range paths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if res, ok := parseOpenCodeConfigJSON(raw); ok {
			return res, true
		}
	}
	return probedModelsResult{}, false
}

func parseOpenCodeConfigJSON(raw []byte) (probedModelsResult, bool) {
	var cfg struct {
		Model    string `json:"model"`
		Provider map[string]struct {
			Name   string `json:"name"`
			Models map[string]struct {
				Name string `json:"name"`
			} `json:"models"`
		} `json:"provider"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return probedModelsResult{}, false
	}

	var res probedModelsResult
	if m := strings.TrimSpace(cfg.Model); m != "" {
		res.DefaultModel = m
		res.DefaultModelLabel = m
	}

	seen := map[string]bool{}
	add := func(id, label, group string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		res.Options = append(res.Options, ModelOption{
			ID:        id,
			Label:     label,
			Group:     group,
			IsDefault: res.DefaultModel != "" && id == res.DefaultModel,
		})
	}

	if res.DefaultModel != "" {
		add(res.DefaultModel, res.DefaultModel, "")
	}
	provNames := make([]string, 0, len(cfg.Provider))
	for name := range cfg.Provider {
		provNames = append(provNames, name)
	}
	sort.Strings(provNames)
	for _, provID := range provNames {
		prov := cfg.Provider[provID]
		modelIDs := make([]string, 0, len(prov.Models))
		for mid := range prov.Models {
			modelIDs = append(modelIDs, mid)
		}
		sort.Strings(modelIDs)
		for _, mid := range modelIDs {
			fullID := provID + "/" + mid
			label := strings.TrimSpace(prov.Models[mid].Name)
			if label == "" {
				label = fullID
			}
			group := strings.TrimSpace(prov.Name)
			if group == "" {
				group = provID
			}
			add(fullID, label, group)
		}
	}

	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}
