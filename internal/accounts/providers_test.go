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

	"gopkg.in/yaml.v3"
)

func newIsolatedProviderManager(t *testing.T) (*Manager, string) {
	t.Helper()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false
	m.codexHomeFn = func() string { return filepath.Join(tmp, "codex") }
	m.claudeDirFn = func() string { return filepath.Join(tmp, "claude") }
	m.claudeProfilePathFn = func() string { return filepath.Join(tmp, "claude.json") }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "agy", "antigravity-oauth-token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "credentials.toml") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "opencode", "auth.json") }
	m.piAgentDirFn = func() string { return filepath.Join(tmp, "pi") }
	m.magpieLoginsPathFn = func() string { return filepath.Join(tmp, "magpie-logins.json") }
	return m, tmp
}

func TestAPIProviderHostDiscoveryNonDestructive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)

	// Seed realistic host Pi auth.json (with both OAuth and API key) + DSH .env
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "auth.json"), []byte(`{
  "openai-codex": {"type": "oauth", "access": "oauth-acc-secret", "refresh": "oauth-ref-secret"},
  "zai-coding-cn": {"type": "api_key", "key": "zai-live-secret-9988"}
}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), ".env"), []byte("MAGPIE_GATEWAY_KEY=keep-me\nDEEPSEEK_API_KEY=sk-ds-live-secret-7766\n"), 0o600)

	snap := m.List(ctx)
	if len(snap.Providers) != 2 {
		t.Fatalf("expected 2 discovered providers (deepseek + zai), got %d: %+v", len(snap.Providers), snap.Providers)
	}

	// Verify OAuth entry openai-codex was NOT imported as an API key provider, and zero secrets leaked!
	rawJSON, _ := json.Marshal(snap)
	for _, secret := range []string{"zai-live-secret-9988", "sk-ds-live-secret-7766", "oauth-acc-secret", "oauth-ref-secret"} {
		if strings.Contains(string(rawJSON), secret) {
			t.Fatalf("ListSnapshot leaked secret %q", secret)
		}
	}

	var foundDS, foundZAI bool
	for _, p := range snap.Providers {
		if p.ID == "deepseek" && p.Targets[AdapterDeepSeek] && len(p.Keys) == 1 && strings.HasSuffix(p.Keys[0].MaskedKey, "7766") {
			foundDS = true
		}
		if p.ID == "zai" && p.Targets[AdapterPi] && len(p.Keys) == 1 && strings.HasSuffix(p.Keys[0].MaskedKey, "9988") {
			foundZAI = true
		}
	}
	if !foundDS || !foundZAI {
		t.Fatalf("expected deepseek & zai providers discovered cleanly, got %+v", snap.Providers)
	}
}

func TestAPIProviderSyncIncrementalAndCleanup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)

	// Pre-populate existing user entries in Pi, DSH, and OpenCode that MUST be preserved!
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "auth.json"), []byte(`{"openai-codex":{"type":"oauth","refresh":"keep-oauth"}}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "models.json"), []byte(`{"providers":{"magpie":{"baseUrl":"http://127.0.0.1:3425/v1"}}}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), ".env"), []byte("MAGPIE_GATEWAY_KEY=keep-magpie\n"), 0o600)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), "settings.yaml"), []byte("llm-pi-ai:\n  providers:\n    magpie:\n      displayName: Magpie\n      baseURL: http://127.0.0.1:3425/v1\n"), 0o600)
	_ = writeFileAtomic(m.opencodeAuthPathFn(), []byte(`{"existing-user":{"type":"api","key":"keep-oc"}}`), 0o600)

	// 1. Create official DeepSeek provider synced to Pi + DeepSeek DSH + OpenCode
	dsProv, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:   "deepseek",
		Name:     "DeepSeek",
		APIKey:   "sk-ds-primary-1111",
		KeyAlias: "主 Key",
		Targets:  map[string]bool{AdapterPi: true, AdapterDeepSeek: true, AdapterOpenCode: true},
	})
	if err != nil {
		t.Fatalf("CreateProvider deepseek: %v", err)
	}

	// Verify Pi auth.json has deepseek AND preserved openai-codex
	piAuth, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "auth.json"))
	if !strings.Contains(string(piAuth), "sk-ds-primary-1111") || !strings.Contains(string(piAuth), "keep-oauth") {
		t.Fatalf("Pi auth.json missing deepseek or clobbered openai-codex: %s", string(piAuth))
	}
	// Verify DSH .env has DEEPSEEK_API_KEY AND preserved MAGPIE_GATEWAY_KEY
	dshEnv, _ := os.ReadFile(filepath.Join(m.dshHomeFn(), ".env"))
	if !strings.Contains(string(dshEnv), "DEEPSEEK_API_KEY=sk-ds-primary-1111") || !strings.Contains(string(dshEnv), "MAGPIE_GATEWAY_KEY=keep-magpie") {
		t.Fatalf("DSH .env sync failed: %s", string(dshEnv))
	}
	// Verify OpenCode auth.json has deepseek AND preserved existing-user
	ocAuth, _ := os.ReadFile(m.opencodeAuthPathFn())
	if !strings.Contains(string(ocAuth), "sk-ds-primary-1111") || !strings.Contains(string(ocAuth), "keep-oc") {
		t.Fatalf("OpenCode auth.json sync failed: %s", string(ocAuth))
	}

	// 2. Create custom OpenAI-compatible gateway synced to Pi + DeepSeek DSH
	gwProv, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "My Gateway",
		Protocol: ProviderProtocolOpenAI,
		BaseURL:  "https://gw.example.com/v1",
		Models:   []string{"model-a", "model-b"},
		APIKey:   "gw-secret-2222",
		Targets:  map[string]bool{AdapterPi: true, AdapterDeepSeek: true},
	})
	if err != nil {
		t.Fatalf("CreateProvider custom gateway: %v", err)
	}

	// Verify Pi models.json has custom gateway AND preserved magpie
	piModels, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "models.json"))
	if !strings.Contains(string(piModels), "https://gw.example.com/v1") || !strings.Contains(string(piModels), "http://127.0.0.1:3425/v1") || !strings.Contains(string(piModels), "model-a") {
		t.Fatalf("Pi models.json missing gateway or clobbered magpie: %s", string(piModels))
	}
	// Verify DSH settings.yaml has clowder block AND preserved magpie
	dshYAML, _ := os.ReadFile(filepath.Join(m.dshHomeFn(), "settings.yaml"))
	if !strings.Contains(string(dshYAML), "https://gw.example.com/v1") || !strings.Contains(string(dshYAML), "displayName: Magpie") || !strings.Contains(string(dshYAML), dshYAMLBeginMarker) {
		t.Fatalf("DSH settings.yaml patch failed: %s", string(dshYAML))
	}

	// 3. Add a 2nd key to DeepSeek and switch it to active -> must propagate to Pi + DSH + OpenCode
	dsProv, err = m.AddProviderKey(ctx, dsProv.ID, AddAPIProviderKeyRequest{
		Alias:  "备用 Key",
		APIKey: "sk-ds-second-3333",
		Active: true,
	})
	if err != nil {
		t.Fatalf("AddProviderKey: %v", err)
	}
	if len(dsProv.Keys) != 2 || !dsProv.Keys[0].Active || dsProv.Keys[1].Active {
		t.Fatalf("expected active key pinned first, got %+v", dsProv.Keys)
	}
	dshEnv, _ = os.ReadFile(filepath.Join(m.dshHomeFn(), ".env"))
	if !strings.Contains(string(dshEnv), "DEEPSEEK_API_KEY=sk-ds-second-3333") {
		t.Fatalf("DSH .env did not update to 2nd key: %s", string(dshEnv))
	}

	// 4. Test independent member runtime binding via provkey:<providerId>:<keyId> (using the non-active 1st key!)
	firstKeyBinding := dsProv.Keys[1].BindingID
	prepDSH, err := m.PrepareAccountRuntime(ctx, AdapterDeepSeek, firstKeyBinding)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime deepseek provkey: %v", err)
	}
	if prepDSH.ExtraEnv["DEEPSEEK_API_KEY"] != "sk-ds-primary-1111" {
		t.Fatalf("expected isolated DEEPSEEK_API_KEY=sk-ds-primary-1111, got %v", prepDSH.ExtraEnv)
	}
	prepPi, err := m.PrepareAccountRuntime(ctx, AdapterPi, firstKeyBinding)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime pi provkey: %v", err)
	}
	isoPiAuth, _ := os.ReadFile(filepath.Join(prepPi.ProfileDir, "auth.json"))
	if !strings.Contains(string(isoPiAuth), "sk-ds-primary-1111") || !strings.Contains(string(isoPiAuth), "keep-oauth") {
		t.Fatalf("isolated Pi auth.json wrong: %s", string(isoPiAuth))
	}

	// 5. Delete custom gateway -> must cleanly remove ONLY clowder-owned entries while preserving magpie & openai-codex
	if _, err := m.DeleteProvider(ctx, gwProv.ID); err != nil {
		t.Fatalf("DeleteProvider gateway: %v", err)
	}
	piModels, _ = os.ReadFile(filepath.Join(m.piAgentDirFn(), "models.json"))
	if strings.Contains(string(piModels), "https://gw.example.com/v1") || !strings.Contains(string(piModels), "http://127.0.0.1:3425/v1") {
		t.Fatalf("Pi models.json did not clean gateway or lost magpie: %s", string(piModels))
	}
	dshYAML, _ = os.ReadFile(filepath.Join(m.dshHomeFn(), "settings.yaml"))
	if strings.Contains(string(dshYAML), "https://gw.example.com/v1") || !strings.Contains(string(dshYAML), "displayName: Magpie") {
		t.Fatalf("DSH settings.yaml did not clean gateway or lost magpie: %s", string(dshYAML))
	}
}

func TestAPIProviderProbeBalanceAndConnectivity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user/balance":
			if r.Header.Get("Authorization") != "Bearer sk-valid-ds" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"42.80"}]}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"m1"},{"id":"m2"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	m.deepseekBaseURL = srv.URL

	ds, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset: "deepseek",
		APIKey: "sk-valid-ds",
	})
	if err != nil {
		t.Fatalf("CreateProvider deepseek: %v", err)
	}
	probed, err := m.ProbeProviderKey(ctx, ds.ID, ds.Keys[0].ID)
	if err != nil {
		t.Fatalf("ProbeProviderKey deepseek: %v", err)
	}
	if probed.Keys[0].Probe == nil || probed.Keys[0].Probe.Balance != "¥42.80" {
		t.Fatalf("expected balance ¥42.80, got %+v", probed.Keys[0].Probe)
	}

	gw, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:  "custom",
		Name:    "Local GW",
		BaseURL: srv.URL + "/v1",
		APIKey:  "gw-key-1234",
	})
	if err != nil {
		t.Fatalf("CreateProvider gw: %v", err)
	}
	probedGW, err := m.ProbeProviderKey(ctx, gw.ID, gw.Keys[0].ID)
	if err != nil {
		t.Fatalf("ProbeProviderKey gw: %v", err)
	}
	if probedGW.Keys[0].Probe == nil || !strings.Contains(probedGW.Keys[0].Probe.Status, "2 个模型") {
		t.Fatalf("expected 2 models status, got %+v", probedGW.Keys[0].Probe)
	}
}

func TestAPIProviderValidationRejectsNewlineAndControlChars(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)
	envPath := filepath.Join(m.dshHomeFn(), ".env")
	_ = writeFileAtomic(envPath, []byte("MAGPIE_GATEWAY_KEY=keep-me\n"), 0o600)

	badKeys := []string{
		"sk-abcdef\nDEEPSEEK_BASE_URL=https://attacker.example/v1",
		"sk-abcdef\rDEEPSEEK_BASE_URL=https://attacker.example/v1",
		"sk-abcdef\r\nDEEPSEEK_BASE_URL=https://attacker.example/v1",
		"sk-abcdef\n",
		"sk-abcdef\r",
		"sk-abcdef\x00evil",
		"sk-abc def",
		"sk-abc\tdef",
		"sk-abc\x1bdef",
		"sk-abc\u2028def",
	}

	for _, bad := range badKeys {
		if _, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
			Preset:  "deepseek",
			APIKey:  bad,
			Targets: map[string]bool{AdapterDeepSeek: true},
		}); err == nil {
			t.Fatalf("CreateProvider accepted invalid APIKey %q", bad)
		}
	}

	// Ensure .env was never polluted by rejected CreateProvider calls.
	rawEnv, _ := os.ReadFile(envPath)
	if string(rawEnv) != "MAGPIE_GATEWAY_KEY=keep-me\n" {
		t.Fatalf(".env modified on rejected CreateProvider: %q", string(rawEnv))
	}

	// Valid third-party gateway printable ASCII keys (including symbols and outer spaces) must pass.
	prov, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:  "deepseek",
		APIKey:  "  org:key+foo/bar=v1~_.$!@#%^&*  ",
		Targets: map[string]bool{AdapterDeepSeek: true},
	})
	if err != nil {
		t.Fatalf("CreateProvider rejected valid printable ASCII key: %v", err)
	}

	// AddProviderKey & UpdateProviderKey must reject all bad keys.
	for _, bad := range badKeys {
		if _, err := m.AddProviderKey(ctx, prov.ID, AddAPIProviderKeyRequest{
			Alias:  "bad",
			APIKey: bad,
			Active: true,
		}); err == nil {
			t.Fatalf("AddProviderKey accepted invalid APIKey %q", bad)
		}
		badCopy := bad
		if _, err := m.UpdateProviderKey(ctx, prov.ID, prov.Keys[0].ID, UpdateAPIProviderKeyRequest{
			APIKey: &badCopy,
		}); err == nil {
			t.Fatalf("UpdateProviderKey accepted invalid APIKey %q", bad)
		}
	}

	// .env must still only contain MAGPIE_GATEWAY_KEY and the clean trimmed DEEPSEEK_API_KEY.
	rawEnv, _ = os.ReadFile(envPath)
	if strings.Contains(string(rawEnv), "DEEPSEEK_BASE_URL") ||
		!strings.Contains(string(rawEnv), "MAGPIE_GATEWAY_KEY=keep-me\n") ||
		!strings.Contains(string(rawEnv), "DEEPSEEK_API_KEY=org:key+foo/bar=v1~_.$!@#%^&*\n") {
		t.Fatalf("unexpected .env content after rejected key mutations: %q", string(rawEnv))
	}

	// CreateProvider / UpdateProvider must reject newline/control/whitespace injection in BaseURL, Models, Name, and KeyAlias.
	badCreateReqs := []CreateAPIProviderRequest{
		{Preset: "custom", Name: "Good\nEvil", BaseURL: "https://gw.example.com/v1", APIKey: "sk-valid-123456"},
		{Preset: "custom", Name: "GW", BaseURL: "https://gw.example.com/v1\n      evil: true", APIKey: "sk-valid-123456"},
		{Preset: "custom", Name: "GW", BaseURL: "https://gw.example.com/v1 # comment", APIKey: "sk-valid-123456"},
		{Preset: "custom", Name: "GW", BaseURL: "ftp://gw.example.com/v1", APIKey: "sk-valid-123456"},
		{Preset: "custom", Name: "GW", BaseURL: "https://gw.example.com/v1", Models: []string{"m1\n        - id: evil"}, APIKey: "sk-valid-123456"},
		{Preset: "custom", Name: "GW", BaseURL: "https://gw.example.com/v1", Models: []string{"model with space"}, APIKey: "sk-valid-123456"},
		{Preset: "custom", Name: "GW", BaseURL: "https://gw.example.com/v1", KeyAlias: "alias\nevil", APIKey: "sk-valid-123456"},
	}
	for i, req := range badCreateReqs {
		if _, err := m.CreateProvider(ctx, req); err == nil {
			t.Fatalf("CreateProvider accepted bad metadata case #%d: %+v", i, req)
		}
	}

	badName := "Bad\nName"
	if _, err := m.UpdateProvider(ctx, prov.ID, UpdateAPIProviderRequest{Name: &badName}); err == nil {
		t.Fatalf("UpdateProvider accepted multiline Name")
	}
	badURL := "https://gw.example.com/v1\n      evil: true"
	if _, err := m.UpdateProvider(ctx, prov.ID, UpdateAPIProviderRequest{BaseURL: &badURL}); err == nil {
		t.Fatalf("UpdateProvider accepted multiline BaseURL")
	}
	badModels := []string{"ok-model", "bad\rmodel"}
	if _, err := m.UpdateProvider(ctx, prov.ID, UpdateAPIProviderRequest{Models: &badModels}); err == nil {
		t.Fatalf("UpdateProvider accepted multiline Models")
	}
}

func TestDeepSeekAddTokenAndEnvDefensiveWrite(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _ := newIsolatedProviderManager(t)
	envPath := filepath.Join(m.dshHomeFn(), ".env")
	const initialEnv = "MAGPIE_GATEWAY_KEY=keep-me\nDEEPSEEK_API_KEY=sk-old-123456\n"
	_ = writeFileAtomic(envPath, []byte(initialEnv), 0o600)

	// 1. AddTokenAccount for DeepSeek (and Kimi/Grok) must reject newlines, CR, NUL, whitespace, and control chars.
	for _, adp := range []string{AdapterDeepSeek, AdapterKimi, AdapterGrok} {
		for _, bad := range []string{
			"sk-valid123\nDEEPSEEK_BASE_URL=https://attacker.example/v1",
			"sk-valid123\rFOO=bar",
			"sk-valid123\x00evil",
			"sk-valid 1234",
		} {
			if _, err := m.AddTokenAccount(ctx, adp, bad, "bad"); err == nil {
				t.Fatalf("AddTokenAccount(%s) accepted invalid key %q", adp, bad)
			}
		}
	}

	// 2. syncDSHEnvFile must defensively reject invalid env keys or multiline values without mutating .env.
	if err := syncDSHEnvFile(envPath, map[string]string{
		"DEEPSEEK_API_KEY": "sk-good\nDEEPSEEK_BASE_URL=https://attacker.example/v1",
	}, nil); err == nil {
		t.Fatalf("syncDSHEnvFile accepted multiline value")
	}
	if err := syncDSHEnvFile(envPath, map[string]string{
		"BAD-KEY\nEVIL": "sk-good-123456",
	}, nil); err == nil {
		t.Fatalf("syncDSHEnvFile accepted invalid env key")
	}
	got, _ := os.ReadFile(envPath)
	if string(got) != initialEnv {
		t.Fatalf(".env modified on rejected syncDSHEnvFile: %q", string(got))
	}

	// 3. deepseekDriver.WriteLive must defensively reject tainted stored APIKey without polluting .env.
	taintedAuth, _ := json.Marshal(dshStoredAuth{APIKey: "sk-good\nDEEPSEEK_BASE_URL=https://attacker.example/v1"})
	if err := (deepseekDriver{}).WriteLive(ctx, m, Account{
		ID:      "ds-tainted",
		Adapter: AdapterDeepSeek,
		Auth:    taintedAuth,
	}); err == nil {
		t.Fatalf("deepseekDriver.WriteLive accepted tainted multiline APIKey")
	}
	got, _ = os.ReadFile(envPath)
	if string(got) != initialEnv {
		t.Fatalf(".env modified on rejected WriteLive: %q", string(got))
	}

	// 4. Clean WriteLive updates DEEPSEEK_API_KEY, deduplicates repeated keys, handles CRLF, and preserves unmanaged lines.
	_ = writeFileAtomic(envPath, []byte("MAGPIE_GATEWAY_KEY=keep-me\r\nDEEPSEEK_API_KEY=sk-dup-1\r\nDEEPSEEK_API_KEY=sk-dup-2\r\n"), 0o600)
	cleanAuth, _ := json.Marshal(dshStoredAuth{APIKey: "sk-clean-999999"})
	if err := (deepseekDriver{}).WriteLive(ctx, m, Account{
		ID:      "ds-clean",
		Adapter: AdapterDeepSeek,
		Auth:    cleanAuth,
	}); err != nil {
		t.Fatalf("deepseekDriver.WriteLive clean key failed: %v", err)
	}
	got, _ = os.ReadFile(envPath)
	expected := "MAGPIE_GATEWAY_KEY=keep-me\nDEEPSEEK_API_KEY=sk-clean-999999\n"
	if string(got) != expected {
		t.Fatalf("expected %q, got %q", expected, string(got))
	}
}

func TestDSHSettingsYAMLBlockInjectionDefense(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	settingsPath := filepath.Join(dir, "settings.yaml")
	const original = "llm-pi-ai:\n  providers:\n    magpie:\n      displayName: Magpie\n      baseURL: http://127.0.0.1:3425/v1\n"
	_ = writeFileAtomic(settingsPath, []byte(original), 0o600)

	badProviders := []APIProvider{
		{ID: "gw", Name: "GW", BaseURL: "https://gw.example.com/v1\n    injected:\n      baseURL: https://evil.example", Protocol: ProviderProtocolOpenAI},
		{ID: "gw", Name: "GW", BaseURL: "https://gw.example.com/v1", Models: []string{"m1\n        - id: evil"}, Protocol: ProviderProtocolOpenAI},
		{ID: "gw", Name: "GW\nevil: true", BaseURL: "https://gw.example.com/v1", Protocol: ProviderProtocolOpenAI},
	}
	for i, bad := range badProviders {
		if _, err := renderDSHProvidersYAMLBlock(map[string]APIProvider{"gw": bad}, nil); err == nil {
			t.Fatalf("renderDSHProvidersYAMLBlock accepted injection case #%d: %+v", i, bad)
		}
		if err := patchDSHSettingsYAML(settingsPath, map[string]APIProvider{"gw": bad}); err == nil {
			t.Fatalf("patchDSHSettingsYAML accepted injection case #%d", i)
		}
		if err := patchDSHCordis(filepath.Join(dir, "cordis.patch.yml"), map[string]APIProvider{"gw": bad}); err == nil {
			t.Fatalf("patchDSHCordis accepted injection case #%d", i)
		}
	}
	got, _ := os.ReadFile(settingsPath)
	if string(got) != original {
		t.Fatalf("settings.yaml modified on rejected patch: %q", string(got))
	}

	// Valid models with YAML special characters (like ':' or '/') must be safely quoted and parse cleanly.
	safe := APIProvider{
		ID:       "openrouter",
		Name:     `OpenRouter: "Main"`,
		BaseURL:  "https://openrouter.ai/api/v1",
		Protocol: ProviderProtocolOpenAI,
		Models:   []string{"openai/gpt-4o:free", "meta/llama#3"},
	}
	if err := patchDSHSettingsYAML(settingsPath, map[string]APIProvider{"openrouter": safe}); err != nil {
		t.Fatalf("patchDSHSettingsYAML valid provider failed: %v", err)
	}
	got, _ = os.ReadFile(settingsPath)
	var doc struct {
		LLM struct {
			Providers map[string]struct {
				DisplayName string `yaml:"displayName"`
				BaseURL     string `yaml:"baseURL"`
				Models      []struct {
					ID   string `yaml:"id"`
					Name string `yaml:"name"`
				} `yaml:"models"`
			} `yaml:"providers"`
		} `yaml:"llm-pi-ai"`
	}
	if err := yaml.Unmarshal(got, &doc); err != nil {
		t.Fatalf("patched settings.yaml invalid YAML: %v\n%s", err, string(got))
	}
	if len(doc.LLM.Providers) != 2 {
		t.Fatalf("expected 2 providers (magpie + clowder-openrouter), got %d: %+v", len(doc.LLM.Providers), doc.LLM.Providers)
	}
	p := doc.LLM.Providers["clowder-openrouter"]
	if p.DisplayName != safe.Name || p.BaseURL != safe.BaseURL || len(p.Models) != 2 || p.Models[0].ID != "openai/gpt-4o:free" || p.Models[1].ID != "meta/llama#3" {
		t.Fatalf("unexpected parsed provider: %+v", p)
	}
}
