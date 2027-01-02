package accounts

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func (m *Manager) readProviders() VaultFile {
	v := m.readVault()
	m.seedProvidersFromHost(&v)
	return v
}

// seedProvidersFromHost performs a one-time non-destructive discovery of existing
// host API keys (Pi auth.json api_key entries, DSH .env DEEPSEEK_API_KEY, OpenCode auth.json api entries)
// so users upgrading to the dual-section vault immediately see their configured keys without losing anything.
func (m *Manager) seedProvidersFromHost(v *VaultFile) bool {
	if v.ProvidersSeeded {
		return false
	}
	v.ProvidersSeeded = true
	now := time.Now().UTC()

	m.seedDSHProvidersFromHost(v, now)
	m.seedPiProvidersFromHost(v, now)
	m.seedOpenCodeProvidersFromHost(v, now)
	return true
}

func mergeSeededProvider(v *VaultFile, now time.Time, preset, id, name, nativeKey, baseURL, protocol, apiKey, target string) {
	apiKey, err := validateAPIKey(apiKey, 1)
	if err != nil {
		return
	}
	for i := range v.Providers {
		if v.Providers[i].ID == id || (nativeKey != "" && v.Providers[i].NativeKey == nativeKey) {
			if v.Providers[i].Targets == nil {
				v.Providers[i].Targets = map[string]bool{}
			}
			v.Providers[i].Targets[target] = true
			for _, k := range v.Providers[i].Keys {
				if k.APIKey == apiKey {
					return
				}
			}
			v.Providers[i].Keys = append(v.Providers[i].Keys, APIProviderKey{
				ID:        randomShortID("key"),
				Alias:     "本机发现 Key",
				APIKey:    apiKey,
				Active:    len(v.Providers[i].Keys) == 0,
				CreatedAt: now,
				UpdatedAt: now,
			})
			return
		}
	}
	v.Providers = append(v.Providers, APIProvider{
		ID:        id,
		Preset:    preset,
		Name:      name,
		Protocol:  normalizeProtocol(protocol),
		BaseURL:   baseURL,
		NativeKey: nativeKey,
		Targets:   map[string]bool{target: true},
		Keys: []APIProviderKey{{
			ID:        randomShortID("key"),
			Alias:     "默认 Key",
			APIKey:    apiKey,
			Active:    true,
			CreatedAt: now,
			UpdatedAt: now,
		}},
		CreatedAt: now,
		UpdatedAt: now,
	})
}

func (m *Manager) seedDSHProvidersFromHost(v *VaultFile, now time.Time) {
	dir := m.dshHomeFn()
	if dir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(dir, ".env"))
	if err != nil {
		return
	}
	for _, ln := range strings.Split(string(raw), "\n") {
		k, val, ok := strings.Cut(strings.TrimSpace(ln), "=")
		if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
			if key := strings.Trim(strings.TrimSpace(val), `"'`); key != "" {
				pre, _ := findProviderPreset("deepseek")
				mergeSeededProvider(v, now, "deepseek", "deepseek", pre.Name, "deepseek", pre.DefaultBaseURL, pre.Protocol, key, AdapterDeepSeek)
			}
		}
	}
}

func (m *Manager) seedPiProvidersFromHost(v *VaultFile, now time.Time) {
	dir := m.piAgentDirFn()
	if dir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil {
		return
	}
	var entries map[string]map[string]any
	if json.Unmarshal(bytes.TrimSpace(raw), &entries) != nil {
		return
	}
	names := make([]string, 0, len(entries))
	for k := range entries {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		ent := entries[k]
		typ := strings.ToLower(strField(ent, "type"))
		if typ == "oauth" || strField(ent, "refresh") != "" || strField(ent, "access") != "" {
			continue
		}
		apiKey := firstNonEmptyStr(strField(ent, "key"), strField(ent, "apiKey"), strField(ent, "api_key"))
		if apiKey == "" {
			continue
		}
		preset, id, name, baseURL, proto := inferPresetFromHostKey(k)
		mergeSeededProvider(v, now, preset, id, name, k, baseURL, proto, apiKey, AdapterPi)
	}
}

func (m *Manager) seedOpenCodeProvidersFromHost(v *VaultFile, now time.Time) {
	p := m.opencodeAuthPathFn()
	if p == "" || m.openCodeV2() {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return
	}
	var entries map[string]map[string]any
	if json.Unmarshal(bytes.TrimSpace(raw), &entries) != nil {
		return
	}
	names := make([]string, 0, len(entries))
	for k := range entries {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		ent := entries[k]
		typ := strings.ToLower(strField(ent, "type"))
		if typ != "" && typ != "api" && typ != "api_key" {
			continue
		}
		apiKey := firstNonEmptyStr(strField(ent, "key"), strField(ent, "apiKey"), strField(ent, "api_key"))
		if apiKey == "" {
			continue
		}
		preset, id, name, baseURL, proto := inferPresetFromHostKey(k)
		mergeSeededProvider(v, now, preset, id, name, k, baseURL, proto, apiKey, AdapterOpenCode)
	}
}

func inferPresetFromHostKey(hostKey string) (preset, id, name, baseURL, protocol string) {
	low := strings.ToLower(strings.TrimSpace(hostKey))
	switch {
	case low == "opencode-go" || low == "opencode_go" || low == "opencodego":
		p, _ := findProviderPreset("opencode-go")
		return p.ID, p.ID, p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "deepseek"):
		p, _ := findProviderPreset("deepseek")
		return "deepseek", "deepseek", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "zai") || strings.Contains(low, "zhipu") || strings.Contains(low, "bigmodel"):
		p, _ := findProviderPreset("zai")
		return "zai", "zai", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "openrouter"):
		p, _ := findProviderPreset("openrouter")
		return "openrouter", "openrouter", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "anthropic") || strings.Contains(low, "claude"):
		p, _ := findProviderPreset("anthropic")
		return "anthropic", "anthropic", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "openai"):
		p, _ := findProviderPreset("openai")
		return "openai", "openai", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "kimi") || strings.Contains(low, "moonshot"):
		p, _ := findProviderPreset("kimi")
		return "kimi", "kimi", p.Name, p.DefaultBaseURL, p.Protocol
	case strings.Contains(low, "gemini") || strings.Contains(low, "google"):
		p, _ := findProviderPreset("gemini")
		return "gemini", "gemini", p.Name, p.DefaultBaseURL, p.Protocol
	default:
		slug := sanitizeProviderSlug(hostKey)
		return "custom", slug, hostKey, "", ProviderProtocolOpenAI
	}
}

func (m *Manager) discoverProviders() {
	m.providers.writeMu.Lock()
	defer m.providers.writeMu.Unlock()
	v := m.readVault()
	if m.seedProvidersFromHost(&v) {
		_ = m.commitProviders(v, false)
	}
}
