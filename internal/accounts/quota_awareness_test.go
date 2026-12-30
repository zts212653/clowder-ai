package accounts

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"
)

func TestCheckAgentQuotaStatus_ModelGroupResetAndAutoSwitch(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	futureSoon := now.Add(45 * time.Minute)
	futureLater := now.Add(3 * time.Hour)
	past := now.Add(-10 * time.Minute)

	mgr := NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	mgr.vaultMu.Lock()
	v := VaultFile{
		AutoSwitch: map[string]bool{
			AdapterCodex: true,
		},
		Accounts: []Account{
			{
				ID:      "agy-feng",
				Adapter: AdapterAntigravity,
				User:    "feng@example.com",
				InPool:  true,
			},
			{
				ID:      "codex-a",
				Adapter: AdapterCodex,
				User:    "a@example.com",
				InPool:  true,
			},
			{
				ID:      "codex-b",
				Adapter: AdapterCodex,
				User:    "b@example.com",
				InPool:  true,
			},
		},
	}
	if err := mgr.writeVaultLocked(v); err != nil {
		mgr.vaultMu.Unlock()
		t.Fatalf("writeVaultLocked: %v", err)
	}
	mgr.cachedLiveIDs = map[string]string{
		AdapterAntigravity: "agy-feng",
		AdapterCodex:       "codex-a",
	}
	readAt := now.Add(-1 * time.Minute)
	mgr.quotas = map[string]AccountQuota{
		"agy-feng": {
			ReadAt: &readAt,
			Windows: []QuotaWindow{
				{Name: "Gemini 5h", Group: "Gemini", UsedPercent: 100, ResetsAt: &futureSoon},
				{Name: "Gemini 7d", Group: "Gemini", UsedPercent: 100, ResetsAt: &futureLater},
				{Name: "Claude 5h", Group: "Claude / GPT", UsedPercent: 20, ResetsAt: &futureSoon},
			},
		},
		"codex-a": {
			ReadAt: &readAt,
			Windows: []QuotaWindow{
				{Name: "5h", UsedPercent: 100, ResetsAt: &futureSoon},
			},
		},
		"codex-b": {
			ReadAt: &readAt,
			Windows: []QuotaWindow{
				{Name: "5h", UsedPercent: 30, ResetsAt: &futureSoon},
			},
		},
	}
	mgr.vaultMu.Unlock()

	// Bound Antigravity Gemini & default ("") members are both scoped to Gemini Models and get the latest Gemini resetAt;
	// Claude models on the same account stay healthy.
	for _, model := range []string{"gemini-4-neon", ""} {
		st := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", model, now)
		if !st.Exhausted || st.ResetAt == nil || !st.ResetAt.Equal(futureLater) {
			t.Fatalf("model=%q: expected gemini exhaustion with resetAt=%v, got %+v", model, futureLater, st)
		}
	}
	if st := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", "claude-opus-5-5", now); st.Exhausted {
		t.Fatalf("expected claude model group to stay healthy, got %+v", st)
	}

	// Issue #2788: when Gemini Models has headroom (or is omitted) and Claude and GPT models is exhausted,
	// default ("") and explicit Gemini models must NOT be flagged exhausted, while Claude models ARE exhausted.
	for _, windows := range [][]QuotaWindow{
		{
			{Name: "5 小时", Group: "Gemini Models", UsedPercent: 1.1, ResetsAt: &futureSoon},
			{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 100, ResetsAt: &futureLater},
		},
		{
			{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 100, ResetsAt: &futureLater},
		},
	} {
		mgr.vaultMu.Lock()
		mgr.quotas["agy-feng"] = AccountQuota{ReadAt: &readAt, Windows: windows}
		mgr.vaultMu.Unlock()
		for _, model := range []string{"", "gemini-4-neon"} {
			if st := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", model, now); st.Exhausted {
				t.Fatalf("model=%q windows=%+v: must not be exhausted by unrelated Claude/GPT pool, got %+v", model, windows, st)
			}
		}
		if st := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", "claude-opus-5-5", now); !st.Exhausted || st.ResetAt == nil || !st.ResetAt.Equal(futureLater) {
			t.Fatalf("expected claude model exhausted with resetAt=%v, got %+v", futureLater, st)
		}
	}

	// API provider binding never falsely reports native subscription exhaustion.
	stProv := mgr.CheckAgentQuotaStatus(AdapterDeepSeek, ProviderKeyBindingPrefix+"p1:k1", "deepseek-chat", now)
	if stProv.Exhausted {
		t.Fatalf("expected provider key binding not to report native exhaustion")
	}

	// Unbound Codex with auto-switch ON and a healthy in-pool backup (codex-b) -> NOT exhausted.
	stCodexHealthy := mgr.CheckAgentQuotaStatus(AdapterCodex, "", "gpt-6.3-astra", now)
	if stCodexHealthy.Exhausted {
		t.Fatalf("expected auto-switch pool with healthy backup not to be flagged exhausted")
	}
	// Multi-route pinned evaluation ignores auto-switch pool headroom and checks only active host codex-a.
	if stPinned := mgr.CheckPinnedAccountQuotaStatus(AdapterCodex, "", "gpt-6.3-astra", now); !stPinned.Exhausted {
		t.Fatalf("expected pinned check to stay exhausted on active host codex-a despite healthy pool backup, got %+v", stPinned)
	}

	// Once backup codex-b is also exhausted -> unbound Codex becomes exhausted (explicit and default model "").
	mgr.vaultMu.Lock()
	mgr.quotas["codex-b"] = AccountQuota{
		ReadAt:  &readAt,
		Windows: []QuotaWindow{{Name: "5h", UsedPercent: 100, ResetsAt: &futureSoon}},
	}
	mgr.vaultMu.Unlock()
	for _, model := range []string{"gpt-6.3-astra", ""} {
		if st := mgr.CheckAgentQuotaStatus(AdapterCodex, "", model, now); !st.Exhausted {
			t.Fatalf("codex model=%q: expected exhausted when all in-pool accounts are exhausted", model)
		}
	}

	// Expired ResetsAt automatically clears exhaustion without waiting for another probe.
	mgr.vaultMu.Lock()
	mgr.quotas["agy-feng"] = AccountQuota{
		ReadAt: &readAt,
		Windows: []QuotaWindow{
			{Name: "Gemini 5h", Group: "Gemini", UsedPercent: 100, ResetsAt: &past},
		},
	}
	mgr.vaultMu.Unlock()
	stExpired := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", "gemini-4-neon", now)
	if stExpired.Exhausted {
		t.Fatalf("expected expired reset window not to count as exhausted")
	}
}

func TestAntigravityDefaultModelAutoSwitchScoping(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, _, _ := newIsolatedTestManager(t)
	now := time.Now().UTC()
	future := now.Add(3 * time.Hour)
	a1 := Account{ID: "agy-1", Adapter: AdapterAntigravity, User: "a1@example.com", Alias: "Primary", InPool: true, Auth: json.RawMessage(`{"id_token_email":"a1@example.com","token":{"access_token":"t1"}}`)}
	a2 := Account{ID: "agy-2", Adapter: AdapterAntigravity, User: "a2@example.com", Alias: "Backup", InPool: true, Auth: json.RawMessage(`{"id_token_email":"a2@example.com","token":{"access_token":"t2"}}`)}

	m.vaultMu.Lock()
	_ = m.writeVaultLocked(VaultFile{AutoSwitch: map[string]bool{AdapterAntigravity: true}, Accounts: []Account{a1, a2}})
	m.quotas[a1.ID] = AccountQuota{ReadAt: &now, Windows: []QuotaWindow{
		{Name: "5 小时", Group: "Gemini Models", UsedPercent: 5, ResetsAt: &future},
		{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 100, ResetsAt: &future},
	}}
	m.quotas[a2.ID] = AccountQuota{ReadAt: &now, Windows: []QuotaWindow{
		{Name: "5 小时", Group: "Gemini Models", UsedPercent: 15, ResetsAt: &future},
		{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 100, ResetsAt: &future},
	}}
	m.vaultMu.Unlock()
	m.drivers[AdapterAntigravity] = stubReorderDriver{AccountDriver: m.drivers[AdapterAntigravity], activeID: a1.ID, found: []Account{a1}}

	// Default model ("") runs on Gemini: exhausted Claude/GPT pool on active account must NOT trigger auto-switch.
	if sw, ok := m.MaybeAutoSwitchForModel(ctx, AdapterAntigravity, "", false); ok || sw != nil {
		t.Fatalf("default model must not auto-switch when only Claude/GPT pool is exhausted, switched=%+v", sw)
	}

	// Once active Gemini pool IS exhausted, default model ("") must switch to backup even though backup's Claude/GPT pool is exhausted.
	m.vaultMu.Lock()
	m.quotas[a1.ID] = AccountQuota{ReadAt: &now, Windows: []QuotaWindow{
		{Name: "5 小时", Group: "Gemini Models", UsedPercent: 100, ResetsAt: &future},
		{Name: "5 小时", Group: "Claude and GPT models", UsedPercent: 10, ResetsAt: &future},
	}}
	m.vaultMu.Unlock()
	sw, ok := m.MaybeAutoSwitchForModel(ctx, AdapterAntigravity, "", false)
	if !ok || sw == nil || sw.ID != a2.ID {
		t.Fatalf("expected default model to auto-switch to %s (Gemini healthy), got ok=%v sw=%+v", a2.ID, ok, sw)
	}
}
