package accounts

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

func TestLinkOrCopyIfMissingFallsBackToCopyOnSymlinkFailure(t *testing.T) {
	t.Parallel()
	srcRoot := t.TempDir()
	dstRoot := t.TempDir()

	// 1. Regular file fallback
	srcFile := filepath.Join(srcRoot, "CLAUDE.md")
	if err := os.WriteFile(srcFile, []byte("# host instructions\n"), 0o600); err != nil {
		t.Fatalf("write src file: %v", err)
	}
	dstFile := filepath.Join(dstRoot, "CLAUDE.md")
	failSymlink := func(_, _ string) error {
		return errors.New("A required privilege is not held by the client")
	}
	if err := linkOrCopyIfMissing(srcFile, dstFile, failSymlink); err != nil {
		t.Fatalf("linkOrCopyIfMissing file: %v", err)
	}
	gotFile, err := os.ReadFile(dstFile)
	if err != nil || string(gotFile) != "# host instructions\n" {
		t.Fatalf("copied file content = %q (err=%v)", string(gotFile), err)
	}

	// 2. Recursive directory fallback (e.g. skills/)
	srcSkill := filepath.Join(srcRoot, "skills", "demo", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(srcSkill), 0o755); err != nil {
		t.Fatalf("mkdir src skills: %v", err)
	}
	if err := os.WriteFile(srcSkill, []byte("skill body"), 0o600); err != nil {
		t.Fatalf("write src skill: %v", err)
	}
	dstSkillsDir := filepath.Join(dstRoot, "skills")
	if err := linkOrCopyIfMissing(filepath.Join(srcRoot, "skills"), dstSkillsDir, failSymlink); err != nil {
		t.Fatalf("linkOrCopyIfMissing dir: %v", err)
	}
	gotSkill, err := os.ReadFile(filepath.Join(dstSkillsDir, "demo", "SKILL.md"))
	if err != nil || string(gotSkill) != "skill body" {
		t.Fatalf("copied skill content = %q (err=%v)", string(gotSkill), err)
	}
}

func TestPrepareDefaultCodexRuntimeIsolatesActiveAccountAndSyncsBack(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-codex")
	if err := os.MkdirAll(filepath.Join(hostHome, "skills", "demo"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "AGENTS.md"), []byte("# host codex rules\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "skills", "demo", "SKILL.md"), []byte("skill-ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte("cli_auth_credentials_store = \"keyring\"\nmodel = \"gpt-5.4\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	initialAuth := `{"tokens":{"access_token":"tok-v1","refresh_token":"ref-v1","account_id":"acct-default"}}`
	if err := os.WriteFile(filepath.Join(hostHome, "auth.json"), []byte(initialAuth), 0o600); err != nil {
		t.Fatal(err)
	}

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.codexHomeFn = func() string { return hostHome }
	m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
		t.Fatalf("unexpected external command during test (must not touch OS Keychain): %s %v", name, args)
		return nil, nil, nil
	}

	active, ok := m.ActiveAccount(ctx, AdapterCodex)
	if !ok {
		t.Fatalf("expected active host codex account to be discovered")
	}

	// Default mode (stripAPIKeyEnv=false) reuses the active account's isolated profile dir
	// without stripping host OPENAI_API_KEY / CODEX_API_KEY.
	prep, err := m.PrepareDefaultCodexRuntime(ctx, active.ID, false)
	if err != nil {
		t.Fatalf("PrepareDefaultCodexRuntime: %v", err)
	}
	isoHome := prep.ExtraEnv["CODEX_HOME"]
	if isoHome == "" || procutil.SamePath(isoHome, hostHome) {
		t.Fatalf("expected isolated CODEX_HOME distinct from host %q, got %q", hostHome, isoHome)
	}
	wantDir := m.accountProfileDir(AdapterCodex, active.ID)
	if !procutil.SamePath(isoHome, wantDir) {
		t.Fatalf("expected isolated CODEX_HOME %q to reuse account profile dir %q", isoHome, wantDir)
	}
	if len(prep.StripEnv) != 0 {
		t.Fatalf("expected empty StripEnv when stripAPIKeyEnv=false, got %v", prep.StripEnv)
	}

	// Verify config.toml, AGENTS.md, and skills are materialized inside isolated CODEX_HOME.
	cfgBytes, err := os.ReadFile(filepath.Join(isoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read isolated config.toml: %v", err)
	}
	if !strings.Contains(string(cfgBytes), `cli_auth_credentials_store = "file"`) || !strings.Contains(string(cfgBytes), `model = "gpt-5.4"`) {
		t.Fatalf("unexpected isolated config.toml: %s", string(cfgBytes))
	}
	if got, err := os.ReadFile(filepath.Join(isoHome, "AGENTS.md")); err != nil || string(got) != "# host codex rules\n" {
		t.Fatalf("expected AGENTS.md in isolated CODEX_HOME, got %q (err=%v)", string(got), err)
	}
	if got, err := os.ReadFile(filepath.Join(isoHome, "skills", "demo", "SKILL.md")); err != nil || string(got) != "skill-ok" {
		t.Fatalf("expected skills in isolated CODEX_HOME, got %q (err=%v)", string(got), err)
	}

	// Simulate OAuth token rotation inside isolated CODEX_HOME and verify Cleanup syncs back to host & vault.
	rotatedAuth := `{"tokens":{"access_token":"tok-v2","refresh_token":"ref-v2","account_id":"acct-default"}}`
	if err := writeFileAtomic(filepath.Join(isoHome, "auth.json"), []byte(rotatedAuth), 0o600); err != nil {
		t.Fatal(err)
	}
	if prep.Cleanup == nil {
		t.Fatalf("expected non-nil Cleanup hook")
	}
	prep.Cleanup()

	hostAfter, err := os.ReadFile(filepath.Join(hostHome, "auth.json"))
	if err != nil || !strings.Contains(string(hostAfter), "tok-v2") {
		t.Fatalf("expected host auth.json updated after Cleanup, got %q (err=%v)", string(hostAfter), err)
	}

	// Auto-switch mode (stripAPIKeyEnv=true) must keep StripEnv so env API keys cannot override the switched account.
	t.Setenv("OPENAI_API_KEY", "")
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte("model_provider='x'\n[model_providers.x]\nname='demo'\nenv_key='OPENAI_API_KEY'"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, ".env"), []byte("OPENAI_API_KEY=fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	prepSwitched, err := m.PrepareDefaultCodexRuntime(ctx, active.ID, true)
	if _, ok := prepSwitched.ExtraEnv["OPENAI_API_KEY"]; ok {
		t.Fatal("host key injected into bound profile")
	}
	if err != nil {
		t.Fatalf("PrepareDefaultCodexRuntime(strip=true): %v", err)
	}
	if len(prepSwitched.StripEnv) == 0 {
		t.Fatalf("expected StripEnv to be preserved when stripAPIKeyEnv=true")
	}
}

func TestPrepareDefaultCodexRuntimeFallbackForAPIKeyAndMissingAuth(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-codex")
	if err := os.MkdirAll(hostHome, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte("model = \"gpt-5.4\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	apiKeyAuth := `{"auth_mode":"apikey","OPENAI_API_KEY":"sk-host-test-key"}`
	if err := os.WriteFile(filepath.Join(hostHome, "auth.json"), []byte(apiKeyAuth), 0o600); err != nil {
		t.Fatal(err)
	}

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.codexHomeFn = func() string { return hostHome }
	m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
		t.Fatalf("unexpected external command during test (must not touch OS Keychain): %s %v", name, args)
		return nil, nil, nil
	}

	// 1. API-key auth (or unknown/lapsed preferredAccountID) falls back to account-profiles/codex/default.
	prep, err := m.PrepareDefaultCodexRuntime(ctx, "nonexistent-account", false)
	if err != nil {
		t.Fatalf("PrepareDefaultCodexRuntime fallback: %v", err)
	}
	isoHome := prep.ExtraEnv["CODEX_HOME"]
	wantDir := m.accountProfileDir(AdapterCodex, "default")
	if !procutil.SamePath(isoHome, wantDir) {
		t.Fatalf("expected fallback CODEX_HOME %q, got %q", wantDir, isoHome)
	}
	if len(prep.StripEnv) != 0 {
		t.Fatalf("fallback must not strip host API key env vars, got %v", prep.StripEnv)
	}
	gotAuth, err := os.ReadFile(filepath.Join(isoHome, "auth.json"))
	if err != nil || !strings.Contains(string(gotAuth), "sk-host-test-key") {
		t.Fatalf("expected apikey auth.json copied to default isolated profile, got %q (err=%v)", string(gotAuth), err)
	}

	// 2. When host removes auth.json (pure env-var auth), stale auth.json in default profile must be cleared.
	if err := os.Remove(filepath.Join(hostHome, "auth.json")); err != nil {
		t.Fatal(err)
	}
	prep2, err := m.PrepareDefaultCodexRuntime(ctx, "", false)
	if err != nil {
		t.Fatalf("PrepareDefaultCodexRuntime without host auth: %v", err)
	}
	if _, err := os.Stat(filepath.Join(prep2.ProfileDir, "auth.json")); !os.IsNotExist(err) {
		t.Fatalf("expected stale auth.json removed when host has no auth.json, stat err=%v", err)
	}
}

func TestCodexKeychainRespectsAllowKeychainFlag(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "codex-home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("cli_auth_credentials_store = \"keyring\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	if m.allowKeychain {
		t.Fatalf("expected NewManager to disable host keychain access under go test by default")
	}

	var calls []string
	var lastWrittenVal string
	hexCodexKC := hex.EncodeToString([]byte("{\n  \"tokens\": {\"access_token\": \"kc-tok\", \"account_id\": \"kc-acct\"}\n}"))
	m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		if name == "security" && len(args) > 0 && args[0] == "find-generic-password" {
			return []byte(hexCodexKC + "\n"), nil, nil
		}
		if name == "security" && len(args) > 1 && args[0] == "add-generic-password" {
			lastWrittenVal = args[len(args)-1]
		}
		return nil, nil, nil
	}

	// With allowKeychain == false, neither read nor write may invoke `security`.
	if _, ok := m.readCodexLiveRaw(ctx, home); ok {
		t.Fatalf("expected no auth when auth.json is absent and allowKeychain is false")
	}
	if err := m.writeCodexLiveRaw(ctx, home, []byte(`{"tokens":{"access_token":"file-tok"}}`)); err != nil {
		t.Fatalf("writeCodexLiveRaw(allowKeychain=false): %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("expected zero security calls when allowKeychain=false, got %v", calls)
	}

	if runtime.GOOS != "darwin" {
		return
	}

	// With allowKeychain == true (production behavior), darwin keyring mode decodes hex reads and writes compact single-line JSON.
	m.allowKeychain = true
	if raw, ok := m.readCodexLiveRaw(ctx, home); !ok || !strings.Contains(string(raw), "kc-tok") {
		t.Fatalf("expected keychain read when allowKeychain=true, got ok=%v raw=%q", ok, string(raw))
	}
	if err := m.writeCodexLiveRaw(ctx, home, []byte("{\n  \"tokens\": {\"access_token\": \"kc-tok-v2\"}\n}")); err != nil {
		t.Fatalf("writeCodexLiveRaw(allowKeychain=true): %v", err)
	}
	wantAcct := codexKeychainAccount(home)
	joined := strings.Join(calls, "\n")
	if !strings.Contains(joined, "security find-generic-password -s Codex Auth -a "+wantAcct+" -w") {
		t.Fatalf("expected find-generic-password call for %s, got:\n%s", wantAcct, joined)
	}
	if !strings.Contains(joined, "security add-generic-password -U -s Codex Auth -a "+wantAcct+" -w") {
		t.Fatalf("expected add-generic-password call for %s, got:\n%s", wantAcct, joined)
	}
	if lastWrittenVal != `{"tokens":{"access_token":"kc-tok-v2"}}` {
		t.Fatalf("expected compact single-line JSON written to Codex Keychain, got %q", lastWrittenVal)
	}

	// In "auto" mode, fresher Keychain token must beat a stale leftover auth.json, while a newer auth.json wins.
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("cli_auth_credentials_store = \"auto\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	staleFile := `{"tokens":{"access_token":"file-old","account_id":"acct"},"last_refresh":"2026-12-20T00:00:00Z"}`
	freshKC := `{"tokens":{"access_token":"kc-fresh","account_id":"acct"},"last_refresh":"2026-12-28T00:00:00Z"}`
	newerFile := `{"tokens":{"access_token":"file-newest","account_id":"acct"},"last_refresh":"2026-12-29T00:00:00Z"}`
	m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
		if name == "security" && len(args) > 0 && args[0] == "find-generic-password" {
			return []byte(freshKC), nil, nil
		}
		return nil, nil, nil
	}
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(staleFile), 0o600); err != nil {
		t.Fatal(err)
	}
	if raw, ok := m.readCodexLiveRaw(ctx, home); !ok || !strings.Contains(string(raw), "kc-fresh") {
		t.Fatalf("auto mode must prefer fresher keychain over stale auth.json, got ok=%v raw=%q", ok, string(raw))
	}
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(newerFile), 0o600); err != nil {
		t.Fatal(err)
	}
	if raw, ok := m.readCodexLiveRaw(ctx, home); !ok || !strings.Contains(string(raw), "file-newest") {
		t.Fatalf("auto mode must prefer strictly newer auth.json over older keychain, got ok=%v raw=%q", ok, string(raw))
	}
}

func TestDarwinSecurityPayloadCodec(t *testing.T) {
	t.Parallel()
	isPrintableASCII := func(b []byte) bool {
		for _, c := range b {
			if c < 0x20 || c >= 0x7f {
				return false
			}
		}
		return true
	}
	for _, tc := range []struct {
		name, in, want string
		checkJSON      map[string]any
	}{
		{"multiline_ascii", "{\r\n  \"claudeAiOauth\": {\n    \"accessToken\": \"sk-tok\",\n    \"expiresAt\": 1999999999000\n  }\n}\n", `{"claudeAiOauth":{"accessToken":"sk-tok","expiresAt":1999999999000}}`, nil},
		{"utf8_emoji_del", "{\n  \"org\": \"猫咖\\\\🐱\x7f\",\n  \"tok\": \"abc\"\n}", "", map[string]any{"org": "猫咖\\🐱\x7f", "tok": "abc"}},
		{"go_keyring_passthrough", "  go-keyring-base64:eyJ0b2siOiIxIn0=\n", "go-keyring-base64:eyJ0b2siOiIxIn0=", nil},
		{"blank", "  \n\t ", "", nil},
	} {
		got := encodeDarwinSecurityPayload([]byte(tc.in))
		if tc.checkJSON != nil {
			var parsed map[string]any
			if !isPrintableASCII(got) || json.Unmarshal(got, &parsed) != nil {
				t.Fatalf("%s: expected printable ASCII JSON, got %q", tc.name, got)
			}
			for k, want := range tc.checkJSON {
				if parsed[k] != want {
					t.Fatalf("%s: key %q got %q, want %q", tc.name, k, parsed[k], want)
				}
			}
		} else if string(got) != tc.want {
			t.Fatalf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}

	multiline := "{\n  \"claudeAiOauth\": {\"accessToken\": \"sk-hex\"}\n}"
	utf8JSON := `{"org":"猫咖"}`
	for _, tc := range []struct {
		name, stdout, want string
		fromHex            bool
	}{
		{"plain_json", `{"a":1}` + "\n", `{"a":1}`, false},
		{"hex_multiline", hex.EncodeToString([]byte(multiline)) + "\n", multiline, true},
		{"hex_utf8", hex.EncodeToString([]byte(utf8JSON)) + "\n", utf8JSON, true},
		{"hex_go_keyring", hex.EncodeToString([]byte("go-keyring-base64:YWJj\n")), "go-keyring-base64:YWJj", true},
		{"literal_hex_token", "deadbeef0123456789abcdef\n", "deadbeef0123456789abcdef", false},
		{"literal_ascii_hex", "7b7d\n", "7b7d", false},
	} {
		if got, fromHex := decodeDarwinSecurityPassword([]byte(tc.stdout)); string(got) != tc.want || fromHex != tc.fromHex {
			t.Fatalf("%s: got (%q, %v), want (%q, %v)", tc.name, got, fromHex, tc.want, tc.fromHex)
		}
	}
}

func TestClaudeDarwinKeychainExactAccountAndSelfHeal(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS Keychain test")
	}
	ctx := context.Background()
	multiline := "{\n  \"claudeAiOauth\": {\n    \"accessToken\": \"sk-ant-oat01-cl\",\n    \"expiresAt\": 1999999999000,\n    \"org\": \"猫咖\"\n  }\n}"
	compact := `{"claudeAiOauth":{"accessToken":"sk-ant-oat01-cl","expiresAt":1999999999000,"org":"\u732b\u5496"}}`
	hexMultiline := hex.EncodeToString([]byte(multiline)) + "\n"

	for _, tc := range []struct {
		name       string
		userEnv    string
		customDir  bool
		ownerAcct  string
		storedOut  string
		wantOK     bool
		wantWrites int
	}{
		{"host_user_hex_self_heals", "alice", false, "alice", hexMultiline, true, 1},
		{"host_user_plain_no_rewrite", "alice", false, "alice", compact + "\n", true, 0},
		{"other_user_only_misses", "alice", false, "former-user", hexMultiline, false, 0},
		{"custom_dir_hex_no_self_heal", "alice", true, "alice", hexMultiline, true, 0},
		{"unset_user_hex_no_self_heal", "", false, "unknown", hexMultiline, true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("USER", tc.userEnv)
			dir := filepath.Join(t.TempDir(), "claude")
			m := NewManager(filepath.Join(t.TempDir(), "accounts.json"))
			m.allowKeychain = true
			writes, lastWriteVal := 0, ""
			m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
				if name != "security" || len(args) < 4 {
					return nil, nil, errors.New("unexpected command")
				}
				var acct, val string
				for i := 1; i+1 < len(args); i++ {
					if args[i] == "-a" {
						acct, i = args[i+1], i+1
					} else if args[i] == "-w" {
						val, i = args[i+1], i+1
					}
				}
				if args[0] == "find-generic-password" && acct == tc.ownerAcct {
					return []byte(tc.storedOut), nil, nil
				}
				if args[0] == "add-generic-password" && acct == tc.ownerAcct {
					writes++
					lastWriteVal = val
					return nil, nil, nil
				}
				return nil, nil, errors.New("not found")
			}

			got, ok := m.readClaudeKeychainRaw(ctx, dir, tc.customDir)
			if ok != tc.wantOK || writes != tc.wantWrites {
				t.Fatalf("got ok=%v writes=%d, want ok=%v writes=%d (raw=%q)", ok, writes, tc.wantOK, tc.wantWrites, got)
			}
			if tc.wantOK && !strings.Contains(string(got), "sk-ant-oat01-cl") {
				t.Fatalf("unexpected decoded payload: %q", got)
			}
			if tc.wantWrites > 0 && lastWriteVal != compact {
				t.Fatalf("self-heal wrote %q, want %q", lastWriteVal, compact)
			}
			if tc.name == "host_user_plain_no_rewrite" {
				if err := m.writeClaudeKeychainRaw(ctx, dir, false, []byte(multiline)); err != nil || lastWriteVal != compact {
					t.Fatalf("writeClaudeKeychainRaw err=%v val=%q want=%q", err, lastWriteVal, compact)
				}
			}
		})
	}
}

func TestDefaultCodexProviderEnv(t *testing.T) {
	home := t.TempDir()
	t.Setenv("RD_KEY", "")
	m := NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	m.codexHomeFn = func() string { return home }
	for name, value := range map[string]string{"config.toml": "model_instructions_file='.env'\nmodel_provider='demo'\n[model_providers.demo]\nname='demo'\nbase_url='http://localhost:1234/v1'\nenv_key='RD_KEY'\nexperimental_bearer_token='fixture'", ".env": "RD_KEY=\nRD_KEY=fixture\nOTHER=unused"} {
		if err := os.WriteFile(filepath.Join(home, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	prep, err := m.PrepareDefaultCodexRuntime(t.Context(), "", false)
	if err != nil {
		t.Fatal(err)
	}
	defer prep.Cleanup()
	if len(prep.ExtraEnv) != 2 || prep.ExtraEnv["RD_KEY"] != "fixture" {
		t.Fatal("expected only selected provider variable and CODEX_HOME")
	}
	if _, err := os.Lstat(filepath.Join(prep.ExtraEnv["CODEX_HOME"], ".env")); !os.IsNotExist(err) {
		t.Fatal("unexpected profile .env", err)
	}
}

func TestCodexNestedDotEnvExcluded(t *testing.T) {
	t.Parallel()
	home, dir := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(home, "sub"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".env", ".ENV", "ok.txt"} {
		if err := os.WriteFile(filepath.Join(home, "sub", name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cfg := "a='sub/.env'\nb='sub\\.ENV'\nc='sub/ok.txt'"
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareCodexProfileDir(home, dir, nil, false); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".env", ".ENV"} {
		if _, err := os.Lstat(filepath.Join(dir, "sub", name)); !os.IsNotExist(err) {
			t.Fatal("copied dotenv", err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "sub", "ok.txt")); err != nil {
		t.Fatal(err)
	}
}

func TestCredentialFreshnessAndWriteBackGuards(t *testing.T) {
	t.Parallel()
	t.Run("codex auto compares same timestamp scale", func(t *testing.T) {
		file := []byte(`{"tokens":{"access_token":"h.eyJleHAiOjE4OTM0NTYwMDB9.s","account_id":"A"}}`)
		kc := []byte(`{"tokens":{"access_token":"h.eyJleHAiOjE5MjQ5OTIwMDB9.s","account_id":"A"},"last_refresh":"2026-12-29T00:00:00Z"}`)
		if got := selectPreferredCodexAuth(file, kc); !jsonRawEqual(got, kc) {
			t.Fatalf("selectPreferredCodexAuth expected later-exp keychain credential, got %s", string(got))
		}
		if runtime.GOOS != "darwin" {
			return
		}
		m, home, _, _ := newIsolatedTestManager(t)
		m.allowKeychain = true
		writeTestFile(t, filepath.Join(home, "config.toml"), []byte("cli_auth_credentials_store = \"auto\"\n"))
		writeTestFile(t, filepath.Join(home, "auth.json"), file)
		m.runCmdFn = func(context.Context, string, []string, string, ...string) ([]byte, []byte, error) {
			return kc, nil, nil
		}
		got, _ := m.readCodexLiveRaw(context.Background(), home)
		if !jsonRawEqual(got, kc) {
			t.Fatalf("readCodexLiveRaw expected later-exp keychain credential, got %s", string(got))
		}
	})

	t.Run("codex default cleanup keeps manual host switch", func(t *testing.T) {
		m, home, _, _ := newIsolatedTestManager(t)
		ctx := context.Background()
		live := filepath.Join(home, "auth.json")
		writeTestFile(t, live, makeCodexAuthJSON("a@example.org", "pro", "A", "v1", "r1"))
		prep, err := m.PrepareDefaultCodexRuntime(ctx, "", false)
		if err != nil {
			t.Fatal(err)
		}
		writeTestFile(t, filepath.Join(prep.ProfileDir, "auth.json"), makeCodexAuthJSON("a@example.org", "pro", "A", "v2", "r2"))
		other := makeCodexAuthJSON("b@example.org", "pro", "B", "v3", "r3")
		writeTestFile(t, live, other)
		prep.Cleanup()
		if got, err := os.ReadFile(live); err != nil || !jsonRawEqual(got, other) {
			t.Fatalf("default cleanup reverted manual host switch: err=%v raw=%s", err, string(got))
		}
	})

	t.Run("claude syncBack preserves file-only same-expiry rotation and rejects rewind", func(t *testing.T) {
		m, _, _, _ := newIsolatedTestManager(t)
		ctx := context.Background()
		m.allowKeychain = true
		orig := []byte(`{"claudeAiOauth":{"accessToken":"before","refreshToken":"r1","expiresAt":1893456000000}}`)
		fresh := []byte(`{"claudeAiOauth":{"accessToken":"after","refreshToken":"r2","expiresAt":1893456000000}}`)
		m.runCmdFn = func(context.Context, string, []string, string, ...string) ([]byte, []byte, error) {
			return orig, nil, nil
		}
		dir := t.TempDir()
		_, _, syncBack, err := (claudeDriver{}).PrepareRuntime(ctx, m, Account{Auth: orig}, dir)
		if err != nil {
			t.Fatal(err)
		}
		writeTestFile(t, filepath.Join(dir, ".credentials.json"), fresh)
		auth, _, updated := syncBack(ctx)
		if !updated || !jsonRawEqual(auth, fresh) {
			t.Fatalf("expected file-only rotation to sync back: updated=%v auth=%s", updated, string(auth))
		}
		m.allowKeychain = false
		for _, bad := range []string{`{"claudeAiOauth":{"accessToken":"old","expiresAt":1700000000000}}`, `{}`} {
			writeTestFile(t, filepath.Join(dir, ".credentials.json"), []byte(bad))
			if _, _, ok := syncBack(ctx); ok {
				t.Fatalf("expected rewind/invalid candidate %s to be rejected", bad)
			}
		}
	})

	t.Run("shared profile concurrent rotation and relogin isolation", func(t *testing.T) {
		for _, mode := range []string{"double-rotation", "relogin-during-turn", "default-apikey-host-change"} {
			t.Run(mode, func(t *testing.T) {
				m, home, _, _ := newIsolatedTestManager(t)
				ctx, live := context.Background(), filepath.Join(home, "auth.json")
				if mode == "default-apikey-host-change" {
					k1, k2 := []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-key-1"}`), []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-key-2"}`)
					writeTestFile(t, live, k1)
					a, err := m.PrepareDefaultCodexRuntime(ctx, "", false)
					if err != nil {
						t.Fatal(err)
					}
					writeTestFile(t, live, k2)
					b, err := m.PrepareDefaultCodexRuntime(ctx, "", false)
					if err != nil {
						t.Fatal(err)
					}
					bDisk, _ := os.ReadFile(filepath.Join(b.ProfileDir, "auth.json"))
					b.Cleanup()
					a.Cleanup()
					if hostRaw, _ := os.ReadFile(live); !jsonRawEqual(bDisk, k2) || !jsonRawEqual(hostRaw, k2) {
						t.Fatalf("apikey host change regressed: bDisk=%s host=%s", string(bDisk), string(hostRaw))
					}
					return
				}
				v1 := makeCodexAuthJSON("a@example.org", "pro", "A", "v1", "r1")
				v2 := makeCodexAuthJSON("a@example.org", "pro", "A", "v2", "r2")
				v3 := makeCodexAuthJSON("a@example.org", "pro", "A", "v3", "r3")
				writeTestFile(t, live, v1)
				id := m.ListFresh(ctx).Accounts[0].ID
				start := func() PreparedRuntime {
					p, err := m.PrepareAccountRuntime(ctx, AdapterCodex, id)
					if err != nil {
						t.Fatal(err)
					}
					return p
				}
				a := start()
				profAuth, want := filepath.Join(a.ProfileDir, "auth.json"), v2
				if mode == "double-rotation" {
					writeTestFile(t, profAuth, v2)
					b := start()
					a.Cleanup()
					writeTestFile(t, profAuth, v3)
					b.Cleanup()
					want = v3
				} else {
					iso := t.TempDir()
					writeTestFile(t, filepath.Join(iso, "auth.json"), v2)
					if _, err := m.ImportFromIsolatedDir(ctx, AdapterCodex, iso, ""); err != nil {
						t.Fatal(err)
					}
					b := start()
					if bDisk, _ := os.ReadFile(profAuth); !jsonRawEqual(bDisk, v2) {
						t.Fatalf("second turn after relogin read stale credential: %s", string(bDisk))
					}
					b.Cleanup()
					a.Cleanup()
				}
				hostRaw, _ := os.ReadFile(live)
				vaultRaw := m.readVault().Accounts[0].Auth
				next := start()
				nextDisk, _ := os.ReadFile(profAuth)
				next.Cleanup()
				if !jsonRawEqual(want, hostRaw) || !jsonRawEqual(want, vaultRaw) || !jsonRawEqual(want, nextDisk) {
					t.Fatalf("mismatch: want=%s host=%s vault=%s next=%s", string(want), string(hostRaw), string(vaultRaw), string(nextDisk))
				}
			})
		}
	})
}

// serial: mutates global plugin driver registry via RegisterPluginDrivers.
func TestPrepareDefaultIsolatedRuntimeForPlugin(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-demo")
	if err := os.MkdirAll(filepath.Join(hostHome, "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "skills", "s.md"), []byte("host-skill"), 0o600); err != nil {
		t.Fatal(err)
	}
	hostCfgPath := filepath.Join(hostHome, "config.json")
	if err := os.WriteFile(hostCfgPath, []byte(`{"auth":{"token":"tok-1"},"models":["m1"],"db":"/host/db"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	writeLiveAuth := ""
	parseAuthOnly := func(_ context.Context, raw []byte, alias string) (Account, bool, error) {
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			return Account{}, true, err
		}
		authObj, _ := doc["auth"].(map[string]any)
		tok, _ := authObj["token"].(string)
		if tok == "" {
			return Account{}, true, errors.New("missing token")
		}
		b, _ := json.Marshal(map[string]any{"auth": authObj})
		return Account{ID: "demo-u1", User: "u1", Alias: "u1", Auth: b}, true, nil
	}

	isoDrv := NewPluginDriver(PluginDriverConfig{
		ID:                 "demoiso",
		ResolveConfigDir:   func() string { return hostHome },
		ConfigDirEnv:       "DEMOISO_HOME",
		CredentialFile:     "config.json",
		StripEnv:           []string{"DEMOISO_TOKEN"},
		SymlinkHostItems:   []string{"skills"},
		IsolateDefaultHome: true,
		ParseAccountHook:   parseAuthOnly,
		PrepareRuntimeHook: func(_ context.Context, configDir string, acc Account, profileDir string, _ bool) (map[string]string, []string, string, bool, error) {
			cfg := map[string]any{}
			if b, err := os.ReadFile(filepath.Join(configDir, "config.json")); err == nil {
				_ = json.Unmarshal(b, &cfg)
			}
			delete(cfg, "db") // strip host db path
			if len(acc.Auth) > 0 {
				var a map[string]any
				if json.Unmarshal(acc.Auth, &a) == nil && a["auth"] != nil {
					cfg["auth"] = a["auth"]
				}
			}
			out, _ := json.Marshal(cfg)
			dst := filepath.Join(profileDir, "config.json")
			if err := os.WriteFile(dst, out, 0o600); err != nil {
				return nil, nil, "", true, err
			}
			return map[string]string{"DEMOISO_HOME": profileDir}, []string{"DEMOISO_TOKEN"}, dst, true, nil
		},
		WriteLiveHook: func(_ context.Context, configDir string, acc Account) (bool, error) {
			var hostDoc, authDoc map[string]any
			if b, err := os.ReadFile(filepath.Join(configDir, "config.json")); err == nil {
				_ = json.Unmarshal(b, &hostDoc)
			}
			_ = json.Unmarshal(acc.Auth, &authDoc)
			hostDoc["auth"] = authDoc["auth"]
			out, _ := json.Marshal(hostDoc)
			writeLiveAuth = string(out)
			return true, os.WriteFile(filepath.Join(configDir, "config.json"), out, 0o600)
		},
	})
	plainDrv := NewPluginDriver(PluginDriverConfig{
		ID:               "demoplain",
		ResolveConfigDir: func() string { return hostHome },
		ConfigDirEnv:     "DEMOPLAIN_HOME",
		CredentialFile:   "config.json",
	})
	clowderruntime.RegisterPluginSpecs([]clowderruntime.AdapterSpec{
		{ID: "demoiso", Label: "DemoIso", Source: "plugin"},
		{ID: "demoplain", Label: "DemoPlain", Source: "plugin"},
	})
	defer clowderruntime.RegisterPluginSpecs(nil)
	RegisterPluginDrivers([]AccountDriver{isoDrv, plainDrv})
	defer RegisterPluginDrivers(nil)

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))

	// 1. Plugin without IsolateDefaultHome returns isolated=false.
	if _, isolated, err := m.PrepareDefaultIsolatedRuntime(ctx, "demoplain", "", false); err != nil || isolated {
		t.Fatalf("expected non-isolated plugin to skip default isolation, got isolated=%v err=%v", isolated, err)
	}

	// 2. Active host account uses account-profiles/demoiso/<id>, strips host db path, shares skills,
	//    and syncs back rotated auth via ParseAccountHook without clobbering host models/db.
	active, ok := m.ActiveAccount(ctx, "demoiso")
	if !ok {
		t.Fatalf("expected active demoiso account")
	}
	prep, isolated, err := m.PrepareDefaultIsolatedRuntime(ctx, "demoiso", active.ID, false)
	if err != nil || !isolated {
		t.Fatalf("PrepareDefaultIsolatedRuntime(active): isolated=%v err=%v", isolated, err)
	}
	isoHome := prep.ExtraEnv["DEMOISO_HOME"]
	if !procutil.SamePath(isoHome, m.accountProfileDir("demoiso", active.ID)) {
		t.Fatalf("expected profile dir %q, got %q", m.accountProfileDir("demoiso", active.ID), isoHome)
	}
	if len(prep.StripEnv) != 0 {
		t.Fatalf("expected empty StripEnv when stripAPIKeyEnv=false, got %v", prep.StripEnv)
	}
	if got, err := os.ReadFile(filepath.Join(isoHome, "skills", "s.md")); err != nil || string(got) != "host-skill" {
		t.Fatalf("expected shared skills in isolated dir, got %q (err=%v)", string(got), err)
	}
	isoCfgBytes, err := os.ReadFile(filepath.Join(isoHome, "config.json"))
	if err != nil || strings.Contains(string(isoCfgBytes), "/host/db") || !strings.Contains(string(isoCfgBytes), `"m1"`) {
		t.Fatalf("unexpected isolated config.json: %s (err=%v)", string(isoCfgBytes), err)
	}

	// Simulate config-only change (no token change) + token refresh in isolated config.json.
	if err := os.WriteFile(filepath.Join(isoHome, "config.json"), []byte(`{"auth":{"token":"tok-2"},"models":["stale"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	prep.Cleanup()
	if !strings.Contains(writeLiveAuth, `"tok-2"`) || !strings.Contains(writeLiveAuth, `"/host/db"`) || !strings.Contains(writeLiveAuth, `"m1"`) {
		t.Fatalf("expected WriteLiveHook to merge rotated auth while preserving host db/models, got %s", writeLiveAuth)
	}

	// 3. Fallback without preferred account isolates under account-profiles/demoiso/default.
	prepDef, isolated, err := m.PrepareDefaultIsolatedRuntime(ctx, "demoiso", "", false)
	if err != nil || !isolated {
		t.Fatalf("PrepareDefaultIsolatedRuntime(fallback): isolated=%v err=%v", isolated, err)
	}
	defer prepDef.Cleanup()
	if !procutil.SamePath(prepDef.ExtraEnv["DEMOISO_HOME"], m.accountProfileDir("demoiso", "default")) {
		t.Fatalf("expected fallback default profile dir, got %q", prepDef.ExtraEnv["DEMOISO_HOME"])
	}
}
