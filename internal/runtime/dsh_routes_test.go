package runtime

import (
	"context"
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
	routes := loadDSHRoutes(nil, nil)
	ids := []string{`["zebra","local"]`, `["alpha","flash"]`}
	if chosen := routes.choose("", ids); chosen != ids[1] {
		t.Fatal(chosen)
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
