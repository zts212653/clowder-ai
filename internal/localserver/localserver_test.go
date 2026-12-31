package localserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestStartAutoProvisionsDetectedLocalCLIs(t *testing.T) {
	binDir := t.TempDir()
	homeDir := t.TempDir()
	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}
	for _, bin := range []string{"claude", "codex", "dsh", "grok"} {
		if err := os.WriteFile(filepath.Join(binDir, bin+ext), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Configure a valid DEEPSEEK_API_KEY for dsh, while leaving grok unauthenticated
	// (no ~/.grok/auth.json, no XAI_API_KEY) to verify unauthenticated CLIs are skipped on first launch.
	dshDir := filepath.Join(homeDir, ".dsh")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dshDir, ".env"), []byte("DEEPSEEK_API_KEY=sk-test-dsh-ready\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("DSH_HOME", dshDir)
	t.Setenv("GROK_HOME", filepath.Join(homeDir, ".grok"))
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:     "127.0.0.1:0",
		DataPath: dbPath,
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	resp, err := http.Get(inst.URL() + "/api/v1/agents")
	if err != nil {
		t.Fatalf("GET /api/v1/agents: %v", err)
	}
	defer resp.Body.Close()

	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode agents: %v", err)
	}
	// dsh has DEEPSEEK_API_KEY (logged_in), so it precedes unknown claude/codex.
	want := []string{"deepseek", "claude", "codex"}
	if len(out.Agents) != len(want) {
		t.Fatalf("expected %d auto-provisioned agents (%v), got %+v", len(want), want, out.Agents)
	}
	for i, w := range want {
		if out.Agents[i].Adapter != w {
			t.Fatalf("agent[%d].Adapter = %q, want %q", i, out.Agents[i].Adapter, w)
		}
	}
}

func TestStartSkipsUnauthenticatedDeepSeekDSH(t *testing.T) {
	binDir := t.TempDir()
	homeDir := t.TempDir()
	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "dsh"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	// Credentials file has only browser session + anonymous device ID (no DEEPSEEK_API_KEY
	// and no desktop account login grant token).
	dshDir := filepath.Join(homeDir, ".dsh")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dshDir, ".credentials.yaml"), []byte(
		"version: 1\nrecords:\n  client-connection/browser-session:\n    payload:\n      secret: s\n  deepseek-account-platform/device:\n    payload:\n      id: dev-123\n",
	), 0o600)

	t.Setenv("PATH", binDir)
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("DSH_HOME", dshDir)
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "unauth-dsh.db")
	inst, err := Start(context.Background(), Options{
		Addr:     "127.0.0.1:0",
		DataPath: dbPath,
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	resp, err := http.Get(inst.URL() + "/api/v1/agents")
	if err != nil {
		t.Fatalf("GET /api/v1/agents: %v", err)
	}
	defer resp.Body.Close()

	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode agents: %v", err)
	}
	if len(out.Agents) != 0 {
		t.Fatalf("expected unauthenticated dsh to be skipped on fresh install, got %+v", out.Agents)
	}
}

func TestStartLeavesTeamEmptyWhenNoLocalCLIsDetected(t *testing.T) {
	homeDir := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "blank.db")
	inst, err := Start(context.Background(), Options{
		Addr:     "127.0.0.1:0",
		DataPath: dbPath,
		Version:  "test",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	resp, err := http.Get(inst.URL() + "/api/v1/agents")
	if err != nil {
		t.Fatalf("GET /api/v1/agents: %v", err)
	}
	defer resp.Body.Close()

	var out struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode agents: %v", err)
	}
	if len(out.Agents) != 0 {
		t.Fatalf("expected 0 agents on blank machine without CLIs, got %+v", out.Agents)
	}
}

func TestPlannedRestartEndpointAndStartupQueueResumeVsCrashPause(t *testing.T) {
	home := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	dbPath := filepath.Join(t.TempDir(), "planned.db")
	ctx := context.Background()

	// 1. Start first instance, enqueue a pending item, and request planned restart over loopback HTTP.
	inst1, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.0",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start inst1: %v", err)
	}

	tp, err := inst1.st.CreateTopic(ctx, store.Topic{Title: "计划重启排队恢复"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, _, err := inst1.st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "重启后应恢复的排队消息",
		PendingTargets: []string{"nonexistent-agent"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry: %v", err)
	}

	prepCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	res, err := RequestPlannedRestart(prepCtx, inst1.Addr(), server.PlannedRestartRequest{
		Reason:       "test update",
		CancelActive: true,
	})
	cancel()
	if err != nil {
		t.Fatalf("RequestPlannedRestart: %v", err)
	}
	if res.Status != "prepared" {
		t.Fatalf("unexpected planned restart result: %+v", res)
	}
	tp2, err := inst1.st.CreateTopic(ctx, store.Topic{Title: "准备快照后仍能接单"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inst1.eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp2.ID, Content: "hello"}); err != nil {
		t.Fatalf("legacy cancelActive blocked dispatch: %v", err)
	}
	_ = inst1.Close(ctx)

	// 2. Restarting with a valid planned-restart manifest must consume it atomically and NOT pause queues.
	inst2, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.1",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start inst2: %v", err)
	}
	qs, err := inst2.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState after planned restart: %v", err)
	}
	if qs.Paused {
		t.Fatalf("expected queue NOT paused after planned restart, got paused=true (%q)", qs.PauseReason)
	}
	// Manifest must already be cleared (one-shot).
	if raw, _ := inst2.st.GetSetting(ctx, engine.PlannedRestartSettingKey); raw != "" {
		t.Fatalf("expected planned restart setting consumed on startup, got %q", raw)
	}

	// Wait for the startup planned-restart queue resume to drain before seeding a fresh
	// pending entry for the unplanned-restart check; otherwise inst2's in-flight drain
	// goroutine can consume the newly seeded entry before inst2.Close runs.
	inst2.eng.Wait()
	qsAfterResume, err := inst2.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState after planned resume: %v", err)
	}
	if len(qsAfterResume.Items) != 0 {
		t.Fatalf("expected planned restart resume to drain initial queued item, got %+v", qsAfterResume)
	}

	// Re-enqueue a pending item while inst2 is quiescent and simulate an unplanned crash/close WITHOUT planned restart.
	if _, _, err := inst2.st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        tp.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "崩溃后应暂停的排队消息",
		PendingTargets: []string{"nonexistent-agent"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("EnqueueTopicEntry 2: %v", err)
	}
	_ = inst2.Close(ctx)

	// 3. Unplanned restart (no manifest) must pause leftover pending queues.
	inst3, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.1",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start inst3: %v", err)
	}
	defer func() { _ = inst3.Close(ctx) }()

	qs3, err := inst3.st.GetTopicQueueState(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopicQueueState after crash: %v", err)
	}
	if !qs3.Paused || len(qs3.Items) != 1 {
		t.Fatalf("expected leftover queue to be paused with 1 item after unplanned restart, got %+v", qs3)
	}
}

func TestLocalServerRejectsFriendsLANPortMatchingMainHTTPPort(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	// Pre-seed lanPort=0 so this test never contends on default port 18991.
	seedFriends, err := json.Marshal(friends.FileState{
		Profile: friends.ProfileConfig{
			DisplayName: "TestLocalServer",
			LANEnabled:  true,
			LANPort:     0,
		},
		Friends: []friends.Friend{},
	})
	if err != nil {
		t.Fatalf("marshal seed friends: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "friends.json"), seedFriends, 0o600); err != nil {
		t.Fatalf("write seed friends: %v", err)
	}

	inst, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.50",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(ctx) }()

	_, portStr, err := net.SplitHostPort(inst.Addr())
	if err != nil {
		t.Fatalf("split addr %q: %v", inst.Addr(), err)
	}
	mainPort, err := strconv.Atoi(portStr)
	if err != nil || mainPort <= 0 {
		t.Fatalf("parse main port %q: %v", portStr, err)
	}

	payload, _ := json.Marshal(map[string]any{"lanPort": mainPort})
	req, err := http.NewRequestWithContext(ctx, http.MethodPatch, inst.URL()+"/api/v1/friends/profile", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PATCH friends/profile: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when setting friends lanPort=%d (main HTTP port), got %d", mainPort, resp.StatusCode)
	}

	getResp, err := http.Get(inst.URL() + "/api/v1/friends")
	if err != nil {
		t.Fatalf("GET friends: %v", err)
	}
	defer getResp.Body.Close()
	var snap friends.SnapshotView
	if err := json.NewDecoder(getResp.Body).Decode(&snap); err != nil {
		t.Fatalf("decode friends snapshot: %v", err)
	}
	if snap.Profile.LANPort == mainPort || snap.EffectivePort == mainPort {
		t.Fatalf("friends LAN listener must not adopt main HTTP port %d: %+v", mainPort, snap)
	}
}

func TestStartDoesNotSeedCwdProjectByDefault(t *testing.T) {
	workDir := t.TempDir()
	t.Chdir(workDir)
	homeDir := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("npm_config_cache", "")

	dbPath := filepath.Join(t.TempDir(), "no-seed-cwd.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "test",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(context.Background()) }()

	resp, err := http.Get(inst.URL() + "/api/v1/projects")
	if err != nil {
		t.Fatalf("GET /api/v1/projects: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/projects status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode projects: %v", err)
	}
	if len(out.Projects) != 0 {
		t.Fatalf("expected 0 auto-seeded projects on fresh start, got %+v", out.Projects)
	}
}

func TestLocalServerClearPlannedRestartEndpoint(t *testing.T) {
	home := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "clear-planned.db")
	inst, err := Start(ctx, Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.0.0",
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = inst.Close(ctx) }()

	if _, err := RequestPlannedRestart(ctx, inst.Addr(), server.PlannedRestartRequest{
		Reason:       "rollback test",
		CancelActive: true,
	}); err != nil {
		t.Fatalf("RequestPlannedRestart: %v", err)
	}
	if raw, err := inst.st.GetSetting(ctx, engine.PlannedRestartSettingKey); err != nil || raw == "" {
		t.Fatalf("expected manifest persisted after RequestPlannedRestart, got raw=%q err=%v", raw, err)
	}

	if err := ClearPlannedRestart(ctx, inst.Addr()); err != nil {
		t.Fatalf("ClearPlannedRestart: %v", err)
	}
	if raw, err := inst.st.GetSetting(ctx, engine.PlannedRestartSettingKey); err != nil || raw != "" {
		t.Fatalf("expected manifest deleted after ClearPlannedRestart, got raw=%q err=%v", raw, err)
	}
}

func TestStartSkipsCLIProbeWhenAlreadyProvisionedOrSeeded(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	var probeCalls atomic.Int32
	origDetect := detectReadyAdaptersFn
	detectReadyAdaptersFn = func(context.Context) ([]string, []string, []string) {
		probeCalls.Add(1)
		return nil, []string{"kimi"}, []string{"kimi"}
	}
	defer func() { detectReadyAdaptersFn = origDetect }()

	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "seeded.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	created, err := st.CreateAgent(ctx, store.Agent{
		ID: "existing-agent", Name: "existing", DisplayName: "Existing", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = st.Close()

	// 1. Non-empty DB startup must not probe CLIs or emit misleading skip logs.
	inst1, err := Start(ctx, Options{Addr: "127.0.0.1:0", DataPath: dbPath, Version: "test", SkipHandoverTake: true})
	if err != nil {
		t.Fatalf("Start non-empty DB: %v", err)
	}
	if err := inst1.st.DeleteAgent(ctx, created.ID); err != nil {
		_ = inst1.Close(ctx)
		t.Fatal(err)
	}
	_ = inst1.Close(ctx)

	// 2. Empty DB with agents_auto_seeded="1" must also skip CLI probing on restart.
	inst2, err := Start(ctx, Options{Addr: "127.0.0.1:0", DataPath: dbPath, Version: "test", SkipHandoverTake: true})
	if err != nil {
		t.Fatalf("Start seeded empty DB: %v", err)
	}
	_ = inst2.Close(ctx)

	if got := probeCalls.Load(); got != 0 {
		t.Fatalf("expected 0 CLI probes on initialized/seeded DB startups, got %d", got)
	}
	if rawLog, err := os.ReadFile(LogPath(dbPath)); err == nil && strings.Contains(string(rawLog), "skipped auto-provisioning") {
		t.Fatalf("unexpected auto-provision skip log on already-initialized DB:\n%s", string(rawLog))
	}
}
