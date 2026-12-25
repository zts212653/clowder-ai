package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func doProfileJSON(t *testing.T, method, url string, body any, actor string) (int, []byte) {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if actor != "" {
		req.Header.Set("X-Clowder-Actor", actor)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(resp.Body); err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, buf.Bytes()
}

func TestAgentProfileHistoryAndRestoreHTTP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "profile-history.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	// No companion manager attached: profile snapshots/history stay independent of
	// long-term companion memory and work with it disabled.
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
	profileURL := ts.URL + "/api/v1/agents/" + ag.ID + "/profile"

	// 1. Human edit with baseline v0 -> v1.
	code, body := doProfileJSON(t, http.MethodPatch, profileURL, map[string]any{
		"summary":         "审校把关手",
		"strengths":       "边界检查",
		"cautions":        "不许跳过验证",
		"expectedVersion": 0,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("initial profile patch: %d %s", code, body)
	}
	var v1 store.Agent
	if err := json.Unmarshal(body, &v1); err != nil {
		t.Fatalf("decode v1: %v", err)
	}
	if v1.Profile.Version != 1 || v1.Profile.Summary != "审校把关手" {
		t.Fatalf("unexpected v1: %+v", v1.Profile)
	}
	if strings.Contains(string(body), `"history"`) {
		t.Fatalf("profile patch response leaked history: %s", body)
	}

	// 2. Stale baseline returns 409 with current version and current content.
	code, body = doProfileJSON(t, http.MethodPatch, profileURL, map[string]any{
		"summary":         "过期覆盖",
		"expectedVersion": 0,
	}, "")
	if code != http.StatusConflict {
		t.Fatalf("expected 409 on stale version, got %d %s", code, body)
	}
	var conflict struct {
		CurrentVersion int64              `json:"currentVersion"`
		CurrentProfile store.AgentProfile `json:"currentProfile"`
	}
	if err := json.Unmarshal(body, &conflict); err != nil {
		t.Fatalf("decode conflict: %v", err)
	}
	if conflict.CurrentVersion != 1 || conflict.CurrentProfile.Summary != "审校把关手" || len(conflict.CurrentProfile.History) != 0 {
		t.Fatalf("conflict payload missing current state: %s", body)
	}

	// 3. Pin a field; agent writes touching it or trying to self-unlock return 423.
	code, body = doProfileJSON(t, http.MethodPatch, profileURL, map[string]any{
		"pinnedFields":    []string{"cautions"},
		"expectedVersion": v1.Profile.Version,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("pin field: %d %s", code, body)
	}
	var pinned store.Agent
	if err := json.Unmarshal(body, &pinned); err != nil {
		t.Fatalf("decode pinned: %v", err)
	}
	if pinned.Profile.Version <= v1.Profile.Version {
		t.Fatalf("expected pin change version bump, got %d", pinned.Profile.Version)
	}
	// A content edit after pinning creates a snapshot of the pinned baseline.
	code, body = doProfileJSON(t, http.MethodPatch, profileURL, map[string]any{
		"moments":         "珍贵相处片段",
		"expectedVersion": pinned.Profile.Version,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("moments edit: %d %s", code, body)
	}
	var withMoments store.Agent
	if err := json.Unmarshal(body, &withMoments); err != nil {
		t.Fatalf("decode withMoments: %v", err)
	}
	for name, payload := range map[string]map[string]any{
		"modify pinned": {"cautions": "被改写"},
		"clear pinned":  {"clear": true},
		"self unlock":   {"autoUpdate": true},
		"agent repin":   {"pinnedFields": []string{}},
	} {
		code, body = doProfileJSON(t, http.MethodPatch, profileURL, payload, "agent")
		if code != http.StatusLocked {
			t.Fatalf("%s: expected 423, got %d %s", name, code, body)
		}
	}

	// 4. Ensure lock is applied before restore, then verify restore keeps it.
	code, body = doProfileJSON(t, http.MethodPatch, profileURL, map[string]any{
		"autoUpdate":      false,
		"expectedVersion": withMoments.Profile.Version,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("human lock: %d %s", code, body)
	}
	var locked store.Agent
	if err := json.Unmarshal(body, &locked); err != nil {
		t.Fatalf("decode locked: %v", err)
	}
	// Manual edit before restore (must be snapshotted by restore).
	code, body = doProfileJSON(t, http.MethodPatch, profileURL, map[string]any{
		"summary":         "手改摘要",
		"expectedVersion": locked.Profile.Version,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("human edit before restore: %d %s", code, body)
	}
	var edited store.Agent
	if err := json.Unmarshal(body, &edited); err != nil {
		t.Fatalf("decode edited: %v", err)
	}

	// 4b. Public member list strips history; dedicated history endpoint returns it.
	code, body = doProfileJSON(t, http.MethodGet, ts.URL+"/api/v1/agents", nil, "agent")
	if code != http.StatusOK || strings.Contains(string(body), `"history"`) {
		t.Fatalf("public agent list status=%d leaked history=%v body=%s", code, strings.Contains(string(body), `"history"`), body)
	}
	historyURL := profileURL + "/history"
	code, body = doProfileJSON(t, http.MethodGet, historyURL, nil, "")
	if code != http.StatusOK {
		t.Fatalf("history endpoint: %d %s", code, body)
	}
	var view store.ProfileHistoryView
	if err := json.Unmarshal(body, &view); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if view.Version != edited.Profile.Version || len(view.History) != 2 {
		t.Fatalf("unexpected history view: %+v", view)
	}
	var targetSnap store.ProfileSnapshot
	found := false
	for _, snap := range view.History {
		if snap.Version == withMoments.Profile.Version-1 && snap.Summary == "审校把关手" {
			targetSnap = snap
			found = true
		}
	}
	if !found {
		t.Fatalf("expected pinned baseline snapshot with summary, got %+v", view.History)
	}
	snapshotVersion := targetSnap.Version

	// 5. Restore endpoint validation and field restore.
	restoreURL := profileURL + "/restore"

	code, body = doProfileJSON(t, http.MethodPost, restoreURL, map[string]any{
		"snapshotVersion": snapshotVersion,
	}, "")
	if code != http.StatusBadRequest {
		t.Fatalf("restore missing expectedVersion: expected 400, got %d %s", code, body)
	}
	code, body = doProfileJSON(t, http.MethodPost, restoreURL, map[string]any{
		"snapshotVersion": 999,
		"expectedVersion": edited.Profile.Version,
	}, "")
	if code != http.StatusNotFound {
		t.Fatalf("restore unknown snapshot: expected 404, got %d %s", code, body)
	}
	code, body = doProfileJSON(t, http.MethodPost, restoreURL, map[string]any{
		"snapshotVersion": snapshotVersion,
		"expectedVersion": 1,
	}, "")
	if code != http.StatusConflict {
		t.Fatalf("restore stale version: expected 409, got %d %s", code, body)
	}
	code, body = doProfileJSON(t, http.MethodPost, restoreURL, map[string]any{
		"snapshotVersion": snapshotVersion,
		"expectedVersion": edited.Profile.Version,
		"field":           "summary",
	}, "")
	if code != http.StatusOK {
		t.Fatalf("restore field: %d %s", code, body)
	}
	var restored store.Agent
	if err := json.Unmarshal(body, &restored); err != nil {
		t.Fatalf("decode restored: %v", err)
	}
	if restored.Profile.Summary != targetSnap.Summary || restored.Profile.Cautions != "不许跳过验证" {
		t.Fatalf("unexpected restored profile: %+v", restored.Profile)
	}
	if restored.Profile.AutoUpdate {
		t.Fatalf("restore changed lock state: %+v", restored.Profile)
	}
	if len(restored.Profile.PinnedFields) != 1 || restored.Profile.PinnedFields[0] != "cautions" {
		t.Fatalf("restore changed pinnedFields: %+v", restored.Profile.PinnedFields)
	}
	persisted, err := st.GetAgentProfileHistory(context.Background(), ag.ID)
	if err != nil {
		t.Fatalf("GetAgentProfileHistory after restore: %v", err)
	}
	if len(persisted.History) == 0 {
		t.Fatalf("expected history to keep pre-restore manual edit")
	}
	lastSnap := persisted.History[len(persisted.History)-1]
	if lastSnap.Summary != "手改摘要" || lastSnap.Reason != "restore" {
		t.Fatalf("expected pre-restore manual snapshot, got %+v", lastSnap)
	}

	// 6. Routine member settings update preserves profile and version.
	code, body = doProfileJSON(t, http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID, map[string]any{
		"model": "gpt-6.3-astra",
	}, "")
	if code != http.StatusOK {
		t.Fatalf("routine agent patch: %d %s", code, body)
	}
	var afterCfg store.Agent
	if err := json.Unmarshal(body, &afterCfg); err != nil {
		t.Fatalf("decode afterCfg: %v", err)
	}
	if afterCfg.Model != "gpt-6.3-astra" || afterCfg.Profile.Version != restored.Profile.Version || afterCfg.Profile.Summary != restored.Profile.Summary {
		t.Fatalf("routine settings save clobbered profile: %+v", afterCfg)
	}
}
