package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicCLISpawnRelationsAndTags(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-cli.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已开始处理子任务"})
		},
	})
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", "")

	proj, _ := st.EnsureProject(ctx, "clowder-ai", t.TempDir())
	parent, _ := st.CreateTopic(ctx, store.Topic{Title: "重构账号系统"}, []string{proj.ID})

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", parent.ID)
	t.Setenv("CLOWDER_MESSAGE_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "claude")

	for _, input := range []io.Reader{strings.NewReader("\xff"), strings.NewReader(" \n"), strings.NewReader(strings.Repeat("x", store.MaxContentBytes+1))} {
		if err := runTopicCLI([]string{"fork", "invalid", "--prompt", "-"}, "", input, io.Discard); err == nil {
			t.Fatal("accepted invalid, blank or oversized prompt")
		}
	}
	if err := runTopicCLI([]string{"new", "invalid", "--prompt", "-"}, "", iotest.ErrReader(io.ErrUnexpectedEOF), io.Discard); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("prompt read error: %v", err)
	}

	// 1. Spawn a native child subtopic via CLI
	prompt := strings.Repeat("定位路径大小写问题\n", 3000) + "末行"
	var spawnOut bytes.Buffer
	if err := runTopicCLI([]string{
		"spawn", "Windows 路径修复",
		"--to", "codex",
		"--prompt", "-",
		"--json",
	}, "", strings.NewReader(prompt), &spawnOut); err != nil {
		t.Fatalf("topic spawn failed: %v", err)
	}
	var spawned engine.SpawnSubtopicResult
	if err := json.Unmarshal(spawnOut.Bytes(), &spawned); err != nil {
		t.Fatalf("decode spawn json: %v (raw: %s)", err, spawnOut.String())
	}
	if spawned.Topic.Title != "Windows 路径修复" || spawned.Topic.SourceTopicID != parent.ID {
		t.Fatalf("unexpected spawned topic: %#v", spawned.Topic)
	}
	if len(spawned.WokeTargets) != 1 || spawned.WokeTargets[0] != "codex" {
		t.Fatalf("expected codex woken, got %#v", spawned.WokeTargets)
	}

	msgs, err := st.ListMessages(ctx, spawned.Topic.ID, 0)
	if err != nil || len(msgs) == 0 || msgs[0].AgentID != "claude" || msgs[0].Content != prompt {
		t.Fatalf("spawn lost sender or multiline prompt: %v", err)
	}

	// 2. Check relations from spawned topic sees parent
	var relOut bytes.Buffer
	if err := runTopicCLI([]string{"relations", "--topic", spawned.Topic.ID}, "", nil, &relOut); err != nil {
		t.Fatalf("topic relations failed: %v", err)
	}
	if !strings.Contains(relOut.String(), "[parent]") || !strings.Contains(relOut.String(), "重构账号系统") {
		t.Fatalf("expected parent relation in output, got: %s", relOut.String())
	}

	// 3. Detach via CLI turns subtopic into standalone topic
	var detachOut bytes.Buffer
	if err := runTopicCLI([]string{"detach", "--topic", spawned.Topic.ID}, "", nil, &detachOut); err != nil {
		t.Fatalf("topic detach failed: %v", err)
	}
	if !strings.Contains(detachOut.String(), "脱离为独立话题") {
		t.Fatalf("unexpected detach output: %s", detachOut.String())
	}
	detachedTopic, _ := st.GetTopic(ctx, spawned.Topic.ID)
	if detachedTopic.SourceTopicID != "" || detachedTopic.SpawnDepth != 0 {
		t.Fatalf("expected topic detached, got %+v", detachedTopic)
	}

	// 4. Agent topic title naming respects manual lock
	autoTopic, err := st.CreateTopic(ctx, store.Topic{Title: ""}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	var titleOut bytes.Buffer
	if err := runTopicCLI([]string{"title", "重构登录鉴权", "--topic", autoTopic.ID}, "", nil, &titleOut); err != nil {
		t.Fatalf("topic title failed: %v", err)
	}
	if !strings.Contains(titleOut.String(), "重构登录鉴权") {
		t.Fatalf("unexpected title output: %s", titleOut.String())
	}
	gotAuto, _ := st.GetTopic(ctx, autoTopic.ID)
	if gotAuto.Title != "重构登录鉴权" || gotAuto.TitleSource != store.TitleSourceAgent {
		t.Fatalf("expected agent title saved, got %+v", gotAuto)
	}

	// Manual rename (empty --from) locks against subsequent agent rename.
	titleOut.Reset()
	if err := runTopicCLI([]string{"title", "人类手动标题", "--topic", autoTopic.ID, "--from", ""}, "", nil, &titleOut); err != nil {
		t.Fatalf("manual topic title failed: %v", err)
	}
	titleOut.Reset()
	if err := runTopicCLI([]string{"title", "不应覆盖", "--topic", autoTopic.ID}, "", nil, &titleOut); err != nil {
		t.Fatalf("locked topic title failed: %v", err)
	}
	gotLocked, _ := st.GetTopic(ctx, autoTopic.ID)
	if gotLocked.Title != "人类手动标题" || gotLocked.TitleSource != store.TitleSourceManual {
		t.Fatalf("expected manual title locked, got %+v", gotLocked)
	}

	// 5. Endless-mode topic goal: lead drafts once via stdin, peer rejected, second agent draft ignored
	endlessTP, err := st.CreateTopic(ctx, store.Topic{
		Title:       "持续探索",
		LeadAgentID: "claude",
		EndlessMode: true,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	var goalOut bytes.Buffer
	if err := runTopicCLI([]string{"goal", "非统筹不能起草", "--topic", endlessTP.ID, "--from", "codex"}, "", nil, &goalOut); err == nil {
		t.Fatalf("expected non-lead agent goal draft to fail")
	}
	goalStdin := strings.NewReader("目标：验证纯带外控制。\n红线：不污染正文。")
	if err := runTopicCLI([]string{"goal", "-", "--topic", endlessTP.ID}, "", goalStdin, &goalOut); err != nil {
		t.Fatalf("lead topic goal failed: %v", err)
	}
	gotGoal, _ := st.GetTopic(ctx, endlessTP.ID)
	if gotGoal.EndlessGoal != "目标：验证纯带外控制。\n红线：不污染正文。" || gotGoal.EndlessGoalSource != store.EndlessGoalSourceAgent {
		t.Fatalf("unexpected endless goal: %+v", gotGoal)
	}
	goalOut.Reset()
	if err := runTopicCLI([]string{"goal", "试图覆盖", "--topic", endlessTP.ID}, "", nil, &goalOut); err != nil {
		t.Fatalf("second topic goal failed: %v", err)
	}
	if !strings.Contains(goalOut.String(), "只读") {
		t.Fatalf("expected read-only notice on second goal write, got: %s", goalOut.String())
	}
	gotGoalAfter, _ := st.GetTopic(ctx, endlessTP.ID)
	if gotGoalAfter.EndlessGoal != gotGoal.EndlessGoal {
		t.Fatalf("endless goal must remain read-only for agents, got %q", gotGoalAfter.EndlessGoal)
	}

	// 6. Project list CLI (plain & JSON) + cross-project spawn from daily companion topic
	proj2Dir := t.TempDir()
	proj2, err := st.EnsureProject(ctx, "heinote", proj2Dir)
	if err != nil {
		t.Fatal(err)
	}
	var projOut bytes.Buffer
	if err := runProjectCLI([]string{"list"}, "", &projOut); err != nil {
		t.Fatalf("project list failed: %v", err)
	}
	if !strings.Contains(projOut.String(), "clowder-ai") || !strings.Contains(projOut.String(), "heinote") {
		t.Fatalf("expected registered projects in output, got: %s", projOut.String())
	}
	projOut.Reset()
	if err := runProjectCLI([]string{"list", "--json"}, "", &projOut); err != nil {
		t.Fatalf("project list --json failed: %v", err)
	}
	var projJSON struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.Unmarshal(projOut.Bytes(), &projJSON); err != nil || len(projJSON.Projects) != 2 {
		t.Fatalf("expected 2 projects in json, got %+v err=%v", projJSON, err)
	}

	daily, err := st.CreateTopic(ctx, store.Topic{
		Title:             "日常",
		TitleSource:       store.TitleSourceManual,
		LeadAgentID:       "claude",
		PreferredAgentIDs: []string{"claude"},
		ExternalKey:       store.CompanionTopicExternalKey,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOWDER_TOPIC_ID", daily.ID)

	var dailySpawnOut bytes.Buffer
	if err := runTopicCLI([]string{
		"spawn", "修复小黑笔记同步",
		"--project", "heinote",
		"--to", "codex",
		"--prompt", "定位离线冲突问题",
		"--json",
	}, "", nil, &dailySpawnOut); err != nil {
		t.Fatalf("daily cross-project spawn failed: %v", err)
	}
	var dailySpawned engine.SpawnSubtopicResult
	if err := json.Unmarshal(dailySpawnOut.Bytes(), &dailySpawned); err != nil {
		t.Fatalf("decode daily spawn json: %v", err)
	}
	if len(dailySpawned.Topic.Projects) != 1 || dailySpawned.Topic.Projects[0].ID != proj2.ID {
		t.Fatalf("expected heinote project attached, got %#v", dailySpawned.Topic.Projects)
	}
	if len(dailySpawned.WokeTargets) != 1 || dailySpawned.WokeTargets[0] != "codex" {
		t.Fatalf("expected codex woken, got %#v", dailySpawned.WokeTargets)
	}

	// Plain-text spawn receipts must match the server's actual topic type (IsSubtopic),
	// not guess from CLI flags (Issue #2873: --project without --standalone is still a subtopic).
	for _, tc := range []struct {
		srcID       string
		title       string
		args        []string
		wantSub     bool
		wantReceipt string
		wantProject string
	}{
		{parent.ID, "默认子话题回执", []string{"spawn", "默认子话题回执"}, true, "已创建子话题", "项目：clowder-ai"},
		{parent.ID, "跨项目仍为子话题", []string{"spawn", "跨项目仍为子话题", "--project", "heinote"}, true, "已创建子话题", "项目：heinote"},
		{parent.ID, "完全独立排查", []string{"spawn", "完全独立排查", "--project", proj2Dir, "--standalone", "--lead", "claude"}, false, "已创建新话题", "项目：heinote"},
		{daily.ID, "伙伴独立话题", []string{"spawn", "伙伴独立话题"}, false, "已创建新话题", ""},
	} {
		t.Setenv("CLOWDER_TOPIC_ID", tc.srcID)
		var out bytes.Buffer
		if err := runTopicCLI(tc.args, "", nil, &out); err != nil {
			t.Fatalf("spawn %q failed: %v", tc.title, err)
		}
		got := out.String()
		if !strings.Contains(got, tc.wantReceipt) || (tc.wantProject != "" && !strings.Contains(got, tc.wantProject)) {
			t.Fatalf("spawn %q receipt = %q, want %q and %q", tc.title, got, tc.wantReceipt, tc.wantProject)
		}
		topics, err := st.ListTopics(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var found *store.Topic
		for i := range topics {
			if topics[i].Title == tc.title {
				found = &topics[i]
				break
			}
		}
		if found == nil || found.IsSubtopic != tc.wantSub {
			t.Fatalf("spawn %q stored topic = %+v, want IsSubtopic=%v", tc.title, found, tc.wantSub)
		}
	}
	t.Setenv("CLOWDER_TOPIC_ID", daily.ID)

	// Unknown project returns a clear error
	var badOut bytes.Buffer
	if err := runTopicCLI([]string{"spawn", "坏项目测试", "--project", "does-not-exist"}, "", nil, &badOut); err == nil {
		t.Fatalf("expected unknown project error")
	}

	// 7. Spawn with --then persists one-shot return hook and prints summary
	var thenOut bytes.Buffer
	if err := runTopicCLI([]string{
		"spawn", "带回传独立任务",
		"--project", "heinote",
		"--standalone",
		"--to", "codex",
		"--then", "claude",
		"--prompt", "完成并自动回传",
	}, "", nil, &thenOut); err != nil {
		t.Fatalf("topic spawn --then failed: %v", err)
	}
	if !strings.Contains(thenOut.String(), "收口回传") || !strings.Contains(thenOut.String(), "claude") {
		t.Fatalf("expected --then return summary in output, got: %s", thenOut.String())
	}

	// Invalid --then member fails fast
	var badThenOut bytes.Buffer
	if err := runTopicCLI([]string{
		"spawn", "坏回传成员",
		"--then", "no-such-agent",
	}, "", nil, &badThenOut); err == nil {
		t.Fatalf("expected invalid --then member to fail")
	}

	// 8. topic title preserves dash-leading title after --
	dashTopic, err := st.CreateTopic(ctx, store.Topic{Title: ""}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"- dash title", "-x", "--help"} {
		var out bytes.Buffer
		if err := runTopicCLI([]string{"title", "--topic", dashTopic.ID, "--api", ts.URL, "--", want}, "", nil, &out); err != nil {
			t.Fatalf("topic title -- %q failed: %v", want, err)
		}
		got, _ := st.GetTopic(ctx, dashTopic.ID)
		if got.Title != want {
			t.Fatalf("topic title = %q, want %q", got.Title, want)
		}
	}

	// Overriding --source-topic must not leak CLOWDER_MESSAGE_ID from another topic.
	t.Setenv("CLOWDER_TOPIC_ID", daily.ID)
	t.Setenv("CLOWDER_MESSAGE_ID", "msg-from-daily-only")
	var overrideOut bytes.Buffer
	if err := runTopicCLI([]string{
		"spawn", "跨源覆盖测试",
		"--source-topic", parent.ID,
		"--json",
	}, "", nil, &overrideOut); err != nil {
		t.Fatalf("spawn with overridden --source-topic failed: %v", err)
	}
	var overrideSpawned engine.SpawnSubtopicResult
	if err := json.Unmarshal(overrideOut.Bytes(), &overrideSpawned); err != nil {
		t.Fatalf("decode override spawn json: %v", err)
	}
	if overrideSpawned.Topic.SourceTopicID != parent.ID || overrideSpawned.Topic.SourceMessageID != "" {
		t.Fatalf("expected overridden sourceTopicId=%q with empty sourceMessageId, got %+v", parent.ID, overrideSpawned.Topic)
	}
	t.Setenv("CLOWDER_MESSAGE_ID", "")

	eng.Wait()
}

func TestTopicCLIProjects(t *testing.T) {
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-projects-cli.db"))
	must(err)
	defer st.Close()

	ctx := context.Background()
	reg := runtime.NewDefaultRegistry()
	ts := newTestProjectServer(t, st, engine.New(st, reg), reg)
	defer ts.Close()

	ensureProj := func(name string) store.Project {
		t.Helper()
		p, err := st.EnsureProject(ctx, name, t.TempDir())
		must(err)
		return p
	}
	projA, projB, projDash := ensureProj("alpha"), ensureProj("beta"), ensureProj("-dash")
	ensureProj("same")
	ensureProj("same")

	parent, err := st.CreateTopic(ctx, store.Topic{Title: "父话题"}, []string{projA.ID})
	must(err)
	worker, err := st.CreateTopic(ctx, store.Topic{
		Title: "跨项目工位", SourceTopicID: parent.ID, SpawnDepth: 1,
		ReturnTopicID: parent.ID, ReturnAgentID: "claude",
	}, []string{projA.ID})
	must(err)
	_, err = st.CreateMessage(ctx, store.Message{
		TopicID: worker.ID, SenderType: store.SenderUser, SenderName: "User",
		Content: "preserved history", Status: store.StatusComplete,
	})
	must(err)
	setGroup := func(add bool) {
		t.Helper()
		gc := store.GroupChanges{Assignments: []store.Assignment{{TopicID: worker.ID, GroupName: "核心"}}}
		if add {
			gc.Add = []string{"核心"}
		}
		_, err := st.ChangeGroups(ctx, projA.ID, store.GroupOperation{GroupChanges: gc})
		must(err)
	}
	setGroup(true)
	coordB, err := st.CreateTopic(ctx, store.Topic{Title: "B 项目协调"}, []string{projB.ID})
	must(err)

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", worker.ID)

	peerListSame := func() string {
		t.Helper()
		var b bytes.Buffer
		must(runPeerCLI([]string{"list", "--same-project", "--current-topic", coordB.ID}, "", nil, &b))
		return b.String()
	}
	assertProjects := func(wantIDs ...string) store.Topic {
		t.Helper()
		got, err := st.GetTopic(ctx, worker.ID)
		must(err)
		if len(got.Projects) != len(wantIDs) {
			t.Fatalf("projects=%+v, want %v", got.Projects, wantIDs)
		}
		for i, id := range wantIDs {
			if got.Projects[i].ID != id {
				t.Fatalf("project[%d]=%s, want %s", i, got.Projects[i].ID, id)
			}
		}
		return got
	}

	// Issue #2834 repro: worker under projA is invisible to peer list --same-project from projB until migrated.
	if got := peerListSame(); strings.Contains(got, worker.ID) {
		t.Fatalf("expected worker hidden from projB before move, got: %s", got)
	}

	// 1. Move to projB via alias + --project (case-insensitive name), preserving history & lineage while clearing old group.
	var out bytes.Buffer
	must(runTopicCLI([]string{"move", "--topic", worker.ID, "--project", "BETA"}, "", nil, &out))
	if !strings.Contains(out.String(), "beta") {
		t.Fatalf("unexpected move output: %s", out.String())
	}
	moved := assertProjects(projB.ID)
	if moved.SourceTopicID != parent.ID || moved.SpawnDepth != 1 || moved.ReturnTopicID != parent.ID || moved.ReturnAgentID != "claude" || moved.GroupName != "" {
		t.Fatalf("lineage/group mismatch after move: %+v", moved)
	}
	if msgs, err := st.ListMessages(ctx, worker.ID, 0); err != nil || len(msgs) != 1 || msgs[0].Content != "preserved history" {
		t.Fatalf("messages mutated after move: %+v err=%v", msgs, err)
	}
	if got := peerListSame(); !strings.Contains(got, worker.ID) {
		t.Fatalf("expected migrated worker visible under projB, got: %s", got)
	}

	// 2. M:N order & dedup (path + ID + duplicate name) via --json, then verify invalid inputs never mutate [projA, projB] or group.
	out.Reset()
	must(runTopicCLI([]string{"projects", projA.Path, projB.ID, "alpha", "--json"}, "", nil, &out))
	var decoded store.Topic
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil || len(decoded.Projects) != 2 || decoded.Projects[0].ID != projA.ID || decoded.Projects[1].ID != projB.ID {
		t.Fatalf("unexpected M:N json output: %s (err=%v)", out.String(), err)
	}
	setGroup(false)
	for _, args := range [][]string{
		{"projects"},
		{"projects", "--clear", "alpha"},
		{"projects", "--clear", "--project", "alpha"},
		{"projects", "--clear", "--project", ""},
		{"move", worker.ID, "--project", "alpha"},
		{"projects", "--project", "", "--project", "beta"},
		{"projects", "--project", ",beta"},
		{"projects", "--project", "alpha,"},
		{"projects", "--project", " , "},
		{"projects", "beta", "--project"},
		{"projects", "", "beta"},
		{"projects", "same"},
		{"projects", "alpha", "does-not-exist"},
		{"projects", "--topic", "no-such-topic", "alpha"},
		{"projects", "--topic", "", "alpha"},
		{"projects", "--bogus", "alpha"},
	} {
		if err := runTopicCLI(args, "", nil, io.Discard); err == nil {
			t.Fatalf("expected error for %v", args)
		}
		if cur := assertProjects(projA.ID, projB.ID); cur.GroupName != "核心" {
			t.Fatalf("args %v mutated group_name to %q", args, cur.GroupName)
		}
	}

	// 3. Comma-separated reorder (mv alias), cwd "." (project alias), dash-leading selector after "--", and --clear.
	must(runTopicCLI([]string{"mv", "--project", projB.ID + ",alpha"}, "", nil, io.Discard))
	assertProjects(projB.ID, projA.ID)
	t.Chdir(projA.Path)
	must(runTopicCLI([]string{"project", "."}, "", nil, io.Discard))
	assertProjects(projA.ID)
	must(runTopicCLI([]string{"projects", "--", "-dash"}, "", nil, io.Discard))
	assertProjects(projDash.ID)
	out.Reset()
	must(runTopicCLI([]string{"projects", "--clear"}, "", nil, &out))
	if !strings.Contains(out.String(), "已清空") {
		t.Fatalf("unexpected clear output: %s", out.String())
	}
	cleared := assertProjects()
	if cleared.SourceTopicID != parent.ID || cleared.SpawnDepth != 1 {
		t.Fatalf("lineage lost after clear: %+v", cleared)
	}
}

func TestTopicCLISpawnHelpDistinguishesStandaloneAndSubtopic(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		args    []string
		wantErr error
	}{
		{name: "topic usage", args: []string{"--help"}},
		{name: "topic spawn help", args: []string{"spawn", "--help"}, wantErr: flag.ErrHelp},
	} {
		var out bytes.Buffer
		err := runTopicCLI(tc.args, "", nil, &out)
		if !errors.Is(err, tc.wantErr) {
			t.Fatalf("%s: err = %v, want %v", tc.name, err, tc.wantErr)
		}
		got := out.String()
		for _, want := range []string{"--standalone", "splitting current work", "new topic", "new session", "another session", "--project"} {
			if !strings.Contains(got, want) {
				t.Errorf("%s output missing %q:\n%s", tc.name, want, got)
			}
		}
	}
}

func TestTopicCLIArchiveAndUnarchive(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-archive-cli.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	var apiURL string
	busyStarted := make(chan struct{}, 2)
	busyRelease := make(chan struct{})
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" {
				busyStarted <- struct{}{}
				select {
				case <-busyRelease:
				case <-runCtx.Done():
				}
				return
			}
			var out bytes.Buffer
			err := runTopicCLI([]string{"archive", "--api", apiURL, "--json"}, "", nil, &out)
			if err != nil {
				t.Errorf("in-turn topic archive failed: %v", err)
				return
			}
			var res engine.TopicArchiveResult
			if uErr := json.Unmarshal(out.Bytes(), &res); uErr != nil || !res.Deferred || !res.Applied {
				t.Errorf("in-turn archive json=%s err=%v", out.String(), uErr)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "好的，已安排归档。"})
		},
	})
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	apiURL = ts.URL
	eng.SetCLIEnv(ts.URL, "clowder", "")

	t1, _ := st.CreateTopic(ctx, store.Topic{Title: "当前话题", LeadAgentID: "claude"}, nil)
	t2, _ := st.CreateTopic(ctx, store.Topic{Title: "另一话题"}, nil)
	child, _ := st.CreateTopic(ctx, store.Topic{Title: "子话题", SourceTopicID: t2.ID, SpawnDepth: 1}, nil)
	daily, _ := st.CreateTopic(ctx, store.Topic{Title: "日常", ExternalKey: store.CompanionTopicExternalKey}, nil)

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", t1.ID)
	t.Setenv("CLOWDER_AGENT_ID", "")

	// Help output exposes archive & unarchive.
	var helpOut bytes.Buffer
	if err := runTopicCLI([]string{"--help"}, "", nil, &helpOut); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(helpOut.String(), "topic archive") || !strings.Contains(helpOut.String(), "topic unarchive") {
		t.Fatalf("topic help missing archive/unarchive:\n%s", helpOut.String())
	}

	// 1. Default CLOWDER_TOPIC_ID archive + idempotent repeat + restore alias + idempotent unarchive.
	var out bytes.Buffer
	if err := runTopicCLI([]string{"archive"}, "", nil, &out); err != nil {
		t.Fatalf("archive default topic: %v", err)
	}
	if !strings.Contains(out.String(), "已归档话题「当前话题」") {
		t.Fatalf("unexpected archive output: %s", out.String())
	}
	if tp, _ := st.GetTopic(ctx, t1.ID); !tp.Archived {
		t.Fatalf("expected t1 archived")
	}
	out.Reset()
	if err := runTopicCLI([]string{"archive"}, "", nil, &out); err != nil || !strings.Contains(out.String(), "已处于归档状态") {
		t.Fatalf("idempotent archive out=%q err=%v", out.String(), err)
	}
	out.Reset()
	if err := runTopicCLI([]string{"restore", "--json"}, "", nil, &out); err != nil {
		t.Fatalf("restore default topic: %v", err)
	}
	var unarchRes engine.TopicArchiveResult
	if err := json.Unmarshal(out.Bytes(), &unarchRes); err != nil || !unarchRes.Applied || unarchRes.Topic.Archived {
		t.Fatalf("unexpected unarchive json: %s (err=%v)", out.String(), err)
	}
	out.Reset()
	if err := runTopicCLI([]string{"unarchive"}, "", nil, &out); err != nil || !strings.Contains(out.String(), "无需恢复") {
		t.Fatalf("idempotent unarchive out=%q err=%v", out.String(), err)
	}

	// 2. Positional target overrides CLOWDER_TOPIC_ID (never archives current topic by mistake) + --subtree.
	out.Reset()
	if err := runTopicCLI([]string{"archive", t2.ID, "--subtree"}, "", nil, &out); err != nil {
		t.Fatalf("subtree archive positional: %v", err)
	}
	if !strings.Contains(out.String(), "1 个子话题") {
		t.Fatalf("unexpected subtree output: %s", out.String())
	}
	if got1, _ := st.GetTopic(ctx, t1.ID); got1.Archived {
		t.Fatalf("positional archive must not archive CLOWDER_TOPIC_ID")
	}
	if got2, _ := st.GetTopic(ctx, t2.ID); !got2.Archived {
		t.Fatalf("expected t2 archived")
	}
	if gotChild, _ := st.GetTopic(ctx, child.ID); !gotChild.Archived {
		t.Fatalf("expected child archived by --subtree")
	}
	if err := runTopicCLI([]string{"unarchive", "--topic", t2.ID}, "", nil, io.Discard); err != nil {
		t.Fatalf("unarchive --topic t2: %v", err)
	}

	// 3. Invalid flag combinations and protected daily topic return errors.
	for _, badArgs := range [][]string{
		{"archive", "--topic", t1.ID, t2.ID},
		{"archive", t1.ID, t2.ID},
		{"archive", "--topic", ""},
		{"archive", "--topic", daily.ID},
		{"unarchive", "--force"},
	} {
		if err := runTopicCLI(badArgs, "", nil, io.Discard); err == nil {
			t.Fatalf("expected error for args %v", badArgs)
		}
	}

	// 4. Busy target rejected without --force and archived with --force.
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: t2.ID, SenderName: "User", Content: "@codex 跑任务"}); err != nil {
		t.Fatal(err)
	}
	<-busyStarted
	if err := runTopicCLI([]string{"archive", "--topic", t2.ID}, "", nil, io.Discard); err == nil || !strings.Contains(err.Error(), "--force") {
		t.Fatalf("expected busy error hinting --force, got %v", err)
	}
	if err := runTopicCLI([]string{"archive", "--topic", t2.ID, "--force"}, "", nil, io.Discard); err != nil {
		t.Fatalf("forced busy archive failed: %v", err)
	}
	close(busyRelease)
	eng.Wait()

	// 5. In-turn self-archive from active agent completes reply and archives cleanly via HTTP.
	t.Setenv("CLOWDER_TOPIC_ID", t1.ID)
	t.Setenv("CLOWDER_AGENT_ID", "claude")
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: t1.ID, SenderName: "User", Content: "@claude 把这个话题归档吧"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if got1, _ := st.GetTopic(ctx, t1.ID); !got1.Archived || got1.UnreadCount != 0 {
		t.Fatalf("expected t1 archived with 0 unread after in-turn CLI archive, got %+v", got1)
	}
}
