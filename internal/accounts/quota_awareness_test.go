package accounts

import (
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
	mgr.mu.Lock()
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
		mgr.mu.Unlock()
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
	mgr.mu.Unlock()

	// Bound Antigravity Gemini member is exhausted and gets the latest reset time among exhausted windows.
	stGem := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", "gemini-4-neon", now)
	if !stGem.Exhausted {
		t.Fatalf("expected gemini model group to be exhausted")
	}
	if stGem.ResetAt == nil || !stGem.ResetAt.Equal(futureLater) {
		t.Fatalf("expected latest resetAt %v, got %v", futureLater, stGem.ResetAt)
	}

	// Same bound Antigravity account on Claude model group still has headroom -> NOT exhausted.
	stClaude := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", "claude-opus-5-5", now)
	if stClaude.Exhausted {
		t.Fatalf("expected claude model group to stay healthy, got %+v", stClaude)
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

	// Once backup codex-b is also exhausted -> unbound Codex becomes exhausted.
	mgr.mu.Lock()
	mgr.quotas["codex-b"] = AccountQuota{
		ReadAt:  &readAt,
		Windows: []QuotaWindow{{Name: "5h", UsedPercent: 100, ResetsAt: &futureSoon}},
	}
	mgr.mu.Unlock()
	stCodexAllOut := mgr.CheckAgentQuotaStatus(AdapterCodex, "", "gpt-6.3-astra", now)
	if !stCodexAllOut.Exhausted {
		t.Fatalf("expected unbound codex to be exhausted when all in-pool accounts are exhausted")
	}

	// Expired ResetsAt automatically clears exhaustion without waiting for another probe.
	mgr.mu.Lock()
	mgr.quotas["agy-feng"] = AccountQuota{
		ReadAt: &readAt,
		Windows: []QuotaWindow{
			{Name: "Gemini 5h", Group: "Gemini", UsedPercent: 100, ResetsAt: &past},
		},
	}
	mgr.mu.Unlock()
	stExpired := mgr.CheckAgentQuotaStatus(AdapterAntigravity, "agy-feng", "gemini-4-neon", now)
	if stExpired.Exhausted {
		t.Fatalf("expected expired reset window not to count as exhausted")
	}
}
