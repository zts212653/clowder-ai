package accounts

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

func TestCodeBuddyDriverOAuthLifecycleAndIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	hostCfg := filepath.Join(tmp, "host-codebuddy")
	hostAuth := filepath.Join(tmp, "host-auth", clowderruntime.CodeBuddyAuthFileName)

	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false
	m.codebuddyConfigDirFn = func() string { return hostCfg }
	m.codebuddyAuthPathFn = func() string { return hostAuth }

	// Seed host config items to verify PrepareRuntime preserves them via symlink.
	if err := writeFileAtomic(filepath.Join(hostCfg, "CODEBUDDY.md"), []byte("# rules\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(filepath.Join(hostCfg, "settings.json"), []byte(`{"hooks":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cnSession := `{"account":{"uid":"uid-cn-1","nickname":"Alice","type":"personal"},"auth":{"accessToken":"cb-tok-cn","refreshToken":"cb-ref-cn","domain":"www.codebuddy.cn","expiresAt":4102444800000}}`
	intlSession := `{"account":{"uid":"uid-intl-1","nickname":"Alice","type":"personal"},"auth":{"accessToken":"cb-tok-intl","refreshToken":"cb-ref-intl","domain":"www.codebuddy.ai","expiresAt":4102444800000}}`

	// 1. ReadLive reads native auth file and respects .logged-out marker.
	if err := writeFileAtomic(hostAuth, []byte(cnSession), 0o600); err != nil {
		t.Fatal(err)
	}
	live, activeID := (codebuddyDriver{}).ReadLive(ctx, m)
	if len(live) != 1 || activeID != live[0].ID || live[0].Alias != "Alice" || live[0].Plan != "国内版" {
		t.Fatalf("ReadLive = %+v active=%q", live, activeID)
	}
	if err := writeFileAtomic(hostAuth+".logged-out", []byte("marker"), 0o600); err != nil {
		t.Fatal(err)
	}
	if liveAfterLogout, activeAfterLogout := (codebuddyDriver{}).ReadLive(ctx, m); len(liveAfterLogout) != 0 || activeAfterLogout != "" {
		t.Fatalf("expected ReadLive empty when .logged-out exists, got %+v active=%q", liveAfterLogout, activeAfterLogout)
	}

	// 2. PrepareIsolatedLogin isolates HOME/USERPROFILE + CODEBUDDY_CONFIG_DIR and strips auth env.
	isoDir, isoEnv, isoStrip, err := m.PrepareIsolatedLoginDir(AdapterCodeBuddy)
	if err != nil {
		t.Fatalf("PrepareIsolatedLoginDir: %v", err)
	}
	defer procutil.RemoveAll(isoDir)
	if isoEnv["HOME"] != isoDir || isoEnv["CODEBUDDY_CONFIG_DIR"] != filepath.Join(isoDir, ".codebuddy") {
		t.Fatalf("unexpected isolated login env: %+v", isoEnv)
	}
	if runtime.GOOS == "windows" && (isoEnv["USERPROFILE"] != isoDir || isoEnv["LOCALAPPDATA"] != filepath.Join(isoDir, "AppData", "Local")) {
		t.Fatalf("expected Windows USERPROFILE/LOCALAPPDATA isolation, got %+v", isoEnv)
	}
	for _, wantStrip := range []string{"CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN", "CODEBUDDY_INTERNET_ENVIRONMENT"} {
		if !slices.Contains(isoStrip, wantStrip) {
			t.Fatalf("expected %q in stripEnv %v", wantStrip, isoStrip)
		}
	}

	// 3. ImportFromIsolatedDir reads CodeBuddyAuthPathForHome(isoDir) and keeps CN & Intl distinct.
	isoAuthPath := clowderruntime.CodeBuddyAuthPathForHome(isoDir)
	if err := writeFileAtomic(isoAuthPath, []byte(intlSession), 0o600); err != nil {
		t.Fatal(err)
	}
	intlView, err := m.ImportFromIsolatedDir(ctx, AdapterCodeBuddy, isoDir, "")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir intl: %v", err)
	}
	if intlView.Plan != "国际版" || intlView.ID == live[0].ID {
		t.Fatalf("expected distinct 国际版 account, got %+v (cn id=%q)", intlView, live[0].ID)
	}

	// 4. WriteLive writes native .info and clears .logged-out marker.
	if err := (codebuddyDriver{}).WriteLive(ctx, m, live[0]); err != nil {
		t.Fatalf("WriteLive: %v", err)
	}
	if _, err := os.Stat(hostAuth + ".logged-out"); !os.IsNotExist(err) {
		t.Fatalf("expected WriteLive to remove .logged-out marker, err=%v", err)
	}
	if raw, err := os.ReadFile(hostAuth); err != nil || !strings.Contains(string(raw), "cb-tok-cn") {
		t.Fatalf("expected WriteLive to write native session, got %q err=%v", string(raw), err)
	}

	// 5. PrepareRuntime for OAuth injects CODEBUDDY_AUTH_TOKEN + CODEBUDDY_INTERNET_ENVIRONMENT
	// without overriding HOME/USERPROFILE, and links host config items into profileDir.
	prep, err := m.PrepareAccountRuntime(ctx, AdapterCodeBuddy, intlView.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime intl: %v", err)
	}
	defer func() {
		if prep.Cleanup != nil {
			prep.Cleanup()
		}
	}()
	if prep.ExtraEnv["CODEBUDDY_AUTH_TOKEN"] != "cb-tok-intl" || prep.ExtraEnv["CODEBUDDY_INTERNET_ENVIRONMENT"] != "external" {
		t.Fatalf("unexpected OAuth runtime env: %+v", prep.ExtraEnv)
	}
	for _, forbidden := range []string{"HOME", "USERPROFILE"} {
		if _, exists := prep.ExtraEnv[forbidden]; exists {
			t.Fatalf("PrepareRuntime must not override %s: %+v", forbidden, prep.ExtraEnv)
		}
	}
	if gotMD, err := os.ReadFile(filepath.Join(prep.ExtraEnv["CODEBUDDY_CONFIG_DIR"], "CODEBUDDY.md")); err != nil || !strings.Contains(string(gotMD), "# rules") {
		t.Fatalf("expected host CODEBUDDY.md linked into profileDir, got %q err=%v", string(gotMD), err)
	}

	// 6. AddToken accepts API key (raw or JSON); Switch refuses non-native API key without
	// touching host OAuth or ~/.codebuddy/credentials.json (pluginSecrets), while member binding works.
	pluginCredPath := filepath.Join(hostCfg, "credentials.json")
	pluginCredBody := `{"pluginSecrets":{"demo":"keep-me"}}`
	if err := writeFileAtomic(pluginCredPath, []byte(pluginCredBody), 0o600); err != nil {
		t.Fatal(err)
	}
	keyView, err := m.AddTokenAccount(ctx, AdapterCodeBuddy, `{"apiKey":"cb_secret_key_999","email":"key@example.com"}`, "Key 备用")
	if err != nil {
		t.Fatalf("AddTokenAccount key: %v", err)
	}
	if _, err := m.Switch(ctx, keyView.ID); err == nil {
		t.Fatal("expected Switch to reject non-native CodeBuddy API Key account")
	}
	if raw, err := os.ReadFile(pluginCredPath); err != nil || string(raw) != pluginCredBody {
		t.Fatalf("pluginSecrets credentials.json must stay untouched, got %q err=%v", string(raw), err)
	}
	if active, ok := m.ActiveAccount(ctx, AdapterCodeBuddy); !ok || active.ID != live[0].ID {
		t.Fatalf("host active account must remain native OAuth A, got ok=%v active=%+v", ok, active)
	}
	keyPrep, err := m.PrepareAccountRuntime(ctx, AdapterCodeBuddy, keyView.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime key: %v", err)
	}
	if keyPrep.ExtraEnv["CODEBUDDY_API_KEY"] != "cb_secret_key_999" {
		t.Fatalf("unexpected API key runtime env: %+v", keyPrep.ExtraEnv)
	}

	// 7. Expired accessToken (even with unexpired refreshExpiresAt) is marked lapsed and rejected at runtime.
	expiredDir := t.TempDir()
	expiredSession := `{"account":{"uid":"uid-exp-1","nickname":"Expired"},"auth":{"accessToken":"cb-tok-exp","refreshToken":"cb-ref-live","domain":"www.codebuddy.cn","expiresAt":1000,"refreshExpiresAt":4102444800000}}`
	if err := writeFileAtomic(clowderruntime.CodeBuddyAuthPathForHome(expiredDir), []byte(expiredSession), 0o600); err != nil {
		t.Fatal(err)
	}
	expView, err := m.ImportFromIsolatedDir(ctx, AdapterCodeBuddy, expiredDir, "")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir expired: %v", err)
	}
	if expView.Lapsed == "" {
		t.Fatalf("expected expired accessToken account to be marked Lapsed, got %+v", expView)
	}
	if _, err := m.PrepareAccountRuntime(ctx, AdapterCodeBuddy, expView.ID); err == nil {
		t.Fatal("expected PrepareAccountRuntime to reject expired CodeBuddy accessToken")
	}
	if _, _, _, err := (codebuddyDriver{}).PrepareRuntime(ctx, m, Account{ID: expView.ID, Adapter: AdapterCodeBuddy, Auth: json.RawMessage(expiredSession)}, filepath.Join(tmp, "exp-prof")); err == nil {
		t.Fatal("expected driver PrepareRuntime to reject expired CodeBuddy accessToken even when Lapsed is empty")
	}

	pub, _ := json.Marshal(m.List(ctx))
	for _, secret := range []string{"cb-tok-cn", "cb-ref-cn", "cb-tok-intl", "cb_secret_key_999", "cb-tok-exp"} {
		if strings.Contains(string(pub), secret) {
			t.Fatalf("public accounts snapshot leaked secret %q", secret)
		}
	}
}
