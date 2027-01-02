package server

import (
	"context"
	"net/http"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPatchAgentPartialMergePreservesOmittedFieldsAndRouting(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	srv, st, _, _ := newTestServer(t)
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(tmp, "accounts.json")))
	h := srv.Handler()

	var accCreated struct {
		Account accounts.AccountView `json:"account"`
	}
	postJSON(t, h, "/api/v1/accounts/claude-token", `{"token":"sk-ant-oat01-PartialPatchTestToken123","alias":"测试账号"}`, http.StatusCreated, &accCreated)
	claudeAccountID := accCreated.Account.ID

	ctx := context.Background()
	target, err := st.CreateAgent(ctx, store.Agent{
		ID: "member-target", Name: "测试成员", DisplayName: "测试成员", CustomName: true,
		Avatar: "cat-avatar-1", Color: "#123456", Adapter: "claude", AccountID: claudeAccountID,
		Model: "claude-sonnet-4-6", ReasoningEffort: "low", Aliases: []string{"别名", "小测"}, Available: true,
		Profile: store.AgentProfile{Summary: "严谨审校手", Strengths: "边界测试", Cautions: "不跳过验证", AutoUpdate: true, Version: 3},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "member-other", Name: "兜底成员", DisplayName: "兜底成员", CustomName: true, Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "路由回归话题", Status: store.TopicIdle, LeadAgentID: target.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}

	patchAgent := func(body string) store.Agent {
		t.Helper()
		var out store.Agent
		patchJSON(t, h, "/api/v1/agents/"+target.ID, body, &out)
		return out
	}
	previewTargets := func() []string {
		t.Helper()
		var dec struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
		}
		postJSON(t, h, "/api/v1/topics/"+topic.ID+"/routing/preview", `{"content":"帮我看一下这个问题"}`, http.StatusOK, &dec)
		return dec.TargetAgentIDs
	}

	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("before PATCH expected routing to %q, got %v", target.ID, got)
	}

	// 1. Partial displayName PATCH keeps all omitted fields & routing intact.
	afterRename := patchAgent(`{"displayName":"测试成员-改名"}`)
	if afterRename.DisplayName != "测试成员-改名" || afterRename.Name != "测试成员" || !afterRename.CustomName ||
		!afterRename.Available || afterRename.Model != "claude-sonnet-4-6" || afterRename.ReasoningEffort != "low" ||
		!reflect.DeepEqual(afterRename.Aliases, []string{"别名", "小测"}) || afterRename.Avatar != "cat-avatar-1" ||
		afterRename.Color != "#123456" || afterRename.Adapter != "claude" || afterRename.AccountID != claudeAccountID ||
		afterRename.Profile.Summary != "严谨审校手" || afterRename.Profile.Strengths != "边界测试" || afterRename.Profile.Version != 3 {
		t.Fatalf("partial displayName PATCH clobbered omitted fields: %+v", afterRename)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after displayName PATCH expected routing to %q, got %v", target.ID, got)
	}

	// 2. Empty PATCH {} is a strict no-op.
	afterEmpty := patchAgent(`{}`)
	if afterEmpty.DisplayName != "测试成员-改名" || !afterEmpty.Available || afterEmpty.Model != "claude-sonnet-4-6" ||
		afterEmpty.ReasoningEffort != "low" || !reflect.DeepEqual(afterEmpty.Aliases, []string{"别名", "小测"}) ||
		afterEmpty.Avatar != "cat-avatar-1" || afterEmpty.AccountID != claudeAccountID || afterEmpty.Profile.Summary != "严谨审校手" {
		t.Fatalf("empty PATCH {} altered fields: %+v", afterEmpty)
	}

	// 3. ADR 019: routine PATCH carrying profile must NOT overwrite profile_json or Version.
	afterProfileAttempt := patchAgent(`{"displayName":"测试成员-二次改名","profile":{"summary":"恶意覆盖","strengths":"覆盖"}}`)
	if afterProfileAttempt.DisplayName != "测试成员-二次改名" ||
		afterProfileAttempt.Profile.Summary != "严谨审校手" || afterProfileAttempt.Profile.Strengths != "边界测试" || afterProfileAttempt.Profile.Version != 3 {
		t.Fatalf("ADR 019 violation: routine PATCH overwrote profile: %+v", afterProfileAttempt.Profile)
	}

	// 4. Explicit clearing works and routes away when available=false.
	afterClear := patchAgent(`{"model":"","reasoningEffort":"","aliases":[],"avatar":"","accountId":"","available":false}`)
	if afterClear.Model != "" || afterClear.ReasoningEffort != "" || len(afterClear.Aliases) != 0 ||
		afterClear.Avatar != "" || afterClear.AccountID != "" || afterClear.Available ||
		afterClear.DisplayName != "测试成员-二次改名" || afterClear.Color != "#123456" || afterClear.Profile.Summary != "严谨审校手" {
		t.Fatalf("explicit clear mismatch: %+v", afterClear)
	}
	if got := previewTargets(); len(got) != 1 || got[0] == target.ID {
		t.Fatalf("after available=false expected fallback away from %q, got %v", target.ID, got)
	}

	// 5. Re-enabling available=true does not resurrect cleared fields and restores lead routing.
	afterReenable := patchAgent(`{"available":true}`)
	if !afterReenable.Available || afterReenable.Model != "" || len(afterReenable.Aliases) != 0 || afterReenable.AccountID != "" {
		t.Fatalf("re-enabling available altered cleared fields: %+v", afterReenable)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after re-enabling expected routing back to %q, got %v", target.ID, got)
	}
}

func TestPatchAgentSwitchAdapterClearsStaleAccountAndTierWhilePreservingOtherFields(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	srv, st, _, _ := newTestServer(t)
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(tmp, "accounts.json")))
	h := srv.Handler()

	var accCreated struct {
		Account accounts.AccountView `json:"account"`
	}
	postJSON(t, h, "/api/v1/accounts/claude-token", `{"token":"sk-ant-oat01-AdapterSwitchToken456","alias":"Claude 号"}`, http.StatusCreated, &accCreated)

	ag, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "switch-member", Name: "切换测试", DisplayName: "切换测试", CustomName: true,
		Avatar: "cat-2", Color: "#654321", Adapter: "claude", AccountID: accCreated.Account.ID,
		Model: "claude-sonnet-4-6", ReasoningEffort: "high", Aliases: []string{"小切"}, Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	var switched, switched2 store.Agent
	patchJSON(t, h, "/api/v1/agents/"+ag.ID, `{"adapter":"codex","codexServiceTier":"priority"}`, &switched)
	if switched.Adapter != "codex" || switched.AccountID != "" || switched.CodexServiceTier != "priority" ||
		!switched.Available || switched.Avatar != "cat-2" || switched.Model != "claude-sonnet-4-6" ||
		switched.ReasoningEffort != "high" || !reflect.DeepEqual(switched.Aliases, []string{"小切"}) {
		t.Fatalf("unexpected state after switch to codex: %+v", switched)
	}

	patchJSON(t, h, "/api/v1/agents/"+ag.ID, `{"adapter":"mock"}`, &switched2)
	if switched2.Adapter != "mock" || switched2.CodexServiceTier != "" || !switched2.Available {
		t.Fatalf("unexpected state after switch to mock: %+v", switched2)
	}
}

func TestAgentServiceTierHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)
	h := srv.Handler()
	send := func(method, path, body string, want int, wantTier string) {
		t.Helper()
		var a store.Agent
		var dst any
		if want < 400 {
			dst = &a
		}
		doJSON(t, h, method, "/api/v1/agents"+path, body, want, dst)
		if want < 400 && a.CodexServiceTier != wantTier {
			t.Fatalf("%s %s tier=%q want %q", method, path, a.CodexServiceTier, wantTier)
		}
	}
	send(http.MethodPost, "", `{"name":"test","adapter":"codex","codexServiceTier":"fast"}`, http.StatusBadRequest, "")
	send(http.MethodPost, "", `{"id":"speed","name":"test","adapter":"codex","codexServiceTier":"priority"}`, http.StatusCreated, "priority")
	send(http.MethodPatch, "/speed", `{"available":true}`, http.StatusOK, "priority")
	send(http.MethodPatch, "/speed", `{"codexServiceTier":"fast"}`, http.StatusBadRequest, "")
	send(http.MethodPatch, "/speed", `{"codexServiceTier":""}`, http.StatusOK, "")
	send(http.MethodPatch, "/speed", `{"codexServiceTier":"default"}`, http.StatusOK, "default")
	send(http.MethodPatch, "/speed", `{"adapter":"claude"}`, http.StatusOK, "")
}

func TestAgentClaudeCacheTTLHTTP(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)
	h := srv.Handler()
	send := func(method, path, body string, want int, wantTTL string) store.Agent {
		t.Helper()
		var a store.Agent
		var dst any
		if want < 400 {
			dst = &a
		}
		doJSON(t, h, method, "/api/v1/agents"+path, body, want, dst)
		if want < 400 && a.ClaudeCacheTTL != wantTTL {
			t.Fatalf("%s %s claudeCacheTtl=%q want %q", method, path, a.ClaudeCacheTTL, wantTTL)
		}
		return a
	}
	send(http.MethodPost, "", `{"name":"bad-ttl","adapter":"claude","claudeCacheTtl":"2h"}`, http.StatusBadRequest, "")
	send(http.MethodPost, "", `{"id":"codex-clear","name":"codex-clear","adapter":"codex","claudeCacheTtl":"1h"}`, http.StatusCreated, "")
	send(http.MethodPost, "", `{"id":"cache-cat","name":"cache-cat","adapter":"claude","claudeCacheTtl":"1h"}`, http.StatusCreated, "1h")
	send(http.MethodPatch, "/cache-cat", `{"available":true}`, http.StatusOK, "1h")
	send(http.MethodPatch, "/cache-cat", `{"claudeCacheTtl":"30m"}`, http.StatusBadRequest, "")
	send(http.MethodPatch, "/cache-cat", `{"claudeCacheTtl":"5m"}`, http.StatusOK, "5m")
	send(http.MethodPatch, "/cache-cat", `{"claudeCacheTtl":""}`, http.StatusOK, "")
	multi := send(http.MethodPatch, "/cache-cat", `{"routes":[{"adapter":"claude","model":"opus","claudeCacheTtl":"1h"},{"adapter":"codex","model":"gpt-5","codexServiceTier":"priority","claudeCacheTtl":"5m"}]}`, http.StatusOK, "1h")
	if len(multi.Routes) != 2 || multi.Routes[0].ClaudeCacheTTL != "1h" || multi.Routes[1].ClaudeCacheTTL != "" || multi.Routes[1].CodexServiceTier != "priority" {
		t.Fatalf("unexpected multi-route normalization: %+v", multi.Routes)
	}
	send(http.MethodPatch, "/cache-cat", `{"routes":[{"adapter":"codex"}]}`, http.StatusOK, "")
}

func TestAgentTemplatesRuneLimitsAndToneMatrix(t *testing.T) {
	t.Parallel()
	wantRoles := []string{"general", "pm", "se", "ux", "rd"}
	minimalBannedTokens := []string{"铲屎官", "猫猫", "小猫", "管家猫", "审查猫", "美感猫", "实干猫", "cat ", "cats", "喵", "🐾"}
	specs := runtime.BuiltinSpecs()
	wantAdapters := make([]string, 0, len(specs))
	for _, sp := range specs {
		wantAdapters = append(wantAdapters, sp.ID)
	}

	for _, style := range []store.UIStyle{store.UIStyleMinimal, store.UIStyleCatCafe} {
		for _, loc := range []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn} {
			cat := buildAgentTemplatesCatalog(style, loc)
			if len(cat.Roles) != len(wantRoles) {
				t.Fatalf("%s/%s: got %d roles, want %d", style, loc, len(cat.Roles), len(wantRoles))
			}
			for i, wantID := range wantRoles {
				r := cat.Roles[i]
				if r.ID != wantID {
					t.Fatalf("%s/%s: role[%d].ID = %q, want %q", style, loc, i, r.ID, wantID)
				}
				for _, fc := range []struct {
					name, val string
					max       int
				}{
					{"summary", r.Summary, store.AgentProfileSummaryMaxRunes},
					{"strengths", r.Strengths, store.AgentProfileStrengthsMaxRunes},
					{"cautions", r.Cautions, store.AgentProfileCautionsMaxRunes},
					{"personality", r.Personality, store.AgentProfilePersonalityMaxRunes},
				} {
					if n := utf8.RuneCountInString(fc.val); n == 0 || n > fc.max {
						t.Errorf("%s/%s/%s %s runes=%d out of [1,%d]", style, loc, r.ID, fc.name, n, fc.max)
					}
				}
				if style == store.UIStyleMinimal {
					combined := strings.ToLower(r.Label + " " + r.Summary + " " + r.Strengths + " " + r.Cautions + " " + r.Personality)
					for _, banned := range minimalBannedTokens {
						if strings.Contains(combined, strings.ToLower(banned)) {
							t.Errorf("minimal %s/%s contains cat-persona token %q", loc, r.ID, banned)
						}
					}
				}
			}
			if !slices.Equal(cat.Adapters, wantAdapters) {
				t.Fatalf("%s/%s adapters = %v, want %v", style, loc, cat.Adapters, wantAdapters)
			}
		}
	}
}

func TestGetAgentTemplatesAPIAndADR019ProfileBoundary(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	var catalog AgentTemplatesCatalog
	getJSON(t, h, "/api/v1/agent-templates?style=catcafe&locale=en", &catalog)
	if catalog.Style != store.UIStyleCatCafe || catalog.Locale != i18n.LocaleEn || len(catalog.Roles) != 5 {
		t.Fatalf("unexpected catalog: %+v", catalog)
	}
	for _, qs := range []string{"style=unknown", "locale=en-", "locale=fr-FR"} {
		doJSON(t, h, http.MethodGet, "/api/v1/agent-templates?"+qs, nil, http.StatusBadRequest, nil)
	}

	// POST /agents seeds profile on create; PATCH /agents/{id}/profile updates target fields preserving personality.
	role := catalog.Roles[1]
	var created store.Agent
	postJSON(t, h, "/api/v1/agents", map[string]any{
		"name": "Codex PM", "displayName": "Codex PM", "adapter": "codex", "customName": true, "available": true,
		"profile": map[string]any{
			"summary": role.Summary, "strengths": role.Strengths, "cautions": role.Cautions, "personality": role.Personality, "autoUpdate": true,
		},
	}, http.StatusCreated, &created)
	if created.Profile.Summary != role.Summary || created.Profile.Personality != role.Personality {
		t.Fatalf("expected profile saved on create, got %+v", created.Profile)
	}

	rd := catalog.Roles[4]
	patchJSON(t, h, "/api/v1/agents/"+created.ID+"/profile", map[string]any{
		"summary": rd.Summary, "strengths": rd.Strengths, "cautions": rd.Cautions,
	}, nil)
	afterProfPatch, _ := st.GetAgent(t.Context(), created.ID)
	if afterProfPatch.Profile.Summary != rd.Summary || afterProfPatch.Profile.Personality != role.Personality {
		t.Fatalf("unexpected profile after PATCH: %+v", afterProfPatch.Profile)
	}
}

func TestCreateAgentDefaultsAdapterColorAndDisplayNameOnly(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)

	claudeSpec, ok := runtime.FindSpec("claude")
	if !ok || claudeSpec.Color == "" {
		t.Fatalf("expected builtin claude spec with color")
	}

	var created store.Agent
	postJSON(t, srv.Handler(), "/api/v1/agents", map[string]any{
		"displayName": "审审",
		"adapter":     "claude",
		"available":   true,
		"customName":  true,
		"profile": map[string]any{
			"summary":     "专审 PR",
			"personality": "直爽严谨",
			"autoUpdate":  true,
		},
	}, http.StatusCreated, &created)
	if created.DisplayName != "审审" || created.Name == "" || created.Color != claudeSpec.Color {
		t.Fatalf("unexpected defaults: %+v (want color %q)", created, claudeSpec.Color)
	}
	if created.Profile.Summary != "专审 PR" || created.Profile.Personality != "直爽严谨" || !created.Profile.AutoUpdate {
		t.Fatalf("unexpected profile persisted: %+v", created.Profile)
	}
}
