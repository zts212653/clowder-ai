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
