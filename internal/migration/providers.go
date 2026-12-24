package migration

import (
	"encoding/json"
	"maps"
	"path/filepath"
	"slices"
	"strings"
)

const (
	ProtocolAnthropic = "anthropic-messages"
	ProtocolOpenAI    = "openai-completions"
)

// ImportedProvider is a protocol-normalized API provider candidate extracted from legacy data.
type ImportedProvider struct {
	Name     string   `json:"name"`
	Protocol string   `json:"protocol"`
	BaseURL  string   `json:"baseUrl"`
	Models   []string `json:"models,omitempty"`
	APIKey   string   `json:"apiKey"`
}

type SkippedProvider struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

type account struct {
	ID, AuthType, Mode, Kind, DisplayName, BaseURL, ClientID string
	Models                                                   []string
	Profiles                                                 []account
}

func metadata(dir string) (map[string]account, error) {
	var legacy struct{ Providers, Profiles json.RawMessage }
	if err := read(filepath.Join(dir, "provider-profiles.json"), &legacy); err != nil {
		return nil, err
	}
	raw := legacy.Providers
	if raw == nil {
		raw = legacy.Profiles
	}
	var entries []account
	if len(raw) > 0 && raw[0] == '{' {
		var groups map[string]account
		if err := json.Unmarshal(raw, &groups); err != nil {
			return nil, err
		}
		for _, g := range groups {
			if g.Profiles != nil {
				entries = append(entries, g.Profiles...)
			} else {
				entries = append(entries, g)
			}
		}
	} else if raw != nil {
		if err := json.Unmarshal(raw, &entries); err != nil {
			return nil, err
		}
	}
	out := map[string]account{}
	for _, v := range entries {
		if v.AuthType == "" {
			v.AuthType = v.Mode
		}
		if v.AuthType == "" {
			v.AuthType = v.Kind
		}
		if v.ID != "" {
			out[v.ID] = v
		}
	}
	var catalog struct{ Accounts map[string]account }
	if err := read(filepath.Join(dir, "cat-catalog.json"), &catalog); err != nil {
		return nil, err
	}
	maps.Copy(out, catalog.Accounts)
	if err := read(filepath.Join(dir, "accounts.json"), &out); err != nil {
		return nil, err
	}
	return out, nil
}

type credential struct{ APIKey string }

// InspectProviders returns importable API providers and sanitized skip reasons.
// Credential files are only opened during approved execution.
func InspectProviders(dir string, approved bool) ([]ImportedProvider, []SkippedProvider, error) {
	meta, err := metadata(dir)
	if err != nil {
		return nil, nil, err
	}
	keys := map[string]credential{}
	if approved {
		var old struct {
			Profiles  map[string]credential
			Providers map[string]map[string]credential
		}
		if err := read(filepath.Join(dir, "provider-profiles.secrets.local.json"), &old); err != nil {
			return nil, nil, err
		}
		if old.Profiles != nil {
			maps.Copy(keys, old.Profiles)
		} else {
			for _, group := range old.Providers {
				maps.Copy(keys, group)
			}
		}
		if err := read(filepath.Join(dir, "credentials.json"), &keys); err != nil {
			return nil, nil, err
		}
	}
	var out []ImportedProvider
	var skipped []SkippedProvider
	for _, id := range slices.Sorted(maps.Keys(meta)) {
		v := meta[id]
		name := strings.TrimSpace(v.DisplayName)
		if name == "" {
			name = id
		}
		if v.AuthType != "api_key" {
			skipped = append(skipped, SkippedProvider{Name: name, Reason: "oauth_not_imported"})
			continue
		}
		if strings.TrimSpace(v.BaseURL) == "" {
			skipped = append(skipped, SkippedProvider{Name: name, Reason: "missing_base_url"})
			continue
		}
		cid := strings.ToLower(strings.TrimSpace(v.ClientID))
		var proto string
		switch cid {
		case "anthropic", "claude", "claude-code", "catagent":
			proto = ProtocolAnthropic
		case "openai", "codex", "openai-compatible", "":
			proto = ProtocolOpenAI
		default:
			skipped = append(skipped, SkippedProvider{Name: name, Reason: "unsupported_protocol:" + cid})
			continue
		}
		out = append(out, ImportedProvider{
			Name:     name,
			BaseURL:  v.BaseURL,
			Protocol: proto,
			Models:   v.Models,
			APIKey:   keys[id].APIKey,
		})
	}
	return out, skipped, nil
}

// Providers only opens credential files during approved execution.
func Providers(dir string, approved bool) ([]ImportedProvider, error) {
	list, _, err := InspectProviders(dir, approved)
	return list, err
}
