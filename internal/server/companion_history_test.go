package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
)

func doCompanionJSONReq(t *testing.T, srv *Server, method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestCompanionMemoryHistoryAndRestoreHTTP(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)

	// Create memory (v1).
	rec := doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title":         "协作偏好",
		"maxChars":      200,
		"visibleAgents": []string{"*"},
		"content":       "initial",
	}, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created companion.Memory
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	if created.Version != 1 || created.History != nil {
		t.Fatalf("unexpected created memory: %+v", created)
	}

	// Update to v2.
	rec = doCompanionJSONReq(t, srv, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{
		"content":         "manual edit v2",
		"expectedVersion": created.Version,
	}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("patch v2 status=%d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `"history"`) {
		t.Fatalf("patch response leaked history: %s", rec.Body.String())
	}

	// Missing required fields -> 400.
	rec = doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", map[string]any{
		"snapshotVersion": 1,
	}, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing expectedVersion, got %d body=%s", rec.Code, rec.Body.String())
	}

	// force=true -> 400.
	rec = doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", map[string]any{
		"snapshotVersion": 1,
		"expectedVersion": 1,
		"force":           true,
	}, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for force=true, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Stale expectedVersion restore -> 409 with currentContent & currentVersion.
	rec = doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", map[string]any{
		"snapshotVersion": 1,
		"expectedVersion": 1,
	}, nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for stale restore, got %d body=%s", rec.Code, rec.Body.String())
	}
	var conflict map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &conflict); err != nil {
		t.Fatalf("decode conflict: %v", err)
	}
	if conflict["currentContent"] != "manual edit v2" || int64(conflict["currentVersion"].(float64)) != 2 {
		t.Fatalf("unexpected conflict payload: %+v", conflict)
	}

	// Missing snapshot -> 404.
	rec = doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", map[string]any{
		"snapshotVersion": 999,
		"expectedVersion": 2,
	}, nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing snapshot, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Set non-default config before restoring so we can assert settings are preserved.
	rec = doCompanionJSONReq(t, srv, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{
		"autoUpdate":    false,
		"syncCli":       true,
		"visibleAgents": []string{"agent-a"},
	}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("config patch status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Restore with correct expectedVersion=3 -> backs up manual edit v2 first, restores "initial" and keeps config.
	rec = doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", map[string]any{
		"snapshotVersion": 1,
		"expectedVersion": 3,
	}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("restore status=%d body=%s", rec.Code, rec.Body.String())
	}
	var restored companion.Memory
	if err := json.Unmarshal(rec.Body.Bytes(), &restored); err != nil {
		t.Fatalf("decode restored: %v", err)
	}
	if restored.Content != "initial" || restored.Version != 4 {
		t.Fatalf("unexpected restored: %+v", restored)
	}
	if restored.AutoUpdate || !restored.SyncCLI || len(restored.VisibleAgents) != 1 || restored.VisibleAgents[0] != "agent-a" {
		t.Fatalf("restore did not preserve settings: %+v", restored)
	}

	// History endpoint returns both v1 and before_restore v3.
	rec = doCompanionJSONReq(t, srv, http.MethodGet, "/api/v1/companion/memories/"+created.ID+"/history", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("history status=%d body=%s", rec.Code, rec.Body.String())
	}
	var hist companion.MemoryHistoryView
	if err := json.Unmarshal(rec.Body.Bytes(), &hist); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(hist.History) != 2 || hist.History[1].Content != "manual edit v2" {
		t.Fatalf("expected backed-up manual edit in history, got %+v", hist.History)
	}

	// Agent restore is rejected with 423 (both header and body flag) for locked, pinned, and normal items.
	agentHeaders := map[string]string{"X-Clowder-Actor": "agent"}
	assertAgentRestoreBlocked := func(label, id string, version int64, body map[string]any, headers map[string]string) {
		t.Helper()
		rec := doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories/"+id+"/restore", body, headers)
		if rec.Code != http.StatusLocked {
			t.Fatalf("%s agent restore expected 423, got %d body=%s", label, rec.Code, rec.Body.String())
		}
		hRec := doCompanionJSONReq(t, srv, http.MethodGet, "/api/v1/companion/memories/"+id+"/history", nil, nil)
		if hRec.Code != http.StatusOK {
			t.Fatalf("%s history status=%d", label, hRec.Code)
		}
		var hv companion.MemoryHistoryView
		if err := json.Unmarshal(hRec.Body.Bytes(), &hv); err != nil {
			t.Fatalf("%s decode history: %v", label, err)
		}
		if hv.Version != version {
			t.Fatalf("%s version mutated after rejected restore: got %d want %d", label, hv.Version, version)
		}
	}
	// locked item (created currently has autoUpdate=false, version=4)
	assertAgentRestoreBlocked("locked-header", created.ID, restored.Version, map[string]any{
		"snapshotVersion": 1, "expectedVersion": restored.Version,
	}, agentHeaders)
	assertAgentRestoreBlocked("locked-body", created.ID, restored.Version, map[string]any{
		"snapshotVersion": 1, "expectedVersion": restored.Version, "byAgent": true,
	}, nil)

	// Pin memory and verify Agent mutation/config bypass/restore/delete all return 423.
	rec = doCompanionJSONReq(t, srv, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{
		"pinned": true,
	}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("pin status=%d body=%s", rec.Code, rec.Body.String())
	}
	var pinned companion.Memory
	if err := json.Unmarshal(rec.Body.Bytes(), &pinned); err != nil {
		t.Fatalf("decode pinned: %v", err)
	}
	assertAgentRestoreBlocked("pinned-header", created.ID, pinned.Version, map[string]any{
		"snapshotVersion": 1, "expectedVersion": pinned.Version,
	}, agentHeaders)
	assertAgentRestoreBlocked("pinned-body", created.ID, pinned.Version, map[string]any{
		"snapshotVersion": 1, "expectedVersion": pinned.Version, "byAgent": true,
	}, nil)

	// normal item (autoUpdate=true, pinned=false)
	nRec := doCompanionJSONReq(t, srv, http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title": "普通记忆", "maxChars": 200, "visibleAgents": []string{"*"}, "autoUpdate": true, "content": "n1",
	}, nil)
	if nRec.Code != http.StatusCreated {
		t.Fatalf("create normal status=%d body=%s", nRec.Code, nRec.Body.String())
	}
	var normal companion.Memory
	if err := json.Unmarshal(nRec.Body.Bytes(), &normal); err != nil {
		t.Fatalf("decode normal: %v", err)
	}
	nPatch := doCompanionJSONReq(t, srv, http.MethodPatch, "/api/v1/companion/memories/"+normal.ID, map[string]any{
		"content": "n2", "expectedVersion": normal.Version,
	}, nil)
	if nPatch.Code != http.StatusOK {
		t.Fatalf("patch normal status=%d body=%s", nPatch.Code, nPatch.Body.String())
	}
	if err := json.Unmarshal(nPatch.Body.Bytes(), &normal); err != nil {
		t.Fatalf("decode patched normal: %v", err)
	}
	assertAgentRestoreBlocked("normal-header", normal.ID, normal.Version, map[string]any{
		"snapshotVersion": 1, "expectedVersion": normal.Version,
	}, agentHeaders)
	assertAgentRestoreBlocked("normal-body", normal.ID, normal.Version, map[string]any{
		"snapshotVersion": 1, "expectedVersion": normal.Version, "byAgent": true,
	}, nil)

	for _, body := range []map[string]any{
		{"content": "hack"},
		{"content": ""},
		{"autoUpdate": false},
		{"pinned": false},
		{"visibleAgents": []string{"x"}},
	} {
		rec = doCompanionJSONReq(t, srv, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, body, agentHeaders)
		if rec.Code != http.StatusLocked {
			t.Fatalf("agent patch %v expected 423, got %d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	rec = doCompanionJSONReq(t, srv, http.MethodDelete, "/api/v1/companion/memories/"+created.ID, nil, agentHeaders)
	if rec.Code != http.StatusLocked {
		t.Fatalf("agent delete expected 423, got %d body=%s", rec.Code, rec.Body.String())
	}
}
