package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentProfileHTTPRejectsOversizedFieldsAtomically(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "profile-limits.db"))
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

	ctx := context.Background()
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	patchProfile := func(payload map[string]any, actor string) (int, string) {
		t.Helper()
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID+"/profile", bytes.NewReader(body))
		if actor != "" {
			req.Header.Set("X-Clowder-Actor", actor)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("PATCH profile: %v", err)
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		return resp.StatusCode, buf.String()
	}

	// 1. Exact-limit fields (Chinese + Emoji) accepted -> 200.
	exactSummary := strings.Repeat("审", store.AgentProfileSummaryMaxRunes-1) + "🐳"
	exactStrengths := strings.Repeat("猫", store.AgentProfileStrengthsMaxRunes-2) + "🐳✨"
	status, body := patchProfile(map[string]any{
		"summary":   exactSummary,
		"strengths": exactStrengths,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("expected 200 for exact-limit profile, got %d body=%s", status, body)
	}
	before, err := st.GetAgent(ctx, ag.ID)
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}

	// 2. Oversized writable field (+1 rune) with valid sibling -> 400 and DB row unchanged.
	status, body = patchProfile(map[string]any{
		"summary":   strings.Repeat("审", store.AgentProfileSummaryMaxRunes+1),
		"strengths": "合法改动",
	}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("expected 400 for oversized summary, got %d body=%s", status, body)
	}
	if !strings.Contains(body, "summary") {
		t.Fatalf("expected error body to name summary field, got %s", body)
	}
	afterReject, err := st.GetAgent(ctx, ag.ID)
	if err != nil {
		t.Fatalf("GetAgent after reject: %v", err)
	}
	if !reflect.DeepEqual(afterReject.Profile, before.Profile) || !afterReject.UpdatedAt.Equal(before.UpdatedAt) {
		t.Fatalf("rejected PATCH mutated profile\nbefore=%+v\nafter =%+v", before.Profile, afterReject.Profile)
	}

	// 3. Locked profile + oversized agent write -> 423 wins before 400.
	status, body = patchProfile(map[string]any{"autoUpdate": false}, "")
	if status != http.StatusOK {
		t.Fatalf("lock profile: status=%d body=%s", status, body)
	}
	status, body = patchProfile(map[string]any{
		"summary":   strings.Repeat("审", store.AgentProfileSummaryMaxRunes+1),
		"strengths": "合法改动",
	}, "agent")
	if status != http.StatusLocked {
		t.Fatalf("expected 423 before length validation for agent write, got %d body=%s", status, body)
	}

	// 4. Unlocked agent write with oversized ignored protected summary + valid strengths -> 200.
	status, body = patchProfile(map[string]any{"autoUpdate": true}, "")
	if status != http.StatusOK {
		t.Fatalf("unlock profile: status=%d body=%s", status, body)
	}
	status, body = patchProfile(map[string]any{
		"summary":   strings.Repeat("审", store.AgentProfileSummaryMaxRunes+3),
		"strengths": "合法动态更新",
	}, "agent")
	if status != http.StatusOK {
		t.Fatalf("expected 200 for ignored oversized protected summary, got %d body=%s", status, body)
	}
	afterIgnored, err := st.GetAgent(ctx, ag.ID)
	if err != nil {
		t.Fatalf("GetAgent after ignored summary: %v", err)
	}
	if afterIgnored.Profile.Summary != exactSummary || afterIgnored.Profile.Strengths != "合法动态更新" {
		t.Fatalf("expected protected summary preserved and strengths updated, got %+v", afterIgnored.Profile)
	}

	// 5. Create agent with oversized profile -> 400 and not persisted.
	createBody := `{"name":"超长猫","displayName":"超长猫","adapter":"mock","profile":{"strengths":"` +
		strings.Repeat("审", store.AgentProfileStrengthsMaxRunes+1) + `"}}`
	createResp, err := http.Post(ts.URL+"/api/v1/agents", "application/json", strings.NewReader(createBody))
	if err != nil {
		t.Fatalf("POST /agents: %v", err)
	}
	defer createResp.Body.Close()
	if createResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for oversized profile on create, got %d", createResp.StatusCode)
	}
	if _, err := st.GetAgent(ctx, "超长猫"); err == nil {
		t.Fatalf("expected oversized create not to be persisted")
	}
}
