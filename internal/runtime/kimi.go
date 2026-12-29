package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/BurntSushi/toml"
)

const (
	KimiDefaultBaseURL = "https://api.kimi.com/coding/v1"
	KimiGlobalBaseURL  = "https://api.kimi.ai/coding/v1"
)

// KimiCredential describes a resolved Kimi Code 2.x or legacy 1.x credential on disk.
type KimiCredential struct {
	RelPath    string // POSIX slash-separated relative path (e.g. "credentials/kimi-code.json" or "credentials.json")
	Raw        string
	Token      string
	Email      string
	Region     string // "mainland-cn" | "global" | ""
	ConfigTOML string
}

// KimiRegionBaseURL maps a Kimi Code 2.x region identifier to its official coding API base URL.
func KimiRegionBaseURL(region string) string {
	switch strings.TrimSpace(region) {
	case "global":
		return KimiGlobalBaseURL
	case "mainland-cn":
		return KimiDefaultBaseURL
	default:
		return ""
	}
}

// ParseKimiCredentialJSON parses a Kimi credential JSON blob.
// Revoked 2.x records (non-empty revoked_reason_code) return revoked=true, ok=false
// even when access_token is still populated.
func ParseKimiCredentialJSON(raw []byte) (token, refresh, email string, revoked, ok bool) {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return "", "", "", false, false
	}
	if firstKimiJSONString(m, "revoked_reason_code") != "" {
		return "", "", "", true, false
	}
	token = firstKimiJSONString(m, "access_token", "accessToken", "token", "api_key", "key")
	refresh = firstKimiJSONString(m, "refresh_token", "refreshToken")
	email = firstKimiJSONString(m, "email")
	return token, refresh, email, false, token != "" || refresh != ""
}

func kimiCredentialCandidates(dir string) (candidates []string, cfgRaw, region string, managedOK bool) {
	var storageName string
	if b, err := os.ReadFile(filepath.Join(dir, "config.toml")); err == nil {
		cfgRaw = string(b)
		storageName, region, managedOK = parseKimiManagedProvider(cfgRaw)
	}
	if region == "" {
		if b, err := os.ReadFile(filepath.Join(dir, "region")); err == nil {
			if r := strings.TrimSpace(string(b)); r == "mainland-cn" || r == "global" {
				region = r
			}
		}
	}
	candidates = []string{"credentials/kimi-code.json", "credentials.json", "auth.json"}
	if storageName != "" {
		candidates = []string{"credentials/" + storageName + ".json"}
	}
	return candidates, cfgRaw, region, managedOK
}

// ResolveKimiCredential locates the active Kimi Code 2.x (`credentials/<name>.json`) or legacy 1.x
// (`credentials.json` / `auth.json`) credential inside dir, skipping revoked 2.x records.
// When config.toml explicitly binds [providers."managed:kimi-code".oauth].key, only that exact
// credential file is inspected so a revoked/missing region never falls back to another region's token.
func ResolveKimiCredential(dir string) (KimiCredential, bool) {
	if strings.TrimSpace(dir) == "" {
		return KimiCredential{}, false
	}
	candidates, cfgRaw, region, managedOK := kimiCredentialCandidates(dir)
	for _, rel := range candidates {
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		tok, _, email, _, ok := ParseKimiCredentialJSON(raw)
		if !ok {
			continue
		}
		cred := KimiCredential{
			RelPath: rel,
			Raw:     string(bytes.TrimSpace(raw)),
			Token:   tok,
			Email:   email,
		}
		if strings.HasPrefix(rel, "credentials/") {
			cred.Region = region
			if managedOK {
				cred.ConfigTOML = cfgRaw
			}
		}
		return cred, true
	}
	return KimiCredential{}, false
}

// HasRevokedKimiCredential reports whether dir contains an explicitly revoked Kimi 2.x
// credential file (non-empty revoked_reason_code) and no active non-revoked credential.
func HasRevokedKimiCredential(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	candidates, _, _, _ := kimiCredentialCandidates(dir)
	sawRevoked := false
	for _, rel := range candidates {
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		_, _, _, revoked, ok := ParseKimiCredentialJSON(raw)
		if ok {
			return false
		}
		if revoked {
			sawRevoked = true
		}
	}
	return sawRevoked
}

// MergeKimiManagedConfig updates only the [providers."managed:kimi-code"] provider
// (and its managed models/services when present in accTOML) inside baseTOML,
// preserving unrelated user providers and settings.
func MergeKimiManagedConfig(baseTOML, accTOML, relPath, region string) (string, error) {
	doc := map[string]any{}
	if strings.TrimSpace(baseTOML) != "" {
		if _, err := toml.Decode(normalizeTOMLInput(baseTOML), &doc); err != nil {
			return "", err
		}
	}
	var accDoc map[string]any
	if strings.TrimSpace(accTOML) != "" {
		if _, err := toml.Decode(normalizeTOMLInput(accTOML), &accDoc); err != nil {
			return "", err
		}
	}

	providers, _ := doc["providers"].(map[string]any)
	if providers == nil {
		providers = map[string]any{}
		doc["providers"] = providers
	}
	oldProv, _ := providers["managed:kimi-code"].(map[string]any)
	oldOAuth, _ := oldProv["oauth"].(map[string]any)
	oldKey, _ := oldOAuth["key"].(string)
	if accProvs, _ := accDoc["providers"].(map[string]any); accProvs != nil && accProvs["managed:kimi-code"] != nil {
		providers["managed:kimi-code"] = accProvs["managed:kimi-code"]
	} else {
		key := "oauth/" + strings.TrimSuffix(path.Base(path.Clean(relPath)), ".json")
		oauth := map[string]any{"storage": "file", "key": key}
		baseURL := KimiDefaultBaseURL
		if region == "global" {
			baseURL = KimiGlobalBaseURL
			oauth["oauth_host"] = "https://auth.kimi.ai"
		}
		providers["managed:kimi-code"] = map[string]any{
			"type":     "kimi",
			"base_url": baseURL,
			"api_key":  "",
			"oauth":    oauth,
		}
	}

	if accModels, _ := accDoc["models"].(map[string]any); len(accModels) > 0 {
		models, _ := doc["models"].(map[string]any)
		if models == nil {
			models = map[string]any{}
			doc["models"] = models
		}
		for k, v := range models {
			if m, _ := v.(map[string]any); m["provider"] == "managed:kimi-code" {
				delete(models, k)
			}
		}
		for k, v := range accModels {
			if m, _ := v.(map[string]any); m["provider"] == "managed:kimi-code" {
				if _, exists := models[k]; !exists {
					models[k] = v
				}
			}
		}
		if curDef, _ := doc["default_model"].(string); curDef == "" || models[curDef] == nil {
			if accDef, _ := accDoc["default_model"].(string); accDef != "" {
				doc["default_model"] = accDef
			}
		}
	}
	if accServices, _ := accDoc["services"].(map[string]any); len(accServices) > 0 || doc["services"] != nil {
		services, _ := doc["services"].(map[string]any)
		if services == nil {
			services = map[string]any{}
			doc["services"] = services
		}
		for _, k := range []string{"moonshot_search", "moonshot_fetch"} {
			if cur, exists := services[k]; exists {
				m, _ := cur.(map[string]any)
				o, _ := m["oauth"].(map[string]any)
				if oldKey == "" || o["key"] != oldKey {
					continue
				}
				delete(services, k)
			}
			if v, exists := accServices[k]; exists {
				services[k] = v
			}
		}
		if len(services) == 0 {
			delete(doc, "services")
		}
	}

	var buf bytes.Buffer
	if err := toml.NewEncoder(&buf).Encode(doc); err != nil {
		return "", err
	}
	return buf.String(), nil
}

func parseKimiManagedProvider(src string) (storageName, region string, ok bool) {
	var doc struct {
		Providers map[string]struct {
			BaseURL string `toml:"base_url"`
			OAuth   struct {
				Key       string `toml:"key"`
				OAuthHost string `toml:"oauth_host"`
			} `toml:"oauth"`
		} `toml:"providers"`
	}
	if _, err := toml.Decode(normalizeTOMLInput(src), &doc); err != nil {
		return "", "", false
	}
	prov, exists := doc.Providers["managed:kimi-code"]
	if !exists {
		return "", "", false
	}
	baseURL := strings.TrimSpace(prov.BaseURL)
	oauthHost := strings.TrimSpace(prov.OAuth.OAuthHost)
	key := strings.TrimSpace(prov.OAuth.Key)
	if name := strings.TrimPrefix(key, "oauth/"); name != "" && !strings.ContainsAny(name, `/\`) && !strings.HasPrefix(name, ".") {
		storageName = name
	}
	switch {
	case strings.Contains(oauthHost, "kimi.ai") || strings.Contains(baseURL, "kimi.ai"):
		region = "global"
	case strings.Contains(oauthHost, "kimi.com") || strings.Contains(baseURL, "kimi.com") || key == "oauth/kimi-code":
		region = "mainland-cn"
	}
	return storageName, region, storageName != "" || baseURL != ""
}

func firstKimiJSONString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok {
			if s := strings.TrimSpace(v); s != "" {
				return s
			}
		}
	}
	return ""
}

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
	type kimiModelConfig struct {
		SupportEfforts []string `toml:"support_efforts"`
		DefaultEffort  string   `toml:"default_effort"`
		Overrides      struct {
			DefaultEffort string `toml:"default_effort"`
		} `toml:"overrides"`
	}
	var doc struct {
		DefaultModel    string `toml:"default_model"`
		DefaultThinking *bool  `toml:"default_thinking"`
		Thinking        struct {
			Enabled *bool  `toml:"enabled"`
			Effort  string `toml:"effort"`
		} `toml:"thinking"`
		Models map[string]kimiModelConfig `toml:"models"`
	}
	md, err := toml.Decode(normalizeTOMLInput(src), &doc)
	if err != nil {
		return probedModelsResult{}, false
	}
	type kimiEffortMeta struct {
		levels    []string
		defEffort string
	}
	thinkingEnabled := doc.Thinking.Enabled
	if thinkingEnabled == nil {
		thinkingEnabled = doc.DefaultThinking
	}
	thinkingDisabled := thinkingEnabled != nil && !*thinkingEnabled
	metaByID := make(map[string]kimiEffortMeta, len(doc.Models))
	for alias, cfg := range doc.Models {
		id := strings.TrimSpace(alias)
		if id == "" {
			continue
		}
		levels := normalizeEffortLevels(cfg.SupportEfforts)
		defEffort := ""
		if !thinkingDisabled {
			for _, candidate := range []string{doc.Thinking.Effort, cfg.Overrides.DefaultEffort, cfg.DefaultEffort} {
				candidate = strings.TrimSpace(candidate)
				if candidate == "" {
					continue
				}
				for _, level := range levels {
					if level == candidate {
						defEffort = candidate
						break
					}
				}
				if defEffort != "" {
					break
				}
			}
		}
		metaByID[id] = kimiEffortMeta{levels: levels, defEffort: defEffort}
	}

	var res probedModelsResult
	res.DefaultModel = strings.TrimSpace(doc.DefaultModel)
	res.DefaultModelLabel = res.DefaultModel
	if meta, ok := metaByID[res.DefaultModel]; ok {
		if len(meta.levels) > 0 {
			res.DefaultEffortLevels = append([]string(nil), meta.levels...)
		}
		res.DefaultEffort = meta.defEffort
	}
	seen := map[string]bool{}
	addModel := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		opt := ModelOption{
			ID:        id,
			Label:     id,
			IsDefault: res.DefaultModel != "" && id == res.DefaultModel,
		}
		if meta, ok := metaByID[id]; ok {
			if len(meta.levels) > 0 {
				opt.EffortLevels = append([]string(nil), meta.levels...)
			}
			opt.DefaultEffort = meta.defEffort
		}
		res.Options = append(res.Options, opt)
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
