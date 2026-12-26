package runtime

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

type dshRoutes struct {
	names             map[string]string
	overlay           []any
	preferred         string
	official, account bool
	keyless           string
}

func dshRead(path string) []byte {
	f, e := os.Open(path)
	if e != nil {
		return nil
	}
	defer f.Close()
	const limit = 4 << 20
	b, e := io.ReadAll(io.LimitReader(f, limit+1))
	if e != nil || len(b) > limit {
		return nil
	}
	return b
}

type dshEntry struct {
	ID, Name string
	Config   map[string]any
	Insert   []dshEntry
	Disabled bool
}

func dshMap(v any) map[string]any { m, _ := v.(map[string]any); return m }
func dshText(v any) string        { s, _ := v.(string); return strings.TrimSpace(s) }
func loadDSHRoutes(env map[string]string, strip []string) dshRoutes {
	r := dshRoutes{names: map[string]string{}}
	home := resolveDSHHomeDir(env)
	if home == "" {
		return r
	}
	raw := dshRead(filepath.Join(home, ".credentials.yaml"))
	var creds map[string]any
	if yaml.Unmarshal(raw, &creds) != nil {
		creds = nil
	}
	r.account = hasDSHGrant(creds)
	var dotenv map[string]string
	has := func(k string) bool {
		if k == "" {
			return false
		}
		if dshText(dshMap(creds["refs"])[k]) != "" || dshText(creds[k]) != "" {
			return true
		}
		if v, ok := env[k]; ok {
			return strings.TrimSpace(v) != ""
		}
		for _, s := range strip {
			if strings.EqualFold(s, k) {
				return false
			}
		}
		if strings.TrimSpace(os.Getenv(k)) != "" {
			return true
		}
		if dotenv == nil {
			dotenv = map[string]string{}
			for _, line := range strings.Split(string(dshRead(filepath.Join(home, ".env"))), "\n") {
				if key, val, ok := strings.Cut(line, "="); ok {
					dotenv[strings.TrimSpace(key)] = unquoteYAMLValue(strings.TrimSpace(val))
				}
			}
		}
		return strings.TrimSpace(dotenv[k]) != ""
	}
	r.official = has("DEEPSEEK_API_KEY")
	records := dshMap(creds["records"])
	seen := map[string]bool{}
	reserved := map[string]bool{}
	for k := range env {
		reserved[strings.ToUpper(k)] = true
	}
	merged := map[string]any{}
	disabled := map[string]bool{}
	needOverlay := false
	var local []map[string]any
	for i, file := range []string{"profiles/acp/cordis.patch.yml", "cordis.patch.yml", "profiles/desktop/cordis.patch.yml", "profiles/web/cordis.patch.yml", "profiles/headless/cordis.patch.yml", "settings.yaml"} {
		var node yaml.Node
		if yaml.Unmarshal(dshRead(filepath.Join(home, file)), &node) != nil || len(node.Content) == 0 {
			continue
		}
		var entries []dshEntry
		if file == "settings.yaml" {
			var legacy map[string]map[string]any
			if node.Decode(&legacy) != nil {
				continue
			}
			for id, c := range legacy {
				entries = append(entries, dshEntry{ID: id, Config: c})
			}
		} else if node.Decode(&entries) != nil {
			continue
		}
		for len(entries) > 0 {
			e := entries[0]
			entries = entries[1:]
			if e.Disabled {
				continue
			}
			entries = append(entries, e.Insert...)
			c := e.Config
			reserved[strings.ToUpper(dshText(c["apiKeyEnv"]))] = true
			if e.ID == "llm-deepseek-api-key" && i < 2 {
				r.official = r.official || has(dshText(c["apiKeyEnv"]))
			}
			if e.ID == "agent-default-model" && r.preferred == "" && dshText(c["provider"]) != "" && dshText(c["model"]) != "" {
				b, _ := json.Marshal([]string{dshText(c["provider"]), dshText(c["model"])})
				r.preferred = string(b)
			}
			var providers map[string]any
			if e.ID == "llm-pi-ai" {
				providers = dshMap(c["providers"])
			} else if e.Name == "@deepseek-ai/dsh-llm-pi-ai/provider" {
				if i < 2 && e.ID != "" {
					disabled[e.ID] = true
					needOverlay = true
				}
				providers = map[string]any{dshText(c["provider"]): c}
			}
			for id, v := range providers {
				reserved[strings.ToUpper(dshText(dshMap(v)["apiKeyEnv"]))] = true
				if id == "" || seen[id] {
					continue
				}

				p := dshMap(v)
				ref, declared := p["apiKeyEnv"]
				catalog := map[string]string{"openai": "OPENAI_API_KEY", "anthropic": "ANTHROPIC_API_KEY", "google": "GEMINI_API_KEY", "openrouter": "OPENROUTER_API_KEY"}
				stored := len(dshMap(dshMap(records["llm-pi-ai/"+id])["payload"])) > 0
				keyless := !declared && !stored && dshText(p["baseURL"]) != "" && !has(catalog[id])
				if !has(dshText(ref)) && !stored && !keyless && (declared || !has(catalog[id])) {
					if i < 2 && merged[id] == nil {
						merged[id] = sanitizeDSHProvider(p)
					}
					continue
				}
				name := dshText(p["displayName"])
				if name == "" {
					name = id
				}
				seen[id] = true
				r.names[id] = name
				cfg := sanitizeDSHProvider(p)
				// pi-ai requires a nonempty key even for unauthenticated OpenAI-compatible endpoints.
				if keyless {
					local = append(local, cfg)
					needOverlay = true
				}
				if i >= 2 {
					needOverlay = true
				}
				merged[id] = cfg
			}
		}
	}
	if len(local) > 0 {
		key := "CLOWDER_DSH_KEYLESS"
		for n := 1; reserved[key] || has(key) || os.Getenv(key) != ""; n++ {
			key = fmt.Sprintf("CLOWDER_DSH_KEYLESS_%d", n)
		}
		r.keyless = key
		for _, cfg := range local {
			cfg["apiKeyEnv"] = key
		}
	}
	if needOverlay {
		for _, id := range slices.Sorted(maps.Keys(disabled)) {
			r.overlay = append(r.overlay, map[string]any{"id": id, "disabled": true})
		}
		if len(merged) > 0 {
			r.overlay = append(r.overlay, map[string]any{
				"id":     "llm-pi-ai",
				"config": map[string]any{"providers": merged},
			})
		}
	}
	return r
}

func sanitizeDSHProvider(p map[string]any) map[string]any {
	cfg := map[string]any{}
	for k, val := range p {
		if k != "apiKey" && k != "headers" && k != "provider" {
			cfg[k] = val
		}
	}
	headers := map[string]any{}
	for k, val := range dshMap(p["headers"]) {
		if !sensitiveDSHHeader(k) {
			headers[k] = val
		}
	}
	if len(headers) > 0 {
		cfg["headers"] = headers
	}
	return cfg
}

func (r dshRoutes) label() string {
	var ids []string
	for id := range r.names {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for i, id := range ids {
		ids[i] = r.names[id]
	}
	if len(ids) > 2 {
		return fmt.Sprintf("%s +%d", strings.Join(ids[:2], ", "), len(ids)-2)
	}
	return strings.Join(ids, ", ")
}

func (r dshRoutes) choose(current string, ids []string) string {
	var first, account, official string
	for _, id := range ids {
		p := DSHModelTupleProvider(id)
		if r.names[p] == "" && !(p == "deepseek-account" && r.account) && !(p == "deepseek-official" && r.official) {
			continue
		}
		if p == "deepseek-official" && official == "" {
			official = id
		}
		if id == r.preferred {
			return id
		}
		if p == "deepseek-account" && account == "" {
			account = id
		}
		if r.names[p] != "" && (first == "" || p < DSHModelTupleProvider(first)) {
			first = id
		}
	}
	if r.official && DSHModelTupleProvider(current) == "deepseek-official" && slices.Contains(ids, current) {
		return current
	}
	if account != "" {
		return account
	}
	if first != "" {
		return first
	}
	return official
}

func (r dshRoutes) withOverlay(plan dshLaunchPlan) (dshLaunchPlan, error) {
	if len(r.overlay) == 0 {
		return plan, nil
	}
	root, err := os.UserCacheDir()
	if err != nil {
		return plan, err
	}
	path, err := cacheDSHPatch(filepath.Join(root, "clowder", "dsh-bridge"), r.overlay)
	if err != nil {
		return plan, err
	}
	if r.keyless != "" {
		if plan.Env == nil {
			plan.Env = map[string]string{}
		}
		plan.Env[r.keyless] = "local-no-auth"
	}
	plan.overlay = r.overlay
	plan.Args = append(append([]string(nil), plan.Args...), "--patch", path)
	return plan, nil
}

func sensitiveDSHHeader(name string) bool {
	name = strings.ToLower(name)
	for _, part := range []string{"auth", "key", "token", "cookie", "secret", "password", "credential", "passwd", "private"} {
		if strings.Contains(name, part) {
			return true
		}
	}
	return false
}
