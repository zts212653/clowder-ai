package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPatchAgentPartialMergePreservesOmittedFieldsAndRouting(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(tmp, "agents-patch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)
	h := srv.Handler()

	// Create a Claude token account so accountId binding is exercised end-to-end.
	accRec := httptest.NewRecorder()
	h.ServeHTTP(accRec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/accounts/claude-token",
		strings.NewReader(`{"token":"sk-ant-oat01-PartialPatchTestToken123","alias":"测试账号"}`),
	))
	if accRec.Code != http.StatusCreated {
		t.Fatalf("create account: status=%d body=%s", accRec.Code, accRec.Body.String())
	}
	var accCreated struct {
		Account accounts.AccountView `json:"account"`
	}
	if err := json.Unmarshal(accRec.Body.Bytes(), &accCreated); err != nil {
		t.Fatalf("decode account: %v", err)
	}
	claudeAccountID := accCreated.Account.ID

	ctx := context.Background()
	target, err := st.CreateAgent(ctx, store.Agent{
		ID:              "member-target",
		Name:            "测试成员",
		DisplayName:     "测试成员",
		CustomName:      true,
		Avatar:          "cat-avatar-1",
		Color:           "#123456",
		Adapter:         "claude",
		AccountID:       claudeAccountID,
		Model:           "claude-sonnet-4-6",
		ReasoningEffort: "low",
		Aliases:         []string{"别名", "小测"},
		Available:       true,
		Profile: store.AgentProfile{
			Summary:    "严谨审校手",
			Strengths:  "边界测试",
			Cautions:   "不跳过验证",
			AutoUpdate: true,
		},
	})
	if err != nil {
		t.Fatalf("create target agent: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "member-other",
		Name:        "兜底成员",
		DisplayName: "兜底成员",
		CustomName:  true,
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("create fallback agent: %v", err)
	}

	topic, err := st.CreateTopic(ctx, store.Topic{
		Title:       "路由回归话题",
		Status:      store.TopicIdle,
		LeadAgentID: target.ID,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	patchAgent := func(body string) store.Agent {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+target.ID, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("PATCH %s failed: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
		var out store.Agent
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode agent: %v", err)
		}
		return out
	}

	previewTargets := func() []string {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+topic.ID+"/routing/preview", bytes.NewBufferString(`{"content":"帮我看一下这个问题"}`))
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("routing preview failed: status=%d body=%s", rec.Code, rec.Body.String())
		}
		var dec struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &dec); err != nil {
			t.Fatalf("decode routing preview: %v", err)
		}
		return dec.TargetAgentIDs
	}

	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("before PATCH expected routing to %q, got %v", target.ID, got)
	}

	// 1. PATCH with only displayName must keep all omitted fields intact and keep routing on target.
	afterRename := patchAgent(`{"displayName":"测试成员-改名"}`)
	if afterRename.DisplayName != "测试成员-改名" {
		t.Fatalf("expected displayName updated, got %q", afterRename.DisplayName)
	}
	if afterRename.Name != "测试成员" || !afterRename.CustomName {
		t.Fatalf("expected name/customName preserved, got name=%q customName=%v", afterRename.Name, afterRename.CustomName)
	}
	if !afterRename.Available ||
		afterRename.Model != "claude-sonnet-4-6" ||
		afterRename.ReasoningEffort != "low" ||
		!reflect.DeepEqual(afterRename.Aliases, []string{"别名", "小测"}) ||
		afterRename.Avatar != "cat-avatar-1" ||
		afterRename.Color != "#123456" ||
		afterRename.Adapter != "claude" ||
		afterRename.AccountID != claudeAccountID {
		t.Fatalf("partial displayName PATCH clobbered omitted fields: %+v", afterRename)
	}
	if afterRename.Profile.Summary != "严谨审校手" || afterRename.Profile.Strengths != "边界测试" {
		t.Fatalf("partial displayName PATCH altered profile: %+v", afterRename.Profile)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after displayName PATCH expected routing to stay on %q, got %v", target.ID, got)
	}

	// 2. PATCH with empty object {} must be a strict no-op.
	afterEmpty := patchAgent(`{}`)
	if afterEmpty.DisplayName != "测试成员-改名" ||
		!afterEmpty.Available ||
		afterEmpty.Model != "claude-sonnet-4-6" ||
		afterEmpty.ReasoningEffort != "low" ||
		!reflect.DeepEqual(afterEmpty.Aliases, []string{"别名", "小测"}) ||
		afterEmpty.Avatar != "cat-avatar-1" ||
		afterEmpty.AccountID != claudeAccountID ||
		afterEmpty.Profile.Summary != "严谨审校手" {
		t.Fatalf("empty PATCH {} altered fields: %+v", afterEmpty)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after empty PATCH {} expected routing to stay on %q, got %v", target.ID, got)
	}

	// 3. ADR 019: routine PATCH carrying profile must NOT overwrite profile_json while applying valid fields.
	afterProfileAttempt := patchAgent(`{"displayName":"测试成员-二次改名","profile":{"summary":"恶意覆盖","strengths":"覆盖"}}`)
	if afterProfileAttempt.DisplayName != "测试成员-二次改名" {
		t.Fatalf("expected displayName updated, got %q", afterProfileAttempt.DisplayName)
	}
	if afterProfileAttempt.Profile.Summary != "严谨审校手" || afterProfileAttempt.Profile.Strengths != "边界测试" {
		t.Fatalf("ADR 019 violation: routine PATCH overwrote profile: %+v", afterProfileAttempt.Profile)
	}

	// 4. Explicit clearing of fields must still work.
	afterClear := patchAgent(`{"model":"","reasoningEffort":"","aliases":[],"avatar":"","accountId":"","available":false}`)
	if afterClear.Model != "" ||
		afterClear.ReasoningEffort != "" ||
		len(afterClear.Aliases) != 0 ||
		afterClear.Avatar != "" ||
		afterClear.AccountID != "" ||
		afterClear.Available {
		t.Fatalf("explicit clear fields did not take effect: %+v", afterClear)
	}
	if afterClear.DisplayName != "测试成员-二次改名" || afterClear.Color != "#123456" || afterClear.Profile.Summary != "严谨审校手" {
		t.Fatalf("explicit clear altered unrelated fields: %+v", afterClear)
	}
	// Since available was explicitly set to false, routing must now fall back away from target to another available agent.
	if got := previewTargets(); len(got) != 1 || got[0] == target.ID {
		t.Fatalf("after explicit available=false expected fallback routing away from %q, got %v", target.ID, got)
	}

	// 5. Partial PATCH restoring available=true must not resurrect cleared fields and restores lead routing.
	afterReenable := patchAgent(`{"available":true}`)
	if !afterReenable.Available || afterReenable.Model != "" || len(afterReenable.Aliases) != 0 || afterReenable.AccountID != "" {
		t.Fatalf("re-enabling available altered cleared fields: %+v", afterReenable)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after re-enabling available expected routing back to %q, got %v", target.ID, got)
	}
}

func TestPatchAgentSwitchAdapterClearsStaleAccountAndTierWhilePreservingOtherFields(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(tmp, "agents-adapter-switch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)
	h := srv.Handler()

	accRec := httptest.NewRecorder()
	h.ServeHTTP(accRec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/accounts/claude-token",
		strings.NewReader(`{"token":"sk-ant-oat01-AdapterSwitchToken456","alias":"Claude 号"}`),
	))
	if accRec.Code != http.StatusCreated {
		t.Fatalf("create account: status=%d body=%s", accRec.Code, accRec.Body.String())
	}
	var accCreated struct {
		Account accounts.AccountView `json:"account"`
	}
	if err := json.Unmarshal(accRec.Body.Bytes(), &accCreated); err != nil {
		t.Fatalf("decode account: %v", err)
	}

	ctx := context.Background()
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID:              "switch-member",
		Name:            "切换测试",
		DisplayName:     "切换测试",
		CustomName:      true,
		Avatar:          "cat-2",
		Color:           "#654321",
		Adapter:         "claude",
		AccountID:       accCreated.Account.ID,
		Model:           "claude-sonnet-4-6",
		ReasoningEffort: "high",
		Aliases:         []string{"小切"},
		Available:       true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	// Switch adapter from claude -> codex with a partial PATCH; stale Claude accountId must clear,
	// while available/model/reasoningEffort/aliases/avatar remain preserved.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag.ID, strings.NewReader(`{"adapter":"codex","codexServiceTier":"priority"}`))
	req.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("switch to codex failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	var switched store.Agent
	if err := json.Unmarshal(rec.Body.Bytes(), &switched); err != nil {
		t.Fatalf("decode switched: %v", err)
	}
	if switched.Adapter != "codex" || switched.AccountID != "" || switched.CodexServiceTier != "priority" {
		t.Fatalf("unexpected adapter/account/tier after switch to codex: %+v", switched)
	}
	if !switched.Available || switched.Avatar != "cat-2" || switched.Model != "claude-sonnet-4-6" || switched.ReasoningEffort != "high" || !reflect.DeepEqual(switched.Aliases, []string{"小切"}) {
		t.Fatalf("switching adapter clobbered unrelated fields: %+v", switched)
	}

	// Switch away from codex -> mock with only {"adapter":"mock"}: codexServiceTier must clear while available stays true.
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag.ID, strings.NewReader(`{"adapter":"mock"}`))
	req2.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("switch to mock failed: status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	var switched2 store.Agent
	if err := json.Unmarshal(rec2.Body.Bytes(), &switched2); err != nil {
		t.Fatalf("decode switched2: %v", err)
	}
	if switched2.Adapter != "mock" || switched2.CodexServiceTier != "" || !switched2.Available {
		t.Fatalf("unexpected state after switch to mock: %+v", switched2)
	}
}

type organizeHookRunner struct {
	fn func(ctx context.Context, req runtime.RunRequest)
}

func (r *organizeHookRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	if r.fn != nil {
		r.fn(ctx, req)
	}
	ch := make(chan runtime.Event, 2)
	ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "done"}
	ch <- runtime.Event{Kind: runtime.EventDone}
	close(ch)
	return organizeHookHandle{ch: ch}, nil
}

type organizeHookHandle struct {
	ch <-chan runtime.Event
}

func (h organizeHookHandle) Events() <-chan runtime.Event { return h.ch }
func (h organizeHookHandle) Steer(ctx context.Context, text string, attachments ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

func TestAgentProfileHTTPEndpointAndLockGate(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "profile.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ag, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	// 1. Agent updates unlocked profile -> 200 OK.
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{
		"summary": "严谨审校手",
		"strengths": "擅长边界条件与回归审查",
		"cautions": "防过度设计",
		"sources": ["PR #14 审查"],
		"byAgent": true
	}`))
	req.Header.Set("X-Clowder-Actor", "agent")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PATCH profile: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var updated store.Agent
	if err := json.NewDecoder(resp.Body).Decode(&updated); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if updated.Profile.Summary != "严谨审校手" || !updated.Profile.AutoUpdate {
		t.Fatalf("unexpected profile: %+v", updated.Profile)
	}

	// 2. Routine PATCH /api/v1/agents/{id} preserves profile.
	cfgReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID, bytes.NewBufferString(`{
		"model": "gpt-6.3-astra",
		"available": true
	}`))
	cfgResp, err := http.DefaultClient.Do(cfgReq)
	if err != nil {
		t.Fatalf("PATCH agent config: %v", err)
	}
	defer cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on config patch, got %d", cfgResp.StatusCode)
	}
	var afterCfg store.Agent
	if err := json.NewDecoder(cfgResp.Body).Decode(&afterCfg); err != nil {
		t.Fatalf("decode cfg: %v", err)
	}
	if afterCfg.Profile.Summary != "严谨审校手" || afterCfg.Model != "gpt-6.3-astra" {
		t.Fatalf("expected config patch to keep profile intact, got %+v", afterCfg)
	}

	// 3. Human locks profile -> 200 OK.
	lockReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{"autoUpdate":false}`))
	lockResp, err := http.DefaultClient.Do(lockReq)
	if err != nil {
		t.Fatalf("lock: %v", err)
	}
	lockResp.Body.Close()
	if lockResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on lock, got %d", lockResp.StatusCode)
	}

	// 4. Agent tries to overwrite locked profile (even trying to flip autoUpdate) -> 423 Locked.
	agentReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewBufferString(`{"summary":"强改","autoUpdate":true}`))
	agentReq.Header.Set("X-Clowder-Actor", "agent")
	agentResp, err := http.DefaultClient.Do(agentReq)
	if err != nil {
		t.Fatalf("locked agent patch: %v", err)
	}
	agentResp.Body.Close()
	if agentResp.StatusCode != http.StatusLocked {
		t.Fatalf("expected 423 Locked, got %d", agentResp.StatusCode)
	}
}

func TestAgentProfileHTTPUpdateRecordedInOrganizeSummary(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "profile-org.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	hook := &organizeHookRunner{}
	reg.Register("mock", hook)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := companion.NewManager(filepath.Join(dir, "companion"), st, eng, reg)
	srv.SetCompanionManager(mgr)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "deepseek", Name: "DeepSeek", DisplayName: "DeepSeek", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("CreateAgent deepseek: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("CreateAgent codex: %v", err)
	}
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "回归测试", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderUser,
		SenderName: "用户",
		Content:    "Codex 修单测非常稳",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}

	// Pass 1: agent updates codex profile via HTTP -> counted in organize summary.
	hook.fn = func(ctx context.Context, req runtime.RunRequest) {
		patchReq, _ := http.NewRequestWithContext(ctx, http.MethodPatch, ts.URL+"/api/v1/agents/codex/profile", bytes.NewBufferString(`{
			"summary": "单测与回归修复主力",
			"sources": ["回归测试"]
		}`))
		patchReq.Header.Set("X-Clowder-Actor", "agent")
		resp, err := http.DefaultClient.Do(patchReq)
		if err != nil {
			t.Errorf("agent profile PATCH: %v", err)
			return
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Errorf("expected 200, got %d", resp.StatusCode)
		}
	}
	res1, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("OrganizeNow #1: %v", err)
	}
	if len(res1.UpdatedProfileIDs) != 1 || res1.UpdatedProfileIDs[0] != "codex" {
		t.Fatalf("expected UpdatedProfileIDs=[codex], got %+v", res1.UpdatedProfileIDs)
	}
	if !strings.Contains(res1.Summary, "1 份画像") && !strings.Contains(res1.Summary, "1 profile") {
		t.Fatalf("expected summary to report profile update, got %q", res1.Summary)
	}

	// Pass 2: agent sends identical no-op profile payload -> must NOT inflate profile count.
	res2, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("OrganizeNow #2: %v", err)
	}
	if len(res2.UpdatedProfileIDs) != 0 {
		t.Fatalf("expected no-op duplicate write not to be counted, got %+v", res2.UpdatedProfileIDs)
	}

	// Pass 3: agent clears profile -> must NOT count clearing as a profile update.
	hook.fn = func(ctx context.Context, req runtime.RunRequest) {
		clearReq, _ := http.NewRequestWithContext(ctx, http.MethodPatch, ts.URL+"/api/v1/agents/codex/profile", bytes.NewBufferString(`{"clear":true}`))
		clearReq.Header.Set("X-Clowder-Actor", "agent")
		resp, err := http.DefaultClient.Do(clearReq)
		if err != nil {
			t.Errorf("agent profile clear PATCH: %v", err)
			return
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Errorf("expected 200 on clear, got %d", resp.StatusCode)
		}
	}
	res3, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("OrganizeNow #3: %v", err)
	}
	if len(res3.UpdatedProfileIDs) != 0 {
		t.Fatalf("expected clear operation not to be counted as profile update, got %+v", res3.UpdatedProfileIDs)
	}
}

func TestAgentServiceTierHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "tier.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	h := srv.Handler()
	send := func(method, path, body string, status int, want string) {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/agents"+path, strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if status < 400 {
			var a store.Agent
			if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil || a.CodexServiceTier != want {
				t.Fatal(w.Body, err)
			}
		}
	}
	send("POST", "", `{"name":"test","adapter":"codex","codexServiceTier":"fast"}`, 400, "")
	send("POST", "", `{"id":"speed","name":"test","adapter":"codex","codexServiceTier":"priority"}`, 201, "priority")
	send("PATCH", "/speed", `{"available":true}`, 200, "priority")
	send("PATCH", "/speed", `{"codexServiceTier":"fast"}`, 400, "")
	send("PATCH", "/speed", `{"codexServiceTier":""}`, 200, "")
	send("PATCH", "/speed", `{"codexServiceTier":"default"}`, 200, "default")
	send("PATCH", "/speed", `{"adapter":"claude"}`, 200, "")
}

func TestAgentTemplatesRuneLimitsAndToneMatrix(t *testing.T) {
	t.Parallel()
	styles := []store.UIStyle{store.UIStyleMinimal, store.UIStyleCatCafe}
	locales := []i18n.Locale{i18n.LocaleZhCN, i18n.LocaleEn}
	wantRoles := []string{"general", "pm", "se", "ux", "rd"}
	minimalBannedTokens := []string{"铲屎官", "猫猫", "小猫", "管家猫", "审查猫", "美感猫", "实干猫", "cat ", "cats", "喵", "🐾"}

	for _, style := range styles {
		for _, loc := range locales {
			cat := buildAgentTemplatesCatalog(style, loc)
			if len(cat.Roles) != len(wantRoles) {
				t.Fatalf("%s/%s: got %d roles, want %d", style, loc, len(cat.Roles), len(wantRoles))
			}
			for i, wantID := range wantRoles {
				r := cat.Roles[i]
				if r.ID != wantID {
					t.Fatalf("%s/%s: role[%d].ID = %q, want %q", style, loc, i, r.ID, wantID)
				}
				if got := utf8.RuneCountInString(r.Summary); got == 0 || got > store.AgentProfileSummaryMaxRunes {
					t.Errorf("%s/%s/%s summary runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfileSummaryMaxRunes, r.Summary)
				}
				if got := utf8.RuneCountInString(r.Strengths); got == 0 || got > store.AgentProfileStrengthsMaxRunes {
					t.Errorf("%s/%s/%s strengths runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfileStrengthsMaxRunes, r.Strengths)
				}
				if got := utf8.RuneCountInString(r.Cautions); got == 0 || got > store.AgentProfileCautionsMaxRunes {
					t.Errorf("%s/%s/%s cautions runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfileCautionsMaxRunes, r.Cautions)
				}
				if got := utf8.RuneCountInString(r.Personality); got == 0 || got > store.AgentProfilePersonalityMaxRunes {
					t.Errorf("%s/%s/%s personality runes=%d out of [1,%d]: %q", style, loc, r.ID, got, store.AgentProfilePersonalityMaxRunes, r.Personality)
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

			specs := runtime.BuiltinSpecs()
			wantAdapters := make([]string, 0, len(specs))
			for _, sp := range specs {
				wantAdapters = append(wantAdapters, sp.ID)
			}
			if !slices.Equal(cat.Adapters, wantAdapters) {
				t.Fatalf("%s/%s adapters = %v, want BuiltinSpecs %v", style, loc, cat.Adapters, wantAdapters)
			}
		}
	}
}

func TestGetAgentTemplatesAPIAndADR019ProfileBoundary(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "templates.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	// 1. Read-only GET /api/v1/agent-templates with explicit style/locale overrides.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/agent-templates?style=catcafe&locale=en", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/agent-templates status=%d body=%s", rec.Code, rec.Body.String())
	}
	var catalog AgentTemplatesCatalog
	if err := json.Unmarshal(rec.Body.Bytes(), &catalog); err != nil {
		t.Fatal(err)
	}
	if catalog.Style != store.UIStyleCatCafe || catalog.Locale != i18n.LocaleEn {
		t.Fatalf("unexpected style/locale: %+v", catalog)
	}
	if len(catalog.Roles) != 5 || catalog.Presets == nil || len(catalog.Presets) != 0 {
		t.Fatalf("unexpected catalog counts: roles=%d presets=%d", len(catalog.Roles), len(catalog.Presets))
	}

	// Reject invalid query params.
	for _, qs := range []string{"style=unknown", "locale=en-", "locale=fr-FR"} {
		req = httptest.NewRequest(http.MethodGet, "/api/v1/agent-templates?"+qs, nil)
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", qs, rec.Code)
		}
	}

	// 2. ADR 019: POST /api/v1/agents may seed profile on create.
	role := catalog.Roles[1] // PM
	createBody, _ := json.Marshal(map[string]any{
		"name":        "Codex PM",
		"displayName": "Codex PM",
		"adapter":     "codex",
		"customName":  true,
		"available":   true,
		"profile": map[string]any{
			"summary":     role.Summary,
			"strengths":   role.Strengths,
			"cautions":    role.Cautions,
			"personality": role.Personality,
			"autoUpdate":  true,
		},
	})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/agents", bytes.NewReader(createBody))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/agents status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created store.Agent
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Profile.Summary != role.Summary || created.Profile.Personality != role.Personality {
		t.Fatalf("expected profile saved on create, got %+v", created.Profile)
	}

	// 3. ADR 019: PATCH /api/v1/agents/{id} MUST NOT overwrite profile_json.
	sneakyPatch := `{"displayName":"Codex PM","customName":true,"profile":{"summary":"OVERWRITTEN"}}`
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+created.ID, strings.NewReader(sneakyPatch))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/v1/agents/{id} status=%d body=%s", rec.Code, rec.Body.String())
	}
	afterAgentPatch, _ := st.GetAgent(t.Context(), created.ID)
	if afterAgentPatch.Profile.Summary != role.Summary {
		t.Fatalf("ADR 019 violation: PATCH /api/v1/agents/{id} overwrote profile summary to %q", afterAgentPatch.Profile.Summary)
	}

	// 4. ADR 019: PATCH /api/v1/agents/{id}/profile updates target fields while preserving personality.
	rd := catalog.Roles[4] // RD
	profBody, _ := json.Marshal(map[string]any{
		"summary":   rd.Summary,
		"strengths": rd.Strengths,
		"cautions":  rd.Cautions,
	})
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+created.ID+"/profile", bytes.NewReader(profBody))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/v1/agents/{id}/profile status=%d body=%s", rec.Code, rec.Body.String())
	}
	afterProfPatch, _ := st.GetAgent(t.Context(), created.ID)
	if afterProfPatch.Profile.Summary != rd.Summary {
		t.Fatalf("expected updated summary %q, got %q", rd.Summary, afterProfPatch.Profile.Summary)
	}
	if afterProfPatch.Profile.Personality != role.Personality {
		t.Fatalf("expected personality preserved %q, got %q", role.Personality, afterProfPatch.Profile.Personality)
	}
}
