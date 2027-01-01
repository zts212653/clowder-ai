package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type switchLog struct {
	mu  sync.Mutex
	got []SwitchEvent
}

func (l *switchLog) add(ev SwitchEvent) {
	l.mu.Lock()
	l.got = append(l.got, ev)
	l.mu.Unlock()
}

func (l *switchLog) want(t *testing.T, want ...SwitchEvent) {
	t.Helper()
	l.mu.Lock()
	got := l.got
	l.got = nil
	l.mu.Unlock()
	if !slices.Equal(got, want) {
		t.Fatalf("notified events = %v, want %v", got, want)
	}
}

func writeTestFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSyncLiveNotifiesOnCredentialChangesOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, claudeDir, _ := newIsolatedTestManager(t)
	var log switchLog
	m.OnSwitch(log.add)

	codexAuth := filepath.Join(codexHome, "auth.json")
	writeTestFile(t, codexAuth, makeCodexAuthJSON("sync@example.com", "pro", "acct-sync", "tok-1", "ref-1"))
	m.List(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh})
	m.List(ctx)
	m.ListFresh(ctx)
	log.want(t)

	writeTestFile(t, filepath.Join(m.piAgentDirFn(), "auth.json"),
		[]byte(`{"openai-codex":{"type":"oauth","access":"tok"},"zai-coding-cn":{"type":"api_key","key":"k"}}`))
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterPi, Reason: SwitchReasonCredentialRefresh})
	m.ListFresh(ctx)
	log.want(t)

	writeTestFile(t, codexAuth, makeCodexAuthJSON("sync@example.com", "pro", "acct-sync", "tok-2", "ref-2"))
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh})
	m.ListFresh(ctx)
	log.want(t)

	// Two live Claude accounts discovered together must notify the adapter only once.
	writeTestFile(t, filepath.Join(claudeDir, ".credentials.json"),
		[]byte(`{"claudeAiOauth":{"accessToken":"cl-access","refreshToken":"cl-ref","expiresAt":4102444800000,"subscriptionType":"max"}}`))
	writeTestFile(t, m.claudeProfilePathFn(), []byte(`{"oauthAccount":{"emailAddress":"claude@example.com"}}`))
	writeTestFile(t, filepath.Join(claudeDir, "settings.json"),
		[]byte(`{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"sk-ant-oat01-AbCdEfGh1234567890"}}`))
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterClaude, Reason: SwitchReasonCredentialRefresh})
	m.ListFresh(ctx)
	log.want(t)

	// Managed vault import and removal emit account-scoped credential_refresh so server refreshes harnesses without clearing sibling accounts.
	_, imported, err := m.saveImportedAccount(ctx, Account{
		Adapter: AdapterAntigravity, User: "vault@example.com", Source: "oauth",
		AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(`{"access_token":"agy-tok","id_token_email":"vault@example.com"}`),
	}, "vault")
	if err != nil {
		t.Fatalf("saveImportedAccount: %v", err)
	}
	log.want(t, SwitchEvent{Adapter: AdapterAntigravity, AccountID: imported.ID, Reason: SwitchReasonCredentialRefresh})
	if err := m.Remove(ctx, imported.ID); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	log.want(t, SwitchEvent{Adapter: AdapterAntigravity, AccountID: imported.ID, Reason: SwitchReasonCredentialRefresh})
	if _, ok, err := m.PrepareProbeRuntime(ctx, AdapterAntigravity); err != nil || ok {
		t.Fatalf("PrepareProbeRuntime after Remove = (ok=%v, err=%v), want false/nil", ok, err)
	}
}

type blockingPrepareDriver struct {
	AccountDriver
	entered, resume chan struct{}
}

func (d blockingPrepareDriver) PrepareRuntime(ctx context.Context, m *Manager, a Account, p string) (map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error) {
	close(d.entered)
	<-d.resume
	return d.AccountDriver.PrepareRuntime(ctx, m, a, p)
}

func TestRemoveWaitsForInFlightPrepareProbeAndLeavesNoToken(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, _, _ := newIsolatedTestManager(t)
	_, acc, err := m.saveImportedAccount(ctx, Account{
		Adapter: AdapterAntigravity, User: "race@example.com", Source: "oauth",
		AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(`{"access_token":"agy-race","id_token_email":"race@example.com"}`),
	}, "")
	if err != nil {
		t.Fatalf("saveImportedAccount: %v", err)
	}
	drv := blockingPrepareDriver{AccountDriver: m.drivers[AdapterAntigravity], entered: make(chan struct{}), resume: make(chan struct{})}
	m.drivers[AdapterAntigravity] = drv

	probeDone := make(chan bool, 1)
	go func() {
		prep, ok, err := m.PrepareProbeRuntime(ctx, AdapterAntigravity)
		if prep.Cleanup != nil {
			prep.Cleanup()
		}
		probeDone <- ok && err == nil
	}()
	<-drv.entered

	removeDone := make(chan error, 1)
	go func() { removeDone <- m.Remove(ctx, acc.ID) }()
	// Release PrepareRuntime so Remove can acquire profileLock and purge the profile directory cleanly.
	close(drv.resume)
	<-probeDone
	if err := <-removeDone; err != nil {
		t.Fatalf("Remove: %v", err)
	}
	tokPath := filepath.Join(m.accountProfileDir(AdapterAntigravity, acc.ID), ".gemini", "antigravity-cli", "antigravity-oauth-token")
	if _, err := os.Stat(tokPath); !os.IsNotExist(err) {
		t.Fatalf("expected removed account token to be absent, stat err=%v", err)
	}
}

func TestSyncLiveDistinguishesRefreshFromActiveSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)
	var log switchLog
	m.OnSwitch(log.add)

	// 1. First baseline probe: A discovered -> credential_refresh (no prior baseline).
	codexAuth := filepath.Join(codexHome, "auth.json")
	authAV1 := makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a-1", "ref-a-1")
	writeTestFile(t, codexAuth, authAV1)
	snap := m.ListFresh(ctx)
	if len(snap.Accounts) != 1 {
		t.Fatalf("expected 1 account, got %d", len(snap.Accounts))
	}
	idA := snap.Accounts[0].ID
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh})

	// 2. Same account A->A token refresh -> credential_refresh.
	authAV2 := makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a-2", "ref-a-2")
	writeTestFile(t, codexAuth, authAV2)
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh})

	// 3. Empty probe (logged out / unreadable) -> must NOT emit active_switch
	// and must mark A inactive in display snapshot without losing A as the switch baseline.
	if err := os.Remove(codexAuth); err != nil {
		t.Fatal(err)
	}
	emptySnap := m.ListFresh(ctx)
	log.want(t)
	for _, a := range emptySnap.Accounts {
		if a.ID == idA && a.Active {
			t.Fatalf("empty probe must not keep account A displayed as active")
		}
	}

	// Restore A (same credentials as before) -> no event (A->empty->A).
	writeTestFile(t, codexAuth, authAV2)
	m.ListFresh(ctx)
	log.want(t)

	// 4. Seed account B into the vault with unchanged credentials, then test A->empty->B.
	authB := makeCodexAuthJSON("b@example.com", "team", "acct-b", "tok-b-1", "ref-b-1")
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	idB := stableAccountID(AdapterCodex, "b@example.com")
	v.Accounts = append(v.Accounts, Account{
		ID: idB, Adapter: AdapterCodex, User: "b@example.com", Email: "b@example.com",
		Source: "manual", AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(authB),
	})
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		t.Fatal(err)
	}
	m.vaultMu.Unlock()

	if err := os.Remove(codexAuth); err != nil {
		t.Fatal(err)
	}
	m.ListFresh(ctx)
	log.want(t)
	writeTestFile(t, codexAuth, authB)
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonActiveSwitch})

	// Switch back to A, then mark A as Lapsed to test A->A lapsed recovery as credential_refresh.
	if _, err := m.Switch(ctx, idA); err != nil {
		t.Fatal(err)
	}
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonActiveSwitch})
	m.vaultMu.Lock()
	v = m.readVaultLocked()
	for i := range v.Accounts {
		if v.Accounts[i].ID == idA {
			v.Accounts[i].Lapsed = "expired"
		}
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		t.Fatal(err)
	}
	m.vaultMu.Unlock()

	// Lapsed recovery for A->A emits credential_refresh (not active_switch).
	authAV3 := makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a-3", "ref-a-3")
	writeTestFile(t, codexAuth, authAV3)
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh})

	// Host switches A->B with unchanged vault credentials -> active_switch.
	writeTestFile(t, codexAuth, authB)
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonActiveSwitch})

	// 5. Same-account Switch(B->B) is idempotent -> no event.
	if _, err := m.Switch(ctx, idB); err != nil {
		t.Fatalf("Switch(B->B) unexpected error: %v", err)
	}
	log.want(t)

	// 6. Non-active account credential update while B stays active -> credential_refresh.
	m.vaultMu.Lock()
	_, evs, _ := m.applyLiveProbeLocked(&v, []liveProbeResult{{
		adapter:  AdapterCodex,
		activeID: idB,
		found: []Account{{
			ID: idA, Adapter: AdapterCodex, User: "a@example.com", Email: "a@example.com",
			Source: "live", AuthKind: AuthKindOAuth, Auth: json.RawMessage(makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a-4", "ref-a-4")),
		}},
	}})
	m.vaultMu.Unlock()
	if !slices.Equal(evs, []SwitchEvent{{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh}}) {
		t.Fatalf("non-active credential update events = %v, want credential_refresh", evs)
	}

	// 7. Manual Switch(B->A) succeeds -> active_switch and updates cachedLiveIDs.
	if _, err := m.Switch(ctx, idA); err != nil {
		t.Fatalf("Switch(B->A) failed: %v", err)
	}
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonActiveSwitch})
	// Next probe sees A already active -> no duplicate active_switch.
	m.ListFresh(ctx)
	log.want(t)

	// 8. Reason merge priority: active_switch > provider_change > credential_refresh.
	if got := mergeSwitchReason(SwitchReasonCredentialRefresh, SwitchReasonProviderChange); got != SwitchReasonProviderChange {
		t.Fatalf("merge(refresh, provider) = %s, want provider_change", got)
	}
	if got := mergeSwitchReason(SwitchReasonProviderChange, SwitchReasonActiveSwitch); got != SwitchReasonActiveSwitch {
		t.Fatalf("merge(provider, active) = %s, want active_switch", got)
	}
	if got := mergeSwitchReason(SwitchReasonActiveSwitch, SwitchReasonCredentialRefresh); got != SwitchReasonActiveSwitch {
		t.Fatalf("merge(active, refresh) = %s, want active_switch", got)
	}
}

type failingWriteLiveDriver struct {
	AccountDriver
}

func (f failingWriteLiveDriver) WriteLive(context.Context, *Manager, Account) error {
	return errors.New("disk full")
}

func TestSwitchWriteLiveFailureDoesNotEmitActiveSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)
	var log switchLog
	m.OnSwitch(log.add)

	authA := makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a", "ref-a")
	authB := makeCodexAuthJSON("b@example.com", "team", "acct-b", "tok-b", "ref-b")
	writeTestFile(t, filepath.Join(codexHome, "auth.json"), authA)
	m.ListFresh(ctx)
	log.want(t, SwitchEvent{Adapter: AdapterCodex, Reason: SwitchReasonCredentialRefresh})

	idB := stableAccountID(AdapterCodex, "b@example.com")
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	v.Accounts = append(v.Accounts, Account{
		ID: idB, Adapter: AdapterCodex, User: "b@example.com", Email: "b@example.com",
		Source: "manual", AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(authB),
	})
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		t.Fatal(err)
	}
	m.drivers[AdapterCodex] = failingWriteLiveDriver{AccountDriver: m.drivers[AdapterCodex]}
	m.vaultMu.Unlock()

	if _, err := m.Switch(ctx, idB); err == nil {
		t.Fatal("expected Switch to fail when WriteLive returns error")
	}
	log.want(t)
}

func TestSyncLiveNotifyCallbackCanReenterManager(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)
	writeTestFile(t, filepath.Join(codexHome, "auth.json"),
		makeCodexAuthJSON("reenter@example.com", "pro", "acct-reenter", "tok", "ref"))

	var (
		calls        int
		accountsSeen int
	)
	m.OnSwitch(func(ev SwitchEvent) {
		calls++
		if ev.Adapter != AdapterCodex || ev.Reason != SwitchReasonCredentialRefresh {
			t.Errorf("unexpected notification %+v", ev)
		}
		accountsSeen = len(m.List(ctx).Accounts)
	})
	m.ListFresh(ctx)
	if calls != 1 {
		t.Fatalf("OnSwitch callback calls = %d, want 1", calls)
	}
	if accountsSeen != 1 {
		t.Fatalf("reentrant List saw %d accounts, want 1", accountsSeen)
	}
}

func TestConcurrentSaveImportedAndSwitchDoNotShareLiveIDsMap(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)

	authA := makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a", "ref-a")
	authB := makeCodexAuthJSON("b@example.com", "team", "acct-b", "tok-b", "ref-b")
	writeTestFile(t, filepath.Join(codexHome, "auth.json"), authA)
	m.ListFresh(ctx)

	idA := stableAccountID(AdapterCodex, "a@example.com")
	idB := stableAccountID(AdapterCodex, "b@example.com")
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	v.Accounts = append(v.Accounts, Account{
		ID: idB, Adapter: AdapterCodex, User: "b@example.com", Email: "b@example.com",
		Source: "manual", AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(authB),
	})
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		t.Fatal(err)
	}
	m.vaultMu.Unlock()

	var (
		wg       sync.WaitGroup
		switchOK atomic.Int32
		importOK atomic.Int32
	)
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			target := idB
			if idx%2 == 1 {
				target = idA
			}
			if _, err := m.Switch(ctx, target); err == nil {
				switchOK.Add(1)
			}
		}(i)
		go func() {
			defer wg.Done()
			if _, _, err := m.saveImportedAccount(ctx, Account{
				ID: idB, Adapter: AdapterCodex, User: "b@example.com", Email: "b@example.com",
				Source: "manual", AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(authB),
			}, "work"); err == nil {
				importOK.Add(1)
			}
		}()
	}
	wg.Wait()
	if switchOK.Load() == 0 {
		t.Fatal("expected at least one successful concurrent Switch")
	}
	if importOK.Load() == 0 {
		t.Fatal("expected at least one successful concurrent saveImportedAccount")
	}
}

func TestJSONRawEqualSemantic(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		a, b string
		want bool
	}{
		{"html_escaped_vs_raw", `{"url":"https://a.test/?x=1\u0026y=2\u003c3\u003e4"}`, `{"url":"https://a.test/?x=1&y=2<3>4"}`, true},
		{"reordered_keys_and_whitespace", "{\n  \"b\": 2,\n  \"a\": \"x&y\"\n}", `{"a":"x\u0026y","b":2}`, true},
		{"different_int64_precision", `{"id":9007199254740993}`, `{"id":9007199254740992}`, false},
		{"trailing_garbage_rejected", `{"a":1} trailing`, `{"a":1}`, false},
		{"null_vs_empty", `null`, ``, false},
		{"both_empty", `   `, ``, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := jsonRawEqual(json.RawMessage(tc.a), json.RawMessage(tc.b)); got != tc.want {
				t.Fatalf("jsonRawEqual(%s, %s) = %v, want %v", tc.a, tc.b, got, tc.want)
			}
		})
	}
}

func newCountedCodeBuddyManager(t *testing.T, vaultPath, cbDir, cbAuth string, seedVault bool) (*Manager, *atomic.Int32, *switchLog) {
	t.Helper()
	m, _, _, _ := newIsolatedTestManager(t)
	t.Cleanup(m.Close)
	if vaultPath != "" {
		m.vaultPath = vaultPath
	}
	m.codebuddyConfigDirFn = func() string { return cbDir }
	m.codebuddyAuthPathFn = func() string { return cbAuth }
	if seedVault {
		if err := m.writeVaultLocked(VaultFile{Version: 1, ProvidersSeeded: true}); err != nil {
			t.Fatal(err)
		}
	}
	var writes atomic.Int32
	origWrite := m.writeVaultFn
	m.writeVaultFn = func(path string, data []byte, perm os.FileMode) error {
		writes.Add(1)
		return origWrite(path, data, perm)
	}
	var log switchLog
	m.OnSwitch(log.add)
	return m, &writes, &log
}

func TestSyncLiveHTMLCharsIdempotentAndLegacyEscapedVault(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cbDir := filepath.Join(t.TempDir(), "codebuddy")
	cbAuth := filepath.Join(cbDir, "auth.json")
	m, writes, log := newCountedCodeBuddyManager(t, "", cbDir, cbAuth, true)

	hostAuth := `{"account":{"uid":"uid-html-1","nickname":"Alice","avatar":"https://cdn.example.com/a?x=1&y=2&tag=<ok>"},"auth":{"accessToken":"cb-tok-1","refreshToken":"cb-ref-1","domain":"www.codebuddy.cn","expiresAt":4102444800000}}`
	writeTestFile(t, cbAuth, []byte(hostAuth))

	if snap := m.List(ctx); len(snap.Accounts) != 1 || !snap.Accounts[0].Active || writes.Load() != 1 {
		t.Fatalf("first sync got accounts=%+v writes=%d, want 1 active & 1 write", snap.Accounts, writes.Load())
	}
	log.want(t, SwitchEvent{Adapter: AdapterCodeBuddy, Reason: SwitchReasonCredentialRefresh})

	diskRaw, err := os.ReadFile(m.vaultPath)
	if err != nil {
		t.Fatalf("read vault: %v", err)
	}
	for _, esc := range []string{`\u0026`, `\u003c`, `\u003e`} {
		if strings.Contains(string(diskRaw), esc) {
			t.Fatalf("vault file contains HTML-escaped %s:\n%s", esc, string(diskRaw))
		}
	}

	m.ListFresh(ctx)
	m.ListFresh(ctx)
	if got := writes.Load(); got != 1 {
		t.Fatalf("vault writes after repeated ListFresh = %d, want 1", got)
	}
	log.want(t)

	// Legacy vault with \u0026/\u003c/\u003e must reload and sync with 0 writes and 0 SwitchEvents.
	legacyDisk := strings.NewReplacer("&", `\u0026`, "<", `\u003c`, ">", `\u003e`).Replace(string(diskRaw))
	writeTestFile(t, m.vaultPath, []byte(legacyDisk))

	m2, writes2, log2 := newCountedCodeBuddyManager(t, m.vaultPath, cbDir, cbAuth, false)
	if snap2 := m2.List(ctx); len(snap2.Accounts) != 1 || !snap2.Accounts[0].Active {
		t.Fatalf("legacy vault reload lost active account: %+v", snap2.Accounts)
	}
	m2.ListFresh(ctx)
	if got := writes2.Load(); got != 0 {
		t.Fatalf("legacy vault writes = %d, want 0", got)
	}
	log2.want(t)
}

type blockingReadLiveDriver struct {
	AccountDriver
	calls   atomic.Int32
	entered chan struct{}
	release chan struct{}
}

func (d *blockingReadLiveDriver) ReadLive(ctx context.Context, m *Manager) ([]Account, string) {
	if d.calls.Add(1) == 1 {
		close(d.entered)
	}
	<-d.release
	return d.AccountDriver.ReadLive(ctx, m)
}

func TestListConcurrentLiveProbeCoalescing(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cbDir := filepath.Join(t.TempDir(), "codebuddy")
	cbAuth := filepath.Join(cbDir, "auth.json")
	m, writes, log := newCountedCodeBuddyManager(t, "", cbDir, cbAuth, true)
	writeTestFile(t, cbAuth, []byte(`{"account":{"uid":"uid-coal-1","nickname":"Coal"},"auth":{"accessToken":"cb-tok-c","refreshToken":"cb-ref-c","domain":"www.codebuddy.cn","expiresAt":4102444800000}}`))

	drv := &blockingReadLiveDriver{AccountDriver: m.drivers[AdapterCodeBuddy], entered: make(chan struct{}), release: make(chan struct{})}
	m.drivers[AdapterCodeBuddy] = drv

	const callers = 6
	var wg sync.WaitGroup
	snaps := make([]ListSnapshot, callers)
	wg.Add(1)
	go func() {
		defer wg.Done()
		snaps[0] = m.List(ctx)
	}()
	select {
	case <-drv.entered:
	case <-time.After(2 * time.Second):
		close(drv.release)
		t.Fatal("timed out waiting for first List to enter ReadLive")
	}
	for i := 1; i < callers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			snaps[idx] = m.List(ctx)
		}(i)
	}
	time.Sleep(30 * time.Millisecond)
	close(drv.release)
	wg.Wait()

	for i, s := range snaps {
		if len(s.Accounts) != 1 || !s.Accounts[0].Active {
			t.Fatalf("caller %d got accounts %+v, want 1 active", i, s.Accounts)
		}
	}
	if drv.calls.Load() != 1 || writes.Load() != 1 {
		t.Fatalf("concurrent List calls=%d writes=%d, want 1/1", drv.calls.Load(), writes.Load())
	}
	log.want(t, SwitchEvent{Adapter: AdapterCodeBuddy, Reason: SwitchReasonCredentialRefresh})
}

func TestProviderSyncPreservesLegacyEscapedHostAuthIDs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	adapterStats := func(snap ListSnapshot, adapter string) (count int, activeID string) {
		for _, a := range snap.Accounts {
			if a.Adapter == adapter {
				count++
				if a.Active {
					activeID = a.ID
				}
			}
		}
		return count, activeID
	}
	cases := []struct {
		name    string
		adapter string
		req     CreateAPIProviderRequest
		pathFn  func(*Manager) string
	}{
		{
			name:    "opencode_legacy_query_url",
			adapter: AdapterOpenCode,
			req: CreateAPIProviderRequest{
				Name: "Custom GW", Preset: "custom",
				BaseURL: "https://gw.example.test/v1?region=cn&tenant=team",
				APIKey:  "sk-gw-123456", Targets: map[string]bool{AdapterOpenCode: true},
			},
			pathFn: func(m *Manager) string { return m.opencodeAuthPathFn() },
		},
		{
			name:    "pi_api_key_with_ampersand",
			adapter: AdapterPi,
			req: CreateAPIProviderRequest{
				Name: "Pi Custom", Preset: "custom",
				BaseURL: "https://api.example.test/v1",
				APIKey:  "fixture&example", Targets: map[string]bool{AdapterPi: true},
			},
			pathFn: func(m *Manager) string { return filepath.Join(m.piAgentDirFn(), "auth.json") },
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			m, tmp := newIsolatedProviderManager(t)
			t.Cleanup(m.Close)
			m.opencodeDBPathFn = func() string { return filepath.Join(tmp, "opencode", "opencode.db") }
			if _, err := m.CreateProvider(ctx, tc.req); err != nil {
				t.Fatalf("CreateProvider seed: %v", err)
			}
			authPath := tc.pathFn(m)
			legacyBytes, err := json.MarshalIndent(readJSONObjectFile(authPath), "", "  ")
			if err != nil {
				t.Fatalf("marshal legacy host auth: %v", err)
			}
			writeTestFile(t, authPath, append(legacyBytes, '\n'))

			_, beforeID := adapterStats(m.ListFresh(ctx), tc.adapter)
			if beforeID == "" {
				t.Fatalf("expected active %s account before unrelated provider sync", tc.adapter)
			}
			var log switchLog
			m.OnSwitch(log.add)
			if _, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
				Name: "Unrelated", Preset: "custom", BaseURL: "https://other.example.test/v1", APIKey: "sk-other-123456",
			}); err != nil {
				t.Fatalf("CreateProvider unrelated: %v", err)
			}
			count, activeID := adapterStats(m.ListFresh(ctx), tc.adapter)
			if count != 1 || activeID != beforeID {
				t.Fatalf("%s accounts after unrelated CreateProvider: count=%d activeID=%q, want 1/%q", tc.adapter, count, activeID, beforeID)
			}
			log.want(t)
		})
	}
}
