package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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

// probeOpenCodeModels reads configured models from local opencode.json (read-only;
// deliberately avoids spawning opencode for discovery per LL-055).
func probeOpenCodeModels(ctx context.Context, _ string) (probedModelsResult, bool) {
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
