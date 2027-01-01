package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCompanionLoopCLIAddUpdateTopicAndList(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	srcTopic, err := st.CreateTopic(ctx, store.Topic{Title: "修复 Issue #71", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	lib := library.NewManager(filepath.Join(tmp, "library"), library.Options{HomeDir: filepath.Join(tmp, "home"), DisablePATH: true})
	srv.SetLibraryManager(lib)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)

	// 1. loop add with --topic binds sourceTopicId and resolves sourceTopicTitle.
	var out bytes.Buffer
	if err := runCompanionCLI([]string{
		"loop", "add", "跟进 Issue #71 修复",
		"--due", "2d",
		"--desc", "待提 PR",
		"--topic", srcTopic.ID,
		"--json",
	}, "", &out); err != nil {
		t.Fatalf("loop add failed: %v", err)
	}
	var added companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &added); err != nil {
		t.Fatalf("decode loop add: %v (raw: %s)", err, out.String())
	}
	if added.SourceTopicID != srcTopic.ID || added.SourceTopicTitle != "修复 Issue #71" {
		t.Fatalf("expected source topic bound & titled, got %+v", added)
	}

	// 2. loop update refreshes title/desc/due/when while preserving sourceTopicId.
	out.Reset()
	if err := runCompanionCLI([]string{
		"loop", "update", added.ID,
		"--title", "跟进 Issue #71 合入",
		"--desc", "已提 PR，等待 CI",
		"--due", "3d",
		"--when", "下周复查",
		"--json",
	}, "", &out); err != nil {
		t.Fatalf("loop update failed: %v", err)
	}
	var updated companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &updated); err != nil {
		t.Fatalf("decode loop update: %v (raw: %s)", err, out.String())
	}
	if updated.Title != "跟进 Issue #71 合入" || updated.Desc != "已提 PR，等待 CI" || updated.WhenLabel != "下周复查" {
		t.Fatalf("unexpected updated loop: %+v", updated)
	}
	if updated.SourceTopicID != srcTopic.ID || updated.SourceTopicTitle != "修复 Issue #71" {
		t.Fatalf("expected source topic preserved on update, got %+v", updated)
	}

	// 3. companion list renders source topic info.
	out.Reset()
	if err := runCompanionCLI([]string{"list"}, "", &out); err != nil {
		t.Fatalf("companion list failed: %v", err)
	}
	if !strings.Contains(out.String(), "修复 Issue #71") || !strings.Contains(out.String(), srcTopic.ID) {
		t.Fatalf("expected companion list to include source topic, got:\n%s", out.String())
	}

	// 4. loop update --topic "" clears binding cleanly.
	out.Reset()
	if err := runCompanionCLI([]string{"loop", "update", added.ID, "--topic", "", "--json"}, "", &out); err != nil {
		t.Fatalf("loop update clear topic failed: %v", err)
	}
	var cleared companion.OpenLoop
	if err := json.Unmarshal(out.Bytes(), &cleared); err != nil {
		t.Fatalf("decode cleared loop: %v", err)
	}
	if cleared.SourceTopicID != "" || cleared.SourceTopicTitle != "" {
		t.Fatalf("expected source topic cleared, got %+v", cleared)
	}

	// 5. Validation errors: no fields, empty --title, empty --due.
	for _, badArgs := range [][]string{
		{"loop", "update", added.ID},
		{"loop", "update", added.ID, "--title", "   "},
		{"loop", "update", added.ID, "--due", ""},
	} {
		out.Reset()
		if err := runCompanionCLI(badArgs, "", &out); err == nil {
			t.Errorf("expected error for args %v, got nil", badArgs)
		}
	}
}

func TestCompanionSayCLIDoubleDashPreservesDashContent(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		args func(apiURL string) []string
		want string
	}{
		{"double dash bullet", func(u string) []string { return []string{"say", "--api", u, "--json", "--", "- say bullet"} }, "- say bullet"},
		{"double dash short flag", func(u string) []string { return []string{"say", "--api", u, "--json", "--", "-x"} }, "-x"},
		{"double dash help", func(u string) []string { return []string{"say", "--api", u, "--json", "--", "--help"} }, "--help"},
		{"markdown bullet without double dash", func(u string) []string { return []string{"say", "--api", u, "--json", "- 直接说列表"} }, "- 直接说列表"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			st, err := store.Open(filepath.Join(tmp, "clowder.db"))
			if err != nil {
				t.Fatalf("open store: %v", err)
			}
			defer st.Close()

			ctx := context.Background()
			if _, err := st.CreateAgent(ctx, store.Agent{
				ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
			}); err != nil {
				t.Fatal(err)
			}

			reg := runtime.NewDefaultRegistry()
			eng := engine.New(st, reg)
			srv := server.New(st, eng, reg)
			defer srv.Close()
			srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

			ts := httptest.NewServer(srv.Handler())
			defer ts.Close()

			var out bytes.Buffer
			if err := runCompanionCLI(tc.args(ts.URL), "", &out); err != nil {
				t.Fatalf("runCompanionCLI failed: %v\nout=%s", err, out.String())
			}
			var res companion.SayResult
			if err := json.Unmarshal(out.Bytes(), &res); err != nil {
				t.Fatalf("decode companion say json: %v (raw: %s)", err, out.String())
			}
			if res.Gated || res.TopicID == "" || res.MessageID == "" {
				t.Fatalf("unexpected companion say result: %+v", res)
			}
			msgs, err := st.ListMessages(ctx, res.TopicID, 0)
			if err != nil || len(msgs) == 0 {
				t.Fatalf("list companion messages: %v (len=%d)", err, len(msgs))
			}
			last := msgs[len(msgs)-1]
			if last.Content != tc.want {
				t.Fatalf("companion say content = %q, want %q", last.Content, tc.want)
			}
		})
	}

	var badOut bytes.Buffer
	if err := runCompanionCLI([]string{"say", "--api", "http://127.0.0.1:1", "--typo", "hi"}, "", &badOut); err == nil {
		t.Fatalf("expected error for unknown flag --typo in companion say")
	}
}

func TestCompanionMemorySetOverLimitAndOrganizerHotColdCLI(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	projDir := filepath.Join(tmp, "demo-repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "demo-repo", projDir)
	if err != nil {
		t.Fatal(err)
	}
	projTopic, err := st.CreateTopic(ctx, store.Topic{Title: "Demo 项目讨论", Status: store.TopicIdle}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	srv.SetMemoryDir(filepath.Join(tmp, "memory"))
	compMgr := companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg)
	srv.SetCompanionManager(compMgr)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	snap, err := compMgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// Simulate exact environment injected into organizer subprocess by organizer.go.
	orgEnv := eng.BuildCLISubprocessEnv(snap.Config.TopicID, "antigravity")
	t.Setenv("CLOWDER_MESSAGE_ID", "")
	for k, v := range orgEnv {
		t.Setenv(k, v)
	}
	evMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: snap.Config.TopicID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "继续", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence message: %v", err)
	}
	evidenceArg := snap.Config.TopicID + ":" + evMsg.ID

	// 1. clowder companion memory set rejects over-limit writes with rune count + limit and leaves existing content intact.
	var out bytes.Buffer
	initialDecisions := ""
	var initialDecisionsVer int64
	for _, m := range snap.Memories {
		if m.ID == "decisions" {
			initialDecisions = m.Content
			initialDecisionsVer = m.Version
			break
		}
	}
	if err := runCompanionCLI([]string{"memory", "set", "decisions", "--content", "保留原拍板口径", "--expected-version", strconv.FormatInt(initialDecisionsVer, 10), "--evidence", evidenceArg}, "", &out); err != nil {
		t.Fatalf("agent memory silent set failed: %v", err)
	}
	initialDecisions = "保留原拍板口径"
	// Agent mode requires explicit --expected-version for set/clear.
	preLimitSnap, err := compMgr.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var preLimitVer int64
	for _, m := range preLimitSnap.Memories {
		if m.ID == "decisions" {
			preLimitVer = m.Version
		}
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "set", "decisions", "--content", "漏传版本不应写入", "--evidence", evidenceArg}, "", &out); err == nil || !strings.Contains(err.Error(), "--expected-version") {
		t.Fatalf("memory set without --expected-version must error: err=%v out=%s", err, out.String())
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "clear", "decisions", "--evidence", evidenceArg}, "", &out); err == nil || !strings.Contains(err.Error(), "--expected-version") {
		t.Fatalf("memory clear without --expected-version must error: err=%v out=%s", err, out.String())
	}
	out.Reset()
	overText := strings.Repeat("拍", 251)
	err = runCompanionCLI([]string{"memory", "set", "decisions", "--expected-version", strconv.FormatInt(preLimitVer, 10), "--content", overText, "--evidence", evidenceArg}, "", &out)
	if err == nil {
		t.Fatalf("expected non-nil error for over-limit companion memory set")
	}
	if !strings.Contains(err.Error(), "251") || !strings.Contains(err.Error(), "250") {
		t.Fatalf("expected error to report current & max rune counts, got: %v", err)
	}
	snapAfter, err := compMgr.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range snapAfter.Memories {
		if m.ID == "decisions" && m.Content != initialDecisions {
			t.Fatalf("expected decisions content preserved after over-limit rejection, got %q want %q", m.Content, initialDecisions)
		}
	}

	// 1b. --expected-version is passed through: stale version skips with 409, current version succeeds.
	var decisionsVer int64
	for _, m := range snapAfter.Memories {
		if m.ID == "decisions" {
			decisionsVer = m.Version
			break
		}
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "set", "decisions", "--expected-version", "999", "--evidence", evidenceArg, "--content", "should skip"}, "", &out); err != nil {
		t.Fatalf("stale --expected-version should skip without error: %v", err)
	}
	if !strings.Contains(out.String(), "已跳过") {
		t.Fatalf("stale --expected-version should report skipped: %s", out.String())
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "set", "decisions", "--expected-version", "0", "--evidence", evidenceArg, "--content", "should skip"}, "", &out); err != nil {
		t.Fatalf("stale --expected-version 0 should skip: %v", err)
	}
	if !strings.Contains(out.String(), "已跳过") {
		t.Fatalf("stale --expected-version 0 should report skipped: %s", out.String())
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "set", "decisions", "--expected-version", strconv.FormatInt(decisionsVer, 10), "--evidence", evidenceArg, "--content", "已按版本更新"}, "", &out); err != nil {
		t.Fatalf("expected matching --expected-version %d to succeed: %v", decisionsVer, err)
	}
	if !strings.Contains(out.String(), "已自动应用") {
		t.Fatalf("matching version should auto-apply silently: %s", out.String())
	}
	appliedSnap, _ := compMgr.Snapshot(ctx)
	var appliedVer int64
	for _, m := range appliedSnap.Memories {
		if m.ID == "decisions" && m.Content != "已按版本更新" {
			t.Fatalf("matching version did not update decisions: %q", m.Content)
		}
		if m.ID == "decisions" {
			appliedVer = m.Version
		}
	}
	// Stale baseline after manual edit skips 409 and preserves manual content.
	manualDecisions := "用户手改后的拍板口径"
	if _, err := compMgr.UpdateMemory(ctx, "decisions", companion.UpdateMemoryInput{Content: &manualDecisions, ExpectedVersion: &appliedVer}); err != nil {
		t.Fatalf("manual decisions edit: %v", err)
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "set", "decisions", "--expected-version", strconv.FormatInt(appliedVer, 10), "--evidence", evidenceArg, "--content", "旧基线覆盖应跳过"}, "", &out); err != nil {
		t.Fatalf("stale baseline after manual edit should skip: %v", err)
	}
	if !strings.Contains(out.String(), "已跳过") {
		t.Fatalf("stale baseline after manual edit should report skipped: %s", out.String())
	}
	manualSnap, _ := compMgr.Snapshot(ctx)
	for _, m := range manualSnap.Memories {
		if m.ID == "decisions" && m.Content != manualDecisions {
			t.Fatalf("stale baseline overwrote manual decisions: %q want %q", m.Content, manualDecisions)
		}
	}
	// 1c. Agent CLI memory rm: without trusted evidence rejects with 403; with direct chat evidence creates pending authorization card and never deletes until approved.
	autoOn, autoOff := true, false
	unlocked, err := compMgr.CreateMemory(ctx, companion.CreateMemoryInput{
		Title: "Temp Note", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "note",
	})
	if err != nil {
		t.Fatalf("CreateMemory unlocked: %v", err)
	}
	locked, err := compMgr.CreateMemory(ctx, companion.CreateMemoryInput{
		Title: "Locked Rule", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOff, Content: "note",
	})
	if err != nil {
		t.Fatalf("CreateMemory locked: %v", err)
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "rm", unlocked.ID, "--json"}, "", &out); err != nil {
		t.Fatalf("agent memory rm without evidence: %v", err)
	}
	var rmJSON struct {
		Proposals []store.Approval `json:"proposals"`
		Skipped   []struct {
			ID      string `json:"id"`
			Status  int    `json:"status"`
			Message string `json:"message"`
		} `json:"skipped"`
	}
	if err := json.Unmarshal(out.Bytes(), &rmJSON); err != nil || len(rmJSON.Proposals) != 0 || len(rmJSON.Skipped) != 1 || rmJSON.Skipped[0].Status != 403 {
		t.Fatalf("agent memory rm without evidence must report skipped 403: err=%v out=%s", err, out.String())
	}
	if strings.Contains(out.String(), `"removed"`) {
		t.Fatalf("agent memory rm --json must not claim removed: %s", out.String())
	}
	out.Reset()
	t.Setenv("CLOWDER_MESSAGE_ID", evMsg.ID)
	if err := runCompanionCLI([]string{"memory", "rm", locked.ID, "--evidence", evidenceArg}, "", &out); err != nil {
		t.Fatalf("agent interactive memory rm: %v", err)
	}
	if !strings.Contains(out.String(), "等待人类批准") || strings.Contains(out.String(), "已删除记忆") {
		t.Fatalf("agent interactive memory rm must create authorization card without deleting: %s", out.String())
	}
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "rm", unlocked.ID, locked.ID, "--evidence", evidenceArg, "--json"}, "", &out); err != nil {
		t.Fatalf("agent multi memory rm: %v", err)
	}
	var multi struct {
		Proposals []store.Approval `json:"proposals"`
		Skipped   []map[string]any `json:"skipped"`
	}
	if err := json.Unmarshal(out.Bytes(), &multi); err != nil || len(multi.Proposals) != 2 || len(multi.Skipped) != 0 {
		t.Fatalf("agent interactive multi memory rm --json must return 2 pending cards: err=%v out=%s", err, out.String())
	}
	if strings.Contains(out.String(), `"removed"`) {
		t.Fatalf("multi rm JSON must not claim removed: %s", out.String())
	}
	afterRmSnap, err := compMgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	seenMem := map[string]bool{}
	for _, m := range afterRmSnap.Memories {
		seenMem[m.ID] = true
	}
	if !seenMem[unlocked.ID] || !seenMem[locked.ID] {
		t.Fatalf("agent memory rm must skip without deleting: %+v", afterRmSnap.Memories)
	}
	pendingDel, _ := st.ListApprovals(ctx, store.ApprovalFilter{Status: "pending"})
	if len(pendingDel) != 2 {
		t.Fatalf("interactive agent memory rm should keep 1 latest pending card per target (2 total), got %+v", pendingDel)
	}
	// 1c-2. Agent CLI memory add submits pending authorization card without creating the memory yet.
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "add", "工程实践", "--prompt", "提炼迭代速度原则", "--max-chars", "300", "--visible", "*", "--content", "快跑快验", "--evidence", evidenceArg}, "", &out); err != nil {
		t.Fatalf("agent interactive memory add: %v", err)
	}
	if !strings.Contains(out.String(), "等待人类批准") || strings.Contains(out.String(), "已新建记忆") {
		t.Fatalf("agent interactive memory add must create authorization card: %s", out.String())
	}
	afterAddSnap, _ := compMgr.Snapshot(ctx)
	for _, m := range afterAddSnap.Memories {
		if m.Title == "工程实践" {
			t.Fatalf("agent memory add must not create memory before approval: %+v", m)
		}
	}

	// 1d. Stripped CLOWDER_AGENT_ID with --evidence or partial CLOWDER_TOPIC_ID fails closed.
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_MESSAGE_ID", "")
	for _, tc := range []struct {
		name, topic string
		agentCLI    bool
		args        []string
	}{
		{"mem-add-ev", "", false, []string{"memory", "add", "工程实践", "--evidence", evidenceArg}},
		{"mem-set-ev", "", false, []string{"memory", "set", locked.ID, "--content", "x", "--expected-version", "1", "--evidence", evidenceArg}},
		{"mem-clear-ev", "", false, []string{"memory", "clear", locked.ID, "--expected-version", "1", "--evidence", evidenceArg}},
		{"mem-rm-ev", "", false, []string{"memory", "rm", locked.ID, "--evidence", evidenceArg}},
		{"mem-set-topic", snap.Config.TopicID, false, []string{"memory", "set", locked.ID, "--content", "x", "--expected-version", "1"}},
		{"prof-set-ev", "", true, []string{"profile", "set", "antigravity", "--api", ts.URL, "--cautions", "x", "--expected-version", "0", "--evidence", evidenceArg}},
		{"prof-clear-topic", snap.Config.TopicID, true, []string{"profile", "clear", "antigravity", "--api", ts.URL, "--expected-version", "0"}},
	} {
		t.Setenv("CLOWDER_TOPIC_ID", tc.topic)
		out.Reset()
		var err error
		if tc.agentCLI {
			err = runAgentCLI(tc.args, "", nil, &out)
		} else {
			err = runCompanionCLI(tc.args, "", &out)
		}
		if err == nil || !strings.Contains(err.Error(), "CLOWDER_AGENT_ID") {
			t.Fatalf("%s must fail closed without CLOWDER_AGENT_ID: err=%v out=%s", tc.name, err, out.String())
		}
	}
	if hist, err := compMgr.GetMemoryHistory(ctx, locked.ID); err != nil || len(hist.History) != 0 {
		t.Fatalf("failed-closed CLI writes must not touch locked memory: hist=%+v err=%v", hist, err)
	}
	// 1e. Direct human CLI (no CLOWDER_AGENT_ID/TOPIC/MESSAGE or --evidence) creates memory directly.
	t.Setenv("CLOWDER_TOPIC_ID", "")
	out.Reset()
	if err := runCompanionCLI([]string{"memory", "add", "手动直建记忆", "--max-chars", "240", "--content", "人类直建"}, "", &out); err != nil {
		t.Fatalf("human CLI memory add failed: %v", err)
	}
	if !strings.Contains(out.String(), "已新建记忆") {
		t.Fatalf("human CLI memory add output mismatch: %s", out.String())
	}
	t.Setenv("CLOWDER_AGENT_ID", "antigravity")
	t.Setenv("CLOWDER_TOPIC_ID", snap.Config.TopicID)

	// 2. Organizer subprocess env reliably runs clowder memory save/search/list/forget even when auto-extract is off.
	out.Reset()
	if err := runMemoryCLI([]string{"save", "--scope", "global", "--kind", "fact", "已结案阶段事实：中继方案C已稳定收尾"}, "", &out); err != nil {
		t.Fatalf("organizer memory save global failed: %v", err)
	}
	var savedGlobal struct {
		ID    string `json:"id"`
		Scope string `json:"scope"`
	}
	if err := json.Unmarshal(out.Bytes(), &savedGlobal); err != nil || savedGlobal.ID == "" || savedGlobal.Scope != "global" {
		t.Fatalf("unexpected global memory save output: %s (err=%v)", out.String(), err)
	}

	out.Reset()
	if err := runMemoryCLI([]string{"save", "--scope", "project", "--topic", projTopic.ID, "--kind", "fact", "demo-repo 专用构建约定"}, "", &out); err != nil {
		t.Fatalf("organizer memory save project with --topic failed: %v", err)
	}
	var savedProj struct {
		ID    string `json:"id"`
		Scope string `json:"scope"`
	}
	if err := json.Unmarshal(out.Bytes(), &savedProj); err != nil || savedProj.ID == "" || savedProj.Scope != "project" {
		t.Fatalf("unexpected project memory save output: %s (err=%v)", out.String(), err)
	}

	out.Reset()
	if err := runMemoryCLI([]string{"search", "中继方案C"}, "", &out); err != nil || !strings.Contains(out.String(), "中继方案C") {
		t.Fatalf("organizer memory search global failed: err=%v out=%s", err, out.String())
	}
	out.Reset()
	if err := runMemoryCLI([]string{"list", "--scope", "project", "--topic", projTopic.ID}, "", &out); err != nil || !strings.Contains(out.String(), "demo-repo 专用构建约定") {
		t.Fatalf("organizer memory list project failed: err=%v out=%s", err, out.String())
	}
	out.Reset()
	if err := runMemoryCLI([]string{"forget", savedGlobal.ID}, "", &out); err != nil || !strings.Contains(out.String(), `"forgotten":true`) {
		t.Fatalf("organizer memory forget failed: err=%v out=%s", err, out.String())
	}
}

func TestCompanionGreetingCLISetShowClear(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_AGENT_ID", "codex")

	var out bytes.Buffer
	if err := runCompanionCLI([]string{"greeting", "set", "回归门禁全绿了，今天盘哪块？", "--ttl", "8h", "--json"}, "", &out); err != nil {
		t.Fatalf("greeting set failed: %v", err)
	}
	var setRes struct {
		Greeting *companion.DraftGreeting `json:"greeting"`
	}
	if err := json.Unmarshal(out.Bytes(), &setRes); err != nil {
		t.Fatalf("decode greeting set: %v (raw: %s)", err, out.String())
	}
	if setRes.Greeting == nil || setRes.Greeting.Text != "回归门禁全绿了，今天盘哪块？" || setRes.Greeting.AgentID != "codex" || setRes.Greeting.AgentName != "砚砚" {
		t.Fatalf("unexpected greeting set result: %+v", setRes.Greeting)
	}

	out.Reset()
	if err := runCompanionCLI([]string{"greeting", "show"}, "", &out); err != nil {
		t.Fatalf("greeting show failed: %v", err)
	}
	if !strings.Contains(out.String(), "回归门禁全绿了，今天盘哪块？") || !strings.Contains(out.String(), "砚砚") {
		t.Fatalf("expected greeting show output to include text and author, got:\n%s", out.String())
	}

	out.Reset()
	if err := runCompanionCLI([]string{"list"}, "", &out); err != nil {
		t.Fatalf("companion list failed: %v", err)
	}
	if !strings.Contains(out.String(), "回归门禁全绿了，今天盘哪块？") {
		t.Fatalf("expected companion list to include greeting, got:\n%s", out.String())
	}

	out.Reset()
	if err := runCompanionCLI([]string{"greeting", "clear", "--json"}, "", &out); err != nil {
		t.Fatalf("greeting clear failed: %v", err)
	}
	var clearRes struct {
		Greeting *companion.DraftGreeting `json:"greeting"`
	}
	if err := json.Unmarshal(out.Bytes(), &clearRes); err != nil {
		t.Fatalf("decode greeting clear: %v", err)
	}
	if clearRes.Greeting != nil {
		t.Fatalf("expected nil greeting after clear, got %+v", clearRes.Greeting)
	}
}

func TestCompanionCaptureCLI(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.OpenTest(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_AGENT_ID", "")
	t.Setenv("CLOWDER_TOPIC_ID", "")

	var out bytes.Buffer
	if err := runCompanionCLI([]string{"capture", "https://example.com/paper", "--title", "Paper", "--selection", "重点句子", "--note", "回头对照", "--json"}, "", &out); err != nil {
		t.Fatalf("companion capture failed: %v", err)
	}
	var added struct {
		Capture companion.Capture `json:"capture"`
	}
	if err := json.Unmarshal(out.Bytes(), &added); err != nil || added.Capture.ID == "" || added.Capture.Kind != "selection" {
		t.Fatalf("unexpected capture CLI output: %s err=%v", out.String(), err)
	}

	out.Reset()
	if err := runCompanionCLI([]string{"captures", "--status", "pending"}, "", &out); err != nil {
		t.Fatalf("companion captures failed: %v", err)
	}
	if !strings.Contains(out.String(), added.Capture.ID) || !strings.Contains(out.String(), "Paper") {
		t.Fatalf("unexpected captures output:\n%s", out.String())
	}

	// Agent subprocess cannot forge or delete human captures via CLI.
	t.Setenv("CLOWDER_AGENT_ID", "codex")
	out.Reset()
	if err := runCompanionCLI([]string{"capture", "https://example.com/forged"}, "", &out); err == nil {
		t.Fatal("expected agent subprocess capture to be rejected")
	}

	t.Setenv("CLOWDER_AGENT_ID", "")
	out.Reset()
	if err := runCompanionCLI([]string{"capture", "rm", added.Capture.ID}, "", &out); err != nil {
		t.Fatalf("companion capture rm failed: %v", err)
	}
}
