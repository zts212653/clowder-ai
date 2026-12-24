package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func decodeErrField(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	var payload struct {
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode error JSON: %v", err)
	}
	return payload.Error
}

func TestPatchTopicStatusValidation(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "patch-status-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "状态校验测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	patchStatus := func(rawBody string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, strings.NewReader(rawBody))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// Unknown / empty statuses must return 400 and mention valid values.
	for _, bad := range []string{"banana", "nonsense-status", "", "   ", "IDLE"} {
		body, _ := json.Marshal(map[string]any{"status": bad})
		resp := patchStatus(string(body))
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status=%q: want 400, got %d", bad, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, "idle") || !strings.Contains(errMsg, "working") {
			t.Fatalf("status=%q: expected error to list valid statuses, got %q", bad, errMsg)
		}
	}

	// Engine-managed statuses must return 400.
	for _, managed := range []store.TopicStatus{store.TopicWorking, store.TopicNeedsReply, store.TopicError} {
		body, _ := json.Marshal(map[string]any{"status": managed})
		resp := patchStatus(string(body))
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status=%q: want 400, got %d", managed, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, string(managed)) || !strings.Contains(errMsg, "idle") {
			t.Fatalf("status=%q: unexpected error message %q", managed, errMsg)
		}
	}

	// Verify DB was never mutated by any rejected PATCH.
	persisted, err := st.GetTopic(ctx, tp.ID)
	if err != nil || persisted.Status != store.TopicIdle {
		t.Fatalf("expected persisted status=idle, got %q err=%v", persisted.Status, err)
	}

	// Safe reset from needs_reply -> idle via PATCH succeeds when no agents are active and clears stale notes.
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicNeedsReply, "等你确认", "请确认方案"); err != nil {
		t.Fatal(err)
	}
	resp := patchStatus(`{"status":"idle"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reset to idle: want 200, got %d", resp.StatusCode)
	}
	var reset store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&reset); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if reset.Status != store.TopicIdle || reset.NeedsReplyNote != "" || reset.StatusNote != "" {
		t.Fatalf("expected clean idle reset, got %+v", reset)
	}
}

func TestPatchTopicStatusIdleRejectedWhileWorking(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "patch-status-active.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "活跃中禁止改idle"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	runner := &blockingMockRunner{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runner)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", strings.NewReader(`{"content":"@Worker 跑一下"}`))
	if err != nil || postResp.StatusCode != http.StatusCreated {
		t.Fatalf("post message failed: err=%v status=%v", err, postResp.StatusCode)
	}
	_ = postResp.Body.Close()

	select {
	case <-runner.started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for worker turn to start")
	}

	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, strings.NewReader(`{"status":"idle"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH idle while working: want 400, got %d", resp.StatusCode)
	}
	_ = decodeErrField(t, resp)

	close(runner.release)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(eng.ActiveAgents(tp.ID)) == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestTopicAgentEffortsValidation(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-efforts-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	seedAgents := []store.Agent{
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true},
		{ID: "claude-fast", Name: "ClaudeFast", DisplayName: "ClaudeFast", Adapter: "claude", Model: "fast-no-effort", Available: true},
		{ID: "claude-pro", Name: "ClaudePro", DisplayName: "ClaudePro", Adapter: "claude", Model: "pro-persist", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "gemini", Available: true},
		{ID: "mock1", Name: "Mock1", DisplayName: "Mock1", Adapter: "mock", Available: true},
	}
	for _, ag := range seedAgents {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	// Populate live per-model effort capabilities for claude while leaving codex on spec fallback.
	srv.harnessState.cache = []runtime.DetectedHarness{
		{
			ID:                  "claude",
			ModelsSource:        "live",
			DefaultEffortLevels: []string{"low", "medium", "high", "max"},
			ModelOptions: []runtime.ModelOption{
				{ID: "pro-persist", EffortLevels: []string{"low", "high", "persistent"}},
				{ID: "fast-no-effort", EffortLevels: nil},
			},
		},
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postJSON := func(path string, payload any) *http.Response {
		t.Helper()
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	patchJSON := func(topicID string, payload any) *http.Response {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+topicID, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 1. POST /api/v1/topics rejects invalid effort levels, unknown agents, empty keys, and non-supporting adapters/models.
	badCreates := []struct {
		name    string
		efforts map[string]string
		wantSub string
	}{
		{name: "unknown level for codex", efforts: map[string]string{"codex": "banana"}, wantSub: "xhigh"},
		{name: "unsupported level for codex fallback", efforts: map[string]string{"codex": "persistent"}, wantSub: "low, medium, high, xhigh"},
		{name: "unknown agent", efforts: map[string]string{"ghost": "high"}, wantSub: "unknown agent"},
		{name: "empty key", efforts: map[string]string{"": "high"}, wantSub: "must not be empty"},
		{name: "adapter without effort support", efforts: map[string]string{"gemini": "high"}, wantSub: "does not support effort"},
		{name: "mock without harness effort levels", efforts: map[string]string{"mock1": "banana"}, wantSub: "does not support effort"},
		{name: "model explicitly without effort support", efforts: map[string]string{"claude-fast": "high"}, wantSub: "does not support effort"},
		{name: "level not in model probed list", efforts: map[string]string{"claude-pro": "medium"}, wantSub: "persistent"},
	}
	for _, tc := range badCreates {
		resp := postJSON("/api/v1/topics", map[string]any{
			"title":        tc.name,
			"agentEfforts": tc.efforts,
		})
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST %s: want 400, got %d", tc.name, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, tc.wantSub) {
			t.Fatalf("POST %s: expected error containing %q, got %q", tc.name, tc.wantSub, errMsg)
		}
	}

	// 2. POST /api/v1/topics accepts valid spec fallback effort, live per-model effort, and empty clearing entries.
	createResp := postJSON("/api/v1/topics", map[string]any{
		"title": "合法强度创建",
		"agentEfforts": map[string]string{
			"codex":      "high",
			"claude-pro": "persistent",
			"gemini":     "",
		},
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST valid agentEfforts: want 201, got %d (%s)", createResp.StatusCode, decodeErrField(t, createResp))
	}
	var created store.Topic
	if err := json.NewDecoder(createResp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	_ = createResp.Body.Close()
	if created.AgentEfforts["codex"] != "high" || created.AgentEfforts["claude-pro"] != "persistent" || len(created.AgentEfforts) != 2 {
		t.Fatalf("unexpected created agentEfforts: %+v", created.AgentEfforts)
	}

	// 3. PATCH /api/v1/topics/{id} rejects invalid effort without mutating persisted overrides.
	badPatch := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{"codex": "banana"},
	})
	if badPatch.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH invalid effort: want 400, got %d", badPatch.StatusCode)
	}
	_ = decodeErrField(t, badPatch)

	// 4. PATCH /api/v1/topics/{id} preserves an unchanged pre-existing entry even after its agent switches to a model without that effort.
	claudePro, err := st.GetAgent(ctx, "claude-pro")
	if err != nil {
		t.Fatal(err)
	}
	claudePro.Model = "claude-haiku-fast"
	if _, err := st.UpdateAgent(ctx, claudePro); err != nil {
		t.Fatal(err)
	}
	keepSwitchedResp := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{
			"claude-pro": "persistent",
			"codex":      "xhigh",
		},
	})
	if keepSwitchedResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH preserving model-switched agent entry: want 200, got %d (%s)", keepSwitchedResp.StatusCode, decodeErrField(t, keepSwitchedResp))
	}
	_ = keepSwitchedResp.Body.Close()

	// 4b. Deleting claude-pro atomically clears its agentEfforts key, so re-submitting it is rejected as unknown.
	if err := st.DeleteAgent(ctx, "claude-pro"); err != nil {
		t.Fatal(err)
	}
	afterDelTopic, err := st.GetTopic(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, stillHas := afterDelTopic.AgentEfforts["claude-pro"]; stillHas {
		t.Fatalf("expected deleted agent effort removed, got %+v", afterDelTopic.AgentEfforts)
	}
	if afterDelTopic.AgentEfforts["codex"] != "xhigh" {
		t.Fatalf("expected remaining codex effort preserved, got %+v", afterDelTopic.AgentEfforts)
	}
	reAddDeletedResp := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{"claude-pro": "persistent"},
	})
	if reAddDeletedResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH re-adding deleted agent effort: want 400, got %d", reAddDeletedResp.StatusCode)
	}
	_ = decodeErrField(t, reAddDeletedResp)

	// 5. PATCH /api/v1/topics/{id} allows clearing via empty value and empty map.
	clearResp := patchJSON(created.ID, map[string]any{
		"agentEfforts": map[string]string{"codex": ""},
	})
	if clearResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH clear via empty strings: want 200, got %d", clearResp.StatusCode)
	}
	var cleared store.Topic
	if err := json.NewDecoder(clearResp.Body).Decode(&cleared); err != nil {
		t.Fatal(err)
	}
	_ = clearResp.Body.Close()
	if len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected empty agentEfforts after clear, got %+v", cleared.AgentEfforts)
	}

	// 6. POST /api/v1/topics/{id}/spawn validates agentEfforts too.
	badSpawn := postJSON("/api/v1/topics/"+created.ID+"/spawn", map[string]any{
		"title":        "非法子话题强度",
		"agentEfforts": map[string]string{"codex": "banana"},
	})
	if badSpawn.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST spawn invalid effort: want 400, got %d", badSpawn.StatusCode)
	}
	_ = decodeErrField(t, badSpawn)
}

func TestTopicAgentAndSourceReferenceValidation(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-refs-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, ag := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	srcTopicA, err := st.CreateTopic(ctx, store.Topic{
		Title:             "来源话题A",
		LeadAgentID:       "claude",
		PreferredAgentIDs: []string{"claude"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	srcMsgA, err := st.CreateMessage(ctx, store.Message{
		TopicID:    srcTopicA.ID,
		SenderType: store.SenderUser,
		SenderName: "你",
		Content:    "A 的消息",
		Status:     store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	srcTopicB, err := st.CreateTopic(ctx, store.Topic{Title: "来源话题B"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	srcMsgB, err := st.CreateMessage(ctx, store.Message{
		TopicID:    srcTopicB.ID,
		SenderType: store.SenderUser,
		SenderName: "你",
		Content:    "B 的消息",
		Status:     store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postJSON := func(path string, payload any) *http.Response {
		t.Helper()
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	patchJSON := func(topicID string, payload any) *http.Response {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+topicID, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 1. POST /api/v1/topics rejects unknown leadAgentId, unknown/empty preferredAgentIds, and dangling/mismatched source refs.
	badCreates := []struct {
		name    string
		body    map[string]any
		wantSub string
	}{
		{name: "unknown lead", body: map[string]any{"title": "t", "leadAgentId": "ghost-xyz"}, wantSub: "unknown leadAgentId"},
		{name: "unknown lead with endless", body: map[string]any{"title": "t", "leadAgentId": "ghost-xyz", "endlessMode": true}, wantSub: "unknown leadAgentId"},
		{name: "unknown preferred", body: map[string]any{"title": "t", "preferredAgentIds": []string{"ghost-xyz"}}, wantSub: "unknown agent"},
		{name: "mixed valid and unknown preferred", body: map[string]any{"title": "t", "preferredAgentIds": []string{"codex", "ghost-2"}}, wantSub: "ghost-2"},
		{name: "empty element in preferred", body: map[string]any{"title": "t", "preferredAgentIds": []string{"codex", "   "}}, wantSub: "empty agent ID"},
		{name: "unknown sourceTopicId", body: map[string]any{"title": "t", "sourceTopicId": "ghost-src-xyz"}, wantSub: "unknown sourceTopicId"},
		{name: "unknown sourceMessageId", body: map[string]any{"title": "t", "sourceMessageId": "ghost-msg-xyz"}, wantSub: "unknown sourceMessageId"},
		{
			name: "mismatched sourceMessageId and sourceTopicId",
			body: map[string]any{
				"title":           "t",
				"sourceTopicId":   srcTopicA.ID,
				"sourceMessageId": srcMsgB.ID,
			},
			wantSub: "does not belong to sourceTopicId",
		},
	}
	for _, tc := range badCreates {
		resp := postJSON("/api/v1/topics", tc.body)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST %s: want 400, got %d", tc.name, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, tc.wantSub) {
			t.Fatalf("POST %s: expected error containing %q, got %q", tc.name, tc.wantSub, errMsg)
		}
	}

	// 2. POST /api/v1/topics accepts valid/empty refs and normalizes trimmed + deduplicated IDs & participantAgentIds.
	createResp := postJSON("/api/v1/topics", map[string]any{
		"title":             "合法引用创建",
		"leadAgentId":       " claude ",
		"preferredAgentIds": []string{" codex ", "claude", "codex"},
		"sourceTopicId":     " " + srcTopicA.ID + " ",
		"sourceMessageId":   " " + srcMsgA.ID + " ",
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST valid refs: want 201, got %d (%s)", createResp.StatusCode, decodeErrField(t, createResp))
	}
	var created store.Topic
	if err := json.NewDecoder(createResp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	_ = createResp.Body.Close()
	if created.LeadAgentID != "claude" {
		t.Fatalf("expected trimmed leadAgentId=claude, got %q", created.LeadAgentID)
	}
	if !slices.Equal(created.PreferredAgentIDs, []string{"codex", "claude"}) {
		t.Fatalf("expected normalized preferredAgentIds=[codex claude], got %v", created.PreferredAgentIDs)
	}
	if !slices.Equal(created.ParticipantAgentIDs, []string{"claude", "codex"}) {
		t.Fatalf("expected participantAgentIds=[claude codex], got %v", created.ParticipantAgentIDs)
	}
	if created.SourceTopicID != srcTopicA.ID || created.SourceMessageID != srcMsgA.ID {
		t.Fatalf("expected trimmed source refs (%q, %q), got (%q, %q)", srcTopicA.ID, srcMsgA.ID, created.SourceTopicID, created.SourceMessageID)
	}

	// Empty lead / empty preferred / sourceMessageId alone are valid.
	emptyResp := postJSON("/api/v1/topics", map[string]any{
		"title":             "清空与单消息来源",
		"leadAgentId":       "   ",
		"preferredAgentIds": []string{},
		"sourceMessageId":   srcMsgA.ID,
	})
	if emptyResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST empty lead/preferred + sourceMessageId: want 201, got %d (%s)", emptyResp.StatusCode, decodeErrField(t, emptyResp))
	}
	var emptyCreated store.Topic
	_ = json.NewDecoder(emptyResp.Body).Decode(&emptyCreated)
	_ = emptyResp.Body.Close()
	if emptyCreated.LeadAgentID != "" || len(emptyCreated.PreferredAgentIDs) != 0 || len(emptyCreated.ParticipantAgentIDs) != 0 || emptyCreated.SourceMessageID != srcMsgA.ID {
		t.Fatalf("unexpected created topic: %+v", emptyCreated)
	}

	// 3. PATCH /api/v1/topics/{id} rejects unknown lead/preferred and empty elements without mutating DB.
	for _, tc := range []struct {
		name    string
		body    map[string]any
		wantSub string
	}{
		{name: "unknown lead", body: map[string]any{"leadAgentId": "ghost-patch"}, wantSub: "unknown leadAgentId"},
		{name: "unknown preferred", body: map[string]any{"preferredAgentIds": []string{"ghost1", "ghost2"}}, wantSub: "unknown agent"},
		{name: "empty preferred element", body: map[string]any{"preferredAgentIds": []string{"codex", ""}}, wantSub: "empty agent ID"},
	} {
		resp := patchJSON(created.ID, tc.body)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PATCH %s: want 400, got %d", tc.name, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, tc.wantSub) {
			t.Fatalf("PATCH %s: expected error containing %q, got %q", tc.name, tc.wantSub, errMsg)
		}
	}
	afterBadPatch, err := st.GetTopic(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterBadPatch.LeadAgentID != "claude" || !slices.Equal(afterBadPatch.PreferredAgentIDs, []string{"codex", "claude"}) {
		t.Fatalf("rejected PATCH mutated DB: %+v", afterBadPatch)
	}

	// 4. PATCH /api/v1/topics/{id} normalizes valid updates and supports clearing lead & preferredAgentIds.
	updResp := patchJSON(created.ID, map[string]any{
		"leadAgentId":       " codex ",
		"preferredAgentIds": []string{" codex ", "codex"},
	})
	if updResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH valid lead/preferred: want 200, got %d (%s)", updResp.StatusCode, decodeErrField(t, updResp))
	}
	var updated store.Topic
	_ = json.NewDecoder(updResp.Body).Decode(&updated)
	_ = updResp.Body.Close()
	if updated.LeadAgentID != "codex" || !slices.Equal(updated.PreferredAgentIDs, []string{"codex"}) || !slices.Equal(updated.ParticipantAgentIDs, []string{"codex"}) {
		t.Fatalf("unexpected PATCH updated topic: %+v", updated)
	}

	clearResp := patchJSON(created.ID, map[string]any{
		"leadAgentId":       "",
		"preferredAgentIds": []string{},
	})
	if clearResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH clear lead/preferred: want 200, got %d (%s)", clearResp.StatusCode, decodeErrField(t, clearResp))
	}
	var cleared store.Topic
	_ = json.NewDecoder(clearResp.Body).Decode(&cleared)
	_ = clearResp.Body.Close()
	if cleared.LeadAgentID != "" || len(cleared.PreferredAgentIDs) != 0 || len(cleared.ParticipantAgentIDs) != 0 {
		t.Fatalf("expected cleared lead/preferred/participants, got %+v", cleared)
	}

	// 5. PATCH compatibility: unchanged legacy dangling IDs already in DB are preserved on unrelated/full PATCH,
	// while changing to a different unknown ID is rejected and clearing works.
	legacyTopic, err := st.CreateTopic(ctx, store.Topic{
		Title:             "历史遗留悬空",
		LeadAgentID:       "legacy-ghost",
		PreferredAgentIDs: []string{"legacy-pref"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	keepLegacyResp := patchJSON(legacyTopic.ID, map[string]any{
		"title":             "历史遗留改标题",
		"leadAgentId":       "legacy-ghost",
		"preferredAgentIds": []string{"legacy-pref", "codex"},
	})
	if keepLegacyResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH preserving legacy refs: want 200, got %d (%s)", keepLegacyResp.StatusCode, decodeErrField(t, keepLegacyResp))
	}
	_ = keepLegacyResp.Body.Close()

	// After deleting an agent, its references are cleaned; re-submitting the deleted ID must fail with 400.
	if err := st.DeleteAgent(ctx, "codex"); err != nil {
		t.Fatal(err)
	}
	reAddDeleted := patchJSON(legacyTopic.ID, map[string]any{"leadAgentId": "codex"})
	if reAddDeleted.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH re-adding deleted leadAgentId: want 400, got %d", reAddDeleted.StatusCode)
	}
	_ = decodeErrField(t, reAddDeleted)
	reAddDeletedPref := patchJSON(legacyTopic.ID, map[string]any{"preferredAgentIds": []string{"codex"}})
	if reAddDeletedPref.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH re-adding deleted preferredAgentIds: want 400, got %d", reAddDeletedPref.StatusCode)
	}
	_ = decodeErrField(t, reAddDeletedPref)

	// 6. POST /api/v1/topics/{id}/spawn rejects unknown lead/preferred/sourceMessageId (400) while keeping 404 for unknown source topic.
	notFoundSpawn := postJSON("/api/v1/topics/nonexistent-topic/spawn", map[string]any{
		"title": "不存在源话题",
	})
	if notFoundSpawn.StatusCode != http.StatusNotFound {
		t.Fatalf("POST spawn unknown topic: want 404, got %d", notFoundSpawn.StatusCode)
	}
	_ = notFoundSpawn.Body.Close()

	for _, tc := range []struct {
		name    string
		body    map[string]any
		wantSub string
	}{
		{name: "spawn unknown lead", body: map[string]any{"title": "s", "leadAgentId": "ghost"}, wantSub: "unknown leadAgentId"},
		{name: "spawn unknown preferred", body: map[string]any{"title": "s", "preferredAgentIds": []string{"ghost"}}, wantSub: "unknown agent"},
		{name: "spawn empty preferred element", body: map[string]any{"title": "s", "preferredAgentIds": []string{"claude", ""}}, wantSub: "empty agent ID"},
		{name: "spawn unknown sourceMessageId", body: map[string]any{"title": "s", "sourceMessageId": "ghost-msg"}, wantSub: "unknown sourceMessageId"},
		{name: "spawn mismatched sourceMessageId", body: map[string]any{"title": "s", "sourceMessageId": srcMsgB.ID}, wantSub: "does not belong to sourceTopicId"},
	} {
		resp := postJSON("/api/v1/topics/"+srcTopicA.ID+"/spawn", tc.body)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST %s: want 400, got %d", tc.name, resp.StatusCode)
		}
		errMsg := decodeErrField(t, resp)
		if !strings.Contains(errMsg, tc.wantSub) {
			t.Fatalf("POST %s: expected error containing %q, got %q", tc.name, tc.wantSub, errMsg)
		}
	}

	// Valid spawn with explicit empty overrides and valid trimmed/deduped values.
	clearSpawnResp := postJSON("/api/v1/topics/"+srcTopicA.ID+"/spawn", map[string]any{
		"title":             "显式清空继承",
		"leadAgentId":       "",
		"preferredAgentIds": []string{},
		"sourceMessageId":   " " + srcMsgA.ID + " ",
	})
	if clearSpawnResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST spawn explicit empty overrides: want 201, got %d (%s)", clearSpawnResp.StatusCode, decodeErrField(t, clearSpawnResp))
	}
	var clearSpawned engine.SpawnSubtopicResult
	_ = json.NewDecoder(clearSpawnResp.Body).Decode(&clearSpawned)
	_ = clearSpawnResp.Body.Close()
	if clearSpawned.Topic.LeadAgentID != "" || len(clearSpawned.Topic.PreferredAgentIDs) != 0 || clearSpawned.Topic.SourceMessageID != srcMsgA.ID {
		t.Fatalf("unexpected cleared spawn topic: %+v", clearSpawned.Topic)
	}

	normSpawnResp := postJSON("/api/v1/topics/"+srcTopicA.ID+"/spawn", map[string]any{
		"title":             "规范化子话题",
		"leadAgentId":       " claude ",
		"preferredAgentIds": []string{" claude ", "claude"},
		"standalone":        true,
		"sourceMessageId":   "ignored-when-standalone",
	})
	if normSpawnResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST spawn valid normalized: want 201, got %d (%s)", normSpawnResp.StatusCode, decodeErrField(t, normSpawnResp))
	}
	var normSpawned engine.SpawnSubtopicResult
	_ = json.NewDecoder(normSpawnResp.Body).Decode(&normSpawned)
	_ = normSpawnResp.Body.Close()
	if normSpawned.Topic.LeadAgentID != "claude" || !slices.Equal(normSpawned.Topic.PreferredAgentIDs, []string{"claude"}) || normSpawned.Topic.SourceTopicID != "" || normSpawned.Topic.SourceMessageID != "" {
		t.Fatalf("unexpected normalized standalone spawn topic: %+v", normSpawned.Topic)
	}
}

func TestModelOptionLooseLookupAndExactPriority(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "model-lookup.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	srv.harnessState.cache = []runtime.DetectedHarness{
		{
			ID:            "custom-bare",
			DefaultEffort: "medium",
			ModelOptions: []runtime.ModelOption{
				{ID: "alpha-pro-v1", EffortLevels: []string{"low", "high"}, DefaultEffort: "high"},
			},
		},
		{
			ID:            "custom-prefixed",
			DefaultEffort: "medium",
			ModelOptions: []runtime.ModelOption{
				{ID: "vendor/alpha-pro-v1", EffortLevels: []string{"low", "xhigh"}, DefaultEffort: "xhigh"},
			},
		},
		{
			ID:            "custom-both",
			DefaultEffort: "medium",
			ModelOptions: []runtime.ModelOption{
				{ID: "alpha-pro-v1", EffortLevels: []string{"low", "medium"}, DefaultEffort: "low"},
				{ID: "vendor/alpha-pro-v1", EffortLevels: []string{"low", "high"}, DefaultEffort: "high"},
			},
		},
	}

	ctx := context.Background()
	if got := srv.lookupDefaultEffort(ctx, "custom-bare", "vendor/alpha-pro-v1"); got != "high" {
		t.Fatalf("prefixed model against bare options: want high, got %q", got)
	}
	if got := srv.lookupDefaultEffort(ctx, "custom-prefixed", "alpha-pro-v1"); got != "xhigh" {
		t.Fatalf("bare model against prefixed options: want xhigh, got %q", got)
	}
	if got := srv.lookupDefaultEffort(ctx, "custom-both", "vendor/alpha-pro-v1"); got != "high" {
		t.Fatalf("both present exact prefixed: want high, got %q", got)
	}
	if got := srv.lookupDefaultEffort(ctx, "custom-both", "alpha-pro-v1"); got != "low" {
		t.Fatalf("both present exact bare: want low, got %q", got)
	}

	if got := srv.supportedAgentEffortLevels(store.Agent{Adapter: "custom-bare", Model: "vendor/alpha-pro-v1"}); !slices.Equal(got, []string{"low", "high"}) {
		t.Fatalf("supportedAgentEffortLevels prefixed vs bare: got %v", got)
	}
	if got := srv.supportedAgentEffortLevels(store.Agent{Adapter: "custom-prefixed", Model: "alpha-pro-v1"}); !slices.Equal(got, []string{"low", "xhigh"}) {
		t.Fatalf("supportedAgentEffortLevels bare vs prefixed: got %v", got)
	}
	if got := srv.groupEffort(store.Agent{Adapter: "custom-bare", Model: "vendor/alpha-pro-v1", ReasoningEffort: "high"}); got != "low" {
		t.Fatalf("groupEffort prefixed vs bare: want low, got %q", got)
	}
	if got, err := srv.autoGroupEffort(ctx, store.Agent{Adapter: "custom-prefixed", Model: "alpha-pro-v1", ReasoningEffort: "xhigh"}); err != nil || got != "low" {
		t.Fatalf("autoGroupEffort bare vs prefixed: want low/nil, got %q/%v", got, err)
	}
}
