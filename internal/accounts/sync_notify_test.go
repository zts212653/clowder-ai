package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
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
