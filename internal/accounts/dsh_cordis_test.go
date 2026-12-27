package accounts

import (
	"gopkg.in/yaml.v3"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDSHCordisSync(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "cordis.patch.yml")
	const original = "# keep\n- id: user-plugin\n  config: {enabled: true}\n"
	if err := os.WriteFile(path, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	p := APIProvider{ID: "test", Name: "Local", BaseURL: "http://127.0.0.1:1/v1", Protocol: "openai-completions", Models: []string{"sample"}}
	for _, desired := range []map[string]APIProvider{{"test": p}, {"test": p}, nil} {
		if err := patchDSHCordis(path, desired); err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var entries []struct {
			Insert []struct {
				Name   string
				Config map[string]any
			}
		}
		if err = yaml.Unmarshal(b, &entries); err != nil || !strings.HasPrefix(string(b), original) || len(entries) != 1+len(desired) {
			t.Fatalf("invalid patch %s: %v", b, err)
		}
		if desired != nil {
			row := entries[1].Insert[0]
			if row.Name != "@deepseek-ai/dsh-llm-pi-ai/provider" || row.Config["provider"] != "clowder-test" || row.Config["apiKeyEnv"] != "CLOWDER_PROV_TEST_KEY" {
				t.Fatal(row)
			}
		}
	}
}

func TestDSHCordisPreservesUserEntries(t *testing.T) {
	t.Parallel()
	for _, initial := range []string{"", "[]\n", "# keep\n", "# keep\n[]\n", "[{id: user-plugin}]\n", dshYAMLBeginMarker + "\n- id: user-plugin\n", "not: an-array\n"} {
		t.Run(initial, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "cordis.patch.yml")
			if initial != "" {
				if err := os.WriteFile(path, []byte(initial), 0600); err != nil {
					t.Fatal(err)
				}
			}
			err := patchDSHCordis(path, map[string]APIProvider{"test": {ID: "test", Name: "test"}})
			if strings.Contains(initial, dshYAMLBeginMarker) || strings.HasPrefix(initial, "not:") {
				b, _ := os.ReadFile(path)
				if err == nil || string(b) != initial {
					t.Fatalf("invalid input overwritten: %q", b)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, remove := range []bool{false, true} {
				if remove {
					if err := patchDSHCordis(path, nil); err != nil {
						t.Fatal(err)
					}
				}
				b, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				var entries []struct {
					ID     string
					Insert []any
				}
				if err = yaml.Unmarshal(b, &entries); err != nil || entries == nil {
					t.Fatalf("invalid array: %q, %v", b, err)
				}
				if strings.Contains(initial, "# keep") && !strings.Contains(string(b), "# keep") {
					t.Fatalf("comment lost: %q", b)
				}
				if strings.Contains(initial, "user-plugin") && (len(entries) == 0 || entries[0].ID != "user-plugin") {
					t.Fatalf("user entry lost: %q", b)
				}
				if strings.Contains(string(b), "clowder-test") == remove {
					t.Fatal(string(b))
				}
			}
		})
	}
}

func TestDSHFreshHomeUsesCordis(t *testing.T) {
	t.Parallel()
	m, _ := newIsolatedProviderManager(t)
	_, err := m.CreateProvider(t.Context(), CreateAPIProviderRequest{Preset: "custom", Name: "Local", Protocol: ProviderProtocolOpenAI, BaseURL: "http://127.0.0.1:1/v1", Models: []string{"model-a"}, APIKey: "fixture-key", Targets: map[string]bool{AdapterDeepSeek: true}})
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(m.dshHomeFn(), "cordis.patch.yml"))
	if err != nil || !strings.Contains(string(b), "model-a") {
		t.Fatalf("missing Cordis route: %v", err)
	}
}

func TestDSHCordisPreservesModelAndProviderMetadata(t *testing.T) {
	t.Parallel()
	const head = "# keep\n- id: user-plugin\n  config: {enabled: true}\n# clowder:begin api-providers\n"
	cases := []struct {
		name, body string
	}{
		{"legacy-json", head + `- insert: [{"id":"llm-pi-ai-clowder-gw","name":"@deepseek-ai/dsh-llm-pi-ai/provider","config":{"provider":"clowder-gw","displayName":"Old","apiKeyEnv":"CLOWDER_PROV_GW_KEY","api":"openai-completions","baseURL":"https://old.example/v1","compat":{"sendSessionAffinityHeaders":true},"models":[{"id":"m1","name":"Custom M1","contextWindow":202752,"maxTokens":65536,"input":["text","image"],"reasoning":true},{"id":"drop","name":"Drop"}]}}]` + "\n# clowder:end api-providers\n"},
		{"multiline-yaml", head + "- insert:\n    - id: llm-pi-ai-clowder-gw\n      name: '@deepseek-ai/dsh-llm-pi-ai/provider'\n      config:\n        provider: clowder-gw\n        displayName: Old\n        apiKeyEnv: CLOWDER_PROV_GW_KEY\n        api: openai-completions\n        baseURL: https://old.example/v1\n        compat: {sendSessionAffinityHeaders: true}\n        models:\n          - {id: m1, name: Custom M1, contextWindow: 202752, maxTokens: 65536, input: [text, image], reasoning: true}\n          - {id: drop, name: Drop}\n# clowder:end api-providers\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "cordis.patch.yml")
			if err := os.WriteFile(path, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			upd := APIProvider{ID: "gw", Name: "New GW", Protocol: ProviderProtocolAnthropic, BaseURL: "https://new.example/v1", Models: []string{"m1", "m2"}}
			if err := patchDSHCordis(path, map[string]APIProvider{"gw": upd}); err != nil {
				t.Fatalf("patchDSHCordis: %v", err)
			}
			b, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(b), "contextWindow: 202752") || !strings.Contains(string(b), "maxTokens: 65536") {
				t.Fatalf("expected readable multiline YAML:\n%s", b)
			}
			var entries []struct {
				Insert []struct{ Config map[string]any }
			}
			if err := yaml.Unmarshal(b, &entries); err != nil || len(entries) != 2 || len(entries[1].Insert) != 1 {
				t.Fatalf("invalid YAML (%v):\n%s", err, b)
			}
			cfg := entries[1].Insert[0].Config
			if cfg["displayName"] != "New GW" || cfg["baseURL"] != "https://new.example/v1" || cfg["api"] != ProviderProtocolAnthropic {
				t.Fatalf("managed fields not updated: %+v", cfg)
			}
			if cfg["compat"].(map[string]any)["sendSessionAffinityHeaders"] != true {
				t.Fatalf("provider extra field lost: %+v", cfg)
			}
			models := cfg["models"].([]any)
			m0, m1 := models[0].(map[string]any), models[1].(map[string]any)
			inputs := m0["input"].([]any)
			if len(models) != 2 || m0["name"] != "Custom M1" || m0["contextWindow"] != 202752 || m0["maxTokens"] != 65536 || m0["reasoning"] != true || len(inputs) != 2 || inputs[1] != "image" || m1["id"] != "m2" || m1["name"] != "m2" {
				t.Fatalf("unexpected merged models: %+v", models)
			}
		})
	}

	// Malformed YAML inside managed block must fail without overwriting.
	badPath := filepath.Join(t.TempDir(), "cordis.patch.yml")
	const badRaw = "# clowder:begin api-providers\n- insert: [broken\n# clowder:end api-providers\n"
	if err := os.WriteFile(badPath, []byte(badRaw), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := patchDSHCordis(badPath, map[string]APIProvider{"gw": {ID: "gw", Name: "GW", BaseURL: "https://gw.example/v1"}}); err == nil {
		t.Fatal("expected error on invalid YAML inside managed block")
	}
	if got, _ := os.ReadFile(badPath); string(got) != badRaw {
		t.Fatalf("corrupted managed block overwritten:\n%s", got)
	}
}

func TestDSHSettingsAndPiModelsPreserveMetadataOnSync(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	m, _ := newIsolatedProviderManager(t)
	settingsPath := filepath.Join(m.dshHomeFn(), "settings.yaml")
	_ = writeFileAtomic(settingsPath, []byte("llm-pi-ai:\n  providers:\n    magpie:\n      displayName: Magpie\n      baseURL: http://127.0.0.1:3425/v1\n"), 0o600)

	gw, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset: "custom", Name: "GW", Protocol: ProviderProtocolOpenAI, BaseURL: "https://gw.example/v1",
		Models: []string{"m1", "drop"}, APIKey: "sk-gw-111111", Targets: map[string]bool{AdapterPi: true, AdapterDeepSeek: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	piPath := filepath.Join(m.piAgentDirFn(), "models.json")
	_ = writeFileAtomic(piPath, []byte(`{"providers":{"gw":{"api":"openai-completions","apiKey":"sk-gw-111111","baseUrl":"https://gw.example/v1","compat":{"sendSessionAffinityHeaders":true},"models":[{"id":"m1","name":"Model One","contextWindow":202752,"maxTokens":65536,"input":["text","image"],"cost":{"input":2,"output":8}},{"id":"drop","name":"Drop"}]}}}`), 0o600)
	_ = writeFileAtomic(settingsPath, []byte("llm-pi-ai:\n  providers:\n    # clowder:begin api-providers\n    clowder-gw:\n      displayName: GW\n      apiKeyEnv: CLOWDER_PROV_GW_KEY\n      api: openai-completions\n      baseURL: https://gw.example/v1\n      compat: {sendSessionAffinityHeaders: true}\n      models:\n        - {id: m1, name: Model One, contextWindow: 202752, maxTokens: 65536, input: [text, image]}\n        - {id: drop, name: Drop}\n    # clowder:end api-providers\n    magpie:\n      displayName: Magpie\n      baseURL: http://127.0.0.1:3425/v1\n"), 0o600)

	newKey, newURL, newModels := "sk-gw-222222", "https://gw2.example/v1", []string{"m1", "m2"}
	if _, err := m.UpdateProviderKey(ctx, gw.ID, gw.Keys[0].ID, UpdateAPIProviderKeyRequest{APIKey: &newKey}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.UpdateProvider(ctx, gw.ID, UpdateAPIProviderRequest{BaseURL: &newURL, Models: &newModels}); err != nil {
		t.Fatal(err)
	}

	piProv := readJSONObjectFile(piPath)["providers"].(map[string]any)["gw"].(map[string]any)
	piModels := piProv["models"].([]any)
	pm0, pm1 := piModels[0].(map[string]any), piModels[1].(map[string]any)
	if piProv["baseUrl"] != newURL || piProv["apiKey"] != newKey || piProv["compat"].(map[string]any)["sendSessionAffinityHeaders"] != true || len(piModels) != 2 || pm0["name"] != "Model One" || pm0["contextWindow"] != float64(202752) || pm0["maxTokens"] != float64(65536) || pm0["cost"].(map[string]any)["output"] != float64(8) || len(pm0["input"].([]any)) != 2 || pm1["id"] != "m2" || pm1["name"] != "m2" {
		t.Fatalf("Pi models.json merge wrong: %+v", piProv)
	}

	dshBytes, _ := os.ReadFile(settingsPath)
	var dshDoc struct {
		LLM struct {
			Providers map[string]map[string]any `yaml:"providers"`
		} `yaml:"llm-pi-ai"`
	}
	if err := yaml.Unmarshal(dshBytes, &dshDoc); err != nil || dshDoc.LLM.Providers["magpie"] == nil {
		t.Fatalf("DSH settings.yaml invalid or lost magpie (%v):\n%s", err, dshBytes)
	}
	dgw := dshDoc.LLM.Providers["clowder-gw"]
	dModels := dgw["models"].([]any)
	dm0 := dModels[0].(map[string]any)
	if dgw["baseURL"] != newURL || dgw["compat"].(map[string]any)["sendSessionAffinityHeaders"] != true || len(dModels) != 2 || dm0["name"] != "Model One" || dm0["contextWindow"] != 202752 || dm0["maxTokens"] != 65536 {
		t.Fatalf("DSH settings.yaml merge wrong: %+v", dgw)
	}
}

func TestReconcileDSHProvidersHealsLegacyMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	m, _ := newIsolatedProviderManager(t)
	dshDir := m.dshHomeFn()
	legacyPath := filepath.Join(dshDir, "settings.yaml")
	if err := writeFileAtomic(legacyPath, []byte("llm-pi-ai:\n  providers:\n    magpie:\n      displayName: Magpie\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset: "opencode-go", Name: "OpenCode Go", Protocol: ProviderProtocolOpenAI,
		BaseURL: "https://opencode.ai/inference/go/openai/v1", Models: []string{"deepseek-v4.1-flash"},
		APIKey: "oc_sk_test_12345678", Targets: map[string]bool{AdapterDeepSeek: true},
	}); err != nil {
		t.Fatal(err)
	}
	// Simulate DSH upgrading to Cordis: legacy settings.yaml is moved away and profiles/ appears.
	if err := os.Rename(legacyPath, legacyPath+".imported"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dshDir, "profiles", "acp"), 0o700); err != nil {
		t.Fatal(err)
	}
	patchPath := filepath.Join(dshDir, "cordis.patch.yml")
	if _, err := os.Stat(patchPath); !os.IsNotExist(err) {
		t.Fatalf("expected cordis.patch.yml absent before reconcile, err=%v", err)
	}

	if err := m.ReconcileDSHProviders(); err != nil {
		t.Fatalf("ReconcileDSHProviders: %v", err)
	}
	got, err := os.ReadFile(patchPath)
	if err != nil || !strings.Contains(string(got), "clowder-opencode-go") || !strings.Contains(string(got), "deepseek-v4.1-flash") {
		t.Fatalf("expected reconciled cordis.patch.yml, err=%v content:\n%s", err, got)
	}
	// Second reconcile must be a clean no-op without rewriting existing user entries.
	info1, err := os.Stat(patchPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.ReconcileDSHProviders(); err != nil {
		t.Fatalf("second ReconcileDSHProviders: %v", err)
	}
	info2, err := os.Stat(patchPath)
	if err != nil {
		t.Fatal(err)
	}
	if !info1.ModTime().Equal(info2.ModTime()) {
		t.Fatalf("expected idempotent reconcile without rewriting cordis.patch.yml")
	}
}
