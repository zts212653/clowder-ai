package server

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPatchTopicStatusValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "状态校验测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Unknown / empty statuses return 400 and list valid values.
	for _, bad := range []string{"banana", "nonsense-status", "", "   ", "IDLE"} {
		var errBody struct {
			Error string `json:"error"`
		}
		doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"status": bad}, http.StatusBadRequest, &errBody)
		if !strings.Contains(errBody.Error, "idle") || !strings.Contains(errBody.Error, "working") {
			t.Fatalf("status=%q: expected error listing valid statuses, got %q", bad, errBody.Error)
		}
	}

	// Engine-managed statuses return 400.
	for _, managed := range []store.TopicStatus{store.TopicWorking, store.TopicNeedsReply, store.TopicError} {
		var errBody struct {
			Error string `json:"error"`
		}
		doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"status": managed}, http.StatusBadRequest, &errBody)
		if !strings.Contains(errBody.Error, string(managed)) || !strings.Contains(errBody.Error, "idle") {
			t.Fatalf("status=%q: unexpected error %q", managed, errBody.Error)
		}
	}

	if persisted, err := st.GetTopic(ctx, tp.ID); err != nil || persisted.Status != store.TopicIdle {
		t.Fatalf("expected persisted status=idle, got %+v err=%v", persisted, err)
	}

	// Safe reset from needs_reply -> idle clears stale notes.
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicNeedsReply, "等你确认", "请确认方案"); err != nil {
		t.Fatal(err)
	}
	var reset store.Topic
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, `{"status":"idle"}`, &reset)
	if reset.Status != store.TopicIdle || reset.NeedsReplyNote != "" || reset.StatusNote != "" {
		t.Fatalf("expected clean idle reset, got %+v", reset)
	}
}

func TestPatchTopicStatusIdleRejectedWhileWorking(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "活跃中禁止改idle"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	runner := &blockingMockRunner{started: make(chan struct{}, 1), release: make(chan struct{})}
	srv.runners.Register("mock", runner)
	h := srv.Handler()

	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", `{"content":"@Worker 跑一下"}`, http.StatusCreated, nil)
	select {
	case <-runner.started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for worker turn to start")
	}

	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, `{"status":"idle"}`, http.StatusBadRequest, nil)

	close(runner.release)
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(15 * time.Millisecond) {
		if len(eng.ActiveAgents(tp.ID)) == 0 {
			break
		}
	}
}

func TestTopicAgentEffortsValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t,
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		store.Agent{ID: "claude-fast", Name: "ClaudeFast", DisplayName: "ClaudeFast", Adapter: "claude", Model: "fast-no-effort", Available: true},
		store.Agent{ID: "claude-pro", Name: "ClaudePro", DisplayName: "ClaudePro", Adapter: "claude", Model: "pro-persist", Available: true},
		store.Agent{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "gemini", Available: true},
		store.Agent{ID: "mock1", Name: "Mock1", DisplayName: "Mock1", Adapter: "mock", Available: true},
	)
	srv.harnessState.cache = []runtime.DetectedHarness{{
		ID: "claude", ModelsSource: "live", DefaultModel: "fast-no-effort", DefaultEffortLevels: []string{"low", "medium", "high", "max"},
		ModelOptions: []runtime.ModelOption{
			{ID: "pro-persist", EffortLevels: []string{"low", "high", "persistent"}},
			{ID: "fast-no-effort", IsDefault: true, EffortLevels: nil},
		},
	}}
	if got := resolveHarnessEffortLevels(srv.harnessState.cache, "claude", ""); len(got) != 0 {
		t.Fatalf("empty default fast-no-effort must match explicit model (nil), got %v", got)
	}
	h := srv.Handler()

	// 1. POST rejects invalid effort levels, unknown agents, empty keys, and non-supporting adapters/models.
	for _, tc := range []struct {
		name    string
		efforts map[string]string
		wantSub string
	}{
		{"unknown level for codex", map[string]string{"codex": "banana"}, "xhigh"},
		{"unsupported level for codex fallback", map[string]string{"codex": "persistent"}, "low, medium, high, xhigh"},
		{"unknown agent", map[string]string{"ghost": "high"}, "unknown agent"},
		{"empty key", map[string]string{"": "high"}, "must not be empty"},
		{"adapter without effort support", map[string]string{"gemini": "high"}, "does not support effort"},
		{"mock without harness effort levels", map[string]string{"mock1": "banana"}, "does not support effort"},
		{"model explicitly without effort support", map[string]string{"claude-fast": "high"}, "does not support effort"},
		{"level not in model probed list", map[string]string{"claude-pro": "medium"}, "persistent"},
	} {
		var errBody struct {
			Error string `json:"error"`
		}
		postJSON(t, h, "/api/v1/topics", map[string]any{"title": tc.name, "agentEfforts": tc.efforts}, http.StatusBadRequest, &errBody)
		if !strings.Contains(errBody.Error, tc.wantSub) {
			t.Fatalf("POST %s: expected error containing %q, got %q", tc.name, tc.wantSub, errBody.Error)
		}
	}

	// 2. POST accepts valid spec fallback, live per-model effort, and empty clearing entries.
	var created store.Topic
	postJSON(t, h, "/api/v1/topics", map[string]any{
		"title":        "合法强度创建",
		"agentEfforts": map[string]string{"codex": "high", "claude-pro": "persistent", "gemini": ""},
	}, http.StatusCreated, &created)
	if created.AgentEfforts["codex"] != "high" || created.AgentEfforts["claude-pro"] != "persistent" || len(created.AgentEfforts) != 2 {
		t.Fatalf("unexpected created agentEfforts: %+v", created.AgentEfforts)
	}

	// 3. Omitting agentEfforts on rename preserves existing values; invalid effort returns 400.
	var renamed store.Topic
	patchJSON(t, h, "/api/v1/topics/"+created.ID, `{"title":"改标题保留强度"}`, &renamed)
	if renamed.AgentEfforts["codex"] != "high" || renamed.AgentEfforts["claude-pro"] != "persistent" {
		t.Fatalf("rename altered agentEfforts: %+v", renamed.AgentEfforts)
	}
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+created.ID, map[string]any{"agentEfforts": map[string]string{"codex": "banana"}}, http.StatusBadRequest, nil)

	// 4. PATCH preserves unchanged pre-existing entry after model switch; deleting agent clears it.
	claudePro, err := st.GetAgent(ctx, "claude-pro")
	if err != nil {
		t.Fatal(err)
	}
	claudePro.Model = "claude-haiku-fast"
	if _, err := st.UpdateAgent(ctx, claudePro); err != nil {
		t.Fatal(err)
	}
	patchJSON(t, h, "/api/v1/topics/"+created.ID, map[string]any{
		"agentEfforts": map[string]string{"claude-pro": "persistent", "codex": "xhigh"},
	}, nil)

	if err := st.DeleteAgent(ctx, "claude-pro"); err != nil {
		t.Fatal(err)
	}
	if afterDel, err := st.GetTopic(ctx, created.ID); err != nil || afterDel.AgentEfforts["claude-pro"] != "" || afterDel.AgentEfforts["codex"] != "xhigh" {
		t.Fatalf("unexpected agentEfforts after DeleteAgent: %+v err=%v", afterDel.AgentEfforts, err)
	}
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+created.ID, map[string]any{"agentEfforts": map[string]string{"claude-pro": "persistent"}}, http.StatusBadRequest, nil)

	// 5. PATCH clears via empty string and empty map `{}`.
	var cleared, reset, clearedMap store.Topic
	patchJSON(t, h, "/api/v1/topics/"+created.ID, map[string]any{"agentEfforts": map[string]string{"codex": ""}}, &cleared)
	if len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected empty agentEfforts after empty string clear, got %+v", cleared.AgentEfforts)
	}
	patchJSON(t, h, "/api/v1/topics/"+created.ID, `{"agentEfforts":{"codex":"high"}}`, &reset)
	if reset.AgentEfforts["codex"] != "high" {
		t.Fatalf("expected codex=high, got %+v", reset.AgentEfforts)
	}
	patchJSON(t, h, "/api/v1/topics/"+created.ID, `{"agentEfforts":{}}`, &clearedMap)
	if len(clearedMap.AgentEfforts) != 0 {
		t.Fatalf("expected empty agentEfforts after {} clear, got %+v", clearedMap.AgentEfforts)
	}

	// 6. POST /spawn validates agentEfforts too.
	postJSON(t, h, "/api/v1/topics/"+created.ID+"/spawn", map[string]any{
		"title": "非法子话题强度", "agentEfforts": map[string]string{"codex": "banana"},
	}, http.StatusBadRequest, nil)
}

func TestTopicAgentAndSourceReferenceValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t,
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	h := srv.Handler()

	srcTopicA, err := st.CreateTopic(ctx, store.Topic{Title: "来源话题A", LeadAgentID: "claude", PreferredAgentIDs: []string{"claude"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	srcMsgA, err := st.CreateMessage(ctx, store.Message{TopicID: srcTopicA.ID, SenderType: store.SenderUser, SenderName: "你", Content: "A 的消息", Status: store.StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	srcTopicB, err := st.CreateTopic(ctx, store.Topic{Title: "来源话题B"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	srcMsgB, err := st.CreateMessage(ctx, store.Message{TopicID: srcTopicB.ID, SenderType: store.SenderUser, SenderName: "你", Content: "B 的消息", Status: store.StatusComplete})
	if err != nil {
		t.Fatal(err)
	}

	assertRejects := func(method, path string, body map[string]any, wantSub string) {
		t.Helper()
		var errBody struct {
			Error string `json:"error"`
		}
		doJSON(t, h, method, path, body, http.StatusBadRequest, &errBody)
		if !strings.Contains(errBody.Error, wantSub) {
			t.Fatalf("%s %s: expected error containing %q, got %q", method, path, wantSub, errBody.Error)
		}
	}

	// 1. POST /topics rejects unknown/empty/mismatched refs.
	for _, tc := range []struct {
		body    map[string]any
		wantSub string
	}{
		{map[string]any{"title": "t", "leadAgentId": "ghost-xyz"}, "unknown leadAgentId"},
		{map[string]any{"title": "t", "leadAgentId": "ghost-xyz", "endlessMode": true}, "unknown leadAgentId"},
		{map[string]any{"title": "t", "preferredAgentIds": []string{"ghost-xyz"}}, "unknown agent"},
		{map[string]any{"title": "t", "preferredAgentIds": []string{"codex", "ghost-2"}}, "ghost-2"},
		{map[string]any{"title": "t", "preferredAgentIds": []string{"codex", "   "}}, "empty agent ID"},
		{map[string]any{"title": "t", "sourceTopicId": "ghost-src-xyz"}, "unknown sourceTopicId"},
		{map[string]any{"title": "t", "sourceMessageId": "ghost-msg-xyz"}, "unknown sourceMessageId"},
		{map[string]any{"title": "t", "sourceTopicId": srcTopicA.ID, "sourceMessageId": srcMsgB.ID}, "does not belong to sourceTopicId"},
	} {
		assertRejects(http.MethodPost, "/api/v1/topics", tc.body, tc.wantSub)
	}

	// 2. POST /topics normalizes valid refs & accepts empty lead/preferred.
	var created, emptyCreated store.Topic
	postJSON(t, h, "/api/v1/topics", map[string]any{
		"title": "合法引用创建", "leadAgentId": " claude ", "preferredAgentIds": []string{" codex ", "claude", "codex"},
		"sourceTopicId": " " + srcTopicA.ID + " ", "sourceMessageId": " " + srcMsgA.ID + " ",
	}, http.StatusCreated, &created)
	if created.LeadAgentID != "claude" || !slices.Equal(created.PreferredAgentIDs, []string{"codex", "claude"}) ||
		!slices.Equal(created.ParticipantAgentIDs, []string{"claude", "codex"}) || created.SourceTopicID != srcTopicA.ID || created.SourceMessageID != srcMsgA.ID {
		t.Fatalf("unexpected normalized created topic: %+v", created)
	}

	postJSON(t, h, "/api/v1/topics", map[string]any{
		"title": "清空与单消息来源", "leadAgentId": "   ", "preferredAgentIds": []string{}, "sourceMessageId": srcMsgA.ID,
	}, http.StatusCreated, &emptyCreated)
	if emptyCreated.LeadAgentID != "" || len(emptyCreated.PreferredAgentIDs) != 0 || len(emptyCreated.ParticipantAgentIDs) != 0 || emptyCreated.SourceMessageID != srcMsgA.ID {
		t.Fatalf("unexpected empty-ref topic: %+v", emptyCreated)
	}

	// 3. PATCH rejects bad refs without mutating DB.
	for _, tc := range []struct {
		body    map[string]any
		wantSub string
	}{
		{map[string]any{"leadAgentId": "ghost-patch"}, "unknown leadAgentId"},
		{map[string]any{"preferredAgentIds": []string{"ghost1", "ghost2"}}, "unknown agent"},
		{map[string]any{"preferredAgentIds": []string{"codex", ""}}, "empty agent ID"},
	} {
		assertRejects(http.MethodPatch, "/api/v1/topics/"+created.ID, tc.body, tc.wantSub)
	}
	if afterBad, err := st.GetTopic(ctx, created.ID); err != nil || afterBad.LeadAgentID != "claude" || !slices.Equal(afterBad.PreferredAgentIDs, []string{"codex", "claude"}) {
		t.Fatalf("rejected PATCH mutated DB: %+v err=%v", afterBad, err)
	}

	// 4. PATCH normalizes updates and clears lead/preferred.
	var updated, cleared store.Topic
	patchJSON(t, h, "/api/v1/topics/"+created.ID, map[string]any{"leadAgentId": " codex ", "preferredAgentIds": []string{" codex ", "codex"}}, &updated)
	if updated.LeadAgentID != "codex" || !slices.Equal(updated.PreferredAgentIDs, []string{"codex"}) || !slices.Equal(updated.ParticipantAgentIDs, []string{"codex"}) {
		t.Fatalf("unexpected PATCH updated topic: %+v", updated)
	}
	patchJSON(t, h, "/api/v1/topics/"+created.ID, map[string]any{"leadAgentId": "", "preferredAgentIds": []string{}}, &cleared)
	if cleared.LeadAgentID != "" || len(cleared.PreferredAgentIDs) != 0 || len(cleared.ParticipantAgentIDs) != 0 {
		t.Fatalf("expected cleared topic, got %+v", cleared)
	}

	// 5. Legacy dangling IDs preserved on unrelated PATCH; re-adding deleted agent rejected.
	legacyTopic, err := st.CreateTopic(ctx, store.Topic{Title: "历史遗留悬空", LeadAgentID: "legacy-ghost", PreferredAgentIDs: []string{"legacy-pref"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	patchJSON(t, h, "/api/v1/topics/"+legacyTopic.ID, map[string]any{
		"title": "历史遗留改标题", "leadAgentId": "legacy-ghost", "preferredAgentIds": []string{"legacy-pref", "codex"},
	}, nil)
	if err := st.DeleteAgent(ctx, "codex"); err != nil {
		t.Fatal(err)
	}
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+legacyTopic.ID, map[string]any{"leadAgentId": "codex"}, http.StatusBadRequest, nil)
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+legacyTopic.ID, map[string]any{"preferredAgentIds": []string{"codex"}}, http.StatusBadRequest, nil)

	// 6. POST /spawn validation & normalization.
	postJSON(t, h, "/api/v1/topics/nonexistent-topic/spawn", map[string]any{"title": "不存在源话题"}, http.StatusNotFound, nil)
	for _, tc := range []struct {
		body    map[string]any
		wantSub string
	}{
		{map[string]any{"title": "s", "leadAgentId": "ghost"}, "unknown leadAgentId"},
		{map[string]any{"title": "s", "preferredAgentIds": []string{"ghost"}}, "unknown agent"},
		{map[string]any{"title": "s", "preferredAgentIds": []string{"claude", ""}}, "empty agent ID"},
		{map[string]any{"title": "s", "sourceMessageId": "ghost-msg"}, "unknown sourceMessageId"},
		{map[string]any{"title": "s", "sourceMessageId": srcMsgB.ID}, "does not belong to sourceTopicId"},
	} {
		assertRejects(http.MethodPost, "/api/v1/topics/"+srcTopicA.ID+"/spawn", tc.body, tc.wantSub)
	}

	var clearSpawned, normSpawned engine.SpawnSubtopicResult
	postJSON(t, h, "/api/v1/topics/"+srcTopicA.ID+"/spawn", map[string]any{
		"title": "显式清空继承", "leadAgentId": "", "preferredAgentIds": []string{}, "sourceMessageId": " " + srcMsgA.ID + " ",
	}, http.StatusCreated, &clearSpawned)
	if clearSpawned.Topic.LeadAgentID != "" || len(clearSpawned.Topic.PreferredAgentIDs) != 0 || clearSpawned.Topic.SourceMessageID != srcMsgA.ID {
		t.Fatalf("unexpected cleared spawn topic: %+v", clearSpawned.Topic)
	}

	postJSON(t, h, "/api/v1/topics/"+srcTopicA.ID+"/spawn", map[string]any{
		"title": "规范化子话题", "leadAgentId": " claude ", "preferredAgentIds": []string{" claude ", "claude"},
		"standalone": true, "sourceMessageId": "ignored-when-standalone",
	}, http.StatusCreated, &normSpawned)
	if normSpawned.Topic.LeadAgentID != "claude" || !slices.Equal(normSpawned.Topic.PreferredAgentIDs, []string{"claude"}) ||
		normSpawned.Topic.SourceTopicID != "" || normSpawned.Topic.SourceMessageID != "" {
		t.Fatalf("unexpected normalized standalone spawn topic: %+v", normSpawned.Topic)
	}
}

func TestModelOptionLooseLookupAndExactPriority(t *testing.T) {
	t.Parallel()
	srv := &Server{}
	srv.harnessState.cache = []runtime.DetectedHarness{
		{ID: "custom-bare", DefaultModel: "alpha-pro-v1", DefaultEffort: "medium", ModelOptions: []runtime.ModelOption{{ID: "alpha-pro-v1", EffortLevels: []string{"low", "high"}, DefaultEffort: "high"}}},
		{ID: "custom-prefixed", DefaultEffort: "medium", ModelOptions: []runtime.ModelOption{{ID: "vendor/alpha-pro-v1", EffortLevels: []string{"low", "xhigh"}, DefaultEffort: "xhigh"}}},
		{ID: "custom-both", DefaultEffort: "medium", ModelOptions: []runtime.ModelOption{
			{ID: "alpha-pro-v1", EffortLevels: []string{"low", "medium"}, DefaultEffort: "low"},
			{ID: "vendor/alpha-pro-v1", EffortLevels: []string{"low", "high"}, DefaultEffort: "high"},
		}},
	}
	ctx := context.Background()
	for _, tc := range []struct {
		adapter, model, wantDefault string
		wantLevels                  []string
	}{
		{"custom-bare", "", "high", []string{"low", "high"}},
		{"custom-bare", "vendor/alpha-pro-v1", "high", []string{"low", "high"}},
		{"custom-prefixed", "alpha-pro-v1", "xhigh", []string{"low", "xhigh"}},
		{"custom-both", "vendor/alpha-pro-v1", "high", []string{"low", "high"}},
		{"custom-both", "alpha-pro-v1", "low", []string{"low", "medium"}},
	} {
		if got := srv.lookupDefaultEffort(ctx, tc.adapter, tc.model); got != tc.wantDefault {
			t.Fatalf("lookupDefaultEffort(%s, %s) = %q, want %q", tc.adapter, tc.model, got, tc.wantDefault)
		}
		if got := srv.supportedAgentEffortLevels(store.Agent{Adapter: tc.adapter, Model: tc.model}); !slices.Equal(got, tc.wantLevels) {
			t.Fatalf("supportedAgentEffortLevels(%s, %s) = %v, want %v", tc.adapter, tc.model, got, tc.wantLevels)
		}
	}
	if got := srv.groupEffort(store.Agent{Adapter: "custom-bare", Model: "vendor/alpha-pro-v1", ReasoningEffort: "high"}); got != "low" {
		t.Fatalf("groupEffort = %q, want low", got)
	}
	if got, err := srv.autoGroupEffort(ctx, store.Agent{Adapter: "custom-prefixed", Model: "alpha-pro-v1", ReasoningEffort: "xhigh"}); err != nil || got != "low" {
		t.Fatalf("autoGroupEffort = %q/%v, want low/nil", got, err)
	}
}
