package engine

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSpawnSubtopicInheritanceAutoTagAndGuardrails(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	proj, err := st.EnsureProject(ctx, "clowder-ai", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}

	// Start with an UNTAGGED source topic carrying project & lead.
	src, err := st.CreateTopic(ctx, store.Topic{
		Title:       "账号系统重构",
		LeadAgentID: "claude",
	}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create source topic: %v", err)
	}
	srcMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID:    src.ID,
		SenderType: store.SenderAgent,
		SenderName: "Claude",
		AgentID:    "claude",
		Content:    "我们把后端同步拆出去并行做",
		Status:     store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create src msg: %v", err)
	}

	// 1. Spawn from agent: inherits project/lead via native source_topic_id.
	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID:   src.ID,
		SourceMessageID: srcMsg.ID,
		Title:           "后端保险库",
		FromAgent:       true,
		FromAgentID:     "claude",
	})
	if err != nil {
		t.Fatalf("spawn subtopic 1: %v", err)
	}
	if len(res.Topic.Projects) != 1 || res.Topic.Projects[0].ID != proj.ID {
		t.Fatalf("expected child to inherit project, got %#v", res.Topic.Projects)
	}
	if res.Topic.LeadAgentID != "claude" || res.Topic.SourceTopicID != src.ID || res.Topic.SourceMessageID != srcMsg.ID || res.Topic.SpawnDepth != 1 {
		t.Fatalf("unexpected inherited metadata: %#v", res.Topic)
	}

	// AutoTitle placeholder allows agent auto-naming on first turn.
	autoRes, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "新子话题",
		AutoTitle:     true,
	})
	if err != nil {
		t.Fatalf("spawn auto-title subtopic: %v", err)
	}
	if autoRes.Topic.TitleSource != store.TitleSourceAuto {
		t.Fatalf("expected auto title source for placeholder subtopic, got %q", autoRes.Topic.TitleSource)
	}

	// 2. Verify L0 lineage injection includes parent, source excerpt, and native family.
	lineage := eng.buildTopicLineage(ctx, res.Topic)
	self := store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true}
	sys := BuildSystemPromptWithLineageAndLocale(self, res.Topic, []store.Agent{self}, true, lineage, i18n.LocaleZhCN)
	for _, want := range []string{
		"# 话题父子关联",
		"我们把后端同步拆出去并行做",
		src.ID,
		"topic spawn",
		"topic detach",
		"topic archive|unarchive",
	} {
		if !strings.Contains(sys, want) {
			t.Fatalf("expected system prompt to contain %q\n---\n%s", want, sys)
		}
	}

	// 3. No per-round breadth cap: agents can spawn >5 sibling subtopics from the same source.
	for i := 2; i <= 7; i++ {
		if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
			SourceTopicID: src.ID,
			Title:         "支线",
			FromAgent:     true,
		}); err != nil {
			t.Fatalf("spawn #%d failed unexpectedly: %v", i, err)
		}
	}

	// 4. Depth guardrail: agent cannot recursively spawn past MaxAgentSpawnDepth (3).
	parent := res.Topic // depth 1
	for d := 2; d <= MaxAgentSpawnDepth; d++ {
		next, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
			SourceTopicID: parent.ID,
			Title:         "深层支线",
			FromAgent:     true,
		})
		if err != nil {
			t.Fatalf("spawn depth %d failed: %v", d, err)
		}
		parent = next.Topic
	}
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: parent.ID,
		Title:         "过深支线",
		FromAgent:     true,
	}); err == nil {
		t.Fatalf("expected agent spawn beyond depth %d to be rejected", MaxAgentSpawnDepth)
	}

	// 5. Detach + Subtree archive + batch unarchive.
	if _, err := eng.SetTopicParent(ctx, autoRes.Topic.ID, ""); err != nil {
		t.Fatalf("detach autoRes: %v", err)
	}
	archRes, err := eng.ArchiveTopicSubtree(ctx, src.ID)
	if err != nil {
		t.Fatalf("archive subtree: %v", err)
	}
	if len(archRes.ArchivedIDs) < 2 {
		t.Fatalf("expected root and children archived, got %#v", archRes)
	}
	detachedAfter, _ := st.GetTopic(ctx, autoRes.Topic.ID)
	if detachedAfter.Archived {
		t.Fatalf("detached topic should remain active when former parent subtree is archived")
	}

	// Undo batch archive
	restored, err := eng.UnarchiveTopics(ctx, archRes.ArchivedIDs)
	if err != nil {
		t.Fatalf("unarchive batch: %v", err)
	}
	if len(restored) != len(archRes.ArchivedIDs) {
		t.Fatalf("expected %d restored, got %d", len(archRes.ArchivedIDs), len(restored))
	}
	srcAfter, _ := st.GetTopic(ctx, src.ID)
	if srcAfter.Archived {
		t.Fatalf("source topic should be restored")
	}
}

func TestSpawnSubtopicDailyCrossProjectAndStandalone(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "received"})
	})
	defer eng.Wait()

	projADir := t.TempDir()
	projBDir := t.TempDir()
	dupDir1 := t.TempDir()
	dupDir2 := t.TempDir()

	projA, err := st.EnsureProject(ctx, "clowder-ai-air", projADir)
	if err != nil {
		t.Fatal(err)
	}
	projB, err := st.EnsureProject(ctx, "heinote", projBDir)
	if err != nil {
		t.Fatal(err)
	}
	dup1, err := st.EnsureProject(ctx, "same-name", dupDir1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureProject(ctx, "same-name", dupDir2); err != nil {
		t.Fatal(err)
	}

	// Explicitly test zh-CN labels first, then verify English locale below.
	if err := st.SetLocalePref(ctx, i18n.PrefZhCN); err != nil {
		t.Fatal(err)
	}

	// Create a realistic main-cat companion topic (untagged, no projects, lead=claude, preferred=[claude]).
	daily, err := st.CreateTopic(ctx, store.Topic{
		Title:             "伙伴",
		TitleSource:       "user",
		Status:            store.TopicIdle,
		LeadAgentID:       "claude",
		PreferredAgentIDs: []string{"claude"},
		ExternalKey:       store.CompanionTopicExternalKey,
	}, nil)
	if err != nil {
		t.Fatalf("create companion topic: %v", err)
	}

	// 1. Spawn from companion topic to project by name (case-insensitive) for a teammate:
	// must NOT auto-tag companion topic or invent parent/child tag, must NOT force companion lead/preferred.
	res1, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "修复 Issue #39",
		ProjectIDs:    []string{"CLOWDER-AI-AIR"},
		Targets:       []string{"codex"},
		Prompt:        "请排查自动更新提示问题",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("companion cross-project spawn failed: %v", err)
	}
	if len(res1.Topic.Projects) != 1 || res1.Topic.Projects[0].ID != projA.ID {
		t.Fatalf("expected project %s attached, got %#v", projA.ID, res1.Topic.Projects)
	}
	if res1.Topic.LeadAgentID != "" || len(res1.Topic.PreferredAgentIDs) != 0 || res1.Topic.SpawnDepth != 0 {
		t.Fatalf("companion-spawned topic should not inherit companion lead/preferred/depth: %+v", res1.Topic)
	}
	if res1.Topic.SourceTopicID != daily.ID {
		t.Fatalf("expected lightweight provenance to companion topic, got %q", res1.Topic.SourceTopicID)
	}
	if len(res1.WokeTargets) != 1 || res1.WokeTargets[0] != "codex" {
		t.Fatalf("expected codex woken, got %#v", res1.WokeTargets)
	}
	waitRoutingNote := func(topicID, want string) {
		t.Helper()
		waitUntil(t, 2*time.Second, func() bool {
			for _, m := range mustMessages(t, st, topicID) {
				if m.RoutingNote == want {
					return true
				}
			}
			return false
		}, "routingNote "+want)
	}

	msgs1, _ := st.ListMessages(ctx, res1.Topic.ID, 0)
	if len(msgs1) == 0 || msgs1[0].AgentID != "claude" || !strings.Contains(msgs1[0].SenderName, "伙伴转派") {
		t.Fatalf("expected zh companion transfer sender label, got %+v", msgs1)
	}
	waitRoutingNote(res1.Topic.ID, "由伙伴对话转派")

	// 1b. Under English locale, companion spawn labels switch to English.
	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatal(err)
	}
	resEn, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "Fix Issue #39",
		ProjectIDs:    []string{"CLOWDER-AI-AIR"},
		Targets:       []string{"codex"},
		Prompt:        "Check auto-update hint",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("english companion spawn failed: %v", err)
	}
	msgsEn, _ := st.ListMessages(ctx, resEn.Topic.ID, 0)
	if len(msgsEn) == 0 || !strings.Contains(msgsEn[0].SenderName, "(Companion handoff)") {
		t.Fatalf("expected en companion transfer sender label, got %+v", msgsEn)
	}
	waitRoutingNote(resEn.Topic.ID, "Delegated from Companion")
	if err := st.SetLocalePref(ctx, i18n.PrefZhCN); err != nil {
		t.Fatal(err)
	}

	// 2. Spawn from daily topic without explicit --to falls back to calling agent (FromAgentID),
	// and matches project by directory path.
	res2, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "小黑笔记搜索优化",
		ProjectIDs:    []string{projBDir},
		Prompt:        "检查 FTS5 查询延迟",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("daily spawn by path failed: %v", err)
	}
	if len(res2.Topic.Projects) != 1 || res2.Topic.Projects[0].ID != projB.ID {
		t.Fatalf("expected project %s attached by path, got %#v", projB.ID, res2.Topic.Projects)
	}
	if len(res2.WokeTargets) != 1 || res2.WokeTargets[0] != "claude" {
		t.Fatalf("expected fallback wake of calling agent claude, got %#v", res2.WokeTargets)
	}

	// 3. Cross-project spawn from a regular untagged project topic must NOT auto-tag source or child.
	srcProjTopic, err := st.CreateTopic(ctx, store.Topic{
		Title:       "猫咖日常迭代",
		LeadAgentID: "claude",
	}, []string{projA.ID})
	if err != nil {
		t.Fatal(err)
	}
	res3, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: srcProjTopic.ID,
		Title:         "同步小黑笔记规范",
		ProjectIDs:    []string{projB.ID},
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("cross-project spawn failed: %v", err)
	}
	if len(res3.Topic.Projects) != 1 || res3.Topic.Projects[0].ID != projB.ID {
		t.Fatalf("expected project B attached, got %#v", res3.Topic.Projects)
	}

	// 4. Standalone spawn strips provenance, tags, lead, and inherited projects unless specified.
	explicitLead := "codex"
	res4, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: srcProjTopic.ID,
		Title:         "完全独立任务",
		ProjectIDs:    []string{dup1.ID},
		LeadAgentID:   &explicitLead,
		Standalone:    true,
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("standalone spawn failed: %v", err)
	}
	if res4.Topic.SourceTopicID != "" || res4.Topic.SourceMessageID != "" || res4.Topic.SpawnDepth != 0 {
		t.Fatalf("standalone topic must have empty provenance and depth 0: %+v", res4.Topic)
	}
	if res4.Topic.LeadAgentID != "codex" {
		t.Fatalf("expected explicit lead codex, got %q", res4.Topic.LeadAgentID)
	}
	if len(res4.Topic.Projects) != 1 || res4.Topic.Projects[0].ID != dup1.ID {
		t.Fatalf("expected project %s by ID, got %#v", dup1.ID, res4.Topic.Projects)
	}

	// 5 & 6. Invalid/ambiguous project refs and unknown lead/preferred/sourceMessageId fail fast.
	ghostLead := "ghost-lead"
	for _, tc := range []struct {
		req     SpawnSubtopicRequest
		wantErr string
	}{
		{SpawnSubtopicRequest{SourceTopicID: daily.ID, Title: "不存在的项目", ProjectIDs: []string{"no-such-project"}, FromAgent: true, FromAgentID: "claude"}, ""},
		{SpawnSubtopicRequest{SourceTopicID: daily.ID, Title: "重名项目", ProjectIDs: []string{"same-name"}, FromAgent: true, FromAgentID: "claude"}, "多个同名项目"},
		{SpawnSubtopicRequest{SourceTopicID: srcProjTopic.ID, Title: "幽灵统筹", LeadAgentID: &ghostLead, FromAgent: true, FromAgentID: "claude"}, "unknown leadAgentId"},
		{SpawnSubtopicRequest{SourceTopicID: srcProjTopic.ID, Title: "幽灵偏好", PreferredAgentIDs: []string{"claude", "ghost-pref"}, FromAgent: true, FromAgentID: "claude"}, "ghost-pref"},
		{SpawnSubtopicRequest{SourceTopicID: srcProjTopic.ID, SourceMessageID: "no-such-msg", Title: "幽灵来源消息", FromAgent: true, FromAgentID: "claude"}, "unknown sourceMessageId"},
	} {
		_, err := eng.SpawnSubtopic(ctx, tc.req)
		if err == nil || (tc.wantErr != "" && !strings.Contains(err.Error(), tc.wantErr)) {
			t.Fatalf("SpawnSubtopic(%q) err=%v, want %q", tc.req.Title, err, tc.wantErr)
		}
	}
}

func TestRSISubtopicBlindIsolationHidesParallelSiblings(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, nil)
	proj, _ := st.EnsureProject(ctx, "rsi-blind", t.TempDir())
	mk := func(title, parentID string, endless bool) store.Topic {
		return mustTopic(t, st, store.Topic{Title: title, SourceTopicID: parentID, LeadAgentID: "claude", EndlessMode: endless}, proj.ID)
	}
	rp := mk("RSI父", "", true)
	ra, rb := mk("子A", rp.ID, false), mk("子B", rp.ID, false)
	rg := mustTopic(t, st, store.Topic{Title: "孙G", SourceTopicID: ra.ID, SpawnDepth: 2}, proj.ID)
	pp := mk("普通父", "", false)
	pa, pb := mk("普通子A", pp.ID, false), mk("普通子B", pp.ID, false)
	has := func(rels []store.TopicRelation, id string, role store.TopicRelationRole) bool {
		return slices.ContainsFunc(rels, func(rel store.TopicRelation) bool { return rel.Topic.ID == id && rel.Role == role })
	}
	lineageA := eng.buildTopicLineage(ctx, ra)
	relsA, _ := eng.ListSubtopicRelations(ctx, ra.ID)
	self := store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true}
	env := BuildEnvironmentSnapshot(environmentInput{self: self, topic: ra, allAgents: []store.Agent{self}, lineage: lineageA, loc: i18n.LocaleZhCN}).forInitialTurn(i18n.LocaleZhCN)
	for _, rels := range [][]store.TopicRelation{lineageA.Relations, relsA} {
		if !has(rels, rp.ID, store.TopicRelParent) || !has(rels, rg.ID, store.TopicRelChild) || has(rels, rb.ID, store.TopicRelSibling) {
			t.Fatalf("RSI child relations wrong: %+v", rels)
		}
	}
	if strings.Contains(env, rb.ID) || strings.Contains(env, "子B") || !strings.Contains(env, "RSI父") || !strings.Contains(env, "孙G") {
		t.Fatalf("RSI child context isolation failed:\n%s", env)
	}
	lineageP := eng.buildTopicLineage(ctx, rp)
	relsP, _ := eng.ListSubtopicRelations(ctx, rp.ID)
	if !has(lineageP.Relations, ra.ID, store.TopicRelChild) || !has(relsP, ra.ID, store.TopicRelChild) || !has(relsP, rb.ID, store.TopicRelChild) {
		t.Fatalf("RSI parent must see all children: lineage=%+v rels=%+v", lineageP.Relations, relsP)
	}
	lineagePA := eng.buildTopicLineage(ctx, pa)
	if !has(lineagePA.Relations, pp.ID, store.TopicRelParent) || !has(lineagePA.Relations, pb.ID, store.TopicRelSibling) {
		t.Fatalf("non-RSI child must keep sibling visibility: %+v", lineagePA.Relations)
	}
	eng.mu.Lock()
	eng.slots[slotKey{topicID: rb.ID, agentID: "claude"}] = &agentSlot{busy: true}
	eng.slots[slotKey{topicID: pb.ID, agentID: "claude"}] = &agentSlot{busy: true}
	eng.mu.Unlock()
	names := map[string]string{"claude": "Claude"}
	hintsA := eng.SameProjectActivePeers(ctx, ra, names)
	if len(hintsA) != 1 || hintsA[0].TopicID != pb.ID || len(eng.SameProjectActivePeers(ctx, pa, names)) != 2 {
		t.Fatalf("concurrent hints wrong: A=%+v", hintsA)
	}
}

func TestSetTopicArchiveLifecycleAndGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var eng *Engine
	var st *store.Store
	var mode string
	release := make(chan struct{})
	started := make(chan struct{}, 4)

	eng, st = setupTestEngine(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		topicID := req.Env["CLOWDER_TOPIC_ID"]
		agentID := req.Env["CLOWDER_AGENT_ID"]
		switch mode {
		case "self-archive":
			res, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: topicID, Archived: true, FromAgentID: agentID, FromTopicID: topicID})
			if err != nil || !res.Deferred || !res.Applied {
				t.Errorf("self-archive res=%+v err=%v", res, err)
			}
			// Must remain active until the turn completes cleanly.
			if tp, _ := st.GetTopic(ctx, topicID); tp.Archived {
				t.Errorf("topic archived prematurely mid-turn")
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已帮你归档该话题。"})
		case "cancel-and-handoff-conflict":
			if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: topicID, Archived: true, FromAgentID: agentID, FromTopicID: topicID}); err != nil {
				t.Errorf("schedule archive: %v", err)
			}
			if _, err := eng.QueueHandoff(ctx, QueueHandoffInput{TopicID: topicID, FromAgentID: agentID, Targets: []string{"codex"}, Goal: "冲突测试"}); err == nil {
				t.Errorf("expected handoff to conflict with scheduled archive")
			}
			res, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: topicID, Archived: false, FromAgentID: agentID, FromTopicID: topicID})
			if err != nil || !res.Applied || !res.Deferred {
				t.Errorf("cancel deferred archive res=%+v err=%v", res, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "好的，先不归档。"})
		case "error-skips-archive":
			if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: topicID, Archived: true, FromAgentID: agentID, FromTopicID: topicID}); err != nil {
				t.Errorf("schedule archive: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventError, Err: "boom"})
		case "queued-skips-archive":
			if agentID == "claude" {
				if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: topicID, Archived: true, FromAgentID: agentID, FromTopicID: topicID}); err != nil {
					t.Errorf("schedule archive: %v", err)
				}
				if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
					TopicID: topicID, SourceType: store.QueueSourceUser, SenderName: "User", Content: "等等还有件事", PendingTargets: []string{"codex"},
				}); err != nil {
					t.Errorf("enqueue follow-up: %v", err)
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到"})
		case "block":
			started <- struct{}{}
			select {
			case <-release:
			case <-runCtx.Done():
			}
		}
	})
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", "")
	defer eng.Wait()

	// 1. Self-archiving during an active RSI turn completes the reply cleanly, then archives with 0 unread.
	tpSelf, err := st.CreateTopic(ctx, store.Topic{Title: "自归档话题", LeadAgentID: "claude", EndlessMode: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mode = "self-archive"
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpSelf.ID, SenderName: "User", Content: "@claude 归档吧"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	gotSelf, err := st.GetTopic(ctx, tpSelf.ID)
	if err != nil || !gotSelf.Archived || gotSelf.EndlessMode || gotSelf.Status != store.TopicIdle || gotSelf.UnreadCount != 0 {
		t.Fatalf("expected clean archived idle topic with 0 unread, got %+v err=%v", gotSelf, err)
	}
	msgs, _ := st.ListMessages(ctx, tpSelf.ID, 0)
	if len(msgs) != 2 || msgs[1].Status != store.StatusComplete || !strings.Contains(msgs[1].Content, "已帮你归档") {
		t.Fatalf("expected complete farewell reply preserved, got %+v", msgs)
	}

	// 2. Same-turn handoff conflict + unarchive cancels deferred archive.
	tpCancel, _ := st.CreateTopic(ctx, store.Topic{Title: "撤销待归档", LeadAgentID: "claude"}, nil)
	mode = "cancel-and-handoff-conflict"
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpCancel.ID, SenderName: "User", Content: "@claude 先别归档"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if got, _ := st.GetTopic(ctx, tpCancel.ID); got.Archived {
		t.Fatalf("expected canceled deferred archive to keep topic active")
	}

	// 3. Turn error does not archive topic.
	tpErr, _ := st.CreateTopic(ctx, store.Topic{Title: "出错不归档", LeadAgentID: "claude"}, nil)
	mode = "error-skips-archive"
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpErr.ID, SenderName: "User", Content: "@claude 归档"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if got, _ := st.GetTopic(ctx, tpErr.ID); got.Archived || got.Status != store.TopicError {
		t.Fatalf("expected errored turn not archived, got %+v", got)
	}

	// 4. Pending queued follow-up cancels non-forced deferred archive instead of dropping it.
	tpQueued, _ := st.CreateTopic(ctx, store.Topic{Title: "新队列取消归档", LeadAgentID: "claude"}, nil)
	mode = "queued-skips-archive"
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpQueued.ID, SenderName: "User", Content: "@claude 归档"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if got, _ := st.GetTopic(ctx, tpQueued.ID); got.Archived {
		t.Fatalf("expected pending queue entry to cancel non-forced deferred archive")
	}

	// 5. Busy guard rejects archiving active target or subtree without Force, and succeeds with Force.
	tpParent, _ := st.CreateTopic(ctx, store.Topic{Title: "父话题"}, nil)
	tpChild, _ := st.CreateTopic(ctx, store.Topic{Title: "忙碌子话题", SourceTopicID: tpParent.ID, SpawnDepth: 1}, nil)
	mode = "block"
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpChild.ID, SenderName: "User", Content: "@codex 干活"}); err != nil {
		t.Fatal(err)
	}
	<-started
	if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: tpChild.ID, Archived: true}); !errors.Is(err, ErrTopicArchiveBusy) {
		t.Fatalf("expected busy error on running child, got %v", err)
	}
	if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: tpParent.ID, Archived: true, Subtree: true}); !errors.Is(err, ErrTopicArchiveBusy) {
		t.Fatalf("expected busy error on subtree with running child, got %v", err)
	}
	// Single-topic archive of idle parent does not touch the busy child.
	if res, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: tpParent.ID, Archived: true}); err != nil || !res.Applied {
		t.Fatalf("expected idle parent single archive to succeed, got res=%+v err=%v", res, err)
	}
	if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: tpParent.ID, Archived: false}); err != nil {
		t.Fatal(err)
	}
	// Forced subtree archive interrupts busy child and archives both.
	forced, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: tpParent.ID, Archived: true, Subtree: true, Force: true})
	if err != nil || len(forced.ArchivedIDs) != 2 {
		t.Fatalf("expected forced subtree archive to archive 2 topics, got %+v err=%v", forced, err)
	}
	close(release)
	eng.Wait()

	// 6. Protected topics (daily companion, cat group), external cross-topic isolation, and DM turn guard.
	daily, _ := st.CreateTopic(ctx, store.Topic{Title: "日常", ExternalKey: store.CompanionTopicExternalKey}, nil)
	group, _ := st.CreateTopic(ctx, store.Topic{Title: "猫群", ExternalKey: store.GroupTopicExternalKey("g1")}, nil)
	friend, _ := st.CreateTopic(ctx, store.Topic{Title: "好友", ExternalKey: store.FriendTopicExternalKey("dev1")}, nil)
	normal, _ := st.CreateTopic(ctx, store.Topic{Title: "普通话题"}, nil)
	for _, protected := range []store.Topic{daily, group} {
		if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{TopicID: protected.ID, Archived: true}); !errors.Is(err, ErrTopicArchiveNotAllowed) {
			t.Fatalf("SetTopicArchive(%s) err=%v, want ErrTopicArchiveNotAllowed", protected.ExternalKey, err)
		}
		if _, err := eng.ArchiveTopic(ctx, protected.ID); !errors.Is(err, ErrTopicArchiveNotAllowed) {
			t.Fatalf("ArchiveTopic(%s) err=%v, want ErrTopicArchiveNotAllowed", protected.ExternalKey, err)
		}
		if _, err := eng.ArchiveTopicSubtree(ctx, protected.ID); !errors.Is(err, ErrTopicArchiveNotAllowed) {
			t.Fatalf("ArchiveTopicSubtree(%s) err=%v, want ErrTopicArchiveNotAllowed", protected.ExternalKey, err)
		}
		if isAutoArchiveEligible(protected, time.Now().UTC().Add(time.Hour), 0, nil, nil) {
			t.Fatalf("protected topic %s must not be auto-archive eligible", protected.ExternalKey)
		}
	}
	if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{
		TopicID: normal.ID, Archived: true, FromAgentID: "claude", FromTopicID: friend.ID,
	}); !errors.Is(err, ErrTopicArchiveNotAllowed) {
		t.Fatalf("expected external peer cross-topic archive rejected, got %v", err)
	}
	eng.mu.Lock()
	eng.slots[slotKey{topicID: normal.ID, agentID: "claude"}] = &agentSlot{
		busy:          true,
		slotTurnState: slotTurnState{active: func() {}, activeChannel: store.ChannelDM},
	}
	eng.mu.Unlock()
	if _, err := eng.SetTopicArchive(ctx, TopicArchiveInput{
		TopicID: normal.ID, Archived: true, FromAgentID: "claude", FromTopicID: normal.ID,
	}); !errors.Is(err, ErrTopicArchiveNotAllowed) {
		t.Fatalf("expected DM turn archive rejected, got %v", err)
	}
	eng.mu.Lock()
	delete(eng.slots, slotKey{topicID: normal.ID, agentID: "claude"})
	eng.mu.Unlock()
}
