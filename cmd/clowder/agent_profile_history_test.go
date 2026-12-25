package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentProfileCLIBaselineHistoryAndRestore(t *testing.T) {
	t.Setenv("CLOWDER_AGENT_ID", "")
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}

	var out bytes.Buffer
	if err := runAgentCLI([]string{
		"profile", "set", "codex", "--api", ts.URL,
		"--summary", "审校把关手",
		"--expected-version", "0",
	}, "", nil, &out); err != nil {
		t.Fatalf("set with baseline v0: %v", err)
	}
	afterSet, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
	if afterSet.Profile.Version != 1 {
		t.Fatalf("expected version 1, got %d", afterSet.Profile.Version)
	}

	// Stale baseline version must fail before any success output.
	out.Reset()
	err = runAgentCLI([]string{
		"profile", "set", "codex", "--api", ts.URL,
		"--summary", "过期覆盖",
		"--expected-version", "0",
	}, "", nil, &out)
	if err == nil {
		t.Fatalf("expected stale --expected-version to fail")
	}
	if strings.Contains(out.String(), "已更新") {
		t.Fatalf("CLI must not print success on conflict: %s", out.String())
	}

	// Second edit creates another snapshot so summary can be restored.
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "codex", "--api", ts.URL,
		"--summary", "手改摘要",
		"--expected-version", "1",
	}, "", nil, &out); err != nil {
		t.Fatalf("second set: %v", err)
	}
	edited, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgent edited: %v", err)
	}

	// JSON member list never exposes history bodies.
	out.Reset()
	if err := runAgentCLI([]string{"profile", "list", "--api", ts.URL, "--json"}, "", nil, &out); err != nil {
		t.Fatalf("profile list: %v", err)
	}
	if strings.Contains(out.String(), `"history"`) {
		t.Fatalf("profile list leaked history: %s", out.String())
	}

	// History command reads snapshots from the dedicated endpoint.
	out.Reset()
	if err := runAgentCLI([]string{"profile", "history", "codex", "--api", ts.URL, "--json"}, "", nil, &out); err != nil {
		t.Fatalf("profile history: %v", err)
	}
	var view store.ProfileHistoryView
	if err := json.Unmarshal(out.Bytes(), &view); err != nil {
		t.Fatalf("decode history json: %v\n%s", err, out.String())
	}
	if view.Version != edited.Profile.Version || len(view.History) != 1 {
		t.Fatalf("unexpected history view: %+v", view)
	}
	var target store.ProfileSnapshot
	for _, snap := range view.History {
		if snap.Summary == "审校把关手" {
			target = snap
		}
	}
	if target.Version == 0 {
		t.Fatalf("expected snapshot with prior summary, got %+v", view.History)
	}

	// Restore one field from the snapshot baseline.
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "restore", "codex", "--api", ts.URL,
		"--snapshot", strconv.FormatInt(target.Version, 10),
		"--expected-version", strconv.FormatInt(edited.Profile.Version, 10),
		"--field", "summary",
	}, "", nil, &out); err != nil {
		t.Fatalf("profile restore: %v", err)
	}
	if !strings.Contains(out.String(), "已从") {
		t.Fatalf("unexpected restore output: %s", out.String())
	}
	restored, err := st.GetAgentProfileHistory(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgentProfileHistory restored: %v", err)
	}
	restoredAgent, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgent restored: %v", err)
	}
	if restoredAgent.Profile.Summary != "审校把关手" {
		t.Fatalf("restore did not revert summary: %+v", restoredAgent.Profile)
	}
	if len(restored.History) == 0 || restored.History[len(restored.History)-1].Summary != "手改摘要" {
		t.Fatalf("pre-restore manual edit not snapshotted: %+v", restored.History)
	}
}
