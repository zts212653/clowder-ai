package engine

import (
	"context"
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
