package accounts

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCodeArtsDriverAccountSyncAndQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false
	cfgDir := filepath.Join(tmp, ".codeartsdoer")
	m.codeartsConfigDirFn = func() string { return cfgDir }

	// 1. Seed a live account and import a second credential via AddTokenAccount, then switch.
	liveAuth := `{"inferhub-provider":{"type":"oauth","access":"{\"access_key_id\":\"AK1\",\"secret_access_key\":\"SK1\"}","refresh":"R1","accountId":"{\"user_name\":\"user1\",\"domain_name\":\"corp1\"}"},"other":{"k":"keep"}}`
	if err := writeFileAtomic(filepath.Join(cfgDir, "cli-data", "auth.json"), []byte(liveAuth), 0o600); err != nil {
		t.Fatal(err)
	}
	secondRaw := `{"access_key_id":"AK2","secret_access_key":"SK2","security_token":"ST2","user_name":"user2","domain_name":"corp2","expires_at":"2027-06-01T00:00:00Z"}`
	acc2, err := m.AddTokenAccount(ctx, AdapterCodeArts, secondRaw, "CodeArts 2")
	if err != nil {
		t.Fatalf("AddTokenAccount: %v", err)
	}
	if _, err := m.Switch(ctx, acc2.ID); err != nil {
		t.Fatalf("Switch: %v", err)
	}
	afterLive, err := os.ReadFile(filepath.Join(cfgDir, "cli-data", "auth.json"))
	if err != nil || !strings.Contains(string(afterLive), "AK2") || !strings.Contains(string(afterLive), `"other"`) {
		t.Fatalf("WriteLive did not switch or clobbered sibling keys: %s (%v)", string(afterLive), err)
	}

	// 2. Provider sync writes provider + live hook and prunes stale legacy plugin hook paths.
	staleHook := filepath.Join(tmp, "deleted-legacy-plugin", "codearts-provider-hook.mjs")
	_ = writeFileAtomic(filepath.Join(cfgDir, "codearts_cli.json"), []byte(`{"plugin":["`+filepath.ToSlash(staleHook)+`"]}`), 0o600)
	prov := APIProvider{
		ID:       "p1",
		Name:     "DeepSeek",
		Preset:   "deepseek",
		Protocol: ProviderProtocolOpenAI,
		Models:   []string{"deepseek-chat"},
		Keys:     []APIProviderKey{{ID: "k1", Alias: "main", APIKey: "sk-ds-12345678", Active: true}},
		Targets:  map[string]bool{AdapterCodeArts: true},
	}
	owned, err := syncCodeArtsProviders(m, []APIProvider{prov}, nil)
	if err != nil || len(owned) != 1 || owned[0] != "clowder-deepseek" {
		t.Fatalf("syncCodeArtsProviders: owned=%v err=%v", owned, err)
	}
	cfgDoc := readJSONObjectFile(filepath.Join(cfgDir, "codearts_cli.json"))
	plugins, _ := cfgDoc["plugin"].([]any)
	if len(plugins) != 1 || strings.Contains(plugins[0].(string), "deleted-legacy-plugin") {
		t.Fatalf("expected stale hook pruned and live hook written, got %v", plugins)
	}
	if _, err := os.Stat(plugins[0].(string)); err != nil {
		t.Fatalf("hook script missing on disk: %v", err)
	}

	// 3. Per-member provider-key runtime isolation.
	rt, err := m.prepareCodeArtsProviderKeyRuntime(prov, prov.Keys[0], "provkey:p1:k1", "DeepSeek", filepath.Join(tmp, "prof-p1"))
	if err != nil {
		t.Fatalf("prepareCodeArtsProviderKeyRuntime: %v", err)
	}
	if rt.ExtraEnv["KERNEL_CONFIG_DIR"] == "" || rt.ExtraEnv["OPENCODE_CONFIG"] == "" {
		t.Fatalf("missing CodeArts isolation env: %+v", rt.ExtraEnv)
	}

	// 4. Quota probe uses signed Huawei Cloud endpoint.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "statistics") {
			_, _ = w.Write([]byte(`{"code":0,"data":{"package":{"package_name_cn":"基础版"},"metrics":[{"name":"usageTotalPackageCredit","package_credit_amount":1000,"package_credit_remain":750}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	m.httpClient = srv.Client()
	m.codeartsInferHubURL = srv.URL
	m.codeartsOpenGWURL = srv.URL

	v, err := m.ProbeQuota(ctx, acc2.ID)
	if err != nil || v.Quota == nil || v.Quota.Balance != "剩余 750 积分" || len(v.Quota.Windows) != 1 {
		t.Fatalf("ProbeQuota: v=%+v err=%v", v, err)
	}

	// Verify no secrets leaked in public view JSON.
	pub, _ := json.Marshal(m.List(ctx))
	if strings.Contains(string(pub), "SK2") || strings.Contains(string(pub), "ST2") {
		t.Fatalf("public list leaked CodeArts secret")
	}
}
