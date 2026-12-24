package store

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestUIStyleResolutionAndCustomNameMigration(t *testing.T) {
	t.Parallel()
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleEn)
	defer restoreHost()

	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "uistyle.db")

	s1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open s1: %v", err)
	}

	// Default style is catcafe and locale pref defaults to zh-CN even when host locale is en.
	style, err := s1.GetUIStyle(ctx)
	if err != nil || style != UIStyleCatCafe {
		t.Fatalf("expected default ui style catcafe, got %q err=%v", style, err)
	}
	pref, err := s1.GetLocalePref(ctx)
	if err != nil || pref != i18n.PrefZhCN {
		t.Fatalf("expected default locale pref zh-CN, got %q err=%v", pref, err)
	}
	if loc := s1.GetResolvedLocale(ctx); loc != i18n.LocaleZhCN {
		t.Fatalf("expected default resolved locale zh-CN, got %q", loc)
	}

	// Seed one default agent and one pre-renamed agent, then simulate migration flag unset.
	if _, err := s1.CreateAgent(ctx, Agent{
		ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	}); err != nil {
		t.Fatalf("create claude: %v", err)
	}
	if _, err := s1.CreateAgent(ctx, Agent{
		ID: "codex", Name: "老K", DisplayName: "老K", Adapter: "codex", Available: true,
	}); err != nil {
		t.Fatalf("create codex: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, settingAgentCustomNameMigrated); err != nil {
		t.Fatalf("clear migration flag: %v", err)
	}
	_ = s1.Close()

	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen s2: %v", err)
	}
	defer s2.Close()

	rawClaude, err := s2.GetAgent(ctx, "claude")
	if err != nil || rawClaude.CustomName {
		t.Fatalf("untouched claude should keep custom_name=false, got %+v err=%v", rawClaude, err)
	}
	rawCodex, err := s2.GetAgent(ctx, "codex")
	if err != nil || !rawCodex.CustomName {
		t.Fatalf("pre-renamed codex should migrate to custom_name=true, got %+v err=%v", rawCodex, err)
	}

	// Cat Cafe resolution (zh-CN): untouched claude -> 宪宪, custom codex -> 老K.
	resolvedCat, err := s2.ListResolvedAgents(ctx)
	if err != nil || len(resolvedCat) != 2 {
		t.Fatalf("ListResolvedAgents(catcafe): %+v err=%v", resolvedCat, err)
	}
	if resolvedCat[0].DisplayName != "宪宪" || resolvedCat[0].Name != "宪宪" {
		t.Fatalf("expected claude resolved to 宪宪 in catcafe zh-CN, got %+v", resolvedCat[0])
	}
	if resolvedCat[1].DisplayName != "老K" {
		t.Fatalf("expected custom codex to remain 老K in catcafe, got %+v", resolvedCat[1])
	}

	// Implicit mention aliases should cover 宪宪, Clover, and Claude for non-custom agent, and empty for custom.
	impClaude := ImplicitMentionAliases(resolvedCat[0])
	if len(impClaude) < 3 || impClaude[0] != "宪宪" || impClaude[1] != "Clover" || impClaude[2] != "Claude" {
		t.Fatalf("unexpected implicit aliases for claude: %v", impClaude)
	}
	if impCodex := ImplicitMentionAliases(resolvedCat[1]); len(impCodex) != 0 {
		t.Fatalf("expected no implicit aliases for custom-named codex, got %v", impCodex)
	}

	// Switch locale to English in catcafe: claude -> Clover, custom codex stays 老K.
	if err := s2.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatalf("SetLocalePref(en): %v", err)
	}
	resolvedEn, err := s2.ListResolvedAgents(ctx)
	if err != nil {
		t.Fatalf("ListResolvedAgents(catcafe/en): %v", err)
	}
	if resolvedEn[0].DisplayName != "Clover" || resolvedEn[0].Name != "Clover" {
		t.Fatalf("expected claude resolved to Clover in catcafe en, got %+v", resolvedEn[0])
	}
	if resolvedEn[1].DisplayName != "老K" {
		t.Fatalf("expected custom codex to remain 老K in catcafe en, got %+v", resolvedEn[1])
	}

	// Switch to minimal: claude -> Claude, codex stays 老K.
	if err := s2.SetUIStyle(ctx, UIStyleMinimal); err != nil {
		t.Fatalf("SetUIStyle(minimal): %v", err)
	}
	resolvedMin, err := s2.ListResolvedAgents(ctx)
	if err != nil {
		t.Fatalf("ListResolvedAgents(minimal): %v", err)
	}
	if resolvedMin[0].DisplayName != "Claude" || resolvedMin[0].Name != "Claude" {
		t.Fatalf("expected claude resolved to Claude in minimal, got %+v", resolvedMin[0])
	}
	if resolvedMin[1].DisplayName != "老K" {
		t.Fatalf("expected custom codex to stay 老K in minimal, got %+v", resolvedMin[1])
	}

	// Invalid style / locale must fail.
	if err := s2.SetUIStyle(ctx, UIStyle("invalid")); err == nil {
		t.Fatal("expected error for invalid ui style")
	}
	if err := s2.SetLocalePref(ctx, i18n.LocalePref("fr")); err == nil {
		t.Fatal("expected error for invalid locale")
	}
}

func TestReconcileAgentNamesForStyleAndLocale(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "reconcile.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	// Seed two legacy default-following codex members plus one custom member named "Codex".
	for _, a := range []Agent{
		{ID: "codex-1", Name: "Codex", DisplayName: "Codex", CustomName: false, Adapter: "codex", Available: true},
		{ID: "codex-2", Name: "Codex", DisplayName: "Codex", CustomName: false, Adapter: "codex", Available: true},
		{ID: "custom-codex", Name: "Codex", DisplayName: "Codex", CustomName: true, Adapter: "claude", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatalf("create %s: %v", a.ID, err)
		}
	}

	changed, err := st.ReconcileAgentNamesForStyleAndLocale(ctx, UIStyleMinimal, i18n.LocaleZhCN)
	if err != nil {
		t.Fatalf("reconcile minimal: %v", err)
	}
	if len(changed) != 2 {
		t.Fatalf("expected both colliding default codex agents to be reconciled, got %+v", changed)
	}

	all, err := st.ListAgents(ctx)
	if err != nil {
		t.Fatalf("list agents: %v", err)
	}
	resolved := ResolveAgentsForStyleAndLocale(all, UIStyleMinimal, i18n.LocaleZhCN)
	byID := map[string]Agent{}
	seen := map[string]bool{}
	for _, a := range resolved {
		byID[a.ID] = a
		k := NormalizeAgentNameKey(a.DisplayName)
		if seen[k] {
			t.Fatalf("duplicate resolved name %q after reconcile: %+v", a.DisplayName, resolved)
		}
		seen[k] = true
	}
	if byID["custom-codex"].DisplayName != "Codex" {
		t.Fatalf("custom member must keep Codex, got %+v", byID["custom-codex"])
	}
	if byID["codex-1"].DisplayName != "Codex 2" || !byID["codex-1"].CustomName {
		t.Fatalf("expected codex-1 -> Codex 2 (customName=true), got %+v", byID["codex-1"])
	}
	if byID["codex-2"].DisplayName != "Codex 3" || !byID["codex-2"].CustomName {
		t.Fatalf("expected codex-2 -> Codex 3 (customName=true), got %+v", byID["codex-2"])
	}
}
