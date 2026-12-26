package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDSHLocalRoutes(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DSH_HOME", home)
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("TEST_ROUTE_KEY", "")
	t.Setenv("CLOWDER_DSH_KEYLESS", "real-value")
	dir := filepath.Join(home, "profiles", "desktop")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	patch := `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      zebra:
        timeoutMs: 3210
        headers:
          X-Route: local
          X-Region: west
          Authorization: secret-header
          CF-Access-Client-Secret: fake-cf-credential
        baseURL: http://127.0.0.1:1/v1
        api: openai-completions
        models: [{id: local}]
      alpha:
        apiKeyEnv: TEST_ROUTE_KEY
        baseURL: http://127.0.0.1:1/v1
        api: openai-completions
        models: [{id: flash}]
`
	if err := os.WriteFile(filepath.Join(dir, "cordis.patch.yml"), []byte(patch), 0600); err != nil {
		t.Fatal(err)
	}
	if st := checkDeepSeekAuth(context.Background(), ""); st.State != AuthStateLoggedIn || st.Account != "zebra" {
		t.Fatal(st)
	}
	if err := os.WriteFile(filepath.Join(home, ".credentials.yaml"), []byte("version: 1\nrefs:\n  TEST_ROUTE_KEY: fake-secret\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DEEPSEEK_API_KEY", "fixture")
	routes := loadDSHRoutes(nil, nil)
	ids := []string{`["zebra","local"]`, `["alpha","flash"]`}
	if chosen := routes.choose("", ids); chosen != ids[1] {
		t.Fatal(chosen)
	}
	if chosen := routes.choose(`["deepseek-official","deepseek-v4-flash"]`, ids); chosen != ids[1] {
		t.Fatalf("unavailable official model displaced local route: %s", chosen)
	}
	t.Setenv("LocalAppData", home)
	t.Setenv("XDG_CACHE_HOME", home)
	plan, err := routes.withOverlay(dshLaunchPlan{})
	if err != nil {
		t.Fatal(err)
	}
	if _, overwritten := plan.Env["CLOWDER_DSH_KEYLESS"]; overwritten {
		t.Fatal("overwrote user env")
	}
	data, err := os.ReadFile(plan.Args[1])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "fake-cf-credential") {
		t.Fatal("cached CF client secret")
	}
	if !strings.Contains(string(data), `"X-Region":"west"`) {
		t.Fatal("dropped region")
	}
	if !strings.Contains(string(data), "X-Route") || !strings.Contains(string(data), "timeoutMs") || strings.Contains(string(data), "secret-header") || strings.Contains(string(data), "fake-secret") || !strings.Contains(string(data), "TEST_ROUTE_KEY") {
		t.Fatal("invalid overlay", err)
	}
	entries := readDSHOverlayEntries(t, plan.Args[1])
	if len(entries) != 1 || entries[0].ID != "llm-pi-ai" || entries[0].Config.Providers["alpha"] == nil || entries[0].Config.Providers["zebra"] == nil {
		t.Fatalf("unexpected overlay: %s", data)
	}
	// Combined turn-bridge patch must append overlay entries directly (not wrapped in insert).
	bridgePatch, err := writeDSHPatch(t.TempDir(), plan.overlay)
	if err != nil {
		t.Fatal(err)
	}
	if got := readDSHOverlayEntries(t, bridgePatch); got[len(got)-1].ID != "llm-pi-ai" {
		t.Fatalf("expected llm-pi-ai entry in bridge patch, got %+v", got)
	}
}

func TestDSHProfilePriority(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DSH_HOME", home)
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("UNSET_FIXTURE_KEY", "")
	for file, body := range map[string]string{
		"profiles/acp/cordis.patch.yml":     "- id: agent-default-model\n  config: {}\n- id: llm-pi-ai\n  config:\n    providers:\n      z: {displayName: ACP, baseURL: 'http://localhost/v1'}\n",
		"cordis.patch.yml":                  "- id: llm-pi-ai\n  config:\n    providers:\n      z: {displayName: Global, baseURL: 'http://localhost/v1'}\n      a: {apiKeyEnv: UNSET_FIXTURE_KEY}\n",
		"profiles/desktop/cordis.patch.yml": "- id: agent-default-model\n  config: {provider: z, model: sample}\n- id: llm-pi-ai\n  config:\n    providers:\n      a: {displayName: Desktop, baseURL: 'http://localhost/v1'}\n",
	} {
		path := filepath.Join(home, file)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	routes := loadDSHRoutes(nil, nil)
	ids := []string{"[\"a\",\"sample\"]", "[\"z\",\"sample\"]"}
	if routes.label() != "Desktop, ACP" || routes.choose("", ids) != ids[1] {
		t.Fatalf("unexpected routes %s %s", routes.label(), routes.choose("", ids))
	}
}

type dshOverlayEntry struct {
	ID       string `json:"id"`
	Disabled bool   `json:"disabled"`
	Config   struct {
		Providers map[string]map[string]any `json:"providers"`
	} `json:"config"`
}

func readDSHOverlayEntries(t *testing.T, path string) []dshOverlayEntry {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "@deepseek-ai/dsh-llm-pi-ai/provider") {
		t.Fatalf("overlay must not import unexported subpath: %s", raw)
	}
	var entries []dshOverlayEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		t.Fatalf("invalid overlay JSON (%v): %s", err, raw)
	}
	for _, e := range entries {
		for id, cfg := range e.Config.Providers {
			if _, hasKey := cfg["provider"]; hasKey {
				t.Fatalf("provider %q must not keep nested 'provider' key: %+v", id, cfg)
			}
		}
	}
	return entries
}

func TestDSHOverlayMergesACPAndLiftsProviderRows(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DSH_HOME", home)
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("TEST_ACP_KEY", "sk-acp")
	t.Setenv("TEST_GW_KEY", "sk-gw")
	t.Setenv("TEST_DESK_KEY", "sk-desk")
	t.Setenv("LocalAppData", home)
	t.Setenv("XDG_CACHE_HOME", home)

	write := func(rel, body string) {
		t.Helper()
		p := filepath.Join(home, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}

	// Only authenticated ACP llm-pi-ai providers -> no overlay needed.
	write("profiles/acp/cordis.patch.yml", "- id: llm-pi-ai\n  config:\n    providers:\n      acp-only: {displayName: ACP Only, apiKeyEnv: TEST_ACP_KEY, api: openai-completions, baseURL: 'http://127.0.0.1:1/v1', models: [{id: m1}]}\n      bedrock: {displayName: Bedrock}\n")
	if plan, err := loadDSHRoutes(nil, nil).withOverlay(dshLaunchPlan{}); err != nil || len(plan.Args) != 0 {
		t.Fatalf("expected no overlay for pure ACP config, got args=%v err=%v", plan.Args, err)
	}

	// Home provider-row insert + desktop provider -> disable home row and merge all into llm-pi-ai.
	write("cordis.patch.yml", "- insert:\n    - id: llm-pi-ai-clowder-gw\n      name: '@deepseek-ai/dsh-llm-pi-ai/provider'\n      config: {provider: clowder-gw, displayName: Clowder GW, apiKeyEnv: TEST_GW_KEY, api: openai-completions, baseURL: 'http://127.0.0.1:2/v1', models: [{id: m2}]}\n")
	write("profiles/desktop/cordis.patch.yml", "- id: llm-pi-ai\n  config:\n    providers:\n      bailian-tpp: {displayName: Bailian, apiKeyEnv: TEST_DESK_KEY, api: openai-completions, baseURL: 'http://127.0.0.1:3/v1', models: [{id: glm-5.3}]}\n")
	routes := loadDSHRoutes(nil, nil)
	if _, ok := routes.names["bedrock"]; ok {
		t.Fatalf("unauthenticated ambient provider should not pollute auth names: %+v", routes.names)
	}
	plan, err := routes.withOverlay(dshLaunchPlan{})
	if err != nil || len(plan.Args) != 2 {
		t.Fatalf("expected overlay patch, got args=%v err=%v", plan.Args, err)
	}
	entries := readDSHOverlayEntries(t, plan.Args[1])
	if len(entries) != 2 || entries[0].ID != "llm-pi-ai-clowder-gw" || !entries[0].Disabled || entries[1].ID != "llm-pi-ai" {
		t.Fatalf("unexpected overlay entries: %+v", entries)
	}
	for _, want := range []string{"acp-only", "bedrock", "clowder-gw", "bailian-tpp"} {
		if entries[1].Config.Providers[want] == nil {
			t.Fatalf("missing provider %q in merged overlay: %+v", want, entries[1].Config.Providers)
		}
	}
}
