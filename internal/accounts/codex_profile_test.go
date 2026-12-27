package accounts

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPrepareCodexProfileSyncsRelativeRefsAndHooks(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-codex")
	outsideFile := filepath.Join(tmp, "outside-secret.json")

	mustWrite := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite(outsideFile, `{"secret":true}`)
	mustWrite(filepath.Join(hostHome, "magpie-models.json"), `{"models":[{"slug":"gpt-5.4"}]}`)
	mustWrite(filepath.Join(hostHome, "catalogs", "win-models.json"), `{"models":[{"slug":"win-1"}]}`)
	mustWrite(filepath.Join(hostHome, "prompts", "custom.md"), "custom system prompt")
	mustWrite(filepath.Join(hostHome, "certs", "root.pem"), "-----BEGIN CERTIFICATE-----")
	mustWrite(filepath.Join(hostHome, "extra", "schema.json"), `{"type":"object"}`)
	mustWrite(filepath.Join(hostHome, "hooks.json"), `{"hooks":[]}`)
	mustWrite(filepath.Join(hostHome, "auth.json"), `{"tokens":{"access_token":"tok-1","refresh_token":"ref-1","account_id":"acct-1"}}`)

	hostConfig := "\xef\xbb\xbf# Gateway-generated Codex config\r\n" +
		"cli_auth_credentials_store = 'keyring' # preserve comment\r\n" +
		"model = \"gpt-5.4\"\r\n" +
		"model_catalog_json = \"magpie-models.json\"\r\n" +
		"missing_catalog_json = \"does-not-exist.json\"\r\n" +
		"traversal_json = \"../outside-secret.json\"\r\n" +
		"abs_unix_file = \"/etc/ssl/certs/ca-certificates.crt\"\r\n" +
		"abs_win_file = 'C:\\Users\\alice\\.codex\\external.json'\r\n" +
		"\r\n" +
		"[profiles.gateway]\r\n" +
		"model_catalog_json = 'catalogs\\win-models.json'\r\n" +
		"model_instructions_file = \"./prompts/custom.md\"\r\n" +
		"\r\n" +
		"[mcp_servers.demo]\r\n" +
		"args = [\r\n" +
		"  \"--schema\",\r\n" +
		"  \"extra/schema.json\",\r\n" +
		"]\r\n" +
		"env = { SSL_CERT_FILE = \"certs\\\\root.pem\" }\r\n"
	mustWrite(filepath.Join(hostHome, "config.toml"), hostConfig)

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.codexHomeFn = func() string { return hostHome }
	m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
		t.Fatalf("unexpected external command: %s %v", name, args)
		return nil, nil, nil
	}

	active, ok := m.ActiveAccount(ctx, AdapterCodex)
	if !ok {
		t.Fatalf("expected active host codex account")
	}

	prep, err := m.PrepareDefaultCodexRuntime(ctx, active.ID, false)
	if err != nil {
		t.Fatalf("PrepareDefaultCodexRuntime: %v", err)
	}
	isoHome := prep.ExtraEnv["CODEX_HOME"]

	// 1. config.toml preserves comments, relative/absolute paths, and switches cred store to file without BOM corruption.
	cfgRaw, err := os.ReadFile(filepath.Join(isoHome, "config.toml"))
	if err != nil {
		t.Fatalf("read isolated config.toml: %v", err)
	}
	cfgText := string(cfgRaw)
	if strings.HasPrefix(cfgText, "\xef\xbb\xbf") {
		t.Fatalf("expected UTF-8 BOM stripped from isolated config.toml")
	}
	for _, wantSub := range []string{
		"# Gateway-generated Codex config",
		`cli_auth_credentials_store = "file" # preserve comment`,
		`model_catalog_json = "magpie-models.json"`,
		`model_catalog_json = 'catalogs\win-models.json'`,
		`abs_unix_file = "/etc/ssl/certs/ca-certificates.crt"`,
		`abs_win_file = 'C:\Users\alice\.codex\external.json'`,
	} {
		if !strings.Contains(cfgText, wantSub) {
			t.Errorf("isolated config.toml missing %q:\n%s", wantSub, cfgText)
		}
	}

	// 2. All existing relative file references and hooks.json are materialized under isoHome.
	checkFile := func(rel, want string) {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(isoHome, filepath.FromSlash(rel)))
		if err != nil || string(b) != want {
			t.Errorf("isolated %s = %q (err=%v), want %q", rel, string(b), err, want)
		}
	}
	checkFile("magpie-models.json", `{"models":[{"slug":"gpt-5.4"}]}`)
	checkFile("catalogs/win-models.json", `{"models":[{"slug":"win-1"}]}`)
	checkFile("prompts/custom.md", "custom system prompt")
	checkFile("certs/root.pem", "-----BEGIN CERTIFICATE-----")
	checkFile("extra/schema.json", `{"type":"object"}`)
	checkFile("hooks.json", `{"hooks":[]}`)

	// 3. Traversal target must never be copied into or next to isoHome, and missing ref must not create files.
	if _, err := os.Stat(filepath.Join(isoHome, "outside-secret.json")); !os.IsNotExist(err) {
		t.Errorf("traversal target leaked into isoHome: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(isoHome), "outside-secret.json")); !os.IsNotExist(err) {
		t.Errorf("traversal target written outside isoHome: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(isoHome, "does-not-exist.json")); !os.IsNotExist(err) {
		t.Errorf("missing ref should not exist in isoHome: err=%v", err)
	}
}

func TestPrepareCodexProfileCopyFallbackRefreshesAndCleansDeletedHostFiles(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-codex")
	profileDir := filepath.Join(tmp, "profile-codex")
	if err := os.MkdirAll(filepath.Join(hostHome, "catalogs"), 0o755); err != nil {
		t.Fatal(err)
	}

	cfg := "model_catalog_json = \"magpie-models.json\"\n" +
		"large_catalog_json = \"large-catalog.json\"\n" +
		"[profiles.alt]\nmodel_catalog_json = 'catalogs\\nested.json'\n"
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	hostCatalog := filepath.Join(hostHome, "magpie-models.json")
	hostLarge := filepath.Join(hostHome, "large-catalog.json")
	hostNested := filepath.Join(hostHome, "catalogs", "nested.json")
	hostHooks := filepath.Join(hostHome, "hooks.json")

	largeV1 := bytes.Repeat([]byte{'a'}, 4<<20+1)
	largeV1[len(largeV1)-1] = '1'
	if err := os.WriteFile(hostCatalog, []byte(`{"v":"0001"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostLarge, largeV1, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostNested, []byte(`{"n":"a"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostHooks, []byte(`{"hooks":["v1"]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	failSymlink := func(_, _ string) error {
		return errors.New("A required privilege is not held by the client")
	}

	// Turn 1: initial copy fallback (Windows without Developer Mode).
	if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, nil, false, failSymlink); err != nil {
		t.Fatalf("prepare turn 1: %v", err)
	}
	dstCatalog := filepath.Join(profileDir, "magpie-models.json")
	if info, err := os.Lstat(dstCatalog); err != nil || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("expected regular copied file for dstCatalog, info=%v err=%v", info, err)
	}
	if got, _ := os.ReadFile(dstCatalog); string(got) != `{"v":"0001"}` {
		t.Fatalf("turn 1 catalog = %q", string(got))
	}

	// Turn 2: same-size/same-mtime rewrite on both small file AND >4MiB file, plus older-mtime hooks.json.
	origInfo, _ := os.Stat(hostCatalog)
	if err := os.WriteFile(hostCatalog, []byte(`{"v":"0002"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(hostCatalog, origInfo.ModTime(), origInfo.ModTime())

	largeInfo, _ := os.Stat(hostLarge)
	largeV2 := bytes.Repeat([]byte{'a'}, 4<<20+1)
	largeV2[len(largeV2)-1] = '2'
	if err := os.WriteFile(hostLarge, largeV2, 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(hostLarge, largeInfo.ModTime(), largeInfo.ModTime())

	if err := os.WriteFile(hostNested, []byte(`{"n":"updated-longer-payload"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostHooks, []byte(`{"hooks":["v2"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	older := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(hostHooks, older, older)

	if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, nil, false, failSymlink); err != nil {
		t.Fatalf("prepare turn 2: %v", err)
	}
	if got, _ := os.ReadFile(dstCatalog); string(got) != `{"v":"0002"}` {
		t.Fatalf("turn 2 same-size/same-mtime catalog not refreshed: got %q", string(got))
	}
	if gotLarge, err := os.ReadFile(filepath.Join(profileDir, "large-catalog.json")); err != nil || gotLarge[len(gotLarge)-1] != '2' {
		t.Fatalf("turn 2 >4MiB same-size/same-mtime catalog not refreshed (err=%v)", err)
	}
	if got, _ := os.ReadFile(filepath.Join(profileDir, "catalogs", "nested.json")); string(got) != `{"n":"updated-longer-payload"}` {
		t.Fatalf("turn 2 nested catalog not refreshed: got %q", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(profileDir, "hooks.json")); string(got) != `{"hooks":["v2"]}` {
		t.Fatalf("turn 2 older-mtime hooks.json not refreshed: got %q", string(got))
	}

	// Turn 3: removing host hooks.json must also remove the stale copy in profileDir.
	if err := os.Remove(hostHooks); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, nil, false, failSymlink); err != nil {
		t.Fatalf("prepare turn 3: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(profileDir, "hooks.json")); !os.IsNotExist(err) {
		t.Fatalf("expected stale hooks.json removed when host deletes it, stat err=%v", err)
	}
}

func TestPrepareCodexProfilePreservesIsolationAndBlocksSymlinkEscapes(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-codex")
	profileDir := filepath.Join(tmp, "profile-codex")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(filepath.Join(hostHome, "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(hostHome, "skills", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}

	hostAuth := filepath.Join(hostHome, "auth.json")
	outsideSecret := filepath.Join(outsideDir, "secret.json")
	outsideTarget := filepath.Join(outsideDir, "victim.txt")
	if err := os.WriteFile(hostAuth, []byte(`{"tokens":{"access_token":"HOST-SECRET"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outsideSecret, []byte(`{"external":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outsideTarget, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "skills", "nested", "victim.txt"), []byte("overwritten"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "sessions", "host-session.jsonl"), []byte("host-only"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "history.jsonl"), []byte("host-history"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "state_5.sqlite"), []byte("sqlite"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Symlink aliases inside hostHome pointing to host auth.json and outside secret.
	_ = os.Symlink(hostAuth, filepath.Join(hostHome, "alias-auth.json"))
	_ = os.Symlink(outsideSecret, filepath.Join(hostHome, "alias-external.json"))

	// Existing symlink inside profileDir/skills pointing outside (must never be overwritten by copyDirFallback).
	if err := os.MkdirAll(filepath.Join(profileDir, "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink(outsideDir, filepath.Join(profileDir, "skills", "nested"))

	cfg := strings.Join([]string{
		`sneaky_auth = "auth.json"`,
		`sneaky_alias = "alias-auth.json"`,
		`sneaky_external = "alias-external.json"`,
		`sneaky_cfg = "config.toml"`,
		`sneaky_sessions = "sessions"`,
		`sneaky_history = "history.jsonl"`,
		`sneaky_db = "state_5.sqlite"`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	failSymlink := func(_, _ string) error { return errors.New("no symlink") }
	boundAuth := []byte(`{"tokens":{"access_token":"BOUND-ACCOUNT-TOKEN"}}`)
	if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, boundAuth, false, failSymlink); err != nil {
		t.Fatalf("prepareCodexProfileDirWithSymlink: %v", err)
	}

	gotAuth, err := os.ReadFile(filepath.Join(profileDir, "auth.json"))
	if err != nil || !strings.Contains(string(gotAuth), "BOUND-ACCOUNT-TOKEN") || strings.Contains(string(gotAuth), "HOST-SECRET") {
		t.Fatalf("bound account auth.json compromised: %q (err=%v)", string(gotAuth), err)
	}
	for _, blocked := range []string{"alias-auth.json", "alias-external.json", "sessions", "history.jsonl", "state_5.sqlite"} {
		if _, err := os.Lstat(filepath.Join(profileDir, blocked)); !os.IsNotExist(err) {
			t.Errorf("blocked/isolated entry %q leaked into profileDir: err=%v", blocked, err)
		}
	}
	if gotVictim, err := os.ReadFile(outsideTarget); err != nil || string(gotVictim) != "original" {
		t.Fatalf("copyDirFallback wrote outside profileDir via nested symlink: got %q (err=%v)", string(gotVictim), err)
	}
}

func TestPrepareCodexProfileRetargetsSymlinkWhenHostHomeSwitches(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	hostA := filepath.Join(tmp, "host-a")
	hostB := filepath.Join(tmp, "host-b")
	profileDir := filepath.Join(tmp, "profile")
	for _, tc := range []struct {
		dir, body string
	}{
		{hostA, `{"models":"v1"}`},
		{hostB, `{"models":"v2"}`},
	} {
		if err := os.MkdirAll(tc.dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(tc.dir, "config.toml"), []byte("model_catalog_json = \"catalog.json\"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(tc.dir, "catalog.json"), []byte(tc.body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if _, err := prepareCodexProfileDir(hostA, profileDir, nil, false); err != nil {
		t.Fatalf("prepare hostA: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(profileDir, "catalog.json")); string(got) != `{"models":"v1"}` {
		t.Fatalf("hostA catalog = %q", string(got))
	}

	if _, err := prepareCodexProfileDir(hostB, profileDir, nil, false); err != nil {
		t.Fatalf("prepare hostB: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(profileDir, "catalog.json")); string(got) != `{"models":"v2"}` {
		t.Fatalf("expected catalog symlink retargeted to hostB v2, got %q", string(got))
	}
}

func TestPrepareCodexProfileAncestorSymlinkNoSelfClobber(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "host-codex")
	profileDir := filepath.Join(tmp, "profile-codex")
	skillExtra := filepath.Join(hostHome, "skills", "demo", "extra.json")
	if err := os.MkdirAll(filepath.Dir(skillExtra), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(skillExtra, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte("extra_json = \"skills/demo/extra.json\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := prepareCodexProfileDir(hostHome, profileDir, nil, false); err != nil {
		t.Fatalf("prepareCodexProfileDir: %v", err)
	}
	got, err := os.ReadFile(skillExtra)
	if err != nil || string(got) != `{"ok":true}` {
		t.Fatalf("host skill file clobbered: %q (err=%v)", string(got), err)
	}
}

func TestPrepareCodexProfileRealCodexCLI(t *testing.T) {
	t.Parallel()
	codexBin := hostCodexBinForTest
	if codexBin == "" {
		var err error
		codexBin, err = exec.LookPath("codex")
		if err != nil {
			t.Log("codex CLI not installed in PATH; live CLI check not applicable")
			return
		}
	}
	cmdEnv := func(codexHome string) []string {
		base := os.Environ()
		env := make([]string, 0, len(base)+2)
		for _, kv := range base {
			if k, _, ok := strings.Cut(kv, "="); ok && (strings.EqualFold(k, "PATH") || strings.EqualFold(k, "CODEX_HOME")) {
				continue
			}
			env = append(env, kv)
		}
		if hostPATHForTest != "" {
			env = append(env, "PATH="+hostPATHForTest)
		}
		return append(env, "CODEX_HOME="+codexHome)
	}

	tmp := t.TempDir()
	// Dump a schema-valid catalog from the installed codex binary itself so the
	// test stays resilient across codex-cli schema evolutions.
	seedHome := filepath.Join(tmp, "seed-codex")
	if err := os.MkdirAll(seedHome, 0o755); err != nil {
		t.Fatal(err)
	}
	seedCmd := exec.Command(codexBin, "debug", "models")
	seedCmd.Env = cmdEnv(seedHome)
	catalogJSON, err := seedCmd.Output()
	if err != nil || len(catalogJSON) == 0 {
		t.Logf("codex debug models unavailable in this environment (%v); live CLI check not applicable", err)
		return
	}

	hostHome := filepath.Join(tmp, "host-codex")
	if err := os.MkdirAll(hostHome, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, "magpie-models.json"), catalogJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	// Include BOM + quoted key + multiline string to verify real codex CLI accepts the rewritten config cleanly.
	hostCfg := "\xef\xbb\xbf\"cli_auth_credentials_store\" = 'keyring'\n" +
		"model_catalog_json = \"magpie-models.json\"\n" +
		"developer_instructions = \"\"\"\ncli_auth_credentials_store = \"keyring\"\n\"\"\"\n"
	if err := os.WriteFile(filepath.Join(hostHome, "config.toml"), []byte(hostCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	// Sanity check: copying config.toml alone without syncing referenced files fails with os error 2.
	brokenDir := filepath.Join(tmp, "broken-profile")
	if err := os.MkdirAll(brokenDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(brokenDir, "config.toml"), []byte("model_catalog_json = \"magpie-models.json\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	brokenCmd := exec.Command(codexBin, "debug", "models")
	brokenCmd.Env = cmdEnv(brokenDir)
	if out, berr := brokenCmd.CombinedOutput(); berr == nil {
		t.Fatalf("expected codex debug models to fail without magpie-models.json, but succeeded:\n%s", string(out))
	}

	failSymlink := func(_, _ string) error {
		return errors.New("simulated windows no-symlink")
	}
	for _, tc := range []struct {
		name      string
		symlinkFn func(string, string) error
	}{
		{name: "symlink", symlinkFn: os.Symlink},
		{name: "copy-fallback", symlinkFn: failSymlink},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profileDir := filepath.Join(tmp, "profile-"+tc.name)
			if _, err := prepareCodexProfileDirWithSymlink(hostHome, profileDir, nil, false, tc.symlinkFn); err != nil {
				t.Fatalf("prepareCodexProfileDirWithSymlink: %v", err)
			}
			cmd := exec.Command(codexBin, "debug", "models")
			cmd.Env = cmdEnv(profileDir)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("codex debug models failed under isolated CODEX_HOME (%s): %v\noutput:\n%s", tc.name, err, string(out))
			}
			if !strings.Contains(string(out), `"models"`) {
				t.Fatalf("expected valid models JSON from codex debug models, got:\n%s", string(out))
			}
		})
	}
}
