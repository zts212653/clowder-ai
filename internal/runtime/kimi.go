package runtime

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/BurntSushi/toml"
)

type KimiRunner struct{ Binary string }

func (r *KimiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "kimi"
	}
	return (&ACPRunner{Binary: bin, Args: []string{"acp"}}).Run(ctx, req)
}

func probeKimiModels(ctx context.Context, _ string) (probedModelsResult, bool) {
	shareDir := kimiHomeDir(probeGetenv(ctx))
	if shareDir == "" {
		return probedModelsResult{}, false
	}
	raw, err := os.ReadFile(filepath.Join(shareDir, "config.toml"))
	if err != nil {
		return probedModelsResult{}, false
	}
	return parseKimiConfigToml(string(raw))
}

func parseKimiConfigToml(src string) (probedModelsResult, bool) {
	var doc struct {
		DefaultModel string         `toml:"default_model"`
		Models       map[string]any `toml:"models"`
	}
	md, err := toml.Decode(normalizeTOMLInput(src), &doc)
	if err != nil {
		return probedModelsResult{}, false
	}
	var res probedModelsResult
	res.DefaultModel = strings.TrimSpace(doc.DefaultModel)
	res.DefaultModelLabel = res.DefaultModel
	seen := map[string]bool{}
	addModel := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		res.Options = append(res.Options, ModelOption{
			ID:        id,
			Label:     id,
			IsDefault: res.DefaultModel != "" && id == res.DefaultModel,
		})
	}
	if res.DefaultModel != "" {
		addModel(res.DefaultModel)
	}
	for _, key := range md.Keys() {
		if len(key) >= 2 && key[0] == "models" {
			addModel(key[1])
		}
	}
	for _, id := range slices.Sorted(maps.Keys(doc.Models)) {
		addModel(id)
	}
	if len(res.Options) == 0 {
		return probedModelsResult{}, false
	}
	return res, true
}

func kimiConfigHasAPIKey(src string) bool {
	var root map[string]any
	if _, err := toml.Decode(normalizeTOMLInput(src), &root); err != nil {
		return false
	}
	return hasNonEmptyTOMLStringKey(root, "api_key")
}

func hasNonEmptyTOMLStringKey(val any, targetKey string) bool {
	switch v := val.(type) {
	case map[string]any:
		for k, child := range v {
			if k == targetKey {
				if s, ok := child.(string); ok && strings.TrimSpace(s) != "" {
					return true
				}
			}
			if hasNonEmptyTOMLStringKey(child, targetKey) {
				return true
			}
		}
	case []map[string]any:
		for _, elem := range v {
			if hasNonEmptyTOMLStringKey(elem, targetKey) {
				return true
			}
		}
	case []any:
		for _, elem := range v {
			if hasNonEmptyTOMLStringKey(elem, targetKey) {
				return true
			}
		}
	}
	return false
}
