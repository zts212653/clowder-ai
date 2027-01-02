package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func seedVaultForReorderTest(t *testing.T, v VaultFile) (*Manager, string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	path := filepath.Join(t.TempDir(), "vault.json")
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	m := NewManager(path)
	m.allowKeychain = false
	return m, path
}

type stubReorderDriver struct {
	AccountDriver
	activeID string
	found    []Account
}

func (d stubReorderDriver) ReadLive(context.Context, *Manager) ([]Account, string) {
	return d.found, d.activeID
}

func TestToProviderViewPinsActiveKeyFirst(t *testing.T) {
	now := time.Now().UTC()
	m, _ := seedVaultForReorderTest(t, VaultFile{
		Providers: []APIProvider{{
			ID:       "p1",
			Preset:   "custom",
			Name:     "OpenCode Go",
			Protocol: ProviderProtocolOpenAI,
			BaseURL:  "https://example.com/v1",
			Keys: []APIProviderKey{
				{ID: "k1", Alias: "old-first", APIKey: "sk-old-111111", Active: false, CreatedAt: now, UpdatedAt: now},
				{ID: "k2", Alias: "default-key", APIKey: "sk-def-222222", Active: true, CreatedAt: now, UpdatedAt: now},
				{ID: "k3", Alias: "backup-key", APIKey: "sk-bak-333333", Active: false, CreatedAt: now, UpdatedAt: now},
			},
		}},
	})

	snap := m.Snapshot()
	if len(snap.Providers) != 1 || len(snap.Providers[0].Keys) != 3 {
		t.Fatalf("unexpected providers snapshot: %+v", snap.Providers)
	}
	got := snap.Providers[0].Keys
	if got[0].ID != "k2" || !got[0].Active || got[1].ID != "k1" || got[2].ID != "k3" {
		t.Fatalf("expected active key pinned first preserving remaining order [k2,k1,k3], got [%s,%s,%s]",
			got[0].ID, got[1].ID, got[2].ID)
	}
}

func TestReorderProviderKeysPersistenceAndDefensiveMerge(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	m, path := seedVaultForReorderTest(t, VaultFile{
		Providers: []APIProvider{{
			ID:       "p1",
			Preset:   "custom",
			Name:     "GW",
			Protocol: ProviderProtocolOpenAI,
			BaseURL:  "https://example.com/v1",
			Keys: []APIProviderKey{
				{ID: "k1", Alias: "k1", APIKey: "sk-111111", Active: true, CreatedAt: now, UpdatedAt: now},
				{ID: "k2", Alias: "k2", APIKey: "sk-222222", Active: false, CreatedAt: now, UpdatedAt: now},
				{ID: "k3", Alias: "k3", APIKey: "sk-333333", Active: false, CreatedAt: now, UpdatedAt: now},
				{ID: "k4", Alias: "k4", APIKey: "sk-444444", Active: false, CreatedAt: now, UpdatedAt: now},
			},
		}},
	})

	view, err := m.ReorderProviderKeys(ctx, "p1", []string{"k4", "unknown", "k4", "k2"})
	if err != nil {
		t.Fatalf("ReorderProviderKeys: %v", err)
	}
	// View keeps active k1 pinned first, remaining order follows [k4, k2, k3]
	if view.Keys[0].ID != "k1" || view.Keys[1].ID != "k4" || view.Keys[2].ID != "k2" || view.Keys[3].ID != "k3" {
		t.Fatalf("unexpected view order: %+v", view.Keys)
	}

	// Reload from disk to verify persistence.
	reloaded := NewManager(path)
	snap := reloaded.Snapshot()
	got := snap.Providers[0].Keys
	if got[0].ID != "k1" || got[1].ID != "k4" || got[2].ID != "k2" || got[3].ID != "k3" {
		t.Fatalf("persisted order mismatch: %+v", got)
	}

	if _, err := m.ReorderProviderKeys(ctx, "missing", []string{"k1"}); !errors.Is(err, ErrProviderNotFound) {
		t.Fatalf("expected ErrProviderNotFound, got %v", err)
	}
	if _, err := m.ReorderProviderKeys(ctx, "", []string{"k1"}); err == nil {
		t.Fatal("expected error for empty provider id")
	}
}

func TestReorderProviderKeysPinsEffectiveActiveKeyWhenNoneMarked(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	m, _ := seedVaultForReorderTest(t, VaultFile{
		Providers: []APIProvider{{
			ID:       "p1",
			Preset:   "custom",
			Name:     "Legacy",
			Protocol: ProviderProtocolOpenAI,
			BaseURL:  "https://example.com/v1",
			Keys: []APIProviderKey{
				{ID: "k1", Alias: "effective", APIKey: "sk-111111", Active: false, CreatedAt: now, UpdatedAt: now},
				{ID: "k2", Alias: "other", APIKey: "sk-222222", Active: false, CreatedAt: now, UpdatedAt: now},
			},
		}},
	})

	view, err := m.ReorderProviderKeys(ctx, "p1", []string{"k2", "k1"})
	if err != nil {
		t.Fatalf("ReorderProviderKeys: %v", err)
	}
	if view.Keys[0].ID != "k1" || !view.Keys[0].Active || view.Keys[1].ID != "k2" || view.Keys[1].Active {
		t.Fatalf("expected effective key k1 pinned Active before reorder, got %+v", view.Keys)
	}
}

func TestReorderAccountsPersistenceAndListOrder(t *testing.T) {
	ctx := context.Background()
	m, path := seedVaultForReorderTest(t, VaultFile{
		Accounts: []Account{
			{ID: "c1", Adapter: AdapterCodex, User: "u1", Alias: "Alpha", InPool: true, Auth: json.RawMessage(`{"a":1}`)},
			{ID: "g1", Adapter: AdapterGemini, User: "g1", Alias: "Gem1", InPool: true, Auth: json.RawMessage(`{"g":1}`)},
			{ID: "c2", Adapter: AdapterCodex, User: "u2", Alias: "Zulu", InPool: true, Lapsed: "expired", Auth: json.RawMessage(`{"a":2}`)},
			{ID: "c3", Adapter: AdapterCodex, User: "u3", Alias: "Bravo", InPool: true, Auth: json.RawMessage(`{"a":3}`)},
		},
	})
	m.drivers[AdapterCodex] = stubReorderDriver{AccountDriver: m.drivers[AdapterCodex], activeID: "c1"}

	if err := m.ReorderAccounts(ctx, "unknown-adapter", []string{"c1"}); err == nil {
		t.Fatal("expected error for unknown adapter")
	}

	// Put lapsed "Zulu" before healthy "Bravo" and ensure List drops both alias & lapsed sorting.
	if err := m.ReorderAccounts(ctx, AdapterCodex, []string{"c1", "c2", "c3", "ghost", "c2"}); err != nil {
		t.Fatalf("ReorderAccounts: %v", err)
	}

	snap := m.ListFresh(ctx)
	var codexIDs []string
	for _, a := range snap.Accounts {
		if a.Adapter == AdapterCodex {
			codexIDs = append(codexIDs, a.ID)
		}
	}
	if len(codexIDs) != 3 || codexIDs[0] != "c1" || codexIDs[1] != "c2" || codexIDs[2] != "c3" {
		t.Fatalf("expected [c1, c2(lapsed), c3], got %v", codexIDs)
	}

	// Reload from disk and verify slot isolation (g1 stays at index 1 in raw vault).
	reloaded := NewManager(path)
	reloaded.vaultMu.Lock()
	rv := reloaded.readVaultLocked()
	reloaded.vaultMu.Unlock()
	if rv.Accounts[1].ID != "g1" {
		t.Fatalf("expected unrelated adapter g1 to stay at slot 1, got %s", rv.Accounts[1].ID)
	}
	if rv.Accounts[0].ID != "c1" || rv.Accounts[2].ID != "c2" || rv.Accounts[3].ID != "c3" {
		t.Fatalf("persisted codex slots wrong: %+v", rv.Accounts)
	}
}

func TestUpsertAccountPreservesManualPosition(t *testing.T) {
	t.Parallel()
	list := []Account{
		{ID: "a1", Adapter: AdapterCodex, User: "u1", Alias: "One", Auth: json.RawMessage(`{"v":1}`)},
		{ID: "a2", Adapter: AdapterCodex, User: "u2", Alias: "Two", Auth: json.RawMessage(`{"v":1}`)},
		{ID: "a3", Adapter: AdapterCodex, User: "u3", Alias: "Three", Auth: json.RawMessage(`{"v":1}`)},
	}
	updated, _, changed, _ := upsertAccount(list, Account{
		ID:      "a2",
		Adapter: AdapterCodex,
		User:    "u2",
		Alias:   "Two",
		Auth:    json.RawMessage(`{"v":2}`),
	})
	if !changed {
		t.Fatal("expected upsert to report change")
	}
	if updated[0].ID != "a1" || updated[1].ID != "a2" || updated[2].ID != "a3" {
		t.Fatalf("expected in-place update preserving manual order, got [%s,%s,%s]",
			updated[0].ID, updated[1].ID, updated[2].ID)
	}
}

func TestDeleteProviderKeyPromotesFirstRemainingKey(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	m, _ := seedVaultForReorderTest(t, VaultFile{
		Providers: []APIProvider{{
			ID:       "p1",
			Targets:  map[string]bool{AdapterPi: true},
			Preset:   "custom",
			Name:     "GW",
			Protocol: ProviderProtocolOpenAI,
			BaseURL:  "https://example.com/v1",
			Keys: []APIProviderKey{
				{ID: "k1", Alias: "def", APIKey: "sk-111111", Active: true, CreatedAt: now, UpdatedAt: now},
				{ID: "k2", Alias: "next", APIKey: "sk-222222", Active: false, CreatedAt: now, UpdatedAt: now},
				{ID: "k3", Alias: "last", APIKey: "sk-333333", Active: false, CreatedAt: now, UpdatedAt: now},
			},
		}},
	})
	var log switchLog
	m.OnSwitch(log.add)
	alias := "renamed backup"
	if _, err := m.UpdateProviderKey(ctx, "p1", "k3", UpdateAPIProviderKeyRequest{Alias: &alias}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ReorderProviderKeys(ctx, "p1", []string{"k1", "k3", "k2"}); err != nil {
		t.Fatal(err)
	}
	log.want(t)
	view, _, err := m.DeleteProviderKey(ctx, "p1", "k1")
	if err != nil {
		t.Fatalf("DeleteProviderKey: %v", err)
	}
	log.want(t, SwitchEvent{Adapter: AdapterPi, Reason: SwitchReasonProviderChange})
	if len(view.Keys) != 2 || view.Keys[0].ID != "k3" || !view.Keys[0].Active {
		t.Fatalf("expected k3 promoted to default after deleting k1, got %+v", view.Keys)
	}
}

func TestMaybeAutoSwitchFollowsManualOrderAndSkipsLapsed(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		gap  time.Duration
		want string
	}{
		{"short windows only", 0, "d-zulu"},
		{"within an hour", time.Hour, "d-zulu"},
		{"weekly overrides order", 2 * time.Hour, "c-alpha"},
	} {
		t.Run(tc.name, func(t *testing.T) { checkOrderedSwitch(t, tc.gap, tc.want) })
	}
}

func checkOrderedSwitch(t *testing.T, gap time.Duration, want string) {
	ctx := context.Background()
	m, _, _, _ := newIsolatedTestManager(t)

	codexAuth := func(tok, email string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{
			"tokens": map[string]any{
				"access_token": tok,
				"account_id":   "acct-" + tok,
				"id_token":     "",
			},
		})
		_ = email
		return raw
	}

	now := time.Now().UTC()
	m.vaultMu.Lock()
	v := VaultFile{
		AutoSwitch: map[string]bool{AdapterCodex: true},
		Accounts: []Account{
			{ID: "a-active", Adapter: AdapterCodex, User: "a@example.com", Email: "a@example.com", Alias: "Active", InPool: true, Auth: codexAuth("tok-a", "a@example.com")},
			{ID: "b-lapsed", Adapter: AdapterCodex, User: "b@example.com", Email: "b@example.com", Alias: "Lapsed", InPool: true, Lapsed: "expired", Auth: codexAuth("tok-b", "b@example.com")},
			{ID: "c-alpha", Adapter: AdapterCodex, User: "c@example.com", Email: "c@example.com", Alias: "Alpha", InPool: true, Auth: codexAuth("tok-c", "c@example.com")},
			{ID: "d-zulu", Adapter: AdapterCodex, User: "d@example.com", Email: "d@example.com", Alias: "Zulu", InPool: true, Auth: codexAuth("tok-d", "d@example.com")},
		},
	}
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		t.Fatal(err)
	}
	m.quotas["a-active"] = AccountQuota{
		ReadAt:  &now,
		Windows: []QuotaWindow{{Name: "5h", UsedPercent: 100}},
	}
	m.quotas["c-alpha"] = AccountQuota{
		ReadAt:  &now,
		Windows: []QuotaWindow{{Name: "5h", UsedPercent: 10}},
	}
	m.quotas["d-zulu"] = AccountQuota{
		ReadAt:  &now,
		Windows: []QuotaWindow{{Name: "5h", UsedPercent: 20}},
	}
	if gap > 0 {
		for id, delay := range map[string]time.Duration{"c-alpha": time.Hour, "d-zulu": time.Hour + gap} {
			q := m.quotas[id]
			reset := now.Add(delay)
			q.Windows = append(q.Windows, QuotaWindow{Name: "7d", SpanSeconds: 604800, ResetsAt: &reset})
			m.quotas[id] = q
		}
	}
	m.vaultMu.Unlock()

	activeAcc := v.Accounts[0]
	drv := stubReorderDriver{
		AccountDriver: m.drivers[AdapterCodex],
		activeID:      "a-active",
		found:         []Account{activeAcc},
	}
	m.drivers[AdapterCodex] = drv

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("Authorization") {
		case "Bearer tok-a":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"plan_type":  "plus",
				"rate_limit": map[string]any{"primary_window": map[string]any{"used_percent": 100, "limit_window_seconds": 18000, "reset_after_seconds": 3600}},
			})
		case "Bearer tok-c", "Bearer tok-d":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"plan_type":  "plus",
				"rate_limit": map[string]any{"primary_window": map[string]any{"used_percent": 20, "limit_window_seconds": 18000, "reset_after_seconds": 3600}},
			})
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer srv.Close()
	m.codexBaseURL = srv.URL

	// Manually place [Active(exhausted), Lapsed, Zulu(d-zulu), Alpha(c-alpha)]
	if err := m.ReorderAccounts(ctx, AdapterCodex, []string{"a-active", "b-lapsed", "d-zulu", "c-alpha"}); err != nil {
		t.Fatal(err)
	}

	switched, ok := m.MaybeAutoSwitchForModel(ctx, AdapterCodex, "", false)
	if !ok || switched == nil || switched.ID != want {
		t.Fatalf("want %s, got %+v", want, switched)
	}
}
