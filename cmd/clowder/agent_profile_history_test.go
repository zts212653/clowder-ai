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
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_MESSAGE_ID", "")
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

	// Agent identity must be rejected on restore, both via env and --as-agent.
	t.Setenv("CLOWDER_AGENT_ID", "codex")
	out.Reset()
	err = runAgentCLI([]string{
		"profile", "restore", "codex", "--api", ts.URL,
		"--snapshot", strconv.FormatInt(target.Version, 10),
		"--expected-version", strconv.FormatInt(restoredAgent.Profile.Version, 10),
		"--field", "summary",
	}, "", nil, &out)
	if err == nil || !strings.Contains(err.Error(), "锁定") {
		t.Fatalf("expected agent env restore rejected as locked, got err=%v out=%s", err, out.String())
	}
	t.Setenv("CLOWDER_AGENT_ID", "")
	out.Reset()
	err = runAgentCLI([]string{
		"profile", "restore", "codex", "--api", ts.URL, "--as-agent",
		"--snapshot", strconv.FormatInt(target.Version, 10),
		"--expected-version", strconv.FormatInt(restoredAgent.Profile.Version, 10),
		"--field", "summary",
	}, "", nil, &out)
	if err == nil || !strings.Contains(err.Error(), "锁定") {
		t.Fatalf("expected --as-agent restore rejected as locked, got err=%v out=%s", err, out.String())
	}
	afterAgentRestore, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgent after agent restore: %v", err)
	}
	if afterAgentRestore.Profile.Version != restoredAgent.Profile.Version || afterAgentRestore.Profile.Summary != "审校把关手" {
		t.Fatalf("agent restore mutated profile: %+v", afterAgentRestore.Profile)
	}

	// clear accepts --expected-version and rejects a stale baseline.
	out.Reset()
	err = runAgentCLI([]string{
		"profile", "clear", "codex", "--api", ts.URL, "--expected-version", "1",
	}, "", nil, &out)
	if err == nil {
		t.Fatalf("expected stale clear baseline to fail")
	}
	afterBadClear, err := st.GetAgent(ctx, "codex")
	if err != nil || !afterBadClear.Profile.HasContent() {
		t.Fatalf("failed clear mutated profile: %+v err=%v", afterBadClear.Profile, err)
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "clear", "codex", "--api", ts.URL,
		"--expected-version", strconv.FormatInt(afterAgentRestore.Profile.Version, 10),
	}, "", nil, &out); err != nil {
		t.Fatalf("clear with matching baseline: %v", err)
	}
	cleared, err := st.GetAgent(ctx, "codex")
	if err != nil || cleared.Profile.HasContent() || cleared.Profile.Version != afterAgentRestore.Profile.Version+1 {
		t.Fatalf("unexpected cleared profile: %+v err=%v", cleared.Profile, err)
	}

	// Legacy v0 snapshot is restorable; explicit --snapshot 0 differs from missing.
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "legacy0", Name: "旧版猫", DisplayName: "旧版猫", Adapter: "mock", Available: true,
		Profile: store.AgentProfile{Summary: "初始v0"},
	}); err != nil {
		t.Fatalf("CreateAgent legacy0: %v", err)
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "set", "legacy0", "--api", ts.URL, "--summary", "v1摘要", "--expected-version", "0",
	}, "", nil, &out); err != nil {
		t.Fatalf("legacy0 set: %v", err)
	}
	legacyV1, err := st.GetAgent(ctx, "legacy0")
	if err != nil || legacyV1.Profile.Version != 1 {
		t.Fatalf("legacy0 expected v1, got %+v err=%v", legacyV1.Profile, err)
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "restore", "legacy0", "--api", ts.URL, "--expected-version", "1",
	}, "", nil, &out); err == nil {
		t.Fatalf("expected missing --snapshot to fail")
	}
	out.Reset()
	if err := runAgentCLI([]string{
		"profile", "restore", "legacy0", "--api", ts.URL,
		"--snapshot", "0", "--expected-version", "1", "--field", "summary",
	}, "", nil, &out); err != nil {
		t.Fatalf("restore v0 snapshot: %v", err)
	}
	legacyRestored, err := st.GetAgent(ctx, "legacy0")
	if err != nil || legacyRestored.Profile.Summary != "初始v0" || legacyRestored.Profile.Version != 2 {
		t.Fatalf("unexpected restored legacy profile: %+v err=%v", legacyRestored.Profile, err)
	}
}
