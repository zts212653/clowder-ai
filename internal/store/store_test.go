package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestStoreTopicProjectsAndSettings(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	if err := s.SeedDefaultAgents(ctx); err != nil {
		t.Fatalf("seed agents: %v", err)
	}
	agents, err := s.ListAgents(ctx)
	if err != nil || len(agents) != 3 {
		t.Fatalf("expected 3 seeded agents, got %d, err=%v", len(agents), err)
	}
	// Verify avatar and reasoningEffort round-trip persistence.
	updatedAg, err := s.UpdateAgent(ctx, Agent{
		ID:              agents[0].ID,
		Name:            "lin",
		DisplayName:     "林深",
		Avatar:          "emoji:🧭",
		Color:           "#c96442",
		Adapter:         "claude",
		Model:           "claude-opus-4-6",
		ReasoningEffort: "xhigh",
		Available:       true,
	})
	if err != nil || updatedAg.Avatar != "emoji:🧭" || updatedAg.Model != "claude-opus-4-6" || updatedAg.ReasoningEffort != "xhigh" {
		t.Fatalf("agent update round-trip failed: %+v, err=%v", updatedAg, err)
	}
	fetchedAg, err := s.GetAgent(ctx, agents[0].ID)
	if err != nil || fetchedAg.ReasoningEffort != "xhigh" {
		t.Fatalf("GetAgent reasoningEffort round-trip failed: %+v, err=%v", fetchedAg, err)
	}

	dir1 := t.TempDir()
	dir2 := t.TempDir()
	p1, err := s.EnsureProject(ctx, "clowder-ai", dir1)
	if err != nil {
		t.Fatalf("ensure p1: %v", err)
	}
	p2, err := s.EnsureProject(ctx, "heinote", dir2)
	if err != nil {
		t.Fatalf("ensure p2: %v", err)
	}
	// Idempotent by path.
	p1Again, err := s.EnsureProject(ctx, "", dir1)
	if err != nil || p1Again.ID != p1.ID {
		t.Fatalf("expected idempotent project, got %+v vs %+v", p1Again, p1)
	}

	tp, err := s.CreateTopic(ctx, Topic{
		Title:  "跨端离线同步",
		Status: TopicWorking,
	}, []string{p1.ID, p2.ID})
	if err != nil || len(tp.Projects) != 2 {
		t.Fatalf("expected 2 attached projects, got %+v, err=%v", tp.Projects, err)
	}

	m1, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderUser,
		SenderName: "政东",
		Content:    "@claude 改鉴权",
		Status:     StatusComplete,
	})
	if err != nil || m1.Seq != 1 {
		t.Fatalf("m1 seq expected 1, got %d, err=%v", m1.Seq, err)
	}

	m2, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "思考中...",
		Status:     StatusStreaming,
	})
	if err != nil || m2.Seq != 2 {
		t.Fatalf("m2 seq expected 2, got %d, err=%v", m2.Seq, err)
	}

	// Simulate crash recovery: streaming message -> interrupted, working topic -> error.
	n, err := s.MarkInterruptedStreamingMessages(ctx)
	if err != nil || n != 1 {
		t.Fatalf("expected 1 interrupted message, got %d, err=%v", n, err)
	}
	tpAfter, _ := s.GetTopic(ctx, tp.ID)
	if tpAfter.Status != TopicError {
		t.Fatalf("expected topic status error after crash recovery, got %s", tpAfter.Status)
	}
	if tpAfter.StatusNote != interruptedTopicStatusNote {
		t.Fatalf("expected factual interruption note %q, got %q", interruptedTopicStatusNote, tpAfter.StatusNote)
	}
	if tpAfter.AttentionMessageID != m2.ID {
		t.Fatalf("expected attentionMessageId to target interrupted message %s, got %q", m2.ID, tpAfter.AttentionMessageID)
	}
}

func TestMarkInterruptedStreamingMessagesSeparatesScheduledAndUserTurns(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	// 1. Dedicated scheduled run (including multi-hop agent handoff) settles quietly to idle.
	schedTopic, err := s.CreateTopic(ctx, Topic{
		Title:      "定时巡检",
		ScheduleID: "sched-1",
		Status:     TopicWorking,
	}, nil)
	if err != nil {
		t.Fatalf("create schedTopic: %v", err)
	}
	_, _ = s.CreateMessage(ctx, Message{
		TopicID:    schedTopic.ID,
		SenderType: SenderSchedule,
		SenderName: "每日巡检",
		Content:    "run check",
		Status:     StatusComplete,
	})
	_, _ = s.CreateMessage(ctx, Message{
		TopicID:    schedTopic.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "handing off",
		Status:     StatusComplete,
	})
	schedStreaming, _ := s.CreateMessage(ctx, Message{
		TopicID:    schedTopic.ID,
		SenderType: SenderAgent,
		AgentID:    "codex",
		Content:    "working...",
		Status:     StatusStreaming,
	})

	// 2. Reused scheduled topic whose latest public trigger is a manual user turn still alerts.
	reuseUserTopic, err := s.CreateTopic(ctx, Topic{
		Title:      "复用话题手动对话",
		ScheduleID: "sched-1",
		Status:     TopicWorking,
	}, nil)
	if err != nil {
		t.Fatalf("create reuseUserTopic: %v", err)
	}
	_, _ = s.CreateMessage(ctx, Message{
		TopicID:    reuseUserTopic.ID,
		SenderType: SenderSchedule,
		SenderName: "每日巡检",
		Content:    "older schedule run",
		Status:     StatusComplete,
	})
	_, _ = s.CreateMessage(ctx, Message{
		TopicID:    reuseUserTopic.ID,
		SenderType: SenderUser,
		Content:    "帮我看看刚才那条",
		Status:     StatusComplete,
	})
	userStreaming, _ := s.CreateMessage(ctx, Message{
		TopicID:    reuseUserTopic.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "正在分析",
		Status:     StatusStreaming,
	})

	n, err := s.MarkInterruptedStreamingMessages(ctx)
	if err != nil || n != 2 {
		t.Fatalf("expected 2 interrupted messages, got %d, err=%v", n, err)
	}

	gotSchedMsg, _ := s.GetMessage(ctx, schedStreaming.ID)
	if gotSchedMsg.Status != StatusInterrupted {
		t.Fatalf("expected scheduled message interrupted, got %s", gotSchedMsg.Status)
	}
	gotSchedTopic, _ := s.GetTopic(ctx, schedTopic.ID)
	if gotSchedTopic.Status != TopicIdle || gotSchedTopic.StatusNote != "" {
		t.Fatalf("expected scheduled topic to settle quietly to idle, got status=%s note=%q", gotSchedTopic.Status, gotSchedTopic.StatusNote)
	}

	gotUserTopic, _ := s.GetTopic(ctx, reuseUserTopic.ID)
	if gotUserTopic.Status != TopicError || gotUserTopic.StatusNote != interruptedTopicStatusNote {
		t.Fatalf("expected manual user turn in reused topic to alert factually, got status=%s note=%q", gotUserTopic.Status, gotUserTopic.StatusNote)
	}
	if gotUserTopic.AttentionMessageID != userStreaming.ID {
		t.Fatalf("expected attentionMessageId=%s, got %q", userStreaming.ID, gotUserTopic.AttentionMessageID)
	}

	// 3. Predecessor crash recovery (MarkSpecificStreamingMessagesInterrupted) follows the same rule.
	schedTopic.Status = TopicWorking
	if _, err := s.UpdateTopic(ctx, schedTopic); err != nil {
		t.Fatalf("re-arm schedTopic: %v", err)
	}
	schedStreaming2, _ := s.CreateMessage(ctx, Message{
		TopicID:    schedTopic.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "streaming on predecessor",
		Status:     StatusStreaming,
	})
	affected := s.MarkSpecificStreamingMessagesInterrupted(ctx, []InterruptedSlot{{
		TopicID:   schedTopic.ID,
		AgentID:   "claude",
		MessageID: schedStreaming2.ID,
	}})
	if len(affected) != 1 || affected[0] != schedTopic.ID {
		t.Fatalf("expected schedTopic affected, got %v", affected)
	}
	gotSchedTopic2, _ := s.GetTopic(ctx, schedTopic.ID)
	if gotSchedTopic2.Status != TopicIdle || gotSchedTopic2.StatusNote != "" {
		t.Fatalf("expected scheduled topic on predecessor crash to settle quietly to idle, got status=%s note=%q", gotSchedTopic2.Status, gotSchedTopic2.StatusNote)
	}
}

func TestMarkSpecificStreamingMessagesInterruptedScoped(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{
		Title:  "Scoped Interrupt Test",
		Status: TopicWorking,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	mA, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		Content:    "still running on healthy upstream",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create mA: %v", err)
	}
	mB, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "codex",
		Content:    "finished on predecessor",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create mB: %v", err)
	}
	mC, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "crashed mid-stream",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create mC: %v", err)
	}

	// 1. An already-completed abandoned slot must NOT interrupt healthy siblings or mark topic error.
	affected := s.MarkSpecificStreamingMessagesInterrupted(ctx, []InterruptedSlot{{
		TopicID:   tp.ID,
		AgentID:   "codex",
		MessageID: mB.ID,
	}})
	if len(affected) != 0 {
		t.Fatalf("expected 0 affected topics for already-completed slot, got %v", affected)
	}
	gotA, _ := s.GetMessage(ctx, mA.ID)
	if gotA.Status != StatusStreaming {
		t.Fatalf("expected healthy sibling mA to stay streaming, got %s", gotA.Status)
	}
	gotTP, _ := s.GetTopic(ctx, tp.ID)
	if gotTP.Status != TopicWorking {
		t.Fatalf("expected topic to stay working, got %s", gotTP.Status)
	}

	// 2. A genuinely streaming crashed slot marks ONLY mC interrupted and leaves mA untouched.
	affected = s.MarkSpecificStreamingMessagesInterrupted(ctx, []InterruptedSlot{{
		TopicID:   tp.ID,
		AgentID:   "claude",
		MessageID: mC.ID,
	}})
	if len(affected) != 1 || affected[0] != tp.ID {
		t.Fatalf("expected [%s] affected, got %v", tp.ID, affected)
	}
	gotC, _ := s.GetMessage(ctx, mC.ID)
	if gotC.Status != StatusInterrupted {
		t.Fatalf("expected crashed mC to be interrupted, got %s", gotC.Status)
	}
	gotA, _ = s.GetMessage(ctx, mA.ID)
	if gotA.Status != StatusStreaming {
		t.Fatalf("expected healthy sibling mA to stay streaming when mC crashed, got %s", gotA.Status)
	}
	gotTP, _ = s.GetTopic(ctx, tp.ID)
	if gotTP.Status != TopicError {
		t.Fatalf("expected topic status error when mC genuinely interrupted, got %s", gotTP.Status)
	}
}

func TestMigrateLegacyAgyToAntigravity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")
	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := s.CreateAgent(ctx, Agent{
		ID:          "claude",
		Name:        "claude",
		DisplayName: "Claude",
		Adapter:     "claude",
		Aliases:     []string{"claude", "opus", "sonnet"},
		Available:   true,
	}); err != nil {
		t.Fatalf("seed legacy claude: %v", err)
	}
	if _, err := s.CreateAgent(ctx, Agent{
		ID:          "agy",
		Name:        "agy",
		DisplayName: "AGY",
		Adapter:     "agy",
		Aliases:     []string{"agy", "antigravity"},
		Available:   true,
	}); err != nil {
		t.Fatalf("seed legacy agy: %v", err)
	}
	tp, err := s.CreateTopic(ctx, Topic{Title: "legacy", Status: TopicNeedsReply, LeadAgentID: "agy"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		SenderName:       "AGY",
		AgentID:          "agy",
		RecipientAgentID: "agy",
		Content:          "hi",
		Status:           StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}
	_ = s.Close()

	// Re-open to trigger migration.
	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s2.Close()

	cl, err := s2.GetAgent(ctx, "claude")
	if err != nil || cl.Name != "Claude" || len(cl.Aliases) != 0 {
		t.Fatalf("expected legacy claude normalized without model aliases, got %+v err=%v", cl, err)
	}
	ag, err := s2.GetAgent(ctx, "antigravity")
	if err != nil {
		t.Fatalf("expected migrated antigravity agent, got err=%v", err)
	}
	if ag.Name != "Antigravity" || ag.DisplayName != "Antigravity" || ag.Adapter != "antigravity" || len(ag.Aliases) != 0 {
		t.Fatalf("unexpected migrated agent: %+v", ag)
	}
	tpAfter, err := s2.GetTopic(ctx, tp.ID)
	if err != nil || tpAfter.LeadAgentID != "antigravity" {
		t.Fatalf("expected lead agent migrated, got %+v err=%v", tpAfter, err)
	}
	msgs, err := s2.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].AgentID != "antigravity" || msgs[0].RecipientAgentID != "antigravity" || msgs[0].SenderName != "Antigravity" {
		t.Fatalf("expected message refs migrated, got %+v err=%v", msgs, err)
	}
}

func TestFinalizeMessageOrderingAndUnread(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "并发顺序"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	u1, _ := s.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "问 Claude", Status: StatusComplete})
	claudeMsg, _ := s.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		AgentID:          "claude",
		Status:           StatusStreaming,
		TriggerMessageID: u1.ID,
	})
	u2, _ := s.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "@Codex 你好", Status: StatusComplete})
	codexMsg, _ := s.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		AgentID:          "codex",
		Status:           StatusStreaming,
		TriggerMessageID: u2.ID,
	})

	// Human has seen up through u2 (seq=3).
	if _, err := s.MarkTopicRead(ctx, tp.ID, u2.Seq); err != nil {
		t.Fatalf("mark read: %v", err)
	}

	// Codex finishes first while it is already at maxSeq -> keeps its seq.
	codexMsg.Content = "Codex 先回"
	codexMsg.Status = StatusComplete
	codexDone, err := s.FinalizeMessage(ctx, codexMsg)
	if err != nil {
		t.Fatalf("finalize codex: %v", err)
	}
	if codexDone.Seq != codexMsg.Seq {
		t.Fatalf("expected codex seq unchanged (%d), got %d", codexMsg.Seq, codexDone.Seq)
	}

	// Claude finishes after Codex -> promoted to MAX(seq)+1 so it lands at the bottom.
	claudeMsg.Content = "Claude 后回"
	claudeMsg.Status = StatusComplete
	claudeDone, err := s.FinalizeMessage(ctx, claudeMsg)
	if err != nil {
		t.Fatalf("finalize claude: %v", err)
	}
	if claudeDone.Seq <= codexDone.Seq {
		t.Fatalf("expected claude seq (%d) > codex seq (%d)", claudeDone.Seq, codexDone.Seq)
	}

	msgs, err := s.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	if len(msgs) != 4 || msgs[2].ID != codexMsg.ID || msgs[3].ID != claudeMsg.ID {
		t.Fatalf("unexpected finalized timeline order: %+v", msgs)
	}

	// Both Codex and Claude replies must count as unread after u2.
	gotTopic, err := s.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if gotTopic.UnreadCount != 2 {
		t.Fatalf("expected 2 unread replies (codex + claude), got %d", gotTopic.UnreadCount)
	}
}

func TestTopicProjectsPreserveInsertionOrder(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "order.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	// Intentionally pick names where reference sorts before primary lexicographically ('O' < 'c', 'A' < 'c').
	primary, err := s.EnsureProject(ctx, "clowder-ai", t.TempDir())
	if err != nil {
		t.Fatalf("ensure primary: %v", err)
	}
	refObsidian, err := s.EnsureProject(ctx, "Obsidian笔记-库外", t.TempDir())
	if err != nil {
		t.Fatalf("ensure refObsidian: %v", err)
	}
	refAlpha, err := s.EnsureProject(ctx, "AlphaRef", t.TempDir())
	if err != nil {
		t.Fatalf("ensure refAlpha: %v", err)
	}

	// 1. CreateTopic preserves explicit order even when later projects sort earlier by name.
	tp, err := s.CreateTopic(ctx, Topic{Title: "顺序验证"}, []string{primary.ID, refObsidian.ID})
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if len(tp.Projects) != 2 || tp.Projects[0].ID != primary.ID || tp.Projects[1].ID != refObsidian.ID {
		t.Fatalf("CreateTopic did not preserve project order: got %+v", tp.Projects)
	}

	// 2. SetTopicProjects preserves primary when appending another lexicographically earlier reference (with empty/dup entries).
	updated, err := s.SetTopicProjects(ctx, tp.ID, []string{"", primary.ID, refObsidian.ID, primary.ID, refAlpha.ID})
	if err != nil {
		t.Fatalf("set topic projects: %v", err)
	}
	if len(updated.Projects) != 3 ||
		updated.Projects[0].ID != primary.ID ||
		updated.Projects[1].ID != refObsidian.ID ||
		updated.Projects[2].ID != refAlpha.ID {
		t.Fatalf("SetTopicProjects did not preserve order: got %+v", updated.Projects)
	}

	// 3. Reordering via SetTopicProjects promotes a reference to primary cleanly.
	promoted, err := s.SetTopicProjects(ctx, tp.ID, []string{refAlpha.ID, primary.ID, refObsidian.ID})
	if err != nil {
		t.Fatalf("promote project: %v", err)
	}
	if len(promoted.Projects) != 3 ||
		promoted.Projects[0].ID != refAlpha.ID ||
		promoted.Projects[1].ID != primary.ID ||
		promoted.Projects[2].ID != refObsidian.ID {
		t.Fatalf("promoted order mismatch: got %+v", promoted.Projects)
	}
}

func TestCreateAndSetTopicProjectsIgnoreMissingProjectIDs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "stale-projects.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	valid, err := s.EnsureProject(ctx, "ValidProj", t.TempDir())
	if err != nil {
		t.Fatalf("ensure valid: %v", err)
	}
	deleted, err := s.EnsureProject(ctx, "DeletedProj", t.TempDir())
	if err != nil {
		t.Fatalf("ensure deleted: %v", err)
	}
	if err := s.DeleteProject(ctx, deleted.ID); err != nil {
		t.Fatalf("delete project: %v", err)
	}

	// 1. CreateTopic with only a deleted/non-existent project ID must not fail with SQLITE_CONSTRAINT_FOREIGNKEY (787).
	chatOnly, err := s.CreateTopic(ctx, Topic{Title: "纯对话兜底"}, []string{deleted.ID, "non-existent-id"})
	if err != nil {
		t.Fatalf("CreateTopic with stale project IDs failed: %v", err)
	}
	if len(chatOnly.Projects) != 0 {
		t.Fatalf("expected 0 projects for stale IDs, got %+v", chatOnly.Projects)
	}

	// 2. CreateTopic with mixed stale and valid project IDs keeps valid projects in order without position gaps.
	mixed, err := s.CreateTopic(ctx, Topic{Title: "混合项目"}, []string{deleted.ID, valid.ID})
	if err != nil {
		t.Fatalf("CreateTopic with mixed project IDs failed: %v", err)
	}
	if len(mixed.Projects) != 1 || mixed.Projects[0].ID != valid.ID {
		t.Fatalf("expected [%s], got %+v", valid.ID, mixed.Projects)
	}

	// 3. SetTopicProjects ignores stale IDs and preserves topic group when effective primary is unchanged.
	if _, err := s.ChangeGroups(ctx, valid.ID, GroupOperation{
		GroupChanges: GroupChanges{
			Add:         []string{"核心"},
			Assignments: []Assignment{{TopicID: mixed.ID, GroupName: "核心"}},
		},
	}); err != nil {
		t.Fatalf("ChangeGroups: %v", err)
	}
	updated, err := s.SetTopicProjects(ctx, mixed.ID, []string{deleted.ID, valid.ID})
	if err != nil {
		t.Fatalf("SetTopicProjects with stale ID failed: %v", err)
	}
	if len(updated.Projects) != 1 || updated.Projects[0].ID != valid.ID {
		t.Fatalf("expected [%s], got %+v", valid.ID, updated.Projects)
	}
	if updated.GroupName != "核心" {
		t.Fatalf("expected group_name preserved when effective primary unchanged, got %q", updated.GroupName)
	}

	// 4. SetTopicProjects with only stale IDs clears projects and group cleanly.
	cleared, err := s.SetTopicProjects(ctx, mixed.ID, []string{deleted.ID})
	if err != nil {
		t.Fatalf("SetTopicProjects with only stale ID failed: %v", err)
	}
	if len(cleared.Projects) != 0 || cleared.GroupName != "" {
		t.Fatalf("expected 0 projects and cleared group, got projects=%+v group=%q", cleared.Projects, cleared.GroupName)
	}
}

func TestMigrateDropAgentRoleAndPersonaColumns(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-role-persona.db")

	s1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open initial: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT 'architect'`); err != nil {
		t.Fatalf("add legacy role column: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `ALTER TABLE agents ADD COLUMN persona TEXT NOT NULL DEFAULT 'calm'`); err != nil {
		t.Fatalf("add legacy persona column: %v", err)
	}
	if _, err := s1.CreateAgent(ctx, Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true}); err != nil {
		t.Fatalf("create agent before reopen: %v", err)
	}
	_ = s1.Close()

	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen migrated db: %v", err)
	}
	defer s2.Close()

	rows, err := s2.db.QueryContext(ctx, `PRAGMA table_info(agents)`)
	if err != nil {
		t.Fatalf("pragma table_info: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt any
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			t.Fatalf("scan pragma: %v", err)
		}
		if name == "role" || name == "persona" {
			t.Fatalf("expected legacy column %q to be dropped on migrate", name)
		}
	}

	got, err := s2.GetAgent(ctx, "claude")
	if err != nil || got.DisplayName != "Claude" {
		t.Fatalf("expected agent readable after migration, got %+v, err=%v", got, err)
	}
}

func TestAgentSeenMessagesAndLegacyBackfill(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "seen-backfill.db")

	s1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open initial: %v", err)
	}
	if err := s1.SeedDefaultAgents(ctx); err != nil {
		t.Fatalf("seed agents: %v", err)
	}
	tp, err := s1.CreateTopic(ctx, Topic{Title: "历史兼容"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	u1, _ := s1.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "问 Claude", Status: StatusComplete})
	claudeMsg, _ := s1.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		AgentID:          "claude",
		Content:          "Claude 的旧回复（曾经卡在 seq=2）",
		Status:           StatusComplete,
		TriggerMessageID: u1.ID,
	})
	u2, _ := s1.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "@Codex 你好", Status: StatusComplete})
	codexMsg, _ := s1.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		AgentID:          "codex",
		Content:          "你好呀",
		Status:           StatusComplete,
		TriggerMessageID: u2.ID,
	})
	// Simulate pre-migration DB state: codex has cli_session_id & last_seen_seq=4, no seen table rows, no backfill marker.
	if err := s1.UpsertAgentSession(ctx, AgentSession{
		TopicID:      tp.ID,
		AgentID:      "codex",
		CLISessionID: "codex-old-thread",
		LastSeenSeq:  codexMsg.Seq,
	}); err != nil {
		t.Fatalf("upsert session: %v", err)
	}
	_, _ = s1.db.ExecContext(ctx, `DELETE FROM agent_seen_messages`)
	_, _ = s1.db.ExecContext(ctx, `DELETE FROM settings WHERE key = 'schema_seen_messages_backfilled'`)
	_ = s1.Close()

	// Reopen triggers one-time conservative backfill.
	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen migrated: %v", err)
	}
	seen, err := s2.ListSeenMessageIDs(ctx, tp.ID, "codex")
	if err != nil {
		t.Fatalf("list seen: %v", err)
	}
	if !seen[codexMsg.ID] || !seen[u2.ID] {
		t.Fatalf("expected codex own reply and direct trigger to be backfilled, got %+v", seen)
	}
	if seen[claudeMsg.ID] {
		t.Fatalf("expected legacy peer reply (claude) NOT to be blindly marked seen, got %+v", seen)
	}

	// ClearAgentSession resets both session binding and seen set, and subsequent reopen must NOT re-backfill.
	if err := s2.ClearAgentSession(ctx, tp.ID, "codex"); err != nil {
		t.Fatalf("clear session: %v", err)
	}
	sessAfterClear, _ := s2.GetAgentSession(ctx, tp.ID, "codex")
	if sessAfterClear.CLISessionID != "" || sessAfterClear.LastSeenSeq != 0 {
		t.Fatalf("expected cleared session, got %+v", sessAfterClear)
	}
	seenAfterClear, _ := s2.ListSeenMessageIDs(ctx, tp.ID, "codex")
	if len(seenAfterClear) != 0 {
		t.Fatalf("expected empty seen set after clear, got %+v", seenAfterClear)
	}
	_ = s2.Close()

	s3, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen third time: %v", err)
	}
	defer s3.Close()
	seenThird, _ := s3.ListSeenMessageIDs(ctx, tp.ID, "codex")
	if len(seenThird) != 0 {
		t.Fatalf("expected backfill to stay one-time idempotent after clear, got %+v", seenThird)
	}
}

func TestTopicParticipantAgentIDs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "participants.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	emptyTopic, err := s.CreateTopic(ctx, Topic{Title: "空话题"}, nil)
	if err != nil {
		t.Fatalf("create empty topic: %v", err)
	}
	if emptyTopic.ParticipantAgentIDs == nil || len(emptyTopic.ParticipantAgentIDs) != 0 {
		t.Fatalf("expected non-nil empty participantAgentIds, got %#v", emptyTopic.ParticipantAgentIDs)
	}

	activeTopic, err := s.CreateTopic(ctx, Topic{
		Title:             "多成员协作",
		LeadAgentID:       "claude",
		PreferredAgentIDs: []string{"codex", "claude"},
	}, nil)
	if err != nil {
		t.Fatalf("create active topic: %v", err)
	}
	// User messages and duplicate agent messages should not pollute or duplicate participant list.
	_, _ = s.CreateMessage(ctx, Message{TopicID: activeTopic.ID, SenderType: SenderUser, Content: "hello", Status: StatusComplete})
	_, _ = s.CreateMessage(ctx, Message{TopicID: activeTopic.ID, SenderType: SenderAgent, AgentID: "deepseek", Content: "hi", Status: StatusComplete})
	_, _ = s.CreateMessage(ctx, Message{TopicID: activeTopic.ID, SenderType: SenderAgent, AgentID: "claude", Content: "reply", Status: StatusComplete})
	_, _ = s.CreateMessage(ctx, Message{TopicID: activeTopic.ID, SenderType: SenderAgent, AgentID: "deepseek", Content: "again", Status: StatusComplete})

	gotSingle, err := s.GetTopic(ctx, activeTopic.ID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	want := []string{"claude", "codex", "deepseek"}
	if len(gotSingle.ParticipantAgentIDs) != len(want) {
		t.Fatalf("GetTopic participantAgentIds = %v, want %v", gotSingle.ParticipantAgentIDs, want)
	}
	for i := range want {
		if gotSingle.ParticipantAgentIDs[i] != want[i] {
			t.Fatalf("GetTopic participantAgentIds[%d] = %q, want %q", i, gotSingle.ParticipantAgentIDs[i], want[i])
		}
	}

	listed, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatalf("list topics: %v", err)
	}
	var found *Topic
	for i := range listed {
		if listed[i].ID == activeTopic.ID {
			found = &listed[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("active topic missing from ListTopics")
	}
	if len(found.ParticipantAgentIDs) != len(want) {
		t.Fatalf("ListTopics participantAgentIds = %v, want %v", found.ParticipantAgentIDs, want)
	}
	for i := range want {
		if found.ParticipantAgentIDs[i] != want[i] {
			t.Fatalf("ListTopics participantAgentIds[%d] = %q, want %q", i, found.ParticipantAgentIDs[i], want[i])
		}
	}
}

func TestAutoProvisionAndSyncInstalledAgents(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	// 1. Blank machine with 0 detected CLIs stays empty (does not fabricate broken agents)
	// and does not permanently lock out future first-run provisioning.
	if need, err := s.NeedsAutoProvisionAgents(ctx); err != nil || !need {
		t.Fatalf("NeedsAutoProvisionAgents on blank store = (%v, %v), want (true, nil)", need, err)
	}
	created, err := s.AutoProvisionAgents(ctx, nil)
	if err != nil {
		t.Fatalf("AutoProvisionAgents(nil): %v", err)
	}
	if len(created) != 0 {
		t.Fatalf("expected 0 agents when no CLI detected, got %+v", created)
	}
	if need, err := s.NeedsAutoProvisionAgents(ctx); err != nil || !need {
		t.Fatalf("NeedsAutoProvisionAgents after empty probe = (%v, %v), want (true, nil)", need, err)
	}
	agents, err := s.ListAgents(ctx)
	if err != nil || len(agents) != 0 {
		t.Fatalf("expected empty team, got %d, err=%v", len(agents), err)
	}

	// 2. Once CLIs are detected on first run, provisions matching starter members in caller order
	// (so callers can place logged_in adapters before unknown ones).
	created, err = s.AutoProvisionAgents(ctx, []string{"deepseek", "claude", "codex", "unknown-cli"})
	if err != nil {
		t.Fatalf("AutoProvisionAgents(installed): %v", err)
	}
	wantIDs := []string{"deepseek", "claude", "codex"}
	if len(created) != len(wantIDs) {
		t.Fatalf("expected %d provisioned agents, got %+v", len(wantIDs), created)
	}
	for i, id := range wantIDs {
		if created[i].ID != id || created[i].Adapter != id || created[i].Model != "" || !created[i].Available {
			t.Fatalf("unexpected provisioned agent[%d]: %+v", i, created[i])
		}
	}

	// 3. If user deletes all agents later, restarting must NOT resurrect them.
	if need, err := s.NeedsAutoProvisionAgents(ctx); err != nil || need {
		t.Fatalf("NeedsAutoProvisionAgents with existing agents = (%v, %v), want (false, nil)", need, err)
	}
	for _, a := range created {
		if err := s.DeleteAgent(ctx, a.ID); err != nil {
			t.Fatalf("delete %s: %v", a.ID, err)
		}
	}
	if need, err := s.NeedsAutoProvisionAgents(ctx); err != nil || need {
		t.Fatalf("NeedsAutoProvisionAgents after deleting seeded agents = (%v, %v), want (false, nil)", need, err)
	}
	recreated, err := s.AutoProvisionAgents(ctx, []string{"claude", "codex"})
	if err != nil {
		t.Fatalf("second AutoProvisionAgents: %v", err)
	}
	if len(recreated) != 0 {
		t.Fatalf("expected one-shot guard to prevent re-seeding after manual deletion, got %+v", recreated)
	}

	// 4. SyncInstalledAgents only adds adapters not yet represented (even when an existing member was renamed).
	if _, err := s.CreateAgent(ctx, Agent{
		ID:          "my-claude",
		Name:        "林深",
		DisplayName: "林深",
		Adapter:     "claude",
		Available:   true,
	}); err != nil {
		t.Fatalf("create custom claude: %v", err)
	}
	synced, err := s.SyncInstalledAgents(ctx, []string{"claude", "codex", "deepseek"})
	if err != nil {
		t.Fatalf("SyncInstalledAgents: %v", err)
	}
	if len(synced) != 2 || synced[0].Adapter != "codex" || synced[1].Adapter != "deepseek" {
		t.Fatalf("expected only codex and deepseek to be synced, got %+v", synced)
	}
	// Repeating sync is idempotent.
	syncedAgain, err := s.SyncInstalledAgents(ctx, []string{"claude", "codex", "deepseek"})
	if err != nil || len(syncedAgain) != 0 {
		t.Fatalf("expected idempotent sync, got %+v, err=%v", syncedAgain, err)
	}
}

func TestSyncInstalledAgentsAvoidsDuplicateNames(t *testing.T) {
	ctx := context.Background()

	t.Run("catcafe zh-CN picks numbered unique name when default nickname is taken", func(t *testing.T) {
		restore := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
		defer restore()

		s, err := Open(filepath.Join(t.TempDir(), "sync-dup-zh.db"))
		if err != nil {
			t.Fatalf("open: %v", err)
		}
		defer s.Close()

		if _, err := s.CreateAgent(ctx, Agent{
			ID: "8183ad15", Name: "宪宪", DisplayName: "宪宪", CustomName: true, Adapter: "antigravity", Available: true,
		}); err != nil {
			t.Fatalf("create existing 宪宪: %v", err)
		}
		if _, err := s.CreateAgent(ctx, Agent{
			ID: "extra-2", Name: "宪宪-2", DisplayName: "其他名字", CustomName: true, Adapter: "gemini", Available: true,
		}); err != nil {
			t.Fatalf("create existing handle 宪宪-2: %v", err)
		}

		synced, err := s.SyncInstalledAgents(ctx, []string{"claude", "codex"})
		if err != nil {
			t.Fatalf("SyncInstalledAgents: %v", err)
		}
		if len(synced) != 2 {
			t.Fatalf("expected 2 synced agents, got %+v", synced)
		}

		// claude default nickname "宪宪" and handle "宪宪-2" are both taken -> must skip to "宪宪 3".
		cl := synced[0]
		if cl.Adapter != "claude" || !cl.CustomName || cl.DisplayName != "宪宪 3" || cl.Name != "宪宪-3" {
			t.Fatalf("expected claude deduplicated to 宪宪 3 / 宪宪-3 (customName=true), got %+v", cl)
		}
		// codex has no collision -> keeps default-following CustomName=false.
		cx := synced[1]
		if cx.Adapter != "codex" || cx.CustomName {
			t.Fatalf("expected non-colliding codex to keep customName=false, got %+v", cx)
		}
	})

	t.Run("catcafe en picks numbered English nickname when Clover is taken", func(t *testing.T) {
		s, err := Open(filepath.Join(t.TempDir(), "sync-dup-en.db"))
		if err != nil {
			t.Fatalf("open: %v", err)
		}
		defer s.Close()
		if err := s.SetLocalePref(ctx, i18n.PrefEn); err != nil {
			t.Fatalf("SetLocalePref: %v", err)
		}

		if _, err := s.CreateAgent(ctx, Agent{
			ID: "custom-clover", Name: "@@clover", DisplayName: "Clover", CustomName: true, Adapter: "antigravity", Available: true,
		}); err != nil {
			t.Fatalf("create existing Clover: %v", err)
		}

		synced, err := s.SyncInstalledAgents(ctx, []string{"claude"})
		if err != nil {
			t.Fatalf("SyncInstalledAgents: %v", err)
		}
		if len(synced) != 1 || !synced[0].CustomName || synced[0].DisplayName != "Clover 2" || synced[0].Name != "Clover-2" {
			t.Fatalf("expected Clover 2 / Clover-2, got %+v", synced)
		}
	})

	t.Run("minimal style locks customName when another style default nickname is already taken", func(t *testing.T) {
		restore := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
		defer restore()

		s, err := Open(filepath.Join(t.TempDir(), "sync-dup-cross-style.db"))
		if err != nil {
			t.Fatalf("open: %v", err)
		}
		defer s.Close()

		if err := s.SetUIStyle(ctx, UIStyleMinimal); err != nil {
			t.Fatalf("SetUIStyle: %v", err)
		}
		if _, err := s.CreateAgent(ctx, Agent{
			ID: "custom-xx", Name: "宪宪", DisplayName: "宪宪", CustomName: true, Adapter: "antigravity", Available: true,
		}); err != nil {
			t.Fatalf("create existing 宪宪: %v", err)
		}

		synced, err := s.SyncInstalledAgents(ctx, []string{"claude"})
		if err != nil {
			t.Fatalf("SyncInstalledAgents: %v", err)
		}
		if len(synced) != 1 || !synced[0].CustomName || synced[0].DisplayName != "Claude" || synced[0].Name != "Claude" {
			t.Fatalf("expected claude locked to Claude (customName=true), got %+v", synced)
		}

		// Switching back to catcafe must NOT produce duplicate "宪宪" names.
		if err := s.SetUIStyle(ctx, UIStyleCatCafe); err != nil {
			t.Fatalf("SetUIStyle catcafe: %v", err)
		}
		all, err := s.ListAgents(ctx)
		if err != nil {
			t.Fatalf("ListAgents: %v", err)
		}
		resolved := ResolveAgentsForStyleAndLocale(all, UIStyleCatCafe, i18n.LocaleZhCN)
		seen := map[string]bool{}
		for _, a := range resolved {
			key := NormalizeAgentNameKey(a.DisplayName)
			if seen[key] {
				t.Fatalf("duplicate resolved displayName %q after switching to catcafe: %+v", a.DisplayName, resolved)
			}
			seen[key] = true
		}
	})
}

func TestUpdateStreamingProgressRespectsStreamingStatus(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "stream_progress.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "流式快照"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	msg, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}

	tools := []ToolEvent{
		{ID: "think-1", Type: "thinking", ToolName: "Thinking", Output: "先查代码", Status: "ok"},
		{ID: "t1", Type: "tool_use", ToolName: "Bash", Input: "ls", Status: "pending"},
	}
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Thinking: new("先查代码"), ToolEvents: &tools}); err != nil {
		t.Fatalf("update thinking/tools: %v", err)
	}
	got, err := s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message: %v", err)
	}
	if got.Content != "" || got.Thinking != "先查代码" || len(got.ToolEvents) != 2 {
		t.Fatalf("unexpected progress after non-content update: %+v", got)
	}

	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Content: new("部分回复"), Thinking: new("先查代码"), ToolEvents: &tools}); err != nil {
		t.Fatalf("update with content: %v", err)
	}
	got, err = s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message after content update: %v", err)
	}
	if got.Content != "部分回复" {
		t.Fatalf("expected partial content, got %q", got.Content)
	}

	// Once finalized, UpdateStreamingProgress must be a no-op.
	msg.Content = "最终回复"
	msg.Status = StatusComplete
	if _, err := s.FinalizeMessage(ctx, msg); err != nil {
		t.Fatalf("finalize: %v", err)
	}
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Content: new("旧快照"), Thinking: new("旧思考"), ToolEvents: &[]ToolEvent{}}); err != nil {
		t.Fatalf("update after finalize should not error: %v", err)
	}
	got, err = s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get finalized: %v", err)
	}
	if got.Content != "最终回复" || got.Status != StatusComplete {
		t.Fatalf("finalized message overwritten: %+v", got)
	}
}

func TestOpenFileStoreUsesNormalSynchronous(t *testing.T) {
	t.Parallel()
	s, err := Open(filepath.Join(t.TempDir(), "sync.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	var syncMode int
	if err := s.db.QueryRow(`PRAGMA synchronous`).Scan(&syncMode); err != nil {
		t.Fatalf("query synchronous: %v", err)
	}
	if syncMode != 1 {
		t.Fatalf("expected PRAGMA synchronous=1 (NORMAL), got %d", syncMode)
	}
	var journalMode string
	if err := s.db.QueryRow(`PRAGMA journal_mode`).Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if journalMode != "wal" {
		t.Fatalf("expected PRAGMA journal_mode=wal, got %q", journalMode)
	}
}

func TestWALReclaimsOversizedFileOnReuse(t *testing.T) {
	t.Parallel()
	s, err := Open(filepath.Join(t.TempDir(), "reuse.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	size := func() int64 {
		info, err := os.Stat(s.Path() + "-wal")
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}

	// Let SQLite auto-checkpoint, then reuse the WAL without closing the last connection.
	if _, err := s.db.Exec("CREATE TABLE bulk(data BLOB); INSERT INTO bulk VALUES(zeroblob(12*1024*1024))"); err != nil {
		t.Fatal(err)
	}
	before := size()
	if _, err := s.db.Exec("INSERT INTO bulk VALUES(NULL)"); err != nil {
		t.Fatal(err)
	}
	after := size()
	t.Logf("WAL bytes %d -> %d", before, after)
	if before <= 8<<20 || after != 8<<20 {
		t.Fatalf("WAL bytes %d -> %d, want oversized file to retain 8 MiB for reuse", before, after)
	}
}

func TestUpdateStreamingProgressSelectiveColumns(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "stream_columns.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "流式列级更新"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	msg, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}

	tools := []ToolEvent{
		{ID: "think-1", Type: "thinking", ToolName: "Thinking", Output: "先查代码", Status: "ok"},
		{ID: "t1", Type: "tool_use", ToolName: "Bash", Input: "ls", Status: "pending"},
	}
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Content: new("部分回复"), Thinking: new("先查代码"), ToolEvents: &tools}); err != nil {
		t.Fatalf("seed progress: %v", err)
	}

	// Text-only update must leave thinking and tool_events_json untouched.
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Content: new("部分回复，继续输出")}); err != nil {
		t.Fatalf("update content only: %v", err)
	}
	got, err := s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message: %v", err)
	}
	if got.Content != "部分回复，继续输出" || got.Thinking != "先查代码" || len(got.ToolEvents) != 2 || got.ToolEvents[1].ID != "t1" {
		t.Fatalf("content-only update mutated other columns: %+v", got)
	}

	// Thinking-only update must leave content and tool_events_json untouched.
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{Thinking: new("继续思考")}); err != nil {
		t.Fatalf("update thinking only: %v", err)
	}
	got, err = s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message after thinking: %v", err)
	}
	if got.Content != "部分回复，继续输出" || got.Thinking != "继续思考" || len(got.ToolEvents) != 2 {
		t.Fatalf("thinking-only update mutated other columns: %+v", got)
	}

	// Explicit empty tool events must clear the persisted JSON column.
	// Keep other columns verifiably stale so only updateTools writes.
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{ToolEvents: &[]ToolEvent{}}); err != nil {
		t.Fatalf("clear tools: %v", err)
	}
	got, err = s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message after clear: %v", err)
	}
	if len(got.ToolEvents) != 0 || got.Content != "部分回复，继续输出" || got.Thinking != "继续思考" {
		t.Fatalf("explicit empty tools update unexpected state: %+v", got)
	}

	// All flags false must be a no-op.
	if err := s.UpdateStreamingProgress(ctx, msg.ID, StreamingProgress{}); err != nil {
		t.Fatalf("no-op update: %v", err)
	}
	got, err = s.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message after no-op: %v", err)
	}
	if got.Content != "部分回复，继续输出" || got.Thinking != "继续思考" || len(got.ToolEvents) != 0 {
		t.Fatalf("no-op update mutated columns: %+v", got)
	}
}

func TestStoreReorderAgents(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "reorder.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	for _, id := range []string{"a1", "a2", "a3"} {
		if _, err := s.CreateAgent(ctx, Agent{ID: id, Name: id, DisplayName: id, Adapter: "mock", Available: true}); err != nil {
			t.Fatalf("create %s: %v", id, err)
		}
	}

	// Reorder with duplicates and unknown IDs; omitted existing ID stays at tail.
	if err := s.ReorderAgents(ctx, []string{"a3", "unknown", "a3", "a1"}); err != nil {
		t.Fatalf("reorder: %v", err)
	}
	agents, err := s.ListAgents(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(agents) != 3 || agents[0].ID != "a3" || agents[1].ID != "a1" || agents[2].ID != "a2" {
		t.Fatalf("unexpected order after reorder: %+v", agents)
	}
	if agents[0].SortOrder != 1 || agents[1].SortOrder != 2 || agents[2].SortOrder != 3 {
		t.Fatalf("unexpected sortOrder values: %d, %d, %d", agents[0].SortOrder, agents[1].SortOrder, agents[2].SortOrder)
	}

	// UpdateAgent must preserve SortOrder.
	updated, err := s.UpdateAgent(ctx, Agent{
		ID:          "a3",
		Name:        "a3-renamed",
		DisplayName: "A3",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if updated.SortOrder != 1 {
		t.Fatalf("expected UpdateAgent to preserve sortOrder=1, got %d", updated.SortOrder)
	}

	// New CreateAgent appends to the end.
	a4, err := s.CreateAgent(ctx, Agent{ID: "a4", Name: "a4", DisplayName: "a4", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatalf("create a4: %v", err)
	}
	if a4.SortOrder != 4 {
		t.Fatalf("expected new agent sortOrder=4, got %d", a4.SortOrder)
	}
	agents, err = s.ListAgents(ctx)
	if err != nil {
		t.Fatalf("list after create: %v", err)
	}
	if len(agents) != 4 || agents[3].ID != "a4" {
		t.Fatalf("expected a4 at end, got %+v", agents)
	}
}

func TestTopicSortOrderAndReorder(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	t1, err := s.CreateTopic(ctx, Topic{Title: "话题1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	t2, err := s.CreateTopic(ctx, Topic{Title: "话题2"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	t3, err := s.CreateTopic(ctx, Topic{Title: "话题3"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	p1, err := s.CreateTopic(ctx, Topic{Title: "置顶1", Pinned: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	p2, err := s.CreateTopic(ctx, Topic{Title: "置顶2", Pinned: true}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Pinned topics stay on top (newest pinned first by sort_order ASC),
	// followed by unpinned topics ordered by last_activity_at DESC.
	assertOrder := func(label string, list []Topic, want []string) {
		t.Helper()
		if len(list) != len(want) {
			t.Fatalf("%s: got %d topics, want %d", label, len(list), len(want))
		}
		for i := range want {
			if list[i].ID != want[i] {
				got := make([]string, len(list))
				for j, item := range list {
					got[j] = item.ID
				}
				t.Fatalf("%s[%d] = %q, want %q (got=%v, want=%v)", label, i, list[i].ID, want[i], got, want)
			}
		}
	}

	listed, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("initial", listed, []string{p2.ID, p1.ID, t3.ID, t2.ID, t1.ID})

	// ReorderTopics reorders pinned topics without mutating updated_at or last_activity_at.
	prevP1Updated := p1.UpdatedAt
	prevP1Activity := p1.LastActivityAt
	reordered, err := s.ReorderTopics(ctx, []string{p1.ID, "non-existent", p2.ID, p1.ID})
	if err != nil {
		t.Fatalf("ReorderTopics: %v", err)
	}
	assertOrder("after pinned reorder", reordered, []string{p1.ID, p2.ID, t3.ID, t2.ID, t1.ID})
	afterP1, err := s.GetTopic(ctx, p1.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !afterP1.UpdatedAt.Equal(prevP1Updated) {
		t.Fatalf("ReorderTopics mutated updated_at: got %v, want %v", afterP1.UpdatedAt, prevP1Updated)
	}
	if !afterP1.LastActivityAt.Equal(prevP1Activity) {
		t.Fatalf("ReorderTopics mutated last_activity_at: got %v, want %v", afterP1.LastActivityAt, prevP1Activity)
	}

	// Non-interaction metadata edits (title, parent, projects, MarkTopicRead) must NOT float unpinned topics.
	time.Sleep(2 * time.Millisecond)
	t1.Title = "话题1-改名不上浮"
	if _, err := s.UpdateTopic(ctx, t1); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetTopicParent(ctx, t1.ID, ""); err != nil {
		t.Fatal(err)
	}
	proj, err := s.EnsureProject(ctx, "demo", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetTopicProjects(ctx, t1.ID, []string{proj.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MarkTopicRead(ctx, t1.ID, 1); err != nil {
		t.Fatal(err)
	}
	listedAfterMeta, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("after metadata edits", listedAfterMeta, []string{p1.ID, p2.ID, t3.ID, t2.ID, t1.ID})

	// Quiet peer DM messages must NOT float unpinned topics.
	time.Sleep(2 * time.Millisecond)
	dmMsg, err := s.CreateMessage(ctx, Message{
		TopicID:          t1.ID,
		Channel:          ChannelDM,
		SenderType:       SenderAgent,
		AgentID:          "codex",
		RecipientAgentID: "claude",
		Content:          "私聊不顶置",
		Status:           StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	dmMsg.Status = StatusComplete
	if _, err := s.FinalizeMessage(ctx, dmMsg); err != nil {
		t.Fatal(err)
	}
	listedAfterDM, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("after DM", listedAfterDM, []string{p1.ID, p2.ID, t3.ID, t2.ID, t1.ID})

	// Real public user interaction floats t1 to the top of unpinned (below pinned p1, p2).
	time.Sleep(2 * time.Millisecond)
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    t1.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "继续聊 t1",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	listedAfterUserMsg, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("after public user message on t1", listedAfterUserMsg, []string{p1.ID, p2.ID, t1.ID, t3.ID, t2.ID})

	// Finalizing an agent's public reply on t2 floats t2 above t1 (still below pinned).
	agentMsg, err := s.CreateMessage(ctx, Message{
		TopicID:    t2.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    t3.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "t3 也有消息",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	agentMsg.Content = "t2 回复完成"
	agentMsg.Status = StatusComplete
	if _, err := s.FinalizeMessage(ctx, agentMsg); err != nil {
		t.Fatal(err)
	}
	listedAfterAgentDone, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("after public finalize on t2", listedAfterAgentDone, []string{p1.ID, p2.ID, t2.ID, t3.ID, t1.ID})

	// New public activity on a lower-ranked pinned topic (p2) must NOT reorder pinned topics.
	time.Sleep(2 * time.Millisecond)
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    p2.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "置顶2发消息",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	listedAfterPinnedMsg, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("pinned order stable on activity", listedAfterPinnedMsg, []string{p1.ID, p2.ID, t2.ID, t3.ID, t1.ID})

	// Archiving and unarchiving t1 brings the restored topic to the top of unpinned.
	time.Sleep(2 * time.Millisecond)
	t1Now, err := s.GetTopic(ctx, t1.ID)
	if err != nil {
		t.Fatal(err)
	}
	t1Now.Archived = true
	if _, err := s.UpdateTopic(ctx, t1Now); err != nil {
		t.Fatal(err)
	}
	t1Arch, err := s.GetTopic(ctx, t1.ID)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	t1Arch.Archived = false
	t1Arch.ArchivedAt = nil
	if _, err := s.UpdateTopic(ctx, t1Arch); err != nil {
		t.Fatal(err)
	}
	listedAfterUnarchive, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("after unarchive t1", listedAfterUnarchive, []string{p1.ID, p2.ID, t1.ID, t2.ID, t3.ID})

	// Unpinning p2 places it back into the unpinned zone by its own last_activity_at
	// (which is older than t1's unarchive, newer than t2's finalize).
	p2Cur, err := s.GetTopic(ctx, p2.ID)
	if err != nil {
		t.Fatal(err)
	}
	p2Cur.Pinned = false
	if _, err := s.UpdateTopic(ctx, p2Cur); err != nil {
		t.Fatal(err)
	}
	listedAfterUnpin, err := s.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertOrder("after unpin p2", listedAfterUnpin, []string{p1.ID, t1.ID, p2.ID, t2.ID, t3.ID})
}

func TestMigrateBackfillsLastActivityAt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	s1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open s1: %v", err)
	}
	tWithMsgs, err := s1.CreateTopic(ctx, Topic{Title: "有消息话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tEmpty, err := s1.CreateTopic(ctx, Topic{Title: "空话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	pubMsg, err := s1.CreateMessage(ctx, Message{
		TopicID:    tWithMsgs.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "公屏消息",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	if _, err := s1.CreateMessage(ctx, Message{
		TopicID:          tWithMsgs.ID,
		Channel:          ChannelDM,
		SenderType:       SenderAgent,
		AgentID:          "codex",
		RecipientAgentID: "claude",
		Content:          "更晚的私聊",
		Status:           StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	// Simulate pre-migration rows where last_activity_at is empty.
	if _, err := s1.db.ExecContext(ctx, `UPDATE topics SET last_activity_at = ''`); err != nil {
		t.Fatal(err)
	}
	if err := s1.Close(); err != nil {
		t.Fatal(err)
	}

	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen s2: %v", err)
	}
	defer s2.Close()

	gotWithMsgs, err := s2.GetTopic(ctx, tWithMsgs.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !gotWithMsgs.LastActivityAt.Equal(pubMsg.CreatedAt) {
		t.Fatalf("expected last_activity_at backfilled from latest public message %v, got %v", pubMsg.CreatedAt, gotWithMsgs.LastActivityAt)
	}
	gotEmpty, err := s2.GetTopic(ctx, tEmpty.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !gotEmpty.LastActivityAt.Equal(gotEmpty.UpdatedAt) {
		t.Fatalf("expected empty topic last_activity_at to fall back to updated_at %v, got %v", gotEmpty.UpdatedAt, gotEmpty.LastActivityAt)
	}
}

func TestSealMessageSegmentAndFinalizePreservation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "seal.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "分段原地封口"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	u1, _ := s.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "开始", Status: StatusComplete})
	seg1, _ := s.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		AgentID:          "claude",
		Status:           StatusStreaming,
		TriggerMessageID: u1.ID,
	})
	origCreatedAt := seg1.CreatedAt
	if err := s.UpdateStreamingProgress(ctx, seg1.ID, StreamingProgress{Content: new("前段产出"), Thinking: new(""), ToolEvents: &[]ToolEvent{{ID: "t1", Type: "tool_use", ToolName: "Bash", Status: "pending"}}}); err != nil {
		t.Fatalf("update streaming: %v", err)
	}
	u2, _ := s.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "插话", Status: StatusComplete})

	seg1.Content = "前段产出"
	sealed, err := s.SealMessageSegment(ctx, seg1)
	if err != nil {
		t.Fatalf("seal segment: %v", err)
	}
	if sealed.Seq != seg1.Seq || sealed.Seq >= u2.Seq {
		t.Fatalf("expected sealed segment seq=%d < u2.Seq=%d, got %d", seg1.Seq, u2.Seq, sealed.Seq)
	}
	if !sealed.CreatedAt.Equal(origCreatedAt) {
		t.Fatalf("expected sealed CreatedAt=%v preserved, got %v", origCreatedAt, sealed.CreatedAt)
	}

	// FinalizeMessage with persisted content (or PreserveSeq) also stays anchored in place.
	segStay, _ := s.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		SenderType:       SenderAgent,
		AgentID:          "codex",
		Status:           StatusStreaming,
		TriggerMessageID: u2.ID,
	})
	stayOrigSeq := segStay.Seq
	stayCreated := segStay.CreatedAt
	_, _ = s.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "又一条", Status: StatusComplete})
	segStay.Content = "已经说过的话"
	segStay.Status = StatusComplete
	segStay.PreserveSeq = true
	finalStay, err := s.FinalizeMessage(ctx, segStay)
	if err != nil {
		t.Fatalf("finalize preserve: %v", err)
	}
	if finalStay.Seq != stayOrigSeq {
		t.Fatalf("expected PreserveSeq message to stay at seq=%d, got %d", stayOrigSeq, finalStay.Seq)
	}
	if !finalStay.CreatedAt.Equal(stayCreated) {
		t.Fatalf("expected PreserveSeq CreatedAt=%v preserved, got %v", stayCreated, finalStay.CreatedAt)
	}
}

func TestLatestVisiblePublicSeqCrossProcess(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "shared.db")

	sOld, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open sOld: %v", err)
	}
	defer sOld.Close()

	sNew, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open sNew: %v", err)
	}
	defer sNew.Close()

	tp, err := sOld.CreateTopic(ctx, Topic{Title: "跨进程可见序号"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	u1, err := sOld.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "第一条",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create u1: %v", err)
	}

	// Prime sOld's local state, then also notify an unflushed in-memory streaming seq.
	if got := sOld.LatestVisiblePublicSeq(tp.ID); got != u1.Seq {
		t.Fatalf("expected initial latest seq=%d, got %d", u1.Seq, got)
	}

	// Simulate the successor instance creating a newer visible public message (and DM message which must be ignored).
	u2, err := sNew.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "新实例写入",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create u2: %v", err)
	}
	if _, err := sNew.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		Channel:          ChannelDM,
		SenderType:       SenderAgent,
		AgentID:          "codex",
		RecipientAgentID: "antigravity",
		Content:          "私聊不计入公屏",
		Status:           StatusComplete,
	}); err != nil {
		t.Fatalf("create dm: %v", err)
	}

	if got := sOld.LatestVisiblePublicSeq(tp.ID); got != u2.Seq {
		t.Fatalf("expected draining sOld to see successor public seq=%d, got %d", u2.Seq, got)
	}

	// Same-process unflushed progress bumped via NotifyVisiblePublicSeq must also remain visible.
	sOld.NotifyVisiblePublicSeq(tp.ID, u2.Seq+5)
	if got := sOld.LatestVisiblePublicSeq(tp.ID); got != u2.Seq+5 {
		t.Fatalf("expected in-memory bump seq=%d, got %d", u2.Seq+5, got)
	}
}

func TestLatestPublicInterjectionSeqFiltersAgentsAndDMs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "interject.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "插话序号过滤"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	u1, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		Content:    "人类消息",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("u1: %v", err)
	}
	if got := s.LatestPublicInterjectionSeq(tp.ID); got != u1.Seq {
		t.Fatalf("expected %d after user msg, got %d", u1.Seq, got)
	}

	// Sibling agent messages (streaming or complete), system notices, and DMs must NOT advance interjection seq.
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		Content:    "并发猫发言",
		Status:     StatusStreaming,
	}); err != nil {
		t.Fatalf("agent streaming: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "完成猫发言",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatalf("agent complete: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderSystem,
		Content:    "作品发布提示",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatalf("system: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:          tp.ID,
		Channel:          ChannelDM,
		SenderType:       SenderUser,
		RecipientAgentID: "codex",
		Content:          "私聊不计入",
		Status:           StatusComplete,
	}); err != nil {
		t.Fatalf("dm: %v", err)
	}
	if got := s.LatestPublicInterjectionSeq(tp.ID); got != u1.Seq {
		t.Fatalf("expected interjection seq to remain %d, got %d", u1.Seq, got)
	}

	ev, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderEvent,
		Content:    "外部事件",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("event: %v", err)
	}
	if got := s.LatestPublicInterjectionSeq(tp.ID); got != ev.Seq {
		t.Fatalf("expected %d after event, got %d", ev.Seq, got)
	}

	sched, err := s.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderSchedule,
		Content:    "定时触发",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("schedule: %v", err)
	}
	if got := s.LatestPublicInterjectionSeq(tp.ID); got != sched.Seq {
		t.Fatalf("expected %d after schedule, got %d", sched.Seq, got)
	}
}

func TestTopicAgentEffortsAndSessionLastEffort(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "topic-efforts.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{
		Title:        "话题覆写测试",
		AgentEfforts: map[string]string{" codex ": " persistent ", "claude": ""},
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if len(tp.AgentEfforts) != 1 || tp.AgentEfforts["codex"] != "persistent" {
		t.Fatalf("expected normalized agentEfforts, got %+v", tp.AgentEfforts)
	}

	// Partial UpdateTopic with nil AgentEfforts preserves existing overrides.
	tp.Title = "改名不丢失覆写"
	tp.AgentEfforts = nil
	updated, err := s.UpdateTopic(ctx, tp)
	if err != nil {
		t.Fatalf("update title only: %v", err)
	}
	if updated.AgentEfforts["codex"] != "persistent" {
		t.Fatalf("expected agentEfforts preserved on nil update, got %+v", updated.AgentEfforts)
	}

	// Clearing via explicit empty map removes all overrides.
	updated.AgentEfforts = map[string]string{}
	cleared, err := s.UpdateTopic(ctx, updated)
	if err != nil {
		t.Fatalf("clear agentEfforts: %v", err)
	}
	if len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected empty agentEfforts after clear, got %+v", cleared.AgentEfforts)
	}

	// Empty or whitespace-only Title in UpdateTopic preserves existing title rather than blanking it.
	cleared.Title = "   "
	preserved, err := s.UpdateTopic(ctx, cleared)
	if err != nil {
		t.Fatalf("update with blank title: %v", err)
	}
	if preserved.Title != "改名不丢失覆写" {
		t.Fatalf("expected existing title preserved, got %q", preserved.Title)
	}

	// Legacy empty title in DB heals to default title on non-title updates.
	if _, err := s.db.ExecContext(ctx, `UPDATE topics SET title = '' WHERE id = ?`, tp.ID); err != nil {
		t.Fatalf("seed legacy empty title: %v", err)
	}
	legacy, err := s.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get legacy topic: %v", err)
	}
	legacy.Pinned = true
	healed, err := s.UpdateTopic(ctx, legacy)
	if err != nil {
		t.Fatalf("update legacy empty-title topic: %v", err)
	}
	if healed.Title != "新话题" || !healed.Pinned {
		t.Fatalf("expected legacy empty title healed to default on update, got %+v", healed)
	}

	// AgentSession LastEffort persists and clears cleanly.
	if err := s.SeedDefaultAgents(ctx); err != nil {
		t.Fatalf("seed agents: %v", err)
	}
	if err := s.UpsertAgentSession(ctx, AgentSession{
		TopicID:         tp.ID,
		AgentID:         "codex",
		CLISessionID:    "thr-1",
		LastSeenSeq:     1,
		LastEffort:      "persistent",
		LastContextHash: "v1:self=abc",
	}); err != nil {
		t.Fatalf("upsert session: %v", err)
	}
	sess1, err := s.GetAgentSession(ctx, tp.ID, "codex")
	if err != nil || sess1.LastEffort != "persistent" {
		t.Fatalf("expected LastEffort=persistent, got %+v err=%v", sess1, err)
	}
	if err := s.UpsertAgentSession(ctx, AgentSession{
		TopicID:      tp.ID,
		AgentID:      "codex",
		CLISessionID: "thr-1",
		LastSeenSeq:  2,
		LastEffort:   "",
	}); err != nil {
		t.Fatalf("clear session LastEffort: %v", err)
	}
	sess2, err := s.GetAgentSession(ctx, tp.ID, "codex")
	if err != nil || sess2.LastEffort != "" || sess2.LastSeenSeq != 2 || sess2.LastContextHash != "v1:self=abc" {
		t.Fatalf("expected cleared LastEffort and seq=2, got %+v err=%v", sess2, err)
	}
}

func TestMessageUpdatedAtAndIncrementalPublicScan(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "companion-scan.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	tpA, err := s.CreateTopic(ctx, Topic{Title: "话题 A", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpB, err := s.CreateTopic(ctx, Topic{Title: "话题 B", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Long-running streaming replies started BEFORE watermark, finalized AFTER watermark
	// via UpdateMessage, FinalizeMessage, and SealMessageSegment.
	streamUpdate, err := s.CreateMessage(ctx, Message{
		TopicID: tpA.ID, SenderType: SenderAgent, AgentID: "codex", SenderName: "砚砚",
		Content: "", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	streamFinalize, err := s.CreateMessage(ctx, Message{
		TopicID: tpA.ID, SenderType: SenderAgent, AgentID: "antigravity", SenderName: "斑斑",
		Content: "半截输出", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	streamSeal, err := s.CreateMessage(ctx, Message{
		TopicID: tpB.ID, SenderType: SenderAgent, AgentID: "codex", SenderName: "砚砚",
		Content: "分段内容", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}

	time.Sleep(2 * time.Millisecond)
	userAnchor, err := s.CreateMessage(ctx, Message{
		TopicID: tpB.ID, SenderType: SenderUser, SenderName: "用户",
		Content: "基准用户消息", Status: StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	watermark := userAnchor.CreatedAt

	// Before finalizing, none of the streaming replies should be visible after watermark.
	if cnt, err := s.CountCompletedPublicMessagesSince(ctx, watermark); err != nil || cnt != 0 {
		t.Fatalf("expected 0 completed messages after watermark before finalize, got cnt=%d err=%v", cnt, err)
	}

	// Finalize all three after watermark so their updated_at > watermark while created_at < watermark.
	time.Sleep(2 * time.Millisecond)
	streamUpdate.Content = "UpdateMessage 完结回复"
	streamUpdate.Status = StatusComplete
	if err := s.UpdateMessage(ctx, streamUpdate); err != nil {
		t.Fatalf("UpdateMessage: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	streamFinalize.Content = "FinalizeMessage 完结回复"
	streamFinalize.Status = StatusComplete
	if _, err := s.FinalizeMessage(ctx, streamFinalize); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	streamSeal.Content = "SealMessageSegment 完结回复"
	if _, err := s.SealMessageSegment(ctx, streamSeal); err != nil {
		t.Fatalf("SealMessageSegment: %v", err)
	}

	for _, id := range []string{streamUpdate.ID, streamFinalize.ID, streamSeal.ID} {
		reloaded, err := s.GetMessage(ctx, id)
		if err != nil {
			t.Fatalf("GetMessage(%s): %v", id, err)
		}
		if reloaded.UpdatedAt.IsZero() || !reloaded.UpdatedAt.After(watermark) {
			t.Fatalf("expected message %s updated_at (%v) > watermark (%v)", id, reloaded.UpdatedAt, watermark)
		}
	}

	if cnt, err := s.CountCompletedPublicMessagesSince(ctx, watermark); err != nil || cnt != 3 {
		t.Fatalf("expected 3 newly finalized agent messages after watermark, got cnt=%d err=%v", cnt, err)
	}
	delta, err := s.ListRecentPublicMessagesSince(ctx, watermark, 10)
	if err != nil {
		t.Fatalf("ListRecentPublicMessagesSince: %v", err)
	}
	if len(delta) != 3 {
		t.Fatalf("expected 3 finalized messages, got %d: %+v", len(delta), delta)
	}
	if delta[0].MessageID != streamUpdate.ID || delta[1].MessageID != streamFinalize.ID || delta[2].MessageID != streamSeal.ID {
		t.Fatalf("expected chronological effective_ts order [update, finalize, seal], got [%s, %s, %s]",
			delta[0].MessageID, delta[1].MessageID, delta[2].MessageID)
	}

	batchSince := delta[len(delta)-1].EffectiveAt

	// Editing a settled reply's metadata keeps its completion time, so it is not scanned again as new.
	settled, err := s.GetMessage(ctx, streamFinalize.ID)
	if err != nil {
		t.Fatal(err)
	}
	edited := settled
	edited.RoutingNote = "已立即启动 砚砚"
	if err := s.UpdateMessage(ctx, edited); err != nil {
		t.Fatalf("UpdateMessage on settled reply: %v", err)
	}
	if err := s.UpdateMessageEventMeta(ctx, settled.ID, &EventMeta{ExternalID: "room-1"}); err != nil {
		t.Fatalf("UpdateMessageEventMeta: %v", err)
	}
	reloaded, err := s.GetMessage(ctx, settled.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.RoutingNote != edited.RoutingNote || reloaded.EventMeta == nil || !reloaded.UpdatedAt.Equal(settled.UpdatedAt) {
		t.Fatalf("metadata edits must apply without moving completion time: before=%v after=%+v", settled.UpdatedAt, reloaded)
	}
	if cnt, err := s.CountCompletedPublicMessagesSince(ctx, batchSince); err != nil || cnt != 0 {
		t.Fatalf("edited reply must not be rescanned, got cnt=%d err=%v", cnt, err)
	}

	// 2. Non-zero since consumes oldest-first in batches without ever jumping over middle messages.
	var expectedIDs []string
	for i := 0; i < 12; i++ {
		time.Sleep(1 * time.Millisecond)
		tid := tpA.ID
		if i%2 == 1 {
			tid = tpB.ID
		}
		msg, err := s.CreateMessage(ctx, Message{
			TopicID: tid, SenderType: SenderUser, SenderName: "用户",
			Content: fmt.Sprintf("批消息-%02d", i), Status: StatusComplete,
		})
		if err != nil {
			t.Fatal(err)
		}
		expectedIDs = append(expectedIDs, msg.ID)
	}

	var consumed []string
	cursor := batchSince
	for rounds := 0; rounds < 5; rounds++ {
		page, err := s.ListRecentPublicMessagesSince(ctx, cursor, 5)
		if err != nil {
			t.Fatalf("page %d: %v", rounds, err)
		}
		if len(page) == 0 {
			break
		}
		for _, item := range page {
			consumed = append(consumed, item.MessageID)
		}
		cursor = page[len(page)-1].EffectiveAt
	}
	if len(consumed) != len(expectedIDs) {
		t.Fatalf("expected %d messages consumed across batches, got %d", len(expectedIDs), len(consumed))
	}
	for i := range expectedIDs {
		if consumed[i] != expectedIDs[i] {
			t.Fatalf("batch order mismatch at %d: want %s, got %s", i, expectedIDs[i], consumed[i])
		}
	}

	// Zero since still returns latest N messages in chronological order (for manual lookback).
	latest4, err := s.ListRecentPublicMessagesSince(ctx, time.Time{}, 4)
	if err != nil {
		t.Fatalf("ListRecentPublicMessagesSince(zero): %v", err)
	}
	if len(latest4) != 4 {
		t.Fatalf("expected 4 latest messages, got %d", len(latest4))
	}
	for i := 0; i < 4; i++ {
		wantID := expectedIDs[len(expectedIDs)-4+i]
		if latest4[i].MessageID != wantID {
			t.Fatalf("zero-since lookback mismatch at %d: want %s, got %s", i, wantID, latest4[i].MessageID)
		}
	}

	// 3. ListLatestPublicMessagesForTopic skips streaming & DM, returns latest 2 finalized oldest-first.
	tpC, err := s.CreateTopic(ctx, Topic{Title: "来源话题 C", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpC.ID, SenderType: SenderUser, Content: "第 1 条旧消息", Status: StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1 * time.Millisecond)
	m2, err := s.CreateMessage(ctx, Message{
		TopicID: tpC.ID, SenderType: SenderAgent, AgentID: "codex", SenderName: "砚砚",
		Content: "第 2 条进展消息", Status: StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1 * time.Millisecond)
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpC.ID, Channel: ChannelDM, SenderType: SenderAgent, AgentID: "codex",
		RecipientAgentID: "antigravity", Content: "私聊不该暴露", Status: StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1 * time.Millisecond)
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpC.ID, SenderType: SenderAgent, AgentID: "codex",
		Content: "仍在流式输出中", Status: StatusStreaming,
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1 * time.Millisecond)
	m3, err := s.CreateMessage(ctx, Message{
		TopicID: tpC.ID, SenderType: SenderAgent, AgentID: "antigravity", SenderName: "斑斑",
		Content: "PR #71 已合入 main", Status: StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	latestTopicMsgs, err := s.ListLatestPublicMessagesForTopic(ctx, tpC.ID, 2)
	if err != nil {
		t.Fatalf("ListLatestPublicMessagesForTopic: %v", err)
	}
	if len(latestTopicMsgs) != 2 || latestTopicMsgs[0].MessageID != m2.ID || latestTopicMsgs[1].MessageID != m3.ID {
		t.Fatalf("expected [m2, m3], got %+v", latestTopicMsgs)
	}
}

func TestListRecentPublicMessagesSinceExcludesFriendAndGroupTopics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "recent-public-exclude.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	normal, err := s.CreateTopic(ctx, Topic{Title: "普通话题", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	friendTopic, err := s.CreateTopic(ctx, Topic{Title: "好友私聊", ExternalKey: FriendTopicExternalKey("friend-dev-1"), Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	groupTopic, err := s.CreateTopic(ctx, Topic{Title: "猫猫群", ExternalKey: GroupTopicExternalKey("group-1"), Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	create := func(topicID, content string, sender SenderType) Message {
		t.Helper()
		time.Sleep(time.Millisecond)
		m, err := s.CreateMessage(ctx, Message{TopicID: topicID, SenderType: sender, Content: content, Status: StatusComplete})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	w1 := create(normal.ID, "本地用户公开发言一", SenderUser)
	_ = create(friendTopic.ID, "好友私聊内容", SenderUser)
	_ = create(friendTopic.ID, "好友私聊回复", SenderAgent)
	_ = create(groupTopic.ID, "猫猫群内容", SenderUser)
	_ = create(groupTopic.ID, "猫猫群回复", SenderAgent)
	w2 := create(normal.ID, "本地用户公开发言二", SenderUser)

	// Non-zero since: friend/group topics excluded from incremental scans.
	incremental, err := s.ListRecentPublicMessagesSince(ctx, w1.CreatedAt, 10)
	if err != nil {
		t.Fatalf("incremental: %v", err)
	}
	if len(incremental) != 1 || incremental[0].MessageID != w2.ID {
		t.Fatalf("incremental scan leaked non-normal topics or dropped normal one: %+v", incremental)
	}
	// Zero since: latest lookback also excludes friend/group topics.
	latest, err := s.ListRecentPublicMessagesSince(ctx, time.Time{}, 10)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if len(latest) != 2 || latest[0].MessageID != w1.ID || latest[1].MessageID != w2.ID {
		t.Fatalf("latest lookback must only include normal topic messages, got %+v", latest)
	}
	for _, item := range append(append([]RecentCrossTopicMessage{}, incremental...), latest...) {
		if item.TopicID == friendTopic.ID || item.TopicID == groupTopic.ID {
			t.Fatalf("friend/group message leaked into cross-topic read: %+v", item)
		}
	}
	// Targeted per-topic lookup (companion pending follow-ups) must enforce the same
	// friend/group exclusion as the cross-topic scan.
	if got, err := s.ListLatestPublicMessagesForTopic(ctx, friendTopic.ID, 2); err != nil || len(got) != 0 {
		t.Fatalf("friend topic must yield no loop-topic messages, got %+v err=%v", got, err)
	}
	if got, err := s.ListLatestPublicMessagesForTopic(ctx, groupTopic.ID, 2); err != nil || len(got) != 0 {
		t.Fatalf("group topic must yield no loop-topic messages, got %+v err=%v", got, err)
	}
	if got, err := s.ListLatestPublicMessagesForTopic(ctx, normal.ID, 2); err != nil || len(got) != 2 || got[0].MessageID != w1.ID || got[1].MessageID != w2.ID {
		t.Fatalf("normal topic must still yield its latest messages, got %+v err=%v", got, err)
	}
}

func TestGetTopicPublicCompletionActivity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "topic-activity.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	// Empty or whitespace-only input returns empty map cleanly.
	emptyAct, err := s.GetTopicPublicCompletionActivity(ctx, []string{"", "   "})
	if err != nil || len(emptyAct) != 0 {
		t.Fatalf("expected empty activity map, got %+v err=%v", emptyAct, err)
	}

	tpSettled, err := s.CreateTopic(ctx, Topic{Title: "settled", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpStreaming, err := s.CreateTopic(ctx, Topic{Title: "streaming", Status: TopicWorking}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpIgnored, err := s.CreateTopic(ctx, Topic{Title: "ignored", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// tpSettled: create a streaming agent reply, wait, finalize it so updated_at > created_at.
	streamMsg, err := s.CreateMessage(ctx, Message{
		TopicID: tpSettled.ID, SenderType: SenderAgent, AgentID: "codex", SenderName: "砚砚",
		Content: "", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	streamMsg.Content = "已合入 main"
	streamMsg.Status = StatusComplete
	if _, err := s.FinalizeMessage(ctx, streamMsg); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	finalized, err := s.GetMessage(ctx, streamMsg.ID)
	if err != nil {
		t.Fatal(err)
	}

	// tpStreaming: has a completed public message plus an active empty streaming placeholder.
	compMsg, err := s.CreateMessage(ctx, Message{
		TopicID: tpStreaming.ID, SenderType: SenderUser, Content: "请继续排查", Status: StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpStreaming.ID, SenderType: SenderAgent, AgentID: "antigravity",
		Content: "", Status: StatusStreaming,
	}); err != nil {
		t.Fatal(err)
	}

	// tpIgnored: only DM, whitespace public message, and non-user/agent event messages.
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpIgnored.ID, Channel: ChannelDM, SenderType: SenderAgent, AgentID: "codex",
		RecipientAgentID: "antigravity", Content: "私聊内容", Status: StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpIgnored.ID, SenderType: SenderUser, Content: "   ", Status: StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tpIgnored.ID, SenderType: SenderEvent, Content: "外部事件", Status: StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// Include duplicates and whitespace to verify deduplication.
	got, err := s.GetTopicPublicCompletionActivity(ctx, []string{
		tpSettled.ID, " " + tpSettled.ID + " ", tpStreaming.ID, tpIgnored.ID, "nonexistent-topic",
	})
	if err != nil {
		t.Fatalf("GetTopicPublicCompletionActivity: %v", err)
	}

	settledAct, ok := got[tpSettled.ID]
	if !ok || settledAct.HasStreaming || !settledAct.LatestEffectiveAt.Equal(finalized.UpdatedAt) {
		t.Fatalf("unexpected settled activity: ok=%v got=%+v wantEffective=%v", ok, settledAct, finalized.UpdatedAt)
	}

	streamingAct, ok := got[tpStreaming.ID]
	if !ok || !streamingAct.HasStreaming || !streamingAct.LatestEffectiveAt.Equal(compMsg.CreatedAt) {
		t.Fatalf("unexpected streaming activity: ok=%v got=%+v wantEffective=%v", ok, streamingAct, compMsg.CreatedAt)
	}

	ignoredAct, ok := got[tpIgnored.ID]
	if !ok || ignoredAct.HasStreaming || !ignoredAct.LatestEffectiveAt.IsZero() {
		t.Fatalf("expected ignored topic to have zero latest effective time and no streaming, got ok=%v %+v", ok, ignoredAct)
	}

	if _, exists := got["nonexistent-topic"]; exists {
		t.Fatalf("did not expect nonexistent topic in result map: %+v", got)
	}
}

func TestAgentTierMigration(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "old.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	func() {
		defer s.Close()
		if _, err := s.CreateAgent(t.Context(), Agent{ID: "old", Name: "old", Adapter: "codex"}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.Exec("ALTER TABLE agents DROP COLUMN codex_service_tier"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.Exec("ALTER TABLE agents DROP COLUMN claude_cache_ttl"); err != nil {
			t.Fatal(err)
		}
	}()
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	a, err := s.GetAgent(t.Context(), "old")
	if err != nil || a.CodexServiceTier != "" || a.ClaudeCacheTTL != "" {
		t.Fatal(a, err)
	}
	for _, tier := range []string{"priority", "default", ""} {
		a.CodexServiceTier = tier
		if _, err := s.UpdateAgent(t.Context(), a); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetAgent(t.Context(), a.ID)
		if err != nil || got.CodexServiceTier != tier {
			t.Fatal(got, err)
		}
	}
	for _, ttl := range []string{"1h", "5m", ""} {
		a.ClaudeCacheTTL = ttl
		if _, err := s.UpdateAgent(t.Context(), a); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetAgent(t.Context(), a.ID)
		if err != nil || got.ClaudeCacheTTL != ttl {
			t.Fatal(got, err)
		}
	}
	a.ClaudeCacheTTL = "2h"
	if _, err := s.UpdateAgent(t.Context(), a); err == nil {
		t.Fatal("expected invalid claudeCacheTtl to be rejected")
	}
}

func TestTopicStatusEnumValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "topic-status-enum.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	// CreateTopic rejects arbitrary invalid statuses.
	for _, bad := range []TopicStatus{"banana", "done", "IDLE", "working "} {
		if _, err := s.CreateTopic(ctx, Topic{Title: "bad", Status: bad}, nil); !errors.Is(err, ErrInvalidTopicStatus) {
			t.Fatalf("CreateTopic(%q) err=%v want ErrInvalidTopicStatus", bad, err)
		}
	}

	// Empty status defaults to idle; all 4 valid enum statuses succeed via UpdateTopic & UpdateTopicStatus.
	tp, err := s.CreateTopic(ctx, Topic{Title: "ok"}, nil)
	if err != nil {
		t.Fatalf("create valid topic: %v", err)
	}
	if tp.Status != TopicIdle {
		t.Fatalf("expected default idle status, got %q", tp.Status)
	}

	for _, valid := range []TopicStatus{TopicWorking, TopicNeedsReply, TopicError, TopicIdle} {
		tp.Status = valid
		got, err := s.UpdateTopic(ctx, tp)
		if err != nil || got.Status != valid {
			t.Fatalf("UpdateTopic(%q) got=%q err=%v", valid, got.Status, err)
		}
		got2, err := s.UpdateTopicStatus(ctx, tp.ID, valid, "note", "")
		if err != nil || got2.Status != valid {
			t.Fatalf("UpdateTopicStatus(%q) got=%q err=%v", valid, got2.Status, err)
		}
	}

	// UpdateTopic rejects invalid status and preserves persisted status.
	tp.Status = TopicStatus("nonsense-status")
	if _, err := s.UpdateTopic(ctx, tp); !errors.Is(err, ErrInvalidTopicStatus) {
		t.Fatalf("UpdateTopic(invalid) err=%v want ErrInvalidTopicStatus", err)
	}

	// UpdateTopicStatus rejects invalid and empty status.
	for _, bad := range []TopicStatus{"", "banana", "done"} {
		if _, err := s.UpdateTopicStatus(ctx, tp.ID, bad, "", ""); !errors.Is(err, ErrInvalidTopicStatus) {
			t.Fatalf("UpdateTopicStatus(%q) err=%v want ErrInvalidTopicStatus", bad, err)
		}
	}

	// UpdateTopicStatusIfEndless rejects invalid and empty status.
	for _, bad := range []TopicStatus{"", "banana"} {
		if _, updated, err := s.UpdateTopicStatusIfEndless(ctx, tp.ID, bad, ""); !errors.Is(err, ErrInvalidTopicStatus) || updated {
			t.Fatalf("UpdateTopicStatusIfEndless(%q) updated=%v err=%v want ErrInvalidTopicStatus", bad, updated, err)
		}
	}

	after, err := s.GetTopic(ctx, tp.ID)
	if err != nil || after.Status != TopicIdle {
		t.Fatalf("expected topic status unchanged at idle, got %q err=%v", after.Status, err)
	}
}

func TestTopicTitlesByIDsBatchAndScopeFilter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "topic-titles.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	normal, err := s.CreateTopic(ctx, Topic{Title: "普通公开话题", Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	friend, err := s.CreateTopic(ctx, Topic{Title: "好友私密标题", ExternalKey: FriendTopicExternalKey("dev-1"), Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	group, err := s.CreateTopic(ctx, Topic{Title: "群私密标题", ExternalKey: GroupTopicExternalKey("grp-1"), Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Blank/duplicate input and missing IDs are ignored cleanly.
	got, err := s.TopicTitlesByIDs(ctx, []string{"", "   ", normal.ID, normal.ID})
	if err != nil {
		t.Fatalf("TopicTitlesByIDs: %v", err)
	}
	if len(got) != 1 || got[normal.ID] != "普通公开话题" {
		t.Fatalf("normal topic title mismatch: %+v", got)
	}
	// Friend/group topics are outside the allowed scope and absent from the result.
	got, err = s.TopicTitlesByIDs(ctx, []string{normal.ID, friend.ID, group.ID, "deleted-topic-id"})
	if err != nil {
		t.Fatalf("TopicTitlesByIDs mixed: %v", err)
	}
	if len(got) != 1 || got[normal.ID] != "普通公开话题" {
		t.Fatalf("friend/group/missing titles must be excluded: %+v", got)
	}
	if _, ok := got[friend.ID]; ok {
		t.Fatal("friend topic title leaked")
	}
	if _, ok := got[group.ID]; ok {
		t.Fatal("group topic title leaked")
	}
	// Empty input returns empty map.
	if empty, err := s.TopicTitlesByIDs(ctx, nil); err != nil || len(empty) != 0 {
		t.Fatalf("empty input: %+v %v", empty, err)
	}
}

// Batching: more IDs than one batch must stay correct (no row dropped or cross-batch mixup).
func TestTopicTitlesByIDsBatchingAcrossBatches(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "topic-titles-batch.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()
	var ids []string
	want := map[string]string{}
	for i := 0; i < topicActivityQueryBatchSize+3; i++ {
		tp, err := s.CreateTopic(ctx, Topic{Title: fmt.Sprintf("批量话题-%d", i), Status: TopicIdle}, nil)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, tp.ID)
		want[tp.ID] = tp.Title
	}
	got, err := s.TopicTitlesByIDs(ctx, ids)
	if err != nil {
		t.Fatalf("TopicTitlesByIDs: %v", err)
	}
	if len(got) != len(want) {
		t.Fatalf("got %d titles, want %d", len(got), len(want))
	}
	for id, title := range want {
		if got[id] != title {
			t.Fatalf("title mismatch for %s: %q != %q", id, got[id], title)
		}
	}
}

func TestReplaceCatGroupMembersConcurrentProfile(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "groups.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	const gid = "group"
	if _, err := s.UpsertCatGroup(ctx, CatGroup{ID: gid}); err != nil {
		t.Fatal(err)
	}
	joined := time.Unix(100, 0)
	if err := s.ReplaceCatGroupMembers(ctx, gid, []CatGroupMember{
		{DeviceID: "old"}, {DeviceID: "a", JoinedAt: joined}, {DeviceID: "b", JoinedAt: joined.Add(time.Hour)},
	}); err != nil {
		t.Fatal(err)
	}

	// Each profile is sent only once. Repeating the same write can hide a lost update.
	roster := []CatGroupMember{{DeviceID: "a", SignPub: "pub"}, {DeviceID: "b", JoinedAt: joined.Add(time.Minute)}}
	for i := range 20 {
		name := fmt.Sprintf("profile-%d", i)
		var wg sync.WaitGroup
		wg.Go(func() {
			if err := s.UpsertCatGroupMember(ctx, CatGroupMember{
				GroupID: gid, DeviceID: "a", DisplayName: name, Avatar: "emoji:🐱",
				Cats: []CatGroupCat{{Name: name}}, Online: true,
			}); err != nil {
				t.Error(err)
			}
		})
		if err := s.ReplaceCatGroupMembers(ctx, gid, roster); err != nil {
			t.Error(err)
		}
		wg.Wait()
		got, err := s.ListCatGroupMembers(ctx, gid)
		if err != nil || len(got) != 2 || got[1].DeviceID != "b" || !got[1].JoinedAt.Equal(roster[1].JoinedAt) {
			t.Fatalf("after %s: members=%+v, err=%v", name, got, err)
		}
		a := got[0]
		if a.DeviceID != "a" || a.SignPub != "pub" || !a.Online || !a.JoinedAt.Equal(joined) ||
			a.DisplayName != name || a.Avatar != "emoji:🐱" || len(a.Cats) != 1 || a.Cats[0].Name != name {
			t.Fatalf("lost profile %s: %+v", name, a)
		}
	}
	if err := s.ReplaceCatGroupMembers(ctx, gid, []CatGroupMember{{}, {DeviceID: "a"}, {DeviceID: " a "}}); err != nil {
		t.Fatal(err)
	}
	if got, err := s.ListCatGroupMembers(ctx, gid); err != nil || len(got) != 1 || got[0].DeviceID != "a" {
		t.Fatalf("blank and duplicate IDs: members=%+v, err=%v", got, err)
	}
	if err := s.ReplaceCatGroupMembers(ctx, gid, nil); err != nil {
		t.Fatal(err)
	}
	if got, err := s.ListCatGroupMembers(ctx, gid); err != nil || len(got) != 0 {
		t.Fatalf("empty roster: members=%+v, err=%v", got, err)
	}
}
