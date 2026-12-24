package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/migration"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestMigrationJourney(t *testing.T) {
	t.Parallel()
	st, _, ts, _ := setupApprovalServerTest(t)
	root := t.TempDir()
	dir := filepath.Join(root, ".cat-cafe")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "user-preferences.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	call := func(path string, body any, status int) map[string]any {
		t.Helper()
		b, _ := json.Marshal(body)
		resp, err := http.Post(ts.URL+"/api/v1/migration/"+path, "application/json", strings.NewReader(string(b)))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var result map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil || resp.StatusCode != status {
			t.Fatal(resp.StatusCode, result, err)
		}
		return result
	}
	detect := func() map[string]any {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/migration/legacy-detect?path=" + url.QueryEscape(root))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var result map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil || resp.StatusCode != 200 {
			t.Fatal(resp.StatusCode, result, err)
		}
		return result
	}
	if call("dismiss", map[string]any{}, 200)["dismissed"] != true {
		t.Fatal("not dismissed")
	}
	if call("start", map[string]string{"sourceDir": root, "leadAgentId": "missing"}, 409)["code"] != "no_ready_agent" {
		t.Fatal("missing guard")
	}
	result := call("start", map[string]string{"sourceDir": root, "leadAgentId": "mock-cat"}, 201)
	id := result["topic"].(map[string]any)["id"].(string)
	msgs, err := st.ListMessages(t.Context(), id, 0)
	if err != nil || len(msgs) == 0 {
		t.Fatal(err, msgs)
	}
	content := msgs[0].Content
	for _, want := range []string{"<details>", "clowder migrate detect", "clowder migrate import-avatar", "clowder companion memory set", "clowder memory save", "clowder db", "423 Locked"} {
		if !strings.Contains(content, want) {
			t.Fatalf("first message missing %q:\n%s", want, content)
		}
	}
	if strings.Contains(content, `"$CLOWDER_BIN"`) {
		t.Fatalf("first message should not use bash $CLOWDER_BIN:\n%s", content)
	}

	det := detect()
	if det["dismissed"] != true || det["lastTopicId"] != id {
		t.Fatalf("expected dismissed=true and lastTopicId=%s, got %+v", id, det)
	}
	if src, ok := det["activeSource"].(map[string]any); ok {
		if _, hasSummary := src["summary"]; hasSummary {
			t.Fatalf("REST legacy-detect must slim out summary, got %+v", src)
		}
		if _, hasFiles := src["files"]; hasFiles {
			t.Fatalf("REST legacy-detect must slim out files, got %+v", src)
		}
	}

	if err := st.DeleteTopic(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	detAfterDelete := detect()
	if detAfterDelete["lastTopicId"] != "" {
		t.Fatalf("expected deleted topic to clear lastTopicId, got %+v", detAfterDelete["lastTopicId"])
	}
}

func TestMigrationApprovalPreview(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), ".cat-cafe")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "accounts.json"), []byte(`{"demo":{"authType":"api_key","clientId":"openai","baseUrl":"https://example.org/?key=private"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "credentials.json"), []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]string{"sourceDir": dir})
	v, err := (providerImport{}).Validate(t.Context(), store.Topic{}, raw)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(v)
	if strings.Contains(string(b), "private") {
		t.Fatal("endpoint leaked")
	}
	if !strings.Contains(string(b), "自动同步目标") {
		t.Fatalf("expected sync target preview row, got %s", string(b))
	}
}

type testVault struct {
	items   []accounts.APIProviderView
	reqs    []accounts.CreateAPIProviderRequest
	targets []accounts.APIProviderTarget
	failOn  map[string]error
}

func (v *testVault) List(context.Context) accounts.ListSnapshot {
	return accounts.ListSnapshot{Providers: v.items}
}
func (v *testVault) ProviderTargets() []accounts.APIProviderTarget {
	return v.targets
}
func (v *testVault) CreateProvider(_ context.Context, p accounts.CreateAPIProviderRequest) (accounts.APIProviderView, error) {
	if v.failOn != nil {
		if err := v.failOn[p.Name]; err != nil {
			return accounts.APIProviderView{}, err
		}
	}
	v.reqs = append(v.reqs, p)
	item := accounts.APIProviderView{Name: p.Name}
	v.items = append(v.items, item)
	return item, nil
}

func TestMigrationRepeatImport(t *testing.T) {
	t.Parallel()
	vault := &testVault{
		targets: []accounts.APIProviderTarget{
			{ID: "pi", Label: "Pi", Installed: true},
			{ID: "opencode", Label: "OpenCode", Installed: false},
		},
	}
	for range 2 {
		res, summary, err := importProviders(t.Context(), vault, []accounts.CreateAPIProviderRequest{{Name: "demo"}, {Name: "missing"}}, []string{"private", ""})
		if err != nil || len(vault.items) != 1 || vault.items[0].Name != "demo" {
			t.Fatal(err, vault)
		}
		if len(vault.reqs) != 1 || !vault.reqs[0].Targets["pi"] || vault.reqs[0].Targets["opencode"] {
			t.Fatalf("expected only installed target 'pi' selected, got %+v", vault.reqs)
		}
		b, _ := json.Marshal(res)
		if strings.Contains(string(b)+summary, "private") {
			t.Fatal("key disclosed")
		}
	}
}

func TestMigrationImportIsolatesAndRedactsErrors(t *testing.T) {
	t.Parallel()
	// Partial failure: first fails with secret in error, second still imports cleanly.
	secret1 := "sk-fail-secret-1"
	vault := &testVault{
		failOn: map[string]error{"bad": errors.New("write config failed for key " + secret1)},
	}
	res, summary, err := importProviders(
		t.Context(),
		vault,
		[]accounts.CreateAPIProviderRequest{{Name: "bad"}, {Name: "good"}},
		[]string{secret1, "sk-good-secret-2"},
	)
	if err != nil {
		t.Fatalf("expected partial success without aborting batch, got err=%v", err)
	}
	if len(vault.items) != 1 || vault.items[0].Name != "good" {
		t.Fatalf("expected 'good' to be imported, got %+v", vault.items)
	}
	b, _ := json.Marshal(res)
	combined := string(b) + summary
	if strings.Contains(combined, secret1) || strings.Contains(combined, "sk-good-secret-2") {
		t.Fatalf("secret leaked in result/summary: %s", combined)
	}
	if !strings.Contains(summary, "失败 1 个") || !strings.Contains(summary, "[REDACTED]") || !strings.Contains(summary, "暂未关联同步 CLI") {
		t.Fatalf("unexpected partial failure summary: %s", summary)
	}

	// All failures: return non-nil error preserving redacted root cause.
	allFail := &testVault{
		failOn: map[string]error{"bad": errors.New("permission denied " + secret1)},
	}
	if _, _, err := importProviders(t.Context(), allFail, []accounts.CreateAPIProviderRequest{{Name: "bad"}}, []string{secret1}); err == nil {
		t.Fatal("expected error when every provider fails")
	} else if strings.Contains(err.Error(), secret1) || !strings.Contains(err.Error(), "permission denied") || !strings.Contains(err.Error(), "[REDACTED]") {
		t.Fatalf("unexpected error text: %v", err)
	}
}

func TestDecoupledSharedConstantsParity(t *testing.T) {
	t.Parallel()
	if migration.ProtocolAnthropic != accounts.ProviderProtocolAnthropic {
		t.Fatalf("migration.ProtocolAnthropic = %q, want %q", migration.ProtocolAnthropic, accounts.ProviderProtocolAnthropic)
	}
	if migration.ProtocolOpenAI != accounts.ProviderProtocolOpenAI {
		t.Fatalf("migration.ProtocolOpenAI = %q, want %q", migration.ProtocolOpenAI, accounts.ProviderProtocolOpenAI)
	}
	if engine.DefaultOfficialRepo != updater.DefaultRepo {
		t.Fatalf("engine.DefaultOfficialRepo = %q, want %q", engine.DefaultOfficialRepo, updater.DefaultRepo)
	}
}
