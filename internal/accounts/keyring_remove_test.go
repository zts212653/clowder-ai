package accounts

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

func newTestKeyringManager(t *testing.T) (*Manager, string, map[string][]byte) {
	t.Helper()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.liveSyncTTL = 0
	m.codexHomeFn = func() string { return filepath.Join(tmp, "codex") }
	m.claudeDirFn = func() string { return filepath.Join(tmp, "claude") }
	m.claudeProfilePathFn = func() string { return filepath.Join(tmp, ".claude.json") }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, ".gemini", "antigravity-cli", "antigravity-oauth-token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "credentials.toml") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "opencode", "auth.json") }
	m.piAgentDirFn = func() string { return filepath.Join(tmp, "pi") }
	m.magpieLoginsPathFn = func() string { return filepath.Join(tmp, "magpie", "logins.json") }

	store := map[string][]byte{}
	m.allowKeychain = true
	m.keyringReadFn = func(_ context.Context, service, account string) ([]byte, bool) {
		v, ok := store[service+":"+account]
		if !ok {
			return nil, false
		}
		cp := make([]byte, len(v))
		copy(cp, v)
		return cp, true
	}
	m.keyringWriteFn = func(_ context.Context, service, account string, raw []byte) error {
		cp := make([]byte, len(raw))
		copy(cp, raw)
		store[service+":"+account] = cp
		return nil
	}
	return m, tmp, store
}

func TestAntigravityReadLivePrefersUnifiedKeyringOverStaleFile(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, store := newTestKeyringManager(t)

	// 1. Write stale plaintext file (old account).
	staleJSON := []byte(`{"auth_method":"consumer","id_token_email":"stale-old@gmail.com","token":{"access_token":"old-at","refresh_token":"old-rt","expiry":"2026-12-15T17:28:41Z"}}`)
	if err := writeFileAtomic(m.agyTokenPathFn(), staleJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	// 2. Write real unified token in OS keyring (matching real Windows Credential Manager structure).
	unifiedJSON := []byte(`{"token":{"access_token":"new-at","token_type":"Bearer","refresh_token":"new-rt","expiry":"2026-12-16T20:00:50+08:00"},"auth_method":"consumer","unified":true,"id_token_email":"real-active@gmail.com","writer_id":"w-123"}`)
	store["gemini:antigravity-unified"] = unifiedJSON

	snap := m.ListFresh(ctx)
	var agyAccs []AccountView
	for _, a := range snap.Accounts {
		if a.Adapter == AdapterAntigravity {
			agyAccs = append(agyAccs, a)
		}
	}
	if len(agyAccs) != 1 || agyAccs[0].Email != "real-active@gmail.com" || !agyAccs[0].Active {
		t.Fatalf("expected unified keyring account real-active@gmail.com as sole active, got %+v", agyAccs)
	}

	// 3. When unified entry is absent, legacy keyring entry still wins over stale plaintext file.
	delete(store, "gemini:antigravity-unified")
	store["gemini:antigravity"] = []byte(`{"auth_method":"consumer","id_token_email":"legacy-keyring@gmail.com","token":{"access_token":"leg-at","refresh_token":"leg-rt"}}`)
	found, _ := antigravityDriver{}.ReadLive(ctx, m)
	if len(found) != 1 || found[0].Email != "legacy-keyring@gmail.com" {
		t.Fatalf("expected legacy keyring account, got %+v", found)
	}

	// 4. When no keyring entries exist, falls back to plaintext file.
	delete(store, "gemini:antigravity")
	found, _ = antigravityDriver{}.ReadLive(ctx, m)
	if len(found) != 1 || found[0].Email != "stale-old@gmail.com" {
		t.Fatalf("expected plaintext fallback account, got %+v", found)
	}
}

func TestAntigravityWriteLiveTargetsUnifiedKeyringAndSyncsExistingFile(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, store := newTestKeyringManager(t)

	// Existing stale file + unified session marker on disk.
	if err := writeFileAtomic(m.agyTokenPathFn(), []byte(`{"id_token_email":"old@gmail.com","token":{"access_token":"old"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(filepath.Dir(filepath.Dir(m.agyTokenPathFn())), "antigravity-unified-session")
	if err := writeFileAtomic(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	target := Account{
		ID:      stableAccountID(AdapterAntigravity, "next@gmail.com"),
		Adapter: AdapterAntigravity,
		User:    "next@gmail.com",
		Email:   "next@gmail.com",
		Auth:    json.RawMessage(`{"token":{"access_token":"next-at","refresh_token":"next-rt"},"auth_method":"consumer","unified":true,"id_token_email":"next@gmail.com"}`),
	}
	if err := (antigravityDriver{}).WriteLive(ctx, m, target); err != nil {
		t.Fatalf("WriteLive failed: %v", err)
	}

	gotKR := decodeGoKeyringValue(string(store["gemini:antigravity-unified"]))
	if !strings.Contains(string(gotKR), "next@gmail.com") {
		t.Fatalf("expected gemini:antigravity-unified updated, got %q", string(gotKR))
	}
	gotFile, err := os.ReadFile(m.agyTokenPathFn())
	if err != nil || !strings.Contains(string(gotFile), "next@gmail.com") {
		t.Fatalf("expected existing plaintext file also synced, got %q (err=%v)", string(gotFile), err)
	}
	cliDir := filepath.Dir(m.agyTokenPathFn())
	if gotUni, err := os.ReadFile(filepath.Join(cliDir, agyUnifiedTokenFileName)); err != nil || !strings.Contains(string(gotUni), "next@gmail.com") {
		t.Fatalf("expected unified token file synced, got %q (err=%v)", string(gotUni), err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedSessionFlagFileName)); err != nil {
		t.Fatalf("expected unified session flag file created: %v", err)
	}
}

func TestAntigravityWriteLiveFileOnlySwitchesUnifiedAndLegacyCleanly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false
	cliDir := filepath.Join(tmp, ".gemini", "antigravity-cli")
	m.agyTokenPathFn = func() string { return filepath.Join(cliDir, agyLegacyTokenFileName) }

	unifiedAcc := Account{
		ID:      stableAccountID(AdapterAntigravity, "uni@gmail.com"),
		Adapter: AdapterAntigravity,
		User:    "uni@gmail.com",
		Email:   "uni@gmail.com",
		Auth:    json.RawMessage(`{"token":{"access_token":"uni-at","refresh_token":"uni-rt"},"auth_method":"consumer","unified":true,"id_token_email":"uni@gmail.com"}`),
	}
	if err := (antigravityDriver{}).WriteLive(ctx, m, unifiedAcc); err != nil {
		t.Fatalf("WriteLive(unified): %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(cliDir, agyUnifiedTokenFileName)); err != nil || !strings.Contains(string(got), "uni-at") {
		t.Fatalf("expected unified token file written, got %q (err=%v)", string(got), err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedSessionFlagFileName)); err != nil {
		t.Fatalf("expected unified session flag created: %v", err)
	}

	legacyAcc := Account{
		ID:      stableAccountID(AdapterAntigravity, "leg@gmail.com"),
		Adapter: AdapterAntigravity,
		User:    "leg@gmail.com",
		Email:   "leg@gmail.com",
		Auth:    json.RawMessage(`{"token":{"access_token":"leg-at","refresh_token":"leg-rt"},"auth_method":"consumer","id_token_email":"leg@gmail.com"}`),
	}
	if err := (antigravityDriver{}).WriteLive(ctx, m, legacyAcc); err != nil {
		t.Fatalf("WriteLive(legacy): %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(cliDir, agyLegacyTokenFileName)); err != nil || !strings.Contains(string(got), "leg-at") {
		t.Fatalf("expected legacy token file written, got %q (err=%v)", string(got), err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedSessionFlagFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected unified session flag removed on legacy switch, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedTokenFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected unified token file removed on legacy switch, err=%v", err)
	}

	if err := (antigravityDriver{}).WriteLive(ctx, m, unifiedAcc); err != nil {
		t.Fatalf("WriteLive(back to unified): %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(cliDir, agyUnifiedTokenFileName)); err != nil || !strings.Contains(string(got), "uni-at") {
		t.Fatalf("expected unified token file restored, got %q (err=%v)", string(got), err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedSessionFlagFileName)); err != nil {
		t.Fatalf("expected unified session flag recreated: %v", err)
	}
}

func TestRemoveSoleActiveAccountDismissesWithoutMutatingHostAndSupportsRediscover(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, store := newTestKeyringManager(t)

	unifiedJSON := []byte(`{"token":{"access_token":"at-1","refresh_token":"rt-1"},"auth_method":"consumer","unified":true,"id_token_email":"sole@gmail.com"}`)
	store["gemini:antigravity-unified"] = unifiedJSON

	snap1 := m.ListFresh(ctx)
	var soleID string
	for _, a := range snap1.Accounts {
		if a.Adapter == AdapterAntigravity && a.Email == "sole@gmail.com" && a.Active {
			soleID = a.ID
		}
	}
	if soleID == "" {
		t.Fatalf("expected sole@gmail.com active in initial snapshot, got %+v", snap1.Accounts)
	}

	// Removing the sole active account must succeed and leave host keyring intact.
	if err := m.Remove(ctx, soleID); err != nil {
		t.Fatalf("Remove sole active account failed: %v", err)
	}
	if string(store["gemini:antigravity-unified"]) != string(unifiedJSON) {
		t.Fatalf("host keyring credential must not be modified on sole-account Remove")
	}

	// Subsequent refreshes (even after background access_token rotation) must NOT ghost-reimport it.
	store["gemini:antigravity-unified"] = []byte(`{"token":{"access_token":"at-rotated","refresh_token":"rt-1"},"auth_method":"consumer","unified":true,"id_token_email":"sole@gmail.com"}`)
	snap2 := m.ListFresh(ctx)
	for _, a := range snap2.Accounts {
		if a.Adapter == AdapterAntigravity {
			t.Fatalf("dismissed account ghost-reappeared after refresh: %+v", a)
		}
	}
	if snap2.DismissedLive[AdapterAntigravity] != 1 {
		t.Fatalf("expected dismissedLive[antigravity]=1, got %+v", snap2.DismissedLive)
	}

	// Explicit RediscoverLive brings the host account right back.
	res, err := m.RediscoverLive(ctx, AdapterAntigravity)
	if err != nil {
		t.Fatalf("RediscoverLive failed: %v", err)
	}
	if res.Imported != 1 {
		t.Fatalf("expected 1 rediscovered account, got %+v", res)
	}
	snap3 := m.ListFresh(ctx)
	if snap3.DismissedLive[AdapterAntigravity] != 0 {
		t.Fatalf("expected dismissedLive cleared after rediscover, got %+v", snap3.DismissedLive)
	}
	foundBack := false
	for _, a := range snap3.Accounts {
		if a.ID == soleID && a.Active {
			foundBack = true
		}
	}
	if !foundBack {
		t.Fatalf("expected sole@gmail.com restored as active, got %+v", snap3.Accounts)
	}

	// Remove again, then switch host externally to a different account -> auto-discovers new account and cleans stale dismissal.
	if err := m.Remove(ctx, soleID); err != nil {
		t.Fatalf("second Remove failed: %v", err)
	}
	store["gemini:antigravity-unified"] = []byte(`{"token":{"access_token":"at-2","refresh_token":"rt-2"},"auth_method":"consumer","unified":true,"id_token_email":"second@gmail.com"}`)
	snap4 := m.ListFresh(ctx)
	foundSecond := false
	for _, a := range snap4.Accounts {
		if a.Adapter == AdapterAntigravity && a.Email == "second@gmail.com" && a.Active {
			foundSecond = true
		}
	}
	if !foundSecond {
		t.Fatalf("expected externally switched host account second@gmail.com auto-discovered, got %+v", snap4.Accounts)
	}
	if snap4.DismissedLive[AdapterAntigravity] != 0 {
		t.Fatalf("expected stale dismissal cleaned after host switched accounts, got %+v", snap4.DismissedLive)
	}
}

func TestRemoveActiveAccountWithBackupSwitchesHostFirst(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, store := newTestKeyringManager(t)

	store["gemini:antigravity-unified"] = []byte(`{"token":{"access_token":"a1","refresh_token":"r1"},"auth_method":"consumer","unified":true,"id_token_email":"first@gmail.com"}`)
	snap1 := m.ListFresh(ctx)
	var firstID string
	for _, a := range snap1.Accounts {
		if a.Adapter == AdapterAntigravity && a.Email == "first@gmail.com" {
			firstID = a.ID
		}
	}
	if firstID == "" {
		t.Fatalf("missing first account")
	}

	// Add backup account via isolated dir import.
	iso := t.TempDir()
	backupRaw := []byte(`{"token":{"access_token":"a2","refresh_token":"r2"},"auth_method":"consumer","unified":true,"id_token_email":"backup@gmail.com"}`)
	if err := writeFileAtomic(filepath.Join(iso, ".gemini", "antigravity-cli", "antigravity-oauth-token"), backupRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ImportFromIsolatedDir(ctx, AdapterAntigravity, iso, "Backup"); err != nil {
		t.Fatalf("import backup: %v", err)
	}

	// Removing active first account should switch host to backup and remove first cleanly.
	if err := m.Remove(ctx, firstID); err != nil {
		t.Fatalf("Remove with backup failed: %v", err)
	}
	if !strings.Contains(string(decodeGoKeyringValue(string(store["gemini:antigravity-unified"]))), "backup@gmail.com") {
		t.Fatalf("expected host keyring switched to backup@gmail.com, got %q", string(store["gemini:antigravity-unified"]))
	}
	snap2 := m.ListFresh(ctx)
	var agy []AccountView
	for _, a := range snap2.Accounts {
		if a.Adapter == AdapterAntigravity {
			agy = append(agy, a)
		}
	}
	if len(agy) != 1 || agy[0].Email != "backup@gmail.com" || !agy[0].Active {
		t.Fatalf("expected backup@gmail.com as sole active, got %+v", agy)
	}
	if snap2.DismissedLive[AdapterAntigravity] != 0 {
		t.Fatalf("backup handoff should not leave dismissedLive entry, got %+v", snap2.DismissedLive)
	}
}

func TestIsolatedHomeEnvSetsUserProfileOnWindows(t *testing.T) {
	t.Parallel()
	env := agyIsolatedHomeEnv("/tmp/iso")
	if env["HOME"] != "/tmp/iso" || env[agyForceFileTokenStorageEnv] != "1" {
		t.Fatalf("unexpected env: %+v", env)
	}
	if _, hasLegacyDeadVar := env["AGY_NO_KEYRING"]; hasLegacyDeadVar {
		t.Fatalf("unexpected dead AGY_NO_KEYRING env var: %+v", env)
	}
	if runtime.GOOS == "windows" && env["USERPROFILE"] != "/tmp/iso" {
		t.Fatalf("expected USERPROFILE set on windows, got %+v", env)
	}
}

func TestAntigravityIsolatedLoginAndRuntimeForceFileTokenStorage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))

	// 1. PrepareIsolatedLogin must set AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 so agy login
	// does not attempt to touch OS Keychain under the temp HOME (which fails on macOS with
	// errSecNoSuchKeychain).
	dir, extraEnv, _, err := m.PrepareIsolatedLoginDir(AdapterAntigravity)
	if err != nil {
		t.Fatalf("PrepareIsolatedLoginDir: %v", err)
	}
	defer os.RemoveAll(dir)
	if extraEnv["HOME"] != dir {
		t.Fatalf("expected HOME=%q, got %+v", dir, extraEnv)
	}
	if extraEnv[agyForceFileTokenStorageEnv] != "1" {
		t.Fatalf("expected %s=1, got %+v", agyForceFileTokenStorageEnv, extraEnv)
	}

	// 2. ImportFromIsolatedDir must accept unified token file name as well as legacy name.
	cliDir := filepath.Join(dir, ".gemini", "antigravity-cli")
	legacyRaw := []byte(`{"token":{"access_token":"leg-a","refresh_token":"leg-r"},"auth_method":"consumer","id_token_email":"legacy-iso@gmail.com"}`)
	if err := writeFileAtomic(filepath.Join(cliDir, agyLegacyTokenFileName), legacyRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	unifiedRaw := []byte(`{"token":{"access_token":"uni-a","refresh_token":"uni-r"},"auth_method":"consumer","unified":true,"id_token_email":"unified-iso@gmail.com"}`)
	if err := writeFileAtomic(filepath.Join(cliDir, agyUnifiedTokenFileName), unifiedRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	view, err := m.ImportFromIsolatedDir(ctx, AdapterAntigravity, dir, "Unified")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir unified: %v", err)
	}
	if view.Email != "unified-iso@gmail.com" {
		t.Fatalf("expected unified token file preferred over legacy, got %+v", view)
	}

	// 3. PrepareRuntime must set AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 and CLOWDER_AGY_GEMINI_DIR
	// without overriding HOME/USERPROFILE, and syncBack rotated tokens.
	profileDir := filepath.Join(tmp, "profile")
	acc := Account{
		ID:      view.ID,
		Adapter: AdapterAntigravity,
		Email:   view.Email,
		Auth:    unifiedRaw,
	}
	rtEnv, _, syncBack, err := (antigravityDriver{}).PrepareRuntime(ctx, m, acc, profileDir)
	if err != nil {
		t.Fatalf("PrepareRuntime: %v", err)
	}
	wantGeminiDir := filepath.Join(profileDir, ".gemini")
	if rtEnv[agyForceFileTokenStorageEnv] != "1" || rtEnv[clowderruntime.AntigravityGeminiDirEnv] != wantGeminiDir {
		t.Fatalf("unexpected runtime env: %+v", rtEnv)
	}
	if _, hasHome := rtEnv["HOME"]; hasHome {
		t.Fatalf("PrepareRuntime must not override HOME, got %+v", rtEnv)
	}
	if _, hasUserProfile := rtEnv["USERPROFILE"]; hasUserProfile {
		t.Fatalf("PrepareRuntime must not override USERPROFILE, got %+v", rtEnv)
	}
	rotated := []byte(`{"token":{"access_token":"uni-a-rotated","refresh_token":"uni-r"},"auth_method":"consumer","unified":true,"id_token_email":"unified-iso@gmail.com"}`)
	if err := writeFileAtomic(filepath.Join(profileDir, ".gemini", "antigravity-cli", agyUnifiedTokenFileName), rotated, 0o600); err != nil {
		t.Fatal(err)
	}
	latest, _, changed := syncBack(ctx)
	if !changed || !strings.Contains(string(latest), "uni-a-rotated") {
		t.Fatalf("expected syncBack to capture rotated unified token, changed=%v latest=%q", changed, string(latest))
	}
}
