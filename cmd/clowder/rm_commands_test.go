package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAgentRemoveCLIByIDNameAliasAndGuards(t *testing.T) {
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	st, err := store.Open(filepath.Join(t.TempDir(), "agent_rm.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	a1, err := st.CreateAgent(ctx, store.Agent{
		ID: "ag1", Name: "alpha", DisplayName: "Alpha", Adapter: "mock", Aliases: []string{"alp"}, Available: true,
	})
	if err != nil {
		t.Fatalf("create ag1: %v", err)
	}
	a2, err := st.CreateAgent(ctx, store.Agent{
		ID: "ag2", Name: "beta", DisplayName: "Beta", Adapter: "mock", Aliases: []string{"b2"}, Available: true,
	})
	if err != nil {
		t.Fatalf("create ag2: %v", err)
	}
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID: "ag3", Name: "dup-a", DisplayName: "SameCat", Adapter: "mock", Available: true,
	})
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID: "ag4", Name: "dup-b", DisplayName: "SameCat", Adapter: "mock", Available: true,
	})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	ts := newTestProjectServer(t, st, eng, reg)
	defer ts.Close()

	var out bytes.Buffer
	if err := runAgentCLI([]string{"rm", "SameCat", "--api", ts.URL}, "", strings.NewReader(""), &out); err == nil || !strings.Contains(err.Error(), "matches multiple agents") {
		t.Fatalf("expected ambiguous agent error, got %v", err)
	}

	// Atomic validation: valid + missing must delete nothing.
	out.Reset()
	if err := runAgentCLI([]string{"rm", a1.ID, "missing-cat", "--api", ts.URL}, "", strings.NewReader(""), &out); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("expected not found error, got %v", err)
	}
	if _, err := st.GetAgent(ctx, a1.ID); err != nil {
		t.Fatalf("ag1 should remain intact on validation failure: %v", err)
	}

	// Remove by ID, @alias, and dedupe duplicate selector.
	out.Reset()
	if err := runAgentCLI([]string{"rm", a1.ID, "@b2", a2.ID, "--api", ts.URL, "--json"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("agent rm failed: %v", err)
	}
	var res struct {
		Removed []store.Agent `json:"removed"`
	}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil || len(res.Removed) != 2 {
		t.Fatalf("expected 2 removed agents, err=%v out=%s", err, out.String())
	}
	remaining, _ := st.ListAgents(ctx)
	if len(remaining) != 2 {
		t.Fatalf("expected 2 remaining agents, got %d", len(remaining))
	}
}

func TestAgentRemoveCLIGatedByApprovalInAgentContext(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "agent_rm_gated.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	proposer, err := st.CreateAgent(ctx, store.Agent{
		ID: "banban", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatalf("create proposer: %v", err)
	}
	target, err := st.CreateAgent(ctx, store.Agent{
		ID: "temp-cat", Name: "temp-cat", DisplayName: "临时分身", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatalf("create target: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "删猫门禁测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	ts := newTestProjectServer(t, st, eng, reg)
	defer ts.Close()

	// 1. Agent context without topic ID must refuse direct deletion.
	t.Setenv("CLOWDER_AGENT_ID", proposer.ID)
	t.Setenv("CLOWDER_TOPIC_ID", "")
	var out bytes.Buffer
	if err := runAgentCLI([]string{"rm", target.ID, "--api", ts.URL}, dbPath, strings.NewReader(""), &out); err == nil {
		t.Fatalf("expected error when agent context lacks CLOWDER_TOPIC_ID")
	}
	if _, err := st.GetAgent(ctx, target.ID); err != nil {
		t.Fatalf("target must stay intact when topic is missing: %v", err)
	}

	// 2. Agent context with topic ID submits an agent.delete approval card and does NOT delete yet.
	t.Setenv("CLOWDER_TOPIC_ID", tp.ID)
	out.Reset()
	if err := runAgentCLI([]string{"rm", "临时分身", "--reason", "测试完毕清理", "--api", ts.URL, "--json"}, dbPath, strings.NewReader(""), &out); err != nil {
		t.Fatalf("gated agent rm failed: %v", err)
	}
	var gated struct {
		Status   string         `json:"status"`
		Approval store.Approval `json:"approval"`
		Targets  []store.Agent  `json:"targets"`
	}
	if err := json.Unmarshal(out.Bytes(), &gated); err != nil {
		t.Fatalf("decode gated rm JSON: %v (out=%s)", err, out.String())
	}
	if gated.Status != "pending_approval" || gated.Approval.ActionType != "agent.delete" || len(gated.Targets) != 1 {
		t.Fatalf("unexpected gated response: %+v", gated)
	}
	if _, err := st.GetAgent(ctx, target.ID); err != nil {
		t.Fatalf("target must NOT be deleted before human approval: %v", err)
	}

	// 3. Human approves -> agent is removed.
	var resolveOut bytes.Buffer
	if err := runApproveCLI([]string{"resolve", gated.Approval.ID, "--approve", "--api", ts.URL}, dbPath, &resolveOut); err != nil {
		t.Fatalf("approve resolve failed: %v", err)
	}
	if _, err := st.GetAgent(ctx, target.ID); err == nil {
		t.Fatalf("expected target agent to be deleted after approval")
	}
}

func TestWorkRemoveCLIByIDAndSlug(t *testing.T) {
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "work_rm.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("", "", dbPath)
	ts := newTestProjectServer(t, st, eng, reg)
	defer ts.Close()

	f1 := filepath.Join(dir, "one.md")
	f2 := filepath.Join(dir, "two.md")
	_ = os.WriteFile(f1, []byte("# One\n"), 0o644)
	_ = os.WriteFile(f2, []byte("# Two\n"), 0o644)

	var out bytes.Buffer
	if err := runWorkCLI([]string{"publish", f1, "--slug", "work-one", "--title", "Work One", "--silent", "--api", ts.URL, "--json"}, "", &out); err != nil {
		t.Fatalf("publish work 1: %v", err)
	}
	var pub1 struct {
		Work store.Work `json:"work"`
	}
	if err := json.Unmarshal(out.Bytes(), &pub1); err != nil || pub1.Work.ID == "" {
		t.Fatalf("decode publish 1: err=%v out=%s", err, out.String())
	}

	out.Reset()
	if err := runWorkCLI([]string{"publish", f2, "--slug", "work-two", "--title", "Work Two", "--silent", "--api", ts.URL}, "", &out); err != nil {
		t.Fatalf("publish work 2: %v", err)
	}

	// Valid + missing fails atomically without deleting work-one.
	out.Reset()
	if err := runWorkCLI([]string{"rm", pub1.Work.ID, "no-such-slug", "--api", ts.URL}, "", &out); err == nil {
		t.Fatalf("expected error for missing work slug")
	}
	if _, err := st.GetWork(context.Background(), pub1.Work.ID); err != nil {
		t.Fatalf("work 1 should remain intact: %v", err)
	}

	// Remove by ID and slug (with duplicate selector deduped).
	out.Reset()
	if err := runWorkCLI([]string{"rm", pub1.Work.ID, "work-two", "work-one", "--api", ts.URL, "--json"}, "", &out); err != nil {
		t.Fatalf("work rm failed: %v", err)
	}
	var res struct {
		Removed []store.Work `json:"removed"`
	}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil || len(res.Removed) != 2 {
		t.Fatalf("expected 2 removed works, err=%v out=%s", err, out.String())
	}
	works, _ := st.ListWorks(context.Background(), store.ListWorksFilter{})
	if len(works) != 0 {
		t.Fatalf("expected 0 remaining works, got %d", len(works))
	}
}

func TestCompanionLoopAndMemoryRemoveCLIRespectsLockedMemory(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "companion_rm.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	// The companion endpoints lazily create a manager rooted at the default
	// data directory when none is set; pin it to the temp dir so the test
	// never writes into the real HOME.
	srv.SetCompanionManager(companion.NewManager(filepath.Join(dir, "companion"), st, eng, reg))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Add and remove a companion loop via CLI.
	var out bytes.Buffer
	if err := runCompanionCLI([]string{"loop", "add", "Check release", "--due", "2h", "--api", ts.URL, "--json"}, "", &out); err != nil {
		t.Fatalf("loop add: %v", err)
	}
	var lp companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &lp); err != nil || lp.ID == "" {
		t.Fatalf("decode loop: err=%v out=%s", err, out.String())
	}
	out.Reset()
	if err := runCompanionCLI([]string{"loop", "rm", lp.ID, lp.ID, "--api", ts.URL, "--json"}, "", &out); err != nil {
		t.Fatalf("loop rm: %v", err)
	}

	// 2. Create two custom memories via HTTP: one unlocked, one locked.
	createMem := func(title string, autoUpdate bool) companion.Memory {
		body, _ := json.Marshal(map[string]any{"title": title, "content": "note", "autoUpdate": autoUpdate})
		resp, err := http.Post(ts.URL+"/api/v1/companion/memories", "application/json", bytes.NewReader(body))
		if err != nil || resp.StatusCode != http.StatusCreated {
			t.Fatalf("create memory %s: err=%v status=%v", title, err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var m companion.Memory
		_ = json.NewDecoder(resp.Body).Decode(&m)
		return m
	}
	unlocked := createMem("Temp Note", true)
	locked := createMem("Locked Rule", false)

	// Agent CLI can delete unlocked memory.
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "rm", unlocked.ID, "--api", ts.URL, "--json"}, "", &out); err != nil {
		t.Fatalf("memory rm unlocked: %v", err)
	}

	// Agent CLI must be rejected with 423 Locked on locked memory (ADR 018).
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "rm", locked.ID, "--api", ts.URL}, "", &out); err == nil || !strings.Contains(err.Error(), "locked") {
		t.Fatalf("expected locked error when agent CLI deletes locked memory, got %v", err)
	}

	// Human HTTP DELETE (no agent header) still succeeds on locked memory.
	req, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/companion/memories/"+locked.ID, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("human delete locked memory failed: err=%v status=%v", err, resp.StatusCode)
	}
	_ = resp.Body.Close()
}

func TestFriendRemoveCLIByNameAndDeviceID(t *testing.T) {
	t.Parallel()
	list := []friends.FriendView{
		{DeviceID: "dev-1", Name: "Alice", DeviceName: "AliceMac"},
		{DeviceID: "dev-2", Name: "Bob"},
		{DeviceID: "dev-3", Name: "Dup"},
		{DeviceID: "dev-4", Name: "Dup"},
	}

	var deleted []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/friends":
			_ = json.NewEncoder(w).Encode(friends.SnapshotView{Friends: list})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/v1/friends/"):
			deleted = append(deleted, strings.TrimPrefix(r.URL.Path, "/api/v1/friends/"))
			_ = json.NewEncoder(w).Encode(friends.SnapshotView{})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	var out bytes.Buffer
	if err := runFriendCLI([]string{"rm", "Dup", "--api", ts.URL}, "", strings.NewReader(""), &out); err == nil || !strings.Contains(err.Error(), "matches multiple friends") {
		t.Fatalf("expected ambiguous friend error, got %v", err)
	}
	if len(deleted) != 0 {
		t.Fatalf("expected no deletions on ambiguous selector, got %v", deleted)
	}

	out.Reset()
	if err := runFriendCLI([]string{"rm", "AliceMac", "dev-2", "alice", "--api", ts.URL, "--json"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("friend rm failed: %v", err)
	}
	if len(deleted) != 2 || deleted[0] != "dev-1" || deleted[1] != "dev-2" {
		t.Fatalf("unexpected deleted friend IDs: %v", deleted)
	}
}
