package server

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentProfileHistoryAndRestoreHTTP(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "codex", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true,
	})
	h := srv.Handler()
	profilePath := "/api/v1/agents/codex/profile"

	// 1. Human edit v0 -> v1; response must never leak history.
	var v1 store.Agent
	rec1 := patchJSON(t, h, profilePath, map[string]any{
		"summary": "审校把关手", "strengths": "边界检查", "cautions": "不许跳过验证", "expectedVersion": 0,
	}, &v1)
	if v1.Profile.Version != 1 || v1.Profile.Summary != "审校把关手" || strings.Contains(rec1.Body.String(), `"history"`) {
		t.Fatalf("unexpected v1: %+v body=%s", v1.Profile, rec1.Body.String())
	}

	// 2. Stale baseline returns 409 with current state (without history).
	var conflict struct {
		CurrentVersion int64              `json:"currentVersion"`
		CurrentProfile store.AgentProfile `json:"currentProfile"`
	}
	doJSON(t, h, http.MethodPatch, profilePath, map[string]any{"summary": "过期覆盖", "expectedVersion": 0}, http.StatusConflict, &conflict)
	if conflict.CurrentVersion != 1 || conflict.CurrentProfile.Summary != "审校把关手" || len(conflict.CurrentProfile.History) != 0 {
		t.Fatalf("unexpected conflict payload: %+v", conflict)
	}

	// 3. Pin field & edit moments; agent writes touching pinned/unlock/repin return 423.
	var pinned, withMoments, locked, edited store.Agent
	patchJSON(t, h, profilePath, map[string]any{"pinnedFields": []string{"cautions"}, "expectedVersion": v1.Profile.Version}, &pinned)
	if pinned.Profile.Version <= v1.Profile.Version {
		t.Fatalf("expected pin change version bump, got %d", pinned.Profile.Version)
	}
	patchJSON(t, h, profilePath, map[string]any{"moments": "珍贵相处片段", "expectedVersion": pinned.Profile.Version}, &withMoments)
	for _, payload := range []map[string]any{
		{"cautions": "被改写"},
		{"clear": true},
		{"autoUpdate": true},
		{"pinnedFields": []string{}},
	} {
		doJSON(t, h, http.MethodPatch, profilePath, payload, http.StatusLocked, nil, withActor("agent"))
	}

	// 4. Lock profile -> agent trying to overwrite + self-unlock returns 423; human edit before restore is snapshotted.
	patchJSON(t, h, profilePath, map[string]any{"autoUpdate": false, "expectedVersion": withMoments.Profile.Version}, &locked)
	doJSON(t, h, http.MethodPatch, profilePath, map[string]any{"summary": "强改", "autoUpdate": true}, http.StatusLocked, nil, withActor("agent"))
	patchJSON(t, h, profilePath, map[string]any{"summary": "手改摘要", "expectedVersion": locked.Profile.Version}, &edited)

	// 4b. Public agent list strips history; dedicated history endpoint returns it.
	if listRec := getJSON(t, h, "/api/v1/agents", nil, withActor("agent")); strings.Contains(listRec.Body.String(), `"history"`) {
		t.Fatalf("public agent list leaked history")
	}
	var view store.ProfileHistoryView
	getJSON(t, h, profilePath+"/history", &view)
	if view.Version != edited.Profile.Version || len(view.History) != 2 {
		t.Fatalf("unexpected history view: %+v", view)
	}
	var targetSnap store.ProfileSnapshot
	found := false
	for _, snap := range view.History {
		if snap.Version == withMoments.Profile.Version-1 && snap.Summary == "审校把关手" {
			targetSnap, found = snap, true
		}
	}
	if !found {
		t.Fatalf("missing pinned baseline snapshot: %+v", view.History)
	}

	// 5. Restore validation & field restore preserves lock/pinnedFields and snapshots pre-restore edit.
	restorePath := profilePath + "/restore"
	for _, tc := range []struct {
		body map[string]any
		want int
	}{
		{map[string]any{"snapshotVersion": targetSnap.Version}, http.StatusBadRequest},
		{map[string]any{"snapshotVersion": 999, "expectedVersion": edited.Profile.Version}, http.StatusNotFound},
		{map[string]any{"snapshotVersion": targetSnap.Version, "expectedVersion": 1}, http.StatusConflict},
	} {
		postJSON(t, h, restorePath, tc.body, tc.want, nil)
	}
	var restored store.Agent
	postJSON(t, h, restorePath, map[string]any{
		"snapshotVersion": targetSnap.Version, "expectedVersion": edited.Profile.Version, "field": "summary",
	}, http.StatusOK, &restored)
	if restored.Profile.Summary != targetSnap.Summary || restored.Profile.Cautions != "不许跳过验证" ||
		restored.Profile.AutoUpdate || len(restored.Profile.PinnedFields) != 1 || restored.Profile.PinnedFields[0] != "cautions" {
		t.Fatalf("unexpected restored profile: %+v", restored.Profile)
	}
	persisted, err := st.GetAgentProfileHistory(ctx, "codex")
	if err != nil || len(persisted.History) == 0 {
		t.Fatalf("GetAgentProfileHistory after restore: err=%v hist=%+v", err, persisted.History)
	}
	if lastSnap := persisted.History[len(persisted.History)-1]; lastSnap.Summary != "手改摘要" || lastSnap.Reason != "restore" {
		t.Fatalf("expected pre-restore manual snapshot, got %+v", lastSnap)
	}
}

func TestAgentProfileRestoreRejectsAgentActor(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	create := func(id string) string {
		if _, err := st.CreateAgent(ctx, store.Agent{ID: id, Name: id, DisplayName: id, Adapter: "mock", Available: true}); err != nil {
			t.Fatal(err)
		}
		return "/api/v1/agents/" + id + "/profile"
	}
	patchProfile := func(path string, payload map[string]any, wantVersion int64) {
		t.Helper()
		var ag store.Agent
		patchJSON(t, h, path, payload, &ag)
		if ag.Profile.Version != wantVersion {
			t.Fatalf("patch %s expected v%d, got %d", path, wantVersion, ag.Profile.Version)
		}
	}
	historySnap := func(path string) (int64, int) {
		t.Helper()
		var view store.ProfileHistoryView
		getJSON(t, h, path+"/history", &view)
		if len(view.History) == 0 {
			t.Fatalf("expected history snapshots for %s", path)
		}
		return view.History[len(view.History)-1].Version, len(view.History)
	}

	// 1. Locked profile (both header and body byAgent)
	lockedPath := create("locked")
	patchProfile(lockedPath, map[string]any{"summary": "锁定前摘要", "expectedVersion": 0}, 1)
	patchProfile(lockedPath, map[string]any{"summary": "当前摘要", "strengths": "当前擅长", "expectedVersion": 1}, 2)
	patchProfile(lockedPath, map[string]any{"autoUpdate": false, "expectedVersion": 2}, 3)
	lockedSnap, lockedHistLen := historySnap(lockedPath)
	postJSON(t, h, lockedPath+"/restore", map[string]any{"snapshotVersion": lockedSnap, "expectedVersion": 3, "field": "summary"}, http.StatusLocked, nil, withActor("agent"))
	postJSON(t, h, lockedPath+"/restore", map[string]any{"snapshotVersion": lockedSnap, "expectedVersion": 3, "field": "summary", "byAgent": true}, http.StatusLocked, nil)
	if got, err := st.GetAgent(ctx, "locked"); err != nil || got.Profile.Summary != "当前摘要" || got.Profile.AutoUpdate || got.Profile.Version != 3 {
		t.Fatalf("agent restore mutated locked profile: %+v err=%v", got.Profile, err)
	}
	if _, n := historySnap(lockedPath); n != lockedHistLen {
		t.Fatalf("agent restore mutated locked history: %d -> %d", lockedHistLen, n)
	}

	// 2. Pinned field on unlocked profile
	pinnedPath := create("pinned")
	patchProfile(pinnedPath, map[string]any{"summary": "固定测试", "cautions": "旧底线", "expectedVersion": 0}, 1)
	patchProfile(pinnedPath, map[string]any{"cautions": "新底线", "strengths": "固定测试擅长", "expectedVersion": 1}, 2)
	patchProfile(pinnedPath, map[string]any{"pinnedFields": []string{"cautions"}, "expectedVersion": 2}, 3)
	pinnedSnap, pinnedHistLen := historySnap(pinnedPath)
	postJSON(t, h, pinnedPath+"/restore", map[string]any{"snapshotVersion": pinnedSnap, "expectedVersion": 3, "field": "cautions"}, http.StatusLocked, nil, withActor("agent"))
	if got, err := st.GetAgent(ctx, "pinned"); err != nil || got.Profile.Cautions != "新底线" || !got.Profile.AutoUpdate || got.Profile.Version != 3 || len(got.Profile.PinnedFields) != 1 {
		t.Fatalf("agent restore mutated pinned profile: %+v err=%v", got.Profile, err)
	}
	if _, n := historySnap(pinnedPath); n != pinnedHistLen {
		t.Fatalf("agent restore mutated pinned history: %d -> %d", pinnedHistLen, n)
	}

	// 3. Full-profile restore (empty field)
	fullPath := create("full")
	patchProfile(fullPath, map[string]any{"summary": "首版", "expectedVersion": 0}, 1)
	patchProfile(fullPath, map[string]any{"summary": "整份恢复前", "strengths": "保留擅长", "expectedVersion": 1}, 2)
	fullSnap, fullHistLen := historySnap(fullPath)
	postJSON(t, h, fullPath+"/restore", map[string]any{"snapshotVersion": fullSnap, "expectedVersion": 2}, http.StatusLocked, nil, withActor("agent"))
	if got, err := st.GetAgent(ctx, "full"); err != nil || got.Profile.Summary != "整份恢复前" || got.Profile.Version != 2 {
		t.Fatalf("agent restore mutated full profile: %+v err=%v", got.Profile, err)
	}
	if _, n := historySnap(fullPath); n != fullHistLen {
		t.Fatalf("agent restore mutated full history: %d -> %d", fullHistLen, n)
	}
}

func TestAgentProfileHTTPRejectsOversizedFieldsAtomically(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "codex", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true,
	})
	h := srv.Handler()
	profilePath := "/api/v1/agents/codex/profile"

	// 1. Exact-limit fields (Chinese + Emoji) accepted.
	exactSummary := strings.Repeat("审", store.AgentProfileSummaryMaxRunes-1) + "🐳"
	exactStrengths := strings.Repeat("猫", store.AgentProfileStrengthsMaxRunes-2) + "🐳✨"
	patchJSON(t, h, profilePath, map[string]any{"summary": exactSummary, "strengths": exactStrengths}, nil)
	before, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatal(err)
	}

	// 2. Oversized writable field (+1 rune) -> 400 and DB row unchanged.
	recBad := doJSON(t, h, http.MethodPatch, profilePath, map[string]any{
		"summary": strings.Repeat("审", store.AgentProfileSummaryMaxRunes+1), "strengths": "合法改动",
	}, http.StatusBadRequest, nil)
	if !strings.Contains(recBad.Body.String(), "summary") {
		t.Fatalf("expected error body naming summary, got %s", recBad.Body.String())
	}
	afterReject, err := st.GetAgent(ctx, "codex")
	if err != nil || !reflect.DeepEqual(afterReject.Profile, before.Profile) || !afterReject.UpdatedAt.Equal(before.UpdatedAt) {
		t.Fatalf("rejected PATCH mutated profile: before=%+v after=%+v err=%v", before.Profile, afterReject.Profile, err)
	}

	// 3. Locked profile + oversized agent write -> 423 wins before 400.
	patchJSON(t, h, profilePath, map[string]any{"autoUpdate": false}, nil)
	doJSON(t, h, http.MethodPatch, profilePath, map[string]any{
		"summary": strings.Repeat("审", store.AgentProfileSummaryMaxRunes+1), "strengths": "合法改动",
	}, http.StatusLocked, nil, withActor("agent"))

	// 4. Unlocked agent direct write is sealed and must use evolution.apply proposals instead.
	patchJSON(t, h, profilePath, map[string]any{"autoUpdate": true}, nil)
	doJSON(t, h, http.MethodPatch, profilePath, map[string]any{
		"summary": strings.Repeat("审", store.AgentProfileSummaryMaxRunes+3), "strengths": "合法动态更新",
	}, http.StatusLocked, nil, withActor("agent"))
	if afterIgnored, err := st.GetAgent(ctx, "codex"); err != nil || afterIgnored.Profile.Summary != exactSummary || afterIgnored.Profile.Strengths != exactStrengths {
		t.Fatalf("sealed agent write must not mutate profile, got %+v err=%v", afterIgnored.Profile, err)
	}

	// 5. Create agent with oversized profile -> 400 and not persisted.
	postJSON(t, h, "/api/v1/agents", map[string]any{
		"name": "超长猫", "displayName": "超长猫", "adapter": "mock",
		"profile": map[string]any{"strengths": strings.Repeat("审", store.AgentProfileStrengthsMaxRunes+1)},
	}, http.StatusBadRequest, nil)
	if _, err := st.GetAgent(ctx, "超长猫"); err == nil {
		t.Fatalf("expected oversized create not persisted")
	}
}

func TestAgentProfileHTTPUpdateRecordedInOrganizeSummary(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, dbPath := newMockTestServer(t,
		store.Agent{ID: "deepseek", Name: "DeepSeek", DisplayName: "DeepSeek", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	mgr := companion.NewManager(filepath.Join(filepath.Dir(dbPath), "companion"), st, eng, srv.runners)
	srv.SetCompanionManager(mgr)
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "回归测试", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, SenderType: store.SenderUser, SenderName: "用户", Content: "Codex 修单测非常稳", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Pass 1: safe evidence-backed evolution proposal auto-applies and is counted.
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		propose := func(field, after string) {
			raw, _ := json.Marshal(map[string]any{
				"targetType": "profile", "targetId": "codex", "field": field,
				"baseVersion": 0, "afterText": after,
				"evidence":    []map[string]any{{"topicId": topic.ID, "messageId": msg.ID}},
				"scopeTopics": []string{topic.ID}, "evidenceSince": msg.CreatedAt.Add(-time.Second).UTC().Format(time.RFC3339),
			})
			_, _ = eng.CreateApproval(ctx, engine.CreateApprovalInput{
				TopicID: topic.ID, FromAgentID: "deepseek", Kind: store.ApprovalKindAction,
				ActionType: engine.ActionEvolutionApply, Payload: raw,
			})
		}
		propose("strengths", "单测与回归修复主力")
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	res1, err := mgr.OrganizeNow(ctx, true)
	if err != nil || len(res1.UpdatedProfileIDs) != 1 || res1.UpdatedProfileIDs[0] != "codex" ||
		(!strings.Contains(res1.Summary, "1 份画像") && !strings.Contains(res1.Summary, "1 profile")) {
		t.Fatalf("OrganizeNow #1 mismatch: %+v err=%v", res1, err)
	}

	// Pass 2: duplicate no-op write not counted.
	if res2, err := mgr.OrganizeNow(ctx, true); err != nil || len(res2.UpdatedProfileIDs) != 0 {
		t.Fatalf("OrganizeNow #2 should not count no-op: %+v err=%v", res2, err)
	}

	// Pass 3: clearing profile not counted as update.
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		raw, _ := json.Marshal(map[string]any{
			"targetType": "profile", "targetId": "codex", "field": "strengths",
			"baseVersion": 1, "afterText": "",
			"evidence":    []map[string]any{{"topicId": topic.ID, "messageId": msg.ID}},
			"scopeTopics": []string{topic.ID}, "evidenceSince": msg.CreatedAt.Add(-time.Second).UTC().Format(time.RFC3339),
		})
		_, _ = eng.CreateApproval(ctx, engine.CreateApprovalInput{
			TopicID: topic.ID, FromAgentID: "deepseek", Kind: store.ApprovalKindAction,
			ActionType: engine.ActionEvolutionApply, Payload: raw,
		})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	if res3, err := mgr.OrganizeNow(ctx, true); err != nil || len(res3.UpdatedProfileIDs) != 0 {
		t.Fatalf("OrganizeNow #3 should not count clear: %+v err=%v", res3, err)
	}
}
