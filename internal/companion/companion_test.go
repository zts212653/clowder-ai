package companion

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type stubLibrarySyncer struct {
	sets map[string]string
}

func newStubLibrarySyncer() *stubLibrarySyncer {
	return &stubLibrarySyncer{sets: map[string]string{}}
}

func (s *stubLibrarySyncer) syncer() LibrarySyncer {
	return LibrarySyncer{
		Upsert: func(id, _, text string, _ []string, _ bool) error {
			s.sets[id] = text
			return nil
		},
		Remove: func(id string) error {
			delete(s.sets, id)
			return nil
		},
	}
}

type stubRunner struct {
	calls   int
	failure string
	fn      func(ctx context.Context, req runtime.RunRequest)
}

func (r *stubRunner) Run(ctx context.Context, req runtime.RunRequest) (runtime.RunHandle, error) {
	r.calls++
	if r.fn != nil {
		r.fn(ctx, req)
	}
	ch := make(chan runtime.Event, 2)
	if r.failure != "" {
		ch <- runtime.Event{Kind: runtime.EventError, Err: r.failure}
	} else {
		ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"}
	}
	ch <- runtime.Event{Kind: runtime.EventDone}
	close(ch)
	return stubHandle{ch: ch}, nil
}

type stubHandle struct {
	ch <-chan runtime.Event
}

func (h stubHandle) Events() <-chan runtime.Event { return h.ch }
func (h stubHandle) Steer(ctx context.Context, text string, attachments ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

func setupCompanionTest(t *testing.T) (*Manager, *store.Store, *stubLibrarySyncer, *stubRunner, *time.Time) {
	t.Helper()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "antigravity", Available: true}); err != nil {
		t.Fatalf("create antigravity: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "codex", Available: true}); err != nil {
		t.Fatalf("create codex: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	sr := &stubRunner{}
	reg.Register("antigravity", sr)
	reg.Register("codex", sr)

	eng := engine.New(st, reg)
	lib := newStubLibrarySyncer()
	mgr := NewManager(filepath.Join(tmp, "companion"), st, eng, reg)
	mgr.SetLibrarySyncer(lib.syncer())
	now := time.Date(2026, 12, 18, 10, 0, 0, 0, time.Local)
	mgr.nowFn = func() time.Time { return now }
	return mgr, st, lib, sr, &now
}

func TestEnsureReadyAndSwitchMainCat(t *testing.T) {
	t.Parallel()
	mgr, st, _, _, _ := setupCompanionTest(t)
	ctx := context.Background()

	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	if !snap.Config.AutoOrganize {
		t.Fatalf("expected autoOrganize default true")
	}
	if snap.Config.MainAgentID != "antigravity" {
		t.Fatalf("expected default main agent antigravity, got %q", snap.Config.MainAgentID)
	}
	if snap.Config.TopicID == "" {
		t.Fatalf("expected dedicated companion topic to be created")
	}
	if len(snap.Memories) != 10 {
		t.Fatalf("expected 10 starter preset memories (including decisions), got %d", len(snap.Memories))
	}
	if snap.Memories[2].ID != "decisions" || snap.Memories[2].MaxChars != 250 || len(snap.Memories[2].VisibleAgents) != 1 || snap.Memories[2].VisibleAgents[0] != AllAgentsToken {
		t.Fatalf("unexpected decisions preset memory: %+v", snap.Memories[2])
	}
	for _, mem := range snap.Memories {
		if mem.Content != "" {
			t.Fatalf("preset memory %q must start empty, got %q", mem.ID, mem.Content)
		}
	}

	tp, err := st.GetTopic(ctx, snap.Config.TopicID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if tp.Title != "伙伴" || tp.LeadAgentID != "antigravity" {
		t.Fatalf("unexpected topic title/lead: %+v", tp)
	}

	// Switch main cat to codex: main-only memories should migrate to codex and topic title stays pure "伙伴".
	newMain := "codex"
	snap2, err := mgr.UpdateConfig(ctx, UpdateConfigInput{MainAgentID: &newMain})
	if err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if snap2.Config.MainAgentID != "codex" {
		t.Fatalf("expected main agent codex, got %q", snap2.Config.MainAgentID)
	}
	tp2, _ := st.GetTopic(ctx, snap2.Config.TopicID)
	if tp2.Title != "伙伴" || tp2.LeadAgentID != "codex" {
		t.Fatalf("expected pure companion topic title and updated lead, got %+v", tp2)
	}
	for _, mem := range snap2.Memories {
		if mem.ID == "body" {
			if len(mem.VisibleAgents) != 1 || mem.VisibleAgents[0] != "codex" {
				t.Fatalf("expected body memory to migrate to codex, got %v", mem.VisibleAgents)
			}
		}
		if mem.ID == "persona" {
			if len(mem.VisibleAgents) != 1 || mem.VisibleAgents[0] != AllAgentsToken {
				t.Fatalf("expected persona memory to stay wildcard, got %v", mem.VisibleAgents)
			}
		}
	}
}

func TestMemoryVisibilityLockAndLibrarySync(t *testing.T) {
	t.Parallel()
	mgr, _, lib, _, _ := setupCompanionTest(t)
	ctx := context.Background()
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// Populate one all-visible memory and one main-only memory.
	pContent := "偏好极简第一性原理，讨厌描边感。"
	syncOn := true
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{Content: &pContent, SyncCLI: &syncOn}); err != nil {
		t.Fatalf("update persona: %v", err)
	}
	bContent := "12/18 熬夜后头疼。"
	if _, err := mgr.UpdateMemory(ctx, "body", UpdateMemoryInput{Content: &bContent}); err != nil {
		t.Fatalf("update body: %v", err)
	}

	// Verify Library synced instruction set exists.
	syncedText, foundSet := lib.sets[managedLibraryPrefix+"persona"]
	if !foundSet {
		t.Fatalf("expected managed library instruction set for persona")
	}
	if !strings.Contains(syncedText, pContent) {
		t.Fatalf("expected synced library text to contain persona content, got %q", syncedText)
	}

	// Codex in a normal project topic sees persona, NOT body.
	codexPrompt := mgr.BuildPromptContext("codex", "some-other-topic")
	if !strings.Contains(codexPrompt, pContent) {
		t.Fatalf("expected codex prompt to include persona")
	}
	if strings.Contains(codexPrompt, bContent) {
		t.Fatalf("expected codex prompt NOT to leak main-only body memory")
	}

	// Antigravity in daily topic sees both + loops guidance + triage prompt + registered projects.
	projDir := t.TempDir()
	proj, err := mgr.store.EnsureProject(ctx, "clowder-ai-air", projDir)
	if err != nil {
		t.Fatalf("EnsureProject: %v", err)
	}
	if _, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "头疼回访", WhenLabel: "明天上午"}); err != nil {
		t.Fatalf("CreateLoop: %v", err)
	}
	mainDailyPrompt := mgr.BuildPromptContext("antigravity", snap.Config.TopicID)
	for _, want := range []string{
		pContent,
		bContent,
		"头疼回访",
		"任务分诊入口",
		"topic spawn",
		"--project",
		"project list",
		"clowder-ai-air",
		proj.Path,
		`"$CLOWDER_BIN" companion loop done <id>`,
		`"$CLOWDER_BIN" companion loop snooze <id> --due "<RFC3339|2d>"`,
		`"$CLOWDER_BIN" companion loop rm <id>...`,
	} {
		if !strings.Contains(mainDailyPrompt, want) {
			t.Fatalf("expected main daily prompt to include %q; got:\n%s", want, mainDailyPrompt)
		}
	}
	if strings.Contains(codexPrompt, "主猫伙伴陪伴与挂念管理") {
		t.Fatalf("non-daily prompt must not include daily companion triage guidance")
	}

	// Verify English daily prompt includes matching follow-up snooze & rm CLI hints.
	if err := mgr.store.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatalf("SetLocalePref(en): %v", err)
	}
	enDailyPrompt := mgr.BuildPromptContext("antigravity", snap.Config.TopicID)
	for _, want := range []string{
		"Main Cat Companion & Follow-ups",
		`"$CLOWDER_BIN" companion loop done <id>`,
		`"$CLOWDER_BIN" companion loop snooze <id> --due "<RFC3339|2d>"`,
		`"$CLOWDER_BIN" companion loop rm <id>...`,
	} {
		if !strings.Contains(enDailyPrompt, want) {
			t.Fatalf("expected EN main daily prompt to include %q; got:\n%s", want, enDailyPrompt)
		}
	}
	if err := mgr.store.SetLocalePref(ctx, i18n.PrefZhCN); err != nil {
		t.Fatalf("SetLocalePref(zh-CN): %v", err)
	}

	// Lock persona -> agent write must fail with ErrMemoryLocked, manual edit still allowed.
	locked := false
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{AutoUpdate: &locked}); err != nil {
		t.Fatalf("lock persona: %v", err)
	}
	agentEdit := "尝试覆盖锁定记忆"
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{Content: &agentEdit, ByAgent: true}); !errors.Is(err, ErrMemoryLocked) {
		t.Fatalf("expected ErrMemoryLocked for agent edit, got %v", err)
	}
	// Turning SyncCLI off removes the managed library set.
	syncOff := false
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{SyncCLI: &syncOff}); err != nil {
		t.Fatalf("unsync persona: %v", err)
	}
	if _, exists := lib.sets[managedLibraryPrefix+"persona"]; exists {
		t.Fatalf("expected managed library set to be removed when syncCli=false")
	}
}

func TestProactiveGateAndDeltaOrganize(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// 1. No user messages & no due loops -> OrganizeNow(auto) skips with 0 runner calls.
	res, err := mgr.OrganizeNow(ctx, false)
	if err != nil {
		t.Fatalf("OrganizeNow empty: %v", err)
	}
	if !res.Skipped || sr.calls != 0 {
		t.Fatalf("expected zero-cost skip on empty delta, got res=%+v calls=%d", res, sr.calls)
	}

	// 2. Add a user message in another topic -> OrganizeNow runs once and advances watermark.
	projTopic, err := st.CreateTopic(ctx, store.Topic{Title: "live-lm 讨论", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    projTopic.ID,
		SenderType: store.SenderUser,
		SenderName: "用户",
		Content:    "我绝对不要冻结补丁刷分",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}
	var seenPrompt string
	sr.fn = func(ctx context.Context, req runtime.RunRequest) {
		seenPrompt = req.Prompt
		txt := "坚持无冻结原语，不加补丁刷分。"
		_, _ = mgr.UpdateMemory(ctx, "northstar", UpdateMemoryInput{Content: &txt, ByAgent: true})
		mgr.RecordAgentProfileUpdated("codex")
		mgr.RecordAgentProfileUpdated("codex") // duplicate should be deduped
	}
	// Calls outside an active organize run must be ignored.
	mgr.RecordAgentProfileUpdated("stale-agent")
	res2, err := mgr.OrganizeNow(ctx, false)
	if err != nil {
		t.Fatalf("OrganizeNow with delta: %v", err)
	}
	if !res2.Ran || sr.calls != 1 || !strings.Contains(seenPrompt, "我绝对不要冻结补丁刷分") {
		t.Fatalf("expected organize to run on delta, res=%+v calls=%d", res2, sr.calls)
	}
	if !strings.Contains(seenPrompt, "当前猫猫画像") || !strings.Contains(seenPrompt, "clowder agent profile set") {
		t.Fatalf("expected organizer prompt to include member profile section and closing CLI instruction:\n%s", seenPrompt)
	}
	if len(res2.UpdatedProfileIDs) != 1 || res2.UpdatedProfileIDs[0] != "codex" {
		t.Fatalf("expected updatedProfileIds=[codex], got %+v", res2.UpdatedProfileIDs)
	}
	if !strings.Contains(res2.Summary, "更新 1 份画像") {
		t.Fatalf("expected organize summary to include profile count, got %q", res2.Summary)
	}
	if snapAfter, err := mgr.Snapshot(ctx); err != nil || snapAfter.Config.LastOrganizeSummary != res2.Summary {
		t.Fatalf("expected persisted LastOrganizeSummary=%q, got %q (err=%v)", res2.Summary, snapAfter.Config.LastOrganizeSummary, err)
	}

	// Verify English prompt closing instruction & English summary formatting too.
	_, enUser := buildOrganizerPrompts(*now, i18n.LocaleEn, snap.Config, snap.Memories, nil, nil, nil, nil, store.CommonsLessonsSnapshot{})
	if !strings.Contains(enUser, "clowder agent profile set") {
		t.Fatalf("expected English organizer prompt to mention clowder agent profile set:\n%s", enUser)
	}
	if enSum := formatOrganizeSummary(i18n.LocaleEn, 1, 1, 1, 0, 0, 0, true); enSum != "Scanned 1 topic · updated 1 memory · updated 1 profile · 1 proactive check-in" {
		t.Fatalf("unexpected English singular organize summary: %q", enSum)
	}
	if enSum := formatOrganizeSummary(i18n.LocaleEn, 3, 2, 2, 1, 2, 1, false); enSum != "Scanned 3 topics · updated 2 memories · updated 2 profiles · closed 1 follow-up · updated 2 follow-ups · added 1 follow-up" {
		t.Fatalf("unexpected English plural organize summary: %q", enSum)
	}
	if enSum := formatOrganizeSummary(i18n.LocaleEn, 0, 0, 0, 0, 0, 0, false); enSum != "Scanned 0 topics · updated 0 memories" {
		t.Fatalf("unexpected English zero organize summary: %q", enSum)
	}

	// 3. Running again with no new messages skips cleanly.
	res3, err := mgr.OrganizeNow(ctx, false)
	if err != nil || !res3.Skipped || sr.calls != 1 {
		t.Fatalf("expected second organize with no delta to skip, res=%+v calls=%d", res3, sr.calls)
	}

	// 4. Proactive gate: 1st send succeeds, immediate 2nd gated by cooldown, +5h succeeds, +5h 3rd gated by daily cap (2).
	s1, err := mgr.PostProactiveMessage(ctx, "头好点了吗？", "头疼回访")
	if err != nil || !s1.Sent {
		t.Fatalf("1st proactive say should succeed, got %+v err=%v", s1, err)
	}
	msgs, _ := st.ListMessages(ctx, snap.Config.TopicID, 0)
	if len(msgs) != 1 || msgs[0].RoutingNote != "proactive:头疼回访" {
		t.Fatalf("expected proactive routing note, got %+v", msgs)
	}
	s2, err := mgr.PostProactiveMessage(ctx, "第二条", "")
	if err != nil || s2.Sent || !s2.Gated {
		t.Fatalf("expected 2nd immediate say to be cooldown-gated, got %+v err=%v", s2, err)
	}
	*now = now.Add(5 * time.Hour)
	s3, err := mgr.PostProactiveMessage(ctx, "下午三点喝咖啡了吗？", "下午防甜饮")
	if err != nil || !s3.Sent {
		t.Fatalf("expected say after cooldown to succeed, got %+v err=%v", s3, err)
	}
	*now = now.Add(5 * time.Hour)
	s4, err := mgr.PostProactiveMessage(ctx, "第三条", "")
	if err != nil || s4.Sent || !s4.Gated {
		t.Fatalf("expected 3rd say same day to hit daily cap, got %+v err=%v", s4, err)
	}
}

func TestOrganizerIncrementalBatchingAndBacklogContinuation(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "高并发话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Seed initial watermark via first organize pass.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "用户",
		Content: "初始种子消息", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.OrganizeNow(ctx, false); err != nil {
		t.Fatalf("seed organize: %v", err)
	}

	// Produce maxDeltaMsgs + 15 messages (105 total) across two topics.
	tp2, err := st.CreateTopic(ctx, store.Topic{Title: "中间话题结案", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	totalNew := maxDeltaMsgs + 15
	for i := 0; i < totalNew; i++ {
		time.Sleep(1 * time.Millisecond)
		tid := tp.ID
		content := "常规消息"
		if i == 10 {
			tid = tp2.ID
			content = "关键中间结案消息-PR已合入"
		} else if i == totalNew-1 {
			content = "最后一条消息"
		}
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tid, SenderType: store.SenderUser, SenderName: "用户",
			Content: content, Status: store.StatusComplete,
		}); err != nil {
			t.Fatal(err)
		}
	}

	var prompts []string
	sr.fn = func(ctx context.Context, req runtime.RunRequest) {
		prompts = append(prompts, req.Prompt)
	}

	// Batch 1: consumes oldest maxDeltaMsgs (90), sees middle message, flags HasMore=true.
	res1, err := mgr.OrganizeNow(ctx, false)
	if err != nil {
		t.Fatalf("batch 1 organize: %v", err)
	}
	if !res1.Ran || res1.ScannedMsgs != maxDeltaMsgs || !res1.HasMore {
		t.Fatalf("expected batch 1 to consume %d with HasMore=true, got %+v", maxDeltaMsgs, res1)
	}
	if !strings.Contains(prompts[0], "关键中间结案消息-PR已合入") {
		t.Fatalf("expected batch 1 to include middle topic message without skipping")
	}
	if strings.Contains(prompts[0], "最后一条消息") {
		t.Fatalf("expected batch 1 NOT to jump ahead to the last message")
	}

	// Batch 2: tick() resumes unfinished backlog immediately on next tick (2m later, < 30m cooldown).
	*now = now.Add(2 * time.Minute)
	mgr.tick(ctx)
	if len(prompts) != 2 {
		t.Fatalf("expected tick to continue backlog batch, got %d runner prompts", len(prompts))
	}
	if !strings.Contains(prompts[1], "最后一条消息") {
		t.Fatalf("expected batch 2 to consume remaining tail messages")
	}
	if mgr.hasPendingBacklog {
		t.Fatalf("expected hasPendingBacklog cleared after backlog drained")
	}
}

func TestOrganizerLongStreamingCompletionNotSkippedByTick(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "长耗时编码任务", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Agent starts streaming BEFORE first organize pass.
	agentStream, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex", SenderName: "砚砚",
		Content: "", Status: store.StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "用户",
		Content: "顺便问一下进度", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// First pass advances watermark past agentStream.CreatedAt.
	if _, err := mgr.OrganizeNow(ctx, false); err != nil {
		t.Fatalf("first organize: %v", err)
	}
	callsAfterFirst := sr.calls

	// Long streaming reply finishes AFTER watermark, with NO new user message!
	time.Sleep(2 * time.Millisecond)
	agentStream.Content = "所有单测跑绿，已合入 main 结案"
	agentStream.Status = store.StatusComplete
	if _, err := st.FinalizeMessage(ctx, agentStream); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}

	var seenPrompt string
	sr.fn = func(ctx context.Context, req runtime.RunRequest) {
		seenPrompt = req.Prompt
	}

	// Next interval arrives; tick() must NOT skip just because there is no new user message.
	*now = now.Add(4*time.Hour + time.Minute)
	mgr.tick(ctx)
	if sr.calls != callsAfterFirst+1 {
		t.Fatalf("expected tick to trigger on finalized agent reply, calls=%d want=%d", sr.calls, callsAfterFirst+1)
	}
	if !strings.Contains(seenPrompt, "所有单测跑绿，已合入 main 结案") {
		t.Fatalf("expected organizer prompt to include finalized agent reply, got:\n%s", seenPrompt)
	}
}

func TestOrganizerBacklogEarlyTrigger(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "高频并行话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "开场", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.OrganizeNow(ctx, false); err != nil {
		t.Fatal(err)
	}
	callsAfterSeed := sr.calls

	// Insert backlogTriggerMsgs (30) completed messages.
	for i := 0; i < backlogTriggerMsgs; i++ {
		time.Sleep(1 * time.Millisecond)
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, SenderType: store.SenderUser, Content: "高频讨论消息", Status: store.StatusComplete,
		}); err != nil {
			t.Fatal(err)
		}
	}

	// At +10m (< 30m cooldown): must NOT trigger yet.
	*now = now.Add(10 * time.Minute)
	mgr.tick(ctx)
	if sr.calls != callsAfterSeed {
		t.Fatalf("expected cooldown to hold early trigger at +10m, calls=%d", sr.calls)
	}

	// At +31m (>= 30m cooldown and >= 30 messages, still < 4h interval): MUST trigger early.
	*now = now.Add(21 * time.Minute)
	mgr.tick(ctx)
	if sr.calls != callsAfterSeed+1 {
		t.Fatalf("expected backlog early trigger at +31m, calls=%d want=%d", sr.calls, callsAfterSeed+1)
	}
}

func TestOpenLoopSourceTopicBindingTargetedPromptAndSummary(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	srcTopic, err := st.CreateTopic(ctx, store.Topic{Title: "PR #71 修复主猫挂念", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, txt := range []string{"第 1 条非常早的讨论", "第 2 条单测已通过", "第 3 条已合入 main 并推送"} {
		time.Sleep(1 * time.Millisecond)
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: srcTopic.ID, SenderType: store.SenderAgent, AgentID: "antigravity", SenderName: "斑斑",
			Content: txt, Status: store.StatusComplete,
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Advance watermark past srcTopic so srcTopic messages are NOT in deltaMsgs.
	if _, err := mgr.OrganizeNow(ctx, false); err != nil {
		t.Fatal(err)
	}

	// Bind two pending loops to srcTopic (SourceTopicTitle should auto-populate from store).
	lpClose, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title:         "确认 PR #71 是否合入",
		Desc:          "早期状态：待确认提 PR",
		DueAt:         "2h",
		SourceTopicID: srcTopic.ID,
	})
	if err != nil {
		t.Fatalf("CreateLoop: %v", err)
	}
	if lpClose.SourceTopicTitle != "PR #71 修复主猫挂念" {
		t.Fatalf("expected auto-populated sourceTopicTitle, got %q", lpClose.SourceTopicTitle)
	}
	lpUpdate, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title:         "跟进发版公告",
		Desc:          "待整理更新说明",
		DueAt:         "1d",
		SourceTopicID: srcTopic.ID,
	})
	if err != nil {
		t.Fatalf("CreateLoop 2: %v", err)
	}

	// Trigger organize via an unrelated topic delta message.
	otherTopic, err := st.CreateTopic(ctx, store.Topic{Title: "闲聊", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1 * time.Millisecond)
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: otherTopic.ID, SenderType: store.SenderUser, Content: "今天天气不错", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	var gotSys, gotUsr string
	sr.fn = func(ctx context.Context, req runtime.RunRequest) {
		gotSys = req.SystemPrompt
		gotUsr = req.Prompt
		done := "done"
		_, _ = mgr.UpdateLoop(ctx, lpClose.ID, UpdateLoopInput{Status: &done})
		newDesc := "PR 已合入，等下个正式版发版"
		_, _ = mgr.UpdateLoop(ctx, lpUpdate.ID, UpdateLoopInput{Desc: &newDesc})
		_, _ = mgr.CreateLoop(ctx, CreateLoopInput{Title: "新记挂念", DueAt: "2d"})
	}

	res, err := mgr.OrganizeNow(ctx, false)
	if err != nil {
		t.Fatalf("OrganizeNow: %v", err)
	}

	// Check system prompt rules & CLI commands.
	for _, want := range []string{"逐条核查并闭环待跟进挂念", "companion loop update", "--topic <话题ID>"} {
		if !strings.Contains(gotSys, want) {
			t.Fatalf("expected system prompt to contain %q, got:\n%s", want, gotSys)
		}
	}
	// Check targeted source-topic latest 2 messages (contains 2nd & 3rd, excludes 1st) + delta topic ID.
	for _, want := range []string{
		"PR #71 修复主猫挂念",
		"topic:" + srcTopic.ID,
		"第 2 条单测已通过",
		"第 3 条已合入 main 并推送",
		"(topic:" + otherTopic.ID + ")",
	} {
		if !strings.Contains(gotUsr, want) {
			t.Fatalf("expected user prompt to contain %q, got:\n%s", want, gotUsr)
		}
	}
	if strings.Contains(gotUsr, "第 1 条非常早的讨论") {
		t.Fatalf("expected only latest 2 source-topic messages attached, but found 1st message")
	}

	// Check summary counts loop close / update / add.
	if res.LoopsClosed != 1 || res.LoopsUpdated != 1 || res.LoopsAdded != 1 {
		t.Fatalf("unexpected loop stats: %+v", res)
	}
	for _, want := range []string{"闭环 1 条挂念", "更新 1 条挂念", "新增 1 条挂念"} {
		if !strings.Contains(res.Summary, want) {
			t.Fatalf("expected summary %q to contain %q", res.Summary, want)
		}
	}

	// Also verify English organizer prompts include matching rules & targeted messages.
	enSys, enUsr := buildOrganizerPromptsEn(*now, Config{}, nil, []OpenLoop{lpUpdate}, nil, []store.RecentCrossTopicMessage{
		{TopicID: otherTopic.ID, TopicTitle: otherTopic.Title, SenderType: store.SenderUser, Content: "hello", EffectiveAt: *now},
	}, map[string][]store.RecentCrossTopicMessage{
		srcTopic.ID: {{TopicID: srcTopic.ID, TopicTitle: srcTopic.Title, SenderType: store.SenderAgent, SenderName: "Banban", Content: "Merged to main", EffectiveAt: *now}},
	}, store.CommonsLessonsSnapshot{})
	for _, want := range []string{"Audit & close pending follow-ups", "companion loop update", "--topic <topicId>"} {
		if !strings.Contains(enSys, want) {
			t.Fatalf("expected EN system prompt to contain %q", want)
		}
	}
	for _, want := range []string{"Latest updates from source topic:", "Merged to main", "(topic:" + otherTopic.ID + ")"} {
		if !strings.Contains(enUsr, want) {
			t.Fatalf("expected EN user prompt to contain %q", want)
		}
	}
}

func TestOrganizerPromptEvidence(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 20, 14, 21, 0, 0, time.UTC)
	short := "重跑再次命中同一无关竞态"
	boundary := strings.Repeat("猫🐈", 210)
	long := "[PR #119]\r\n" + short + strings.Repeat("🐈", 500) + "主仓快进 75113d0"
	msg := store.RecentCrossTopicMessage{TopicID: "usage", Content: long}
	for _, loc := range []i18n.Locale{"zh", i18n.LocaleEn} {
		_, prompt := buildOrganizerPrompts(now, loc, Config{}, nil, []OpenLoop{{SourceTopicID: "usage", Status: "pending"}}, nil, []store.RecentCrossTopicMessage{msg, {Content: boundary}, {Content: "a\rb\nc"}}, map[string][]store.RecentCrossTopicMessage{"usage": {msg}}, store.CommonsLessonsSnapshot{})
		for _, part := range []string{"[PR #119] " + short, "主仓快进 75113d0"} {
			if strings.Count(prompt, part) != 2 {
				t.Fatalf("lost source or delta evidence: %s", part)
			}
		}
		if !strings.Contains(prompt, boundary) || !strings.Contains(prompt, "a b c") || strings.Contains(prompt, strings.Repeat("🐈", 300)) {
			t.Fatal("invalid snippet boundary")
		}
		loops := []OpenLoop{{ID: "invalid", Status: "done", UpdatedAt: "bad"}}
		for i := -1; i <= 20; i++ {
			loops = append(loops, OpenLoop{ID: fmt.Sprintf("closed_%02d", i), Status: "done", UpdatedAt: now.Add(time.Duration(i) * time.Second).Format(time.RFC3339)})
		}
		for _, last := range []string{"", now.Add(time.Second).Format(time.RFC3339)} {
			contextText := organizerContext(loc, "v2", now, last, loops)
			if strings.Count(contextText, "closed_") != 20 || !strings.Contains(contextText, "closed_01") || strings.Contains(contextText, "invalid") || strings.Index(contextText, "closed_20") > strings.Index(contextText, "closed_01") {
				t.Fatal(contextText)
			}
		}
		if got := organizerContext(loc, "", time.Time{}, now.Format(time.RFC3339), loops[:3]); strings.Contains(got, "closed_-1") || !strings.Contains(got, "closed_00") {
			t.Fatal(got)
		}
	}
}

func TestOrganizerDeadlineWithOrWithoutACPError(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithDeadline(context.Background(), time.Unix(1, 0))
	defer cancel()
	for _, reason := range []string{"", "已取消执行"} {
		events := make(chan runtime.Event, 1)
		if reason != "" {
			events <- runtime.Event{Kind: runtime.EventError, Err: reason}
		}
		close(events)
		if err := organizerResult(ctx, events); !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), reason) {
			t.Fatal(err)
		}
	}
}

func TestOrganizerRetryAndInterruption(t *testing.T) {
	t.Parallel()
	m, st, lib, r, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := m.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "用量趋势", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	add := func(content string) {
		if _, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: content, Status: store.StatusComplete}); err != nil {
			t.Fatal(err)
		}
	}
	add("PR #119")
	if _, err = m.OrganizeNow(ctx, true); err != nil {
		t.Fatal(err)
	}
	before := m.cfg
	lp, err := m.CreateLoop(ctx, CreateLoopInput{Title: "用量趋势", SourceTopicID: tp.ID})
	if err != nil {
		t.Fatal(err)
	}
	m.SetRuntimeInfo("v2.0.33", now.Add(time.Minute+time.Millisecond))
	*now = now.Add(time.Hour)
	m.tick(ctx)
	if m.cfg.LastOrganizedAt != before.LastOrganizedAt {
		t.Fatal("ran without delta")
	}
	add("合入 75113d0")
	r.failure = "runner failed"
	r.fn = func(ctx context.Context, req runtime.RunRequest) {
		if !strings.Contains(req.Prompt, "v2.0.33") || !strings.Contains(req.Prompt, now.Add(-59*time.Minute).UTC().Format(time.RFC3339)) {
			t.Fatal("missing runtime context")
		}
		done := "done"
		if _, err := m.UpdateLoop(ctx, lp.ID, UpdateLoopInput{Status: &done}); err != nil {
			t.Fatal(err)
		}
		if res, err := m.OrganizeNow(ctx, true); err != nil || !res.Skipped {
			t.Fatal("parallel retry")
		}
	}
	m.tick(ctx)
	if m.cfg.LastOrganizeError == "" || m.cfg.LastOrganizeErrorDetail != r.failure {
		t.Fatalf("restart did not trigger low delta: err=%q detail=%q", m.cfg.LastOrganizeError, m.cfg.LastOrganizeErrorDetail)
	}
	expectedErr := m.cfg.LastOrganizeError
	m.hasPendingBacklog = true
	if _, err = m.CreateLoop(ctx, CreateLoopInput{Title: "实测", DueAt: now.Add(-time.Hour).Format(time.RFC3339)}); err != nil {
		t.Fatal(err)
	}
	r.failure = ""
	r.fn = func(context.Context, runtime.RunRequest) { t.Fatal("automatic retry during cooldown") }
	m.tick(ctx)
	parent, stop := context.WithCancel(ctx)
	defer stop()
	r.fn = func(context.Context, runtime.RunRequest) { stop() }
	if _, err = m.OrganizeNow(parent, true); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	reloaded := NewManager(m.dir, st, m.engine, m.runners)
	reloaded.SetLibrarySyncer(lib.syncer())
	snap, err := reloaded.Snapshot(ctx)
	if err != nil || snap.Config.LastOrganizeError != expectedErr || snap.Config.LastOrganizeErrorDetail != "runner failed" || snap.Config.LastOrganizedAt != before.LastOrganizedAt || snap.Config.LastScannedCreatedAt != before.LastScannedCreatedAt || !m.hasPendingBacklog || m.organizing {
		t.Fatalf("interruption changed state: %+v %v", snap.Config, err)
	}
	r.fn = func(context.Context, runtime.RunRequest) { t.Fatal("cancel lost cooldown") }
	m.tick(ctx)
	*now = now.Add(time.Hour)
	r.fn = func(_ context.Context, req runtime.RunRequest) {
		if !strings.Contains(req.Prompt, lp.ID) || !strings.Contains(req.Prompt, "75113d0") {
			t.Fatal("missing partial writes or delta")
		}
	}
	m.tick(ctx)
	if m.cfg.LastOrganizeError != "" || m.cfg.LastScannedCreatedAt == before.LastScannedCreatedAt || m.cfg.LastOrganizedAt == before.LastOrganizedAt {
		t.Fatal("retry failed")
	}
	add("新进展")
	*now = now.Add(time.Hour)
	r.fn = func(context.Context, runtime.RunRequest) { t.Fatal("restart trigger repeated") }
	for _, loop := range m.loops {
		if loop.Status != "done" {
			future := now.Add(24 * time.Hour).Format(time.RFC3339)
			if _, err := m.UpdateLoop(ctx, loop.ID, UpdateLoopInput{DueAt: &future}); err != nil {
				t.Fatal(err)
			}
		}
	}
	m.tick(ctx)
}

func TestOrganizerEarlyErrorPublishesIdleSnapshot(t *testing.T) {
	t.Parallel()
	m, _, _, _, _ := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := m.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	ch, unsubscribe := m.engine.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsubscribe()
	m.runners = nil
	if _, err := m.OrganizeNow(ctx, true); err == nil {
		t.Fatal("missing dependency")
	}
	select {
	case ev := <-ch:
		if ev.Type != "companion_updated" || ev.Data.(Snapshot).Organizing {
			t.Fatal("busy snapshot")
		}
	default:
		t.Fatal("missing update")
	}
}

func TestOrganizeNowInjectsCommonsLessonsSnapshot(t *testing.T) {
	t.Parallel()
	m, st, _, r, _ := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := m.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := store.RunCommons(ctx, st.Path(), `
		CREATE TABLE lessons (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			day TEXT NOT NULL DEFAULT '2026-12-21',
			agent_name TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			situation TEXT NOT NULL,
			did TEXT NOT NULL,
			should TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
			occurrence_count INTEGER NOT NULL DEFAULT 1,
			last_occurred_at TEXT NOT NULL DEFAULT '2026-12-21 10:00:00'
		);
		INSERT INTO lessons (agent_name, agent_id, situation, did, should, occurrence_count)
		VALUES ('斑斑·丰', 'fb14f044', '修改公共查询时', '直接套 rtrim 打补丁', '先排查上游脏数据根因', 2);
	`, false, &out); err != nil {
		t.Fatalf("seed commons lessons: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "架构复盘", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderUser,
		Content:    "别又在查询层打补丁，先找上游原因",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	var gotSys, gotUsr string
	r.fn = func(_ context.Context, req runtime.RunRequest) {
		gotSys = req.SystemPrompt
		gotUsr = req.Prompt
	}
	res, err := m.OrganizeNow(ctx, true)
	if err != nil || !res.Ran {
		t.Fatalf("OrganizeNow: res=%+v err=%v", res, err)
	}
	if !strings.Contains(gotSys, "教训沉淀与复发升级") {
		t.Fatalf("expected lessons rules in organizer system prompt:\n%s", gotSys)
	}
	if !strings.Contains(gotUsr, "当前累计教训：1 条") || !strings.Contains(gotUsr, "修改公共查询时 → 先排查上游脏数据根因") {
		t.Fatalf("expected seeded commons lessons in organizer user prompt:\n%s", gotUsr)
	}
}

func TestOrganizerLoopSourceTopicSettledEarlyTrigger(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	tpA, err := st.CreateTopic(ctx, store.Topic{Title: "来源话题 A", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpB, err := st.CreateTopic(ctx, store.Topic{Title: "来源话题 B", Status: store.TopicWorking}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpOther, err := st.CreateTopic(ctx, store.Topic{Title: "无关话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Seed initial message & watermark aligned with real store timestamps.
	seedMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpA.ID, SenderType: store.SenderUser, Content: "开始处理 PR #145", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	*now = seedMsg.CreatedAt
	mgr.SetRuntimeInfo("v2.0.46", seedMsg.CreatedAt.Add(-time.Hour))
	if _, err := mgr.OrganizeNow(ctx, false); err != nil {
		t.Fatalf("seed organize: %v", err)
	}
	calls := sr.calls

	// Bind pending loop to tpA with far-future dueAt so dueLoop is false.
	lpA, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title:         "跟进 PR #145 合入",
		DueAt:         now.Add(24 * time.Hour).Format(time.RFC3339),
		SourceTopicID: tpA.ID,
	})
	if err != nil {
		t.Fatalf("CreateLoop A: %v", err)
	}

	// 1. Unrelated topic gets a new completed message (< 30 delta) -> must NOT trigger.
	time.Sleep(2 * time.Millisecond)
	otherMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpOther.ID, SenderType: store.SenderUser, Content: "无关闲聊", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	*now = otherMsg.CreatedAt.Add(35 * time.Minute)
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("unrelated topic message must not trigger settled-source wake, calls=%d want=%d", sr.calls, calls)
	}

	// 2. Source topic A has a new completed message, but ALSO has an active streaming reply -> must NOT trigger.
	time.Sleep(2 * time.Millisecond)
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpA.ID, SenderType: store.SenderUser, Content: "请收尾", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	streamMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpA.ID, SenderType: store.SenderAgent, AgentID: "codex", SenderName: "砚砚",
		Content: "", Status: store.StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}
	*now = streamMsg.CreatedAt.Add(35 * time.Minute)
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("source topic with streaming message must not trigger, calls=%d want=%d", sr.calls, calls)
	}

	// 3. Finalize streaming reply in tpA; at +7m59s (< 8m settle window, past 30m cooldown) -> must NOT trigger.
	time.Sleep(2 * time.Millisecond)
	streamMsg.Content = "PR #145 已合入 main"
	streamMsg.Status = store.StatusComplete
	if _, err := st.FinalizeMessage(ctx, streamMsg); err != nil {
		t.Fatal(err)
	}
	finalized, err := st.GetMessage(ctx, streamMsg.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Ensure LastOrganizedAt is >30m before finalized.UpdatedAt so cooldown is satisfied.
	mgr.mu.Lock()
	mgr.cfg.LastOrganizedAt = finalized.UpdatedAt.Add(-35 * time.Minute).UTC().Format(time.RFC3339)
	mgr.mu.Unlock()

	*now = finalized.UpdatedAt.Add(loopSourceSettleWindow - time.Second)
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("settled window < 8m must not trigger, calls=%d want=%d", sr.calls, calls)
	}

	// 4. At exact +8m settle window + past 30m cooldown + low delta (<30) -> MUST trigger once!
	*now = finalized.UpdatedAt.Add(loopSourceSettleWindow)
	mgr.tick(ctx)
	if sr.calls != calls+1 {
		t.Fatalf("settled source topic at +8m must trigger early organize, calls=%d want=%d", sr.calls, calls+1)
	}
	calls = sr.calls

	// 5. Repeated watermark: advance +40m and add unrelated message so pendingCount>0, but tpA has no message after watermark -> must NOT trigger.
	time.Sleep(2 * time.Millisecond)
	otherMsg2, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpOther.ID, SenderType: store.SenderUser, Content: "又一条无关消息", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	*now = maxTime(now.Add(40*time.Minute), otherMsg2.CreatedAt.Add(40*time.Minute))
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("duplicate watermark on source topic must not re-trigger, calls=%d want=%d", sr.calls, calls)
	}

	// 6. New completed message in tpA, settled >= 8m, but still within 30m cooldown -> must NOT trigger.
	time.Sleep(2 * time.Millisecond)
	msgA2, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpA.ID, SenderType: store.SenderAgent, AgentID: "antigravity", Content: "补充验证完成", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	mgr.mu.Lock()
	mgr.cfg.LastOrganizedAt = msgA2.CreatedAt.Add(-10 * time.Minute).UTC().Format(time.RFC3339)
	mgr.mu.Unlock()
	*now = msgA2.CreatedAt.Add(10 * time.Minute) // 20m since LastOrganizedAt (< 30m), 10m since msgA2 (>= 8m)
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("within 30m cooldown must not trigger, calls=%d want=%d", sr.calls, calls)
	}

	// 7. AutoOrganize disabled -> must NOT trigger even after 30m cooldown & 8m settle.
	*now = msgA2.CreatedAt.Add(35 * time.Minute)
	autoOff := false
	if _, err := mgr.UpdateConfig(ctx, UpdateConfigInput{AutoOrganize: &autoOff}); err != nil {
		t.Fatal(err)
	}
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("autoOrganize=false must not trigger, calls=%d want=%d", sr.calls, calls)
	}
	autoOn := true
	if _, err := mgr.UpdateConfig(ctx, UpdateConfigInput{AutoOrganize: &autoOn}); err != nil {
		t.Fatal(err)
	}

	// 8. In 30m failure backoff (retryAfter > now) -> must NOT trigger.
	mgr.mu.Lock()
	mgr.retryAfter = now.Add(15 * time.Minute)
	mgr.mu.Unlock()
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("during 30m failure backoff must not trigger, calls=%d want=%d", sr.calls, calls)
	}

	// 9. Another bound source topic B is streaming while A is settled; once retryAfter expires -> MUST trigger.
	if _, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title:         "另一个进行中来源话题",
		DueAt:         now.Add(24 * time.Hour).Format(time.RFC3339),
		SourceTopicID: tpB.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpB.ID, SenderType: store.SenderAgent, AgentID: "codex", Content: "", Status: store.StatusStreaming,
	}); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(16 * time.Minute)
	mgr.tick(ctx)
	if sr.calls != calls+1 {
		t.Fatalf("at least one settled bound source topic after backoff should trigger, calls=%d want=%d", sr.calls, calls+1)
	}
	calls = sr.calls

	// 10. Closing loop A leaves only streaming topic B; new settled message in tpA must NOT trigger.
	done := "done"
	if _, err := mgr.UpdateLoop(ctx, lpA.ID, UpdateLoopInput{Status: &done}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	msgA3, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpA.ID, SenderType: store.SenderUser, Content: "结案后闲聊", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	mgr.mu.Lock()
	mgr.cfg.LastOrganizedAt = msgA3.CreatedAt.Add(-35 * time.Minute).UTC().Format(time.RFC3339)
	mgr.mu.Unlock()
	*now = msgA3.CreatedAt.Add(10 * time.Minute)
	mgr.tick(ctx)
	if sr.calls != calls {
		t.Fatalf("done loop source topic must not trigger early organize, calls=%d want=%d", sr.calls, calls)
	}
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

func TestOrganizerSkipsWhenMainAgentUnavailableAndResumesWhenReady(t *testing.T) {
	t.Parallel()
	m, st, _, r, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := m.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "日常工作", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "今天讨论了部署方案", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	unready := true
	m.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		out := make([]store.Agent, len(agents))
		for i, a := range agents {
			if unready {
				a.RuntimeUnavailable = true
				a.RuntimeUnavailableReason = "未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY"
			}
			out[i] = a
		}
		return out
	})

	calls := 0
	r.fn = func(context.Context, runtime.RunRequest) { calls++ }

	// 1. Background tick must skip silently without calling runner or writing LastOrganizeError.
	m.tick(ctx)
	*now = now.Add(5 * time.Hour)
	m.tick(ctx)
	if calls != 0 {
		t.Fatalf("expected 0 runner calls while main agent is runtimeUnavailable, got %d", calls)
	}
	snap, err := m.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if snap.Config.LastOrganizeError != "" {
		t.Fatalf("background skip must not persist LastOrganizeError, got %q", snap.Config.LastOrganizeError)
	}

	// 2. Auto OrganizeNow skips cleanly with 0 runner calls.
	autoRes, err := m.OrganizeNow(ctx, false)
	if err != nil || !autoRes.Skipped || calls != 0 {
		t.Fatalf("expected auto OrganizeNow to skip cleanly, res=%+v err=%v calls=%d", autoRes, err, calls)
	}

	// 3. Manual OrganizeNow fails fast with ErrMainAgentNotReady and sanitized friendly message.
	_, manualErr := m.OrganizeNow(ctx, true)
	if !errors.Is(manualErr, ErrMainAgentNotReady) {
		t.Fatalf("expected ErrMainAgentNotReady on manual organize, got %v", manualErr)
	}
	if strings.Contains(manualErr.Error(), "DEEPSEEK_API_KEY") {
		t.Fatalf("manual error must not expose env var names: %q", manualErr.Error())
	}
	if calls != 0 {
		t.Fatalf("manual organize on unready agent must not invoke runner, calls=%d", calls)
	}

	// 4. Disabled agent (Available=false) also skips background tick and fails fast on manual organize.
	unready = false
	ag, err := st.GetAgent(ctx, snap.Config.MainAgentID)
	if err != nil {
		t.Fatal(err)
	}
	ag.Available = false
	if _, err := st.UpdateAgent(ctx, ag); err != nil {
		t.Fatal(err)
	}
	m.tick(ctx)
	if calls != 0 {
		t.Fatalf("expected 0 runner calls when main agent Available=false, got %d", calls)
	}
	if _, err := m.OrganizeNow(ctx, true); !errors.Is(err, ErrMainAgentNotReady) {
		t.Fatalf("expected ErrMainAgentNotReady when Available=false, got %v", err)
	}

	// 5. Re-enabling main agent allows next background tick to resume automatically.
	ag.Available = true
	if _, err := st.UpdateAgent(ctx, ag); err != nil {
		t.Fatal(err)
	}
	m.tick(ctx)
	if calls != 1 {
		t.Fatalf("expected tick to resume once main agent is ready, calls=%d", calls)
	}
}

func TestOrganizerErrorSanitizationLegacyConfigAndAuthFeedback(t *testing.T) {
	t.Parallel()
	m, st, _, r, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := m.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "技术方案", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "记录架构约束", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	authFailed := map[string]string{}
	m.engine.SetAuthFailureObserver(func(agent store.Agent, reason string) {
		authFailed[agent.ID] = reason
	})
	m.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		out := make([]store.Agent, len(agents))
		for i, a := range agents {
			if reason, ok := authFailed[a.ID]; ok {
				a.RuntimeUnavailable = true
				a.RuntimeUnavailableReason = reason
			}
			out[i] = a
		}
		return out
	})

	calls := 0
	r.failure = `Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment (token=sk-live1234567890abcd)`
	r.fn = func(context.Context, runtime.RunRequest) { calls++ }

	// First run hits missing-key auth failure -> friendly user message, redacted diagnostic detail, and auth observer notified.
	m.tick(ctx)
	if calls != 1 {
		t.Fatalf("expected 1 initial call, got %d", calls)
	}
	snap, err := m.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if snap.Config.LastOrganizeError == "" {
		t.Fatal("expected friendly LastOrganizeError")
	}
	for _, forbidden := range []string{"Internal error", "turn failed", "DEEPSEEK_API_KEY", "llm-deepseek", "sk-live1234567890abcd"} {
		if strings.Contains(snap.Config.LastOrganizeError, forbidden) {
			t.Fatalf("LastOrganizeError must not leak %q: %q", forbidden, snap.Config.LastOrganizeError)
		}
	}
	if strings.Contains(snap.Config.LastOrganizeErrorDetail, "sk-live1234567890abcd") {
		t.Fatalf("LastOrganizeErrorDetail must redact secret values: %q", snap.Config.LastOrganizeErrorDetail)
	}
	if !strings.Contains(snap.Config.LastOrganizeErrorDetail, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] in diagnostic detail: %q", snap.Config.LastOrganizeErrorDetail)
	}
	if authFailed[snap.Config.MainAgentID] == "" {
		t.Fatalf("expected auth failure observer to record main agent %q", snap.Config.MainAgentID)
	}

	// Subsequent ticks after cooldown must NOT retry because the main agent is now marked unavailable.
	*now = now.Add(5 * time.Hour)
	m.tick(ctx)
	if calls != 1 {
		t.Fatalf("expected no retries after auth failure marked agent unavailable, calls=%d", calls)
	}

	// Switching main cat clears stale organize errors.
	newMain := "codex"
	if snap.Config.MainAgentID == newMain {
		newMain = "antigravity"
	}
	switched, err := m.UpdateConfig(ctx, UpdateConfigInput{MainAgentID: &newMain})
	if err != nil {
		t.Fatal(err)
	}
	if switched.Config.LastOrganizeError != "" || switched.Config.LastOrganizeErrorDetail != "" {
		t.Fatalf("switching main cat should clear previous error, got err=%q detail=%q", switched.Config.LastOrganizeError, switched.Config.LastOrganizeErrorDetail)
	}

	// Legacy persisted config.json with raw Go/env error in LastOrganizeError (without Detail) is sanitized on Snapshot.
	m.mu.Lock()
	m.cfg.LastOrganizeError = `Internal error: turn failed: llm-deepseek: no API key; export DEEPSEEK_API_KEY`
	m.cfg.LastOrganizeErrorDetail = ""
	_ = m.saveConfigLocked()
	m.mu.Unlock()

	reloaded := NewManager(m.dir, st, m.engine, m.runners)
	legacySnap, err := reloaded.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(legacySnap.Config.LastOrganizeError, "DEEPSEEK_API_KEY") || strings.Contains(legacySnap.Config.LastOrganizeError, "Internal error") {
		t.Fatalf("legacy LastOrganizeError must be sanitized on Snapshot: %q", legacySnap.Config.LastOrganizeError)
	}
	if !strings.Contains(legacySnap.Config.LastOrganizeErrorDetail, "llm-deepseek") {
		t.Fatalf("expected legacy raw error preserved in LastOrganizeErrorDetail, got %q", legacySnap.Config.LastOrganizeErrorDetail)
	}
}

func TestPostProactiveMessageConcurrentDailyCap(t *testing.T) {
	t.Parallel()
	mgr, st, _, _, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	maxPerDay := 2
	cooldown := 0
	if _, err := mgr.UpdateConfig(ctx, UpdateConfigInput{
		MaxProactivePerDay:     &maxPerDay,
		ProactiveCooldownHours: &cooldown,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}

	const workers = 8
	start := make(chan struct{})
	type outcome struct {
		res SayResult
		err error
	}
	outcomes := make([]outcome, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			res, err := mgr.PostProactiveMessage(ctx, fmt.Sprintf("probe-%d", idx), "concurrent-cap")
			outcomes[idx] = outcome{res: res, err: err}
		}(i)
	}
	close(start)
	wg.Wait()

	var sent, gated int
	for i, o := range outcomes {
		if o.err != nil {
			t.Fatalf("worker %d unexpected error: %v", i, o.err)
		}
		if o.res.Sent {
			sent++
		} else if o.res.Gated {
			gated++
		} else {
			t.Fatalf("worker %d returned neither sent nor gated: %+v", i, o.res)
		}
	}
	if sent != maxPerDay || gated != workers-maxPerDay {
		t.Fatalf("expected sent=%d gated=%d, got sent=%d gated=%d", maxPerDay, workers-maxPerDay, sent, gated)
	}

	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if snap.Config.ProactiveSentToday != maxPerDay {
		t.Fatalf("expected ProactiveSentToday=%d, got %d", maxPerDay, snap.Config.ProactiveSentToday)
	}
	wantLastAt := now.UTC().Truncate(time.Second).Format(time.RFC3339)
	if snap.Config.LastProactiveAt != wantLastAt {
		t.Fatalf("expected LastProactiveAt=%q, got %q", wantLastAt, snap.Config.LastProactiveAt)
	}

	msgs, err := st.ListMessages(ctx, snap.Config.TopicID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != maxPerDay {
		t.Fatalf("expected %d persisted messages, got %d", maxPerDay, len(msgs))
	}

	// Verify persisted config on disk matches in-memory state after restart.
	reloaded := NewManager(mgr.dir, st, mgr.engine, mgr.runners)
	reloadedSnap, err := reloaded.Snapshot(ctx)
	if err != nil {
		t.Fatalf("reloaded Snapshot: %v", err)
	}
	if reloadedSnap.Config.ProactiveSentToday != maxPerDay || reloadedSnap.Config.LastProactiveAt != wantLastAt {
		t.Fatalf("reloaded config mismatch: sent=%d lastAt=%q", reloadedSnap.Config.ProactiveSentToday, reloadedSnap.Config.LastProactiveAt)
	}
}

func TestPostProactiveMessageConcurrentCooldown(t *testing.T) {
	t.Parallel()
	mgr, st, _, _, now := setupCompanionTest(t)
	ctx := context.Background()
	// Intentionally skip pre-calling EnsureReady to also exercise concurrent cold-start topic init.
	const workers = 8
	start := make(chan struct{})
	type outcome struct {
		res SayResult
		err error
	}
	outcomes := make([]outcome, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			res, err := mgr.PostProactiveMessage(ctx, fmt.Sprintf("cooldown-probe-%d", idx), "concurrent-cooldown")
			outcomes[idx] = outcome{res: res, err: err}
		}(i)
	}
	close(start)
	wg.Wait()

	var sent, gated int
	for i, o := range outcomes {
		if o.err != nil {
			t.Fatalf("worker %d unexpected error: %v", i, o.err)
		}
		if o.res.Sent {
			sent++
		} else if o.res.Gated {
			gated++
		} else {
			t.Fatalf("worker %d returned neither sent nor gated: %+v", i, o.res)
		}
	}
	if sent != 1 || gated != workers-1 {
		t.Fatalf("expected sent=1 gated=%d under 4h cooldown, got sent=%d gated=%d", workers-1, sent, gated)
	}

	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	wantLastAt := now.UTC().Truncate(time.Second).Format(time.RFC3339)
	if snap.Config.ProactiveSentToday != 1 || snap.Config.LastProactiveAt != wantLastAt {
		t.Fatalf("expected sent=1 lastAt=%q, got sent=%d lastAt=%q", wantLastAt, snap.Config.ProactiveSentToday, snap.Config.LastProactiveAt)
	}
	msgs, err := st.ListMessages(ctx, snap.Config.TopicID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != 1 {
		t.Fatalf("expected 1 persisted message under cooldown, got %d", len(msgs))
	}

	reloaded := NewManager(mgr.dir, st, mgr.engine, mgr.runners)
	reloadedSnap, err := reloaded.Snapshot(ctx)
	if err != nil {
		t.Fatalf("reloaded Snapshot: %v", err)
	}
	if reloadedSnap.Config.ProactiveSentToday != 1 || reloadedSnap.Config.LastProactiveAt != wantLastAt {
		t.Fatalf("reloaded config mismatch: sent=%d lastAt=%q", reloadedSnap.Config.ProactiveSentToday, reloadedSnap.Config.LastProactiveAt)
	}
}

func TestPostProactiveMessageFailureRollback(t *testing.T) {
	t.Parallel()
	mgr, st, _, _, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// Inject a deterministic failure on CreateMessage when content contains "FAIL_ME".
	rawDB, err := sql.Open("sqlite", fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)", st.Path()))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer func() { _ = rawDB.Close() }()
	if _, err := rawDB.ExecContext(ctx, `
		CREATE TRIGGER fail_proactive_insert
		BEFORE INSERT ON messages
		WHEN NEW.content LIKE '%FAIL_ME%'
		BEGIN
			SELECT RAISE(ABORT, 'injected create message failure');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	// 1. Cross-day single failure rolls back day, count, and LastProactiveAt both in memory and on disk.
	yesterday := now.Add(-24 * time.Hour)
	yesterdayDay := yesterday.In(time.Local).Format("2006-01-02")
	yesterdayAt := yesterday.UTC().Truncate(time.Second).Format(time.RFC3339)
	mgr.mu.Lock()
	mgr.cfg.ProactiveDay = yesterdayDay
	mgr.cfg.ProactiveSentToday = 2
	mgr.cfg.LastProactiveAt = yesterdayAt
	if err := mgr.saveConfigLocked(); err != nil {
		mgr.mu.Unlock()
		t.Fatalf("saveConfigLocked: %v", err)
	}
	mgr.mu.Unlock()

	if _, err := mgr.PostProactiveMessage(ctx, "FAIL_ME first", "rollback-single"); err == nil {
		t.Fatalf("expected injected CreateMessage failure")
	}
	reloaded := NewManager(mgr.dir, st, mgr.engine, mgr.runners)
	snap, err := reloaded.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after rollback: %v", err)
	}
	if snap.Config.ProactiveDay != yesterdayDay || snap.Config.ProactiveSentToday != 2 || snap.Config.LastProactiveAt != yesterdayAt {
		t.Fatalf("expected full cross-day rollback to (%s, 2, %s), got (%s, %d, %s)",
			yesterdayDay, yesterdayAt, snap.Config.ProactiveDay, snap.Config.ProactiveSentToday, snap.Config.LastProactiveAt)
	}

	// 2. Cooldown is NOT tripped by the rolled-back failure: immediate valid send succeeds.
	resOK, err := mgr.PostProactiveMessage(ctx, "正常问候", "after-rollback")
	if err != nil || !resOK.Sent {
		t.Fatalf("expected send after rollback to succeed without false cooldown, res=%+v err=%v", resOK, err)
	}
	firstSentAt := now.UTC().Truncate(time.Second).Format(time.RFC3339)

	// 3. Concurrent mixed success + failure under cooldown=0: failing call decrements its quota
	//    without erasing the sibling successful call's LastProactiveAt.
	*now = now.Add(24 * time.Hour) // Move to next day for clean quota=0/2.
	maxPerDay := 2
	cooldown := 0
	if _, err := mgr.UpdateConfig(ctx, UpdateConfigInput{
		MaxProactivePerDay:     &maxPerDay,
		ProactiveCooldownHours: &cooldown,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	secondDayAt := now.UTC().Truncate(time.Second).Format(time.RFC3339)

	start := make(chan struct{})
	var wg sync.WaitGroup
	var okRes SayResult
	var okErr, failErr error
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		_, failErr = mgr.PostProactiveMessage(ctx, "FAIL_ME concurrent", "")
	}()
	go func() {
		defer wg.Done()
		<-start
		okRes, okErr = mgr.PostProactiveMessage(ctx, "并发成功消息", "")
	}()
	close(start)
	wg.Wait()

	if failErr == nil {
		t.Fatalf("expected FAIL_ME concurrent call to fail")
	}
	if okErr != nil || !okRes.Sent {
		t.Fatalf("expected sibling concurrent call to succeed, res=%+v err=%v", okRes, okErr)
	}
	snap2, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after mixed concurrent: %v", err)
	}
	if snap2.Config.ProactiveSentToday != 1 {
		t.Fatalf("expected ProactiveSentToday=1 after 1 success + 1 rollback, got %d", snap2.Config.ProactiveSentToday)
	}
	if snap2.Config.LastProactiveAt != secondDayAt {
		t.Fatalf("expected LastProactiveAt=%q preserved from successful sibling, got %q (firstSentAt=%q)",
			secondDayAt, snap2.Config.LastProactiveAt, firstSentAt)
	}

	// Remaining 1 quota slot should still be usable, then 3rd call hits daily cap.
	resSlot2, err := mgr.PostProactiveMessage(ctx, "补齐第二条", "")
	if err != nil || !resSlot2.Sent {
		t.Fatalf("expected 2nd quota slot to succeed, res=%+v err=%v", resSlot2, err)
	}
	resGated, err := mgr.PostProactiveMessage(ctx, "超出上限第三条", "")
	if err != nil || resGated.Sent || !resGated.Gated {
		t.Fatalf("expected 3rd message to be gated, res=%+v err=%v", resGated, err)
	}

	// 4. Two concurrent failures on a fresh day restore LastProactiveAt back to previous committed timestamp.
	*now = now.Add(24 * time.Hour)
	start2 := make(chan struct{})
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start2
			_, errs[idx] = mgr.PostProactiveMessage(ctx, fmt.Sprintf("FAIL_ME pair-%d", idx), "")
		}(i)
	}
	close(start2)
	wg.Wait()
	for i, e := range errs {
		if e == nil {
			t.Fatalf("pair failure %d expected error", i)
		}
	}
	reloaded3 := NewManager(mgr.dir, st, mgr.engine, mgr.runners)
	snap3, err := reloaded3.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after pair failures: %v", err)
	}
	if snap3.Config.LastProactiveAt != secondDayAt {
		t.Fatalf("expected LastProactiveAt restored to %q after both concurrent calls failed, got %q",
			secondDayAt, snap3.Config.LastProactiveAt)
	}
	// Verify quota on the new day is still 0 (so 2 sends can succeed).
	for i := 0; i < 2; i++ {
		r, err := mgr.PostProactiveMessage(ctx, fmt.Sprintf("恢复后正常消息-%d", i), "")
		if err != nil || !r.Sent {
			t.Fatalf("expected send %d after double rollback to succeed, res=%+v err=%v", i, r, err)
		}
	}
}

func TestHandleAgentDeletedReassignsMainAndCleansVisibility(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	mgr, st, _, _, _ := setupCompanionTest(t)
	eng := mgr.engine

	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	if snap.Config.MainAgentID != "antigravity" {
		t.Fatalf("expected initial mainAgentId antigravity, got %q", snap.Config.MainAgentID)
	}

	// Add a memory visible only to main cat, a multi-agent memory, and an all-agents memory.
	mainOnly, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "主猫私密",
		Prompt:        "p",
		VisibleAgents: []string{"antigravity"},
		Content:       "only main",
	})
	if err != nil {
		t.Fatalf("CreateMemory mainOnly: %v", err)
	}
	sharedMem, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "双猫共享",
		Prompt:        "p",
		VisibleAgents: []string{"antigravity", "codex"},
		Content:       "shared",
	})
	if err != nil {
		t.Fatalf("CreateMemory shared: %v", err)
	}
	allMem, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:         "全员可见",
		Prompt:        "p",
		VisibleAgents: []string{AllAgentsToken},
		Content:       "all",
	})
	if err != nil {
		t.Fatalf("CreateMemory all: %v", err)
	}

	sub, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// Delete antigravity from store and notify companion.
	if err := st.DeleteAgent(ctx, "antigravity"); err != nil {
		t.Fatalf("DeleteAgent antigravity: %v", err)
	}
	if err := mgr.HandleAgentDeleted(ctx, "antigravity"); err != nil {
		t.Fatalf("HandleAgentDeleted antigravity: %v", err)
	}

	after, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after main delete: %v", err)
	}
	if after.Config.MainAgentID != "codex" {
		t.Fatalf("expected mainAgentId reassigned to codex, got %q", after.Config.MainAgentID)
	}
	// Daily topic should follow new main cat.
	tp, err := st.GetTopic(ctx, after.Config.TopicID)
	if err != nil {
		t.Fatalf("GetTopic daily: %v", err)
	}
	if tp.LeadAgentID != "codex" || len(tp.PreferredAgentIDs) != 1 || tp.PreferredAgentIDs[0] != "codex" {
		t.Fatalf("expected daily topic reassigned to codex, got lead=%q pref=%v", tp.LeadAgentID, tp.PreferredAgentIDs)
	}
	// Verify memory visibility updates.
	byID := map[string]Memory{}
	for _, m := range after.Memories {
		byID[m.ID] = m
	}
	if got := byID[mainOnly.ID].VisibleAgents; len(got) != 1 || got[0] != "codex" {
		t.Fatalf("expected main-only memory migrated to [codex], got %v", got)
	}
	if got := byID[sharedMem.ID].VisibleAgents; len(got) != 1 || got[0] != "codex" {
		t.Fatalf("expected shared memory cleaned to [codex], got %v", got)
	}
	if got := byID[allMem.ID].VisibleAgents; len(got) != 1 || got[0] != AllAgentsToken {
		t.Fatalf("expected all-agents memory unchanged, got %v", got)
	}

	// Verify companion_updated SSE was published.
	gotCompanionSSE := false
	deadline := time.After(2 * time.Second)
	for !gotCompanionSSE {
		select {
		case ev := <-sub:
			if ev.Type == "companion_updated" {
				gotCompanionSSE = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for companion_updated SSE event")
		}
	}

	// Delete last remaining agent (codex) -> MainAgentID must clear to "" cleanly (both on HandleAgentDeleted and EnsureReady).
	if err := st.DeleteAgent(ctx, "codex"); err != nil {
		t.Fatalf("DeleteAgent codex: %v", err)
	}
	if err := mgr.HandleAgentDeleted(ctx, "codex"); err != nil {
		t.Fatalf("HandleAgentDeleted codex: %v", err)
	}
	emptySnap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady when no agents remain: %v", err)
	}
	if emptySnap.Config.MainAgentID != "" {
		t.Fatalf("expected empty mainAgentId when all agents deleted, got %q", emptySnap.Config.MainAgentID)
	}
	for _, m := range emptySnap.Memories {
		for _, vid := range m.VisibleAgents {
			if vid == "antigravity" || vid == "codex" {
				t.Fatalf("expected deleted agent IDs purged from memory %s visibility, got %v", m.ID, m.VisibleAgents)
			}
		}
	}
}

func TestMemoryContentRejectsOverLimitNoSilentTruncation(t *testing.T) {
	t.Parallel()
	mgr, st, _, _, _ := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// Exact boundary (with surrounding whitespace trimmed) succeeds for both agent and manual edits.
	exact250 := "  " + strings.Repeat("猫", 250) + "\n"
	updated, err := mgr.UpdateMemory(ctx, "projects", UpdateMemoryInput{Content: &exact250, ByAgent: true})
	if err != nil {
		t.Fatalf("exact boundary update failed: %v", err)
	}
	if updated.Content != strings.Repeat("猫", 250) {
		t.Fatalf("expected exact 250 runes saved, got %d bytes", len(updated.Content))
	}

	// Over-limit write (251 runes > 250) is rejected with ErrMemoryTooLong and preserves previous content.
	over251 := strings.Repeat("猫", 251)
	for _, byAgent := range []bool{true, false} {
		_, err := mgr.UpdateMemory(ctx, "projects", UpdateMemoryInput{Content: &over251, ByAgent: byAgent})
		if !errors.Is(err, ErrMemoryTooLong) {
			t.Fatalf("byAgent=%v: expected ErrMemoryTooLong, got %v", byAgent, err)
		}
		var tooLong *MemoryTooLongError
		if !errors.As(err, &tooLong) || tooLong.Length != 251 || tooLong.Limit != 250 {
			t.Fatalf("byAgent=%v: unexpected MemoryTooLongError: %+v (%v)", byAgent, tooLong, err)
		}
		if !strings.Contains(err.Error(), "251") || !strings.Contains(err.Error(), "250") {
			t.Fatalf("byAgent=%v: error should include rune count and limit, got %q", byAgent, err.Error())
		}
	}

	// Verify English locale error wording too.
	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatalf("SetLocalePref(en): %v", err)
	}
	_, enErr := mgr.UpdateMemory(ctx, "projects", UpdateMemoryInput{Content: &over251, ByAgent: true})
	if !errors.Is(enErr, ErrMemoryTooLong) || !strings.Contains(enErr.Error(), "251 / 250") {
		t.Fatalf("expected English ErrMemoryTooLong with counts, got %v", enErr)
	}
	_ = st.SetLocalePref(ctx, i18n.PrefZhCN)

	// Persisted content must remain untouched (no silent truncation).
	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	for _, mem := range snap.Memories {
		if mem.ID == "projects" && mem.Content != strings.Repeat("猫", 250) {
			t.Fatalf("expected projects content preserved after rejected write, got len=%d", len(mem.Content))
		}
	}

	// CreateMemory also rejects over-limit initial content.
	if _, err := mgr.CreateMemory(ctx, CreateMemoryInput{
		Title:    "超限测试",
		MaxChars: 80,
		Content:  strings.Repeat("字", 81),
	}); !errors.Is(err, ErrMemoryTooLong) {
		t.Fatalf("expected CreateMemory ErrMemoryTooLong, got %v", err)
	}

	// Raising MaxChars alongside longer content in one UpdateMemory succeeds.
	newMax := 300
	longer := strings.Repeat("新", 260)
	raised, err := mgr.UpdateMemory(ctx, "projects", UpdateMemoryInput{MaxChars: &newMax, Content: &longer})
	if err != nil || raised.MaxChars != 300 || raised.Content != longer {
		t.Fatalf("expected simultaneous maxChars raise + content save to succeed, got mem=%+v err=%v", raised, err)
	}

	// Lowering MaxChars alone must NOT silently truncate existing content.
	lowerMax := 200
	lowered, err := mgr.UpdateMemory(ctx, "projects", UpdateMemoryInput{MaxChars: &lowerMax})
	if err != nil || lowered.MaxChars != 200 || lowered.Content != longer {
		t.Fatalf("lowering maxChars alone must not truncate existing content, got mem=%+v err=%v", lowered, err)
	}
}

func TestBackfillDecisionsPresetIdempotentAndRespectsUserChanges(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	compDir := filepath.Join(tmp, "companion")
	if err := os.MkdirAll(compDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Simulate an existing 9-item user who locked persona, customized boundary prompt,
	// kept legacy default prompts on projects & hypotheses, and intentionally deleted radar.
	legacyMems := []Memory{
		{ID: "persona", Title: "人物画像", Prompt: "提炼性格底色、思维与决策风格、审美和沟通偏好，原地重写不堆过程。", MaxChars: 600, VisibleAgents: []string{"*"}, AutoUpdate: false, Content: "已锁定画像", SortOrder: 1},
		{ID: "projects", Title: "近期项目与看法", Prompt: "记录当前活跃主线、进度以及聊天中流露的真实评价与纠结点。", MaxChars: 250, VisibleAgents: []string{"*"}, AutoUpdate: true, Content: "主线内容", SortOrder: 2},
		{ID: "northstar", Title: "跨项目北极星", Prompt: "穿透多个项目与历次推倒重来，提炼共通的终极期待与不可妥协的红线。", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: true, SortOrder: 3},
		{ID: "boundary", Title: "相处边界", Prompt: "用户自定义边界提示", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: true, SortOrder: 4},
		{ID: "hypotheses", Title: "行为模式与猜想", Prompt: "捕捉言行落差、反复出现的借口与隐性诱因，标明证据来源与下次待求证的问题。", MaxChars: 220, VisibleAgents: []string{"antigravity"}, AutoUpdate: true, SortOrder: 5},
	}
	raw, _ := json.MarshalIndent(legacyMems, "", "  ")
	if err := os.WriteFile(filepath.Join(compDir, "memories.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(compDir, nil, nil, nil)
	snap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	// Backfilled decisions right after projects; did NOT resurrect deleted radar/body/people/life-goals.
	if len(snap.Memories) != 6 {
		t.Fatalf("expected 6 memories (5 legacy + decisions), got %d: %+v", len(snap.Memories), snap.Memories)
	}
	if snap.Memories[0].ID != "persona" || snap.Memories[1].ID != "projects" || snap.Memories[2].ID != "decisions" || snap.Memories[3].ID != "northstar" {
		t.Fatalf("unexpected memory order after backfill: %v", []string{snap.Memories[0].ID, snap.Memories[1].ID, snap.Memories[2].ID, snap.Memories[3].ID})
	}
	if snap.Memories[0].AutoUpdate || snap.Memories[0].Content != "已锁定画像" {
		t.Fatalf("locked persona must remain untouched: %+v", snap.Memories[0])
	}
	// Legacy untouched prompts transparently upgrade via LocalizedMemoryDisplay; custom prompt stays verbatim.
	if !strings.Contains(snap.Memories[1].Prompt, "decisions") {
		t.Fatalf("expected legacy projects prompt upgraded cleanly, got %q", snap.Memories[1].Prompt)
	}
	if snap.Memories[4].Prompt != "用户自定义边界提示" {
		t.Fatalf("expected user-customized boundary prompt preserved verbatim, got %q", snap.Memories[4].Prompt)
	}
	if snap.Memories[5].Title != "待求证猜想" {
		t.Fatalf("expected legacy hypotheses title upgraded cleanly, got %q", snap.Memories[5].Title)
	}
	if !strings.Contains(snap.Memories[5].Prompt, "尚未证实") {
		t.Fatalf("expected legacy hypotheses prompt upgraded cleanly, got %q", snap.Memories[5].Prompt)
	}
	if !strings.Contains(snap.Memories[2].Prompt, "1–2 周") || snap.Memories[2].MaxChars != 250 {
		t.Fatalf("unexpected backfilled decisions memory: %+v", snap.Memories[2])
	}

	// Reopen manager -> idempotent, no duplicate decisions.
	mgr2 := NewManager(compDir, nil, nil, nil)
	snap2, err := mgr2.Snapshot(ctx)
	if err != nil || len(snap2.Memories) != 6 {
		t.Fatalf("reopened snapshot not idempotent: len=%d err=%v", len(snap2.Memories), err)
	}

	// User explicitly deletes decisions -> reopen manager -> must NOT resurrect decisions.
	if err := mgr2.DeleteMemory(ctx, "decisions"); err != nil {
		t.Fatalf("DeleteMemory(decisions): %v", err)
	}
	mgr3 := NewManager(compDir, nil, nil, nil)
	snap3, err := mgr3.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after delete: %v", err)
	}
	for _, mem := range snap3.Memories {
		if mem.ID == "decisions" {
			t.Fatalf("user-deleted decisions must never be resurrected on reload")
		}
	}

	// Fresh directory: DeleteMemory("decisions") directly without prior EnsureReady must also stay deleted on reload.
	freshDir := filepath.Join(tmp, "fresh-companion")
	mgrFresh := NewManager(freshDir, nil, nil, nil)
	if err := mgrFresh.DeleteMemory(ctx, "decisions"); err != nil {
		t.Fatalf("fresh DeleteMemory(decisions): %v", err)
	}
	mgrFreshReload := NewManager(freshDir, nil, nil, nil)
	snapFresh, err := mgrFreshReload.Snapshot(ctx)
	if err != nil {
		t.Fatalf("fresh reload Snapshot: %v", err)
	}
	for _, mem := range snapFresh.Memories {
		if mem.ID == "decisions" {
			t.Fatalf("freshly deleted decisions must not resurrect on reload")
		}
	}
}

func TestLegacyHypothesesTitleUpgradeAndCustomPreserved(t *testing.T) {
	t.Parallel()
	// 1. Direct LocalizedMemoryDisplay cases: legacy zh/en titles (with whitespace) upgrade transparently;
	// custom title is preserved verbatim in both locales.
	cases := []struct {
		name   string
		title  string
		wantZh string
		wantEn string
	}{
		{name: "legacy zh", title: "行为模式与猜想", wantZh: "待求证猜想", wantEn: "Open Hypotheses"},
		{name: "legacy zh trimmed", title: " 行为模式与猜想 ", wantZh: "待求证猜想", wantEn: "Open Hypotheses"},
		{name: "legacy en", title: "Patterns & Hypotheses", wantZh: "待求证猜想", wantEn: "Open Hypotheses"},
		{name: "new zh", title: "待求证猜想", wantZh: "待求证猜想", wantEn: "Open Hypotheses"},
		{name: "new en", title: "Open Hypotheses", wantZh: "待求证猜想", wantEn: "Open Hypotheses"},
		{name: "custom title", title: "我的专属猜想", wantZh: "我的专属猜想", wantEn: "我的专属猜想"},
	}
	for _, tc := range cases {
		mem := Memory{ID: "hypotheses", Title: tc.title, Prompt: "自定义提示"}
		if gotZh, gotPrompt := LocalizedMemoryDisplay(mem, i18n.LocaleZhCN); gotZh != tc.wantZh || gotPrompt != "自定义提示" {
			t.Fatalf("%s (zh): got (%q, %q), want (%q, %q)", tc.name, gotZh, gotPrompt, tc.wantZh, "自定义提示")
		}
		if gotEn, gotPrompt := LocalizedMemoryDisplay(mem, i18n.LocaleEn); gotEn != tc.wantEn || gotPrompt != "自定义提示" {
			t.Fatalf("%s (en): got (%q, %q), want (%q, %q)", tc.name, gotEn, gotPrompt, tc.wantEn, "自定义提示")
		}
	}

	// 2. End-to-end Manager snapshot, prompt injection, and library sync with legacy persisted title.
	mgr, st, lib, _, _ := setupCompanionTest(t)
	ctx := context.Background()
	legacyMems := []Memory{
		{
			ID:            "hypotheses",
			Title:         "行为模式与猜想",
			Prompt:        "只留尚未证实的猜想、言行落差与待求证问题（附线索来源）；一旦证实即迁入 persona 或 boundary 并从此处原地删除，证伪直接删除，不与画像两头重复。",
			MaxChars:      220,
			VisibleAgents: []string{"antigravity"},
			AutoUpdate:    true,
			SyncCLI:       true,
			Content:       "待验证：是否偏好夜间编码。",
			SortOrder:     1,
		},
	}
	raw, err := json.MarshalIndent(legacyMems, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(mgr.dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mgr.dir, "memories.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	snapZh, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot zh: %v", err)
	}
	var hypZh Memory
	for _, m := range snapZh.Memories {
		if m.ID == "hypotheses" {
			hypZh = m
		}
	}
	if hypZh.Title != "待求证猜想" {
		t.Fatalf("expected Snapshot zh title 待求证猜想, got %q", hypZh.Title)
	}
	promptZh := mgr.BuildPromptContext("antigravity", "")
	if !strings.Contains(promptZh, "待求证猜想") || strings.Contains(promptZh, "行为模式与猜想") {
		t.Fatalf("expected prompt context to use upgraded title, got:\n%s", promptZh)
	}

	// Switching locale to English yields "Open Hypotheses" for legacy title.
	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatal(err)
	}
	snapEn, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot en: %v", err)
	}
	for _, m := range snapEn.Memories {
		if m.ID == "hypotheses" && m.Title != "Open Hypotheses" {
			t.Fatalf("expected Snapshot en title Open Hypotheses, got %q", m.Title)
		}
	}

	// SyncCLI uses the upgraded display title rather than stale persisted legacy title.
	if err := st.SetLocalePref(ctx, i18n.PrefZhCN); err != nil {
		t.Fatal(err)
	}
	updatedContent := "待验证：早起前是否先看消息。"
	if _, err := mgr.UpdateMemory(ctx, "hypotheses", UpdateMemoryInput{Content: &updatedContent}); err != nil {
		t.Fatalf("UpdateMemory content: %v", err)
	}
	if synced := lib.sets[managedLibraryPrefix+"hypotheses"]; !strings.Contains(synced, "## 待求证猜想") {
		t.Fatalf("expected synced library text to use upgraded title, got %q", synced)
	}

	// User customizes title -> preserved verbatim in both zh and en snapshots.
	customTitle := "我的待验清单"
	if _, err := mgr.UpdateMemory(ctx, "hypotheses", UpdateMemoryInput{Title: &customTitle}); err != nil {
		t.Fatalf("UpdateMemory custom title: %v", err)
	}
	for _, pref := range []i18n.LocalePref{i18n.PrefZhCN, i18n.PrefEn} {
		if err := st.SetLocalePref(ctx, pref); err != nil {
			t.Fatal(err)
		}
		snap, err := mgr.Snapshot(ctx)
		if err != nil {
			t.Fatalf("Snapshot (%s): %v", pref, err)
		}
		for _, m := range snap.Memories {
			if m.ID == "hypotheses" && m.Title != customTitle {
				t.Fatalf("locale %s: expected custom title %q preserved, got %q", pref, customTitle, m.Title)
			}
		}
	}
}

func TestOrganizerNeverLeaksFriendOrGroupLoopSourceTitleOrMessages(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	normal, err := st.CreateTopic(ctx, store.Topic{Title: "普通公开话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	friendTopic, err := st.CreateTopic(ctx, store.Topic{Title: "好友私密标题", ExternalKey: store.FriendTopicExternalKey("friend-dev-1"), Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	groupTopic, err := st.CreateTopic(ctx, store.Topic{Title: "群私密标题", ExternalKey: store.GroupTopicExternalKey("group-1"), Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Friend/group topics have settled conversation content that must never reach the prompt.
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: friendTopic.ID, SenderType: store.SenderUser, Content: "好友私聊正文泄漏测试", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: groupTopic.ID, SenderType: store.SenderUser, Content: "群聊正文泄漏测试", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: normal.ID, SenderType: store.SenderUser, Content: "普通话题公开正文", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}

	for i, src := range []struct{ id, title string }{
		{normal.ID, "普通公开话题"},
		{friendTopic.ID, "好友私密标题"},
		{groupTopic.ID, "群私密标题"},
	} {
		if _, err := mgr.CreateLoop(ctx, CreateLoopInput{
			Title:            fmt.Sprintf("跟进事项 %d", i+1),
			Desc:             "等待确认",
			DueAt:            now.Add(24 * time.Hour).Format(time.RFC3339),
			SourceTopicID:    src.id,
			SourceTopicTitle: src.title,
		}); err != nil {
			t.Fatalf("CreateLoop(%s): %v", src.title, err)
		}
	}

	var lastPrompt string
	sr.fn = func(_ context.Context, req runtime.RunRequest) { lastPrompt = req.Prompt }
	if _, err := mgr.OrganizeNow(ctx, false); err != nil {
		t.Fatalf("OrganizeNow: %v", err)
	}

	for _, leaked := range []string{"好友私密标题", "群私密标题", "好友私聊正文泄漏测试", "群聊正文泄漏测试"} {
		if strings.Contains(lastPrompt, leaked) {
			t.Fatalf("organizer prompt leaked friend/group content %q:\n%s", leaked, lastPrompt)
		}
	}
	for _, want := range []string{"普通公开话题", "普通话题公开正文"} {
		if !strings.Contains(lastPrompt, want) {
			t.Fatalf("organizer prompt dropped normal public evidence %q:\n%s", want, lastPrompt)
		}
	}
}

// Pending + recently closed loops share one source topic: title must be looked up once
// (deduped by SourceTopicID) and still render correctly in pending, closed context and
// per-loop sections without leaking a deleted topic's stored title.
func TestOrganizerLoopSourceTitlesDedupedAndDeletedTopicCleared(t *testing.T) {
	t.Parallel()
	mgr, st, _, sr, now := setupCompanionTest(t)
	ctx := context.Background()
	if _, err := mgr.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	live, err := st.CreateTopic(ctx, store.Topic{Title: "共享来源话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	deleted, err := st.CreateTopic(ctx, store.Topic{Title: "已删除话题旧标题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: live.ID, SenderType: store.SenderUser, Content: "公开进展", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}

	// Two pending loops + one recently closed loop all point at the same live source topic.
	for i := 0; i < 2; i++ {
		if _, err := mgr.CreateLoop(ctx, CreateLoopInput{
			Title: fmt.Sprintf("共享来源待办 %d", i+1), Desc: "跟进中", DueAt: now.Add(24 * time.Hour).Format(time.RFC3339),
			SourceTopicID: live.ID, SourceTopicTitle: "共享来源话题",
		}); err != nil {
			t.Fatalf("CreateLoop live %d: %v", i, err)
		}
	}
	closedLoop, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title: "刚关闭的共享来源挂念", Desc: "已结案", DueAt: now.Add(24 * time.Hour).Format(time.RFC3339),
		SourceTopicID: live.ID, SourceTopicTitle: "共享来源话题",
	})
	if err != nil {
		t.Fatalf("CreateLoop closed: %v", err)
	}
	if _, err := mgr.UpdateLoop(ctx, closedLoop.ID, UpdateLoopInput{Status: strPtr("done")}); err != nil {
		t.Fatalf("UpdateLoop done: %v", err)
	}
	// A pending loop pointing at a topic that will be deleted: stored title must not render.
	deletedLoop, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title: "已删来源待办", Desc: "等待确认", DueAt: now.Add(24 * time.Hour).Format(time.RFC3339),
		SourceTopicID: deleted.ID, SourceTopicTitle: "已删除话题旧标题",
	})
	if err != nil {
		t.Fatalf("CreateLoop deleted: %v", err)
	}
	_ = deletedLoop
	// Reset the stored title on the loops pointing at the deleted topic after creating it via
	// the validated entry point (CreateLoop auto-resolves the live source title).
	if err := st.DeleteTopic(ctx, deleted.ID); err != nil {
		t.Fatalf("DeleteTopic: %v", err)
	}

	var lastPrompt string
	sr.fn = func(_ context.Context, req runtime.RunRequest) { lastPrompt = req.Prompt }
	if _, err := mgr.OrganizeNow(ctx, true); err != nil {
		t.Fatalf("OrganizeNow: %v", err)
	}
	for _, want := range []string{"共享来源话题", "共享来源待办 1", "共享来源待办 2", "刚关闭的共享来源挂念"} {
		if !strings.Contains(lastPrompt, want) {
			t.Fatalf("organizer prompt missing %q:\n%s", want, lastPrompt)
		}
	}
	if strings.Contains(lastPrompt, "已删除话题旧标题") {
		t.Fatalf("deleted topic stored title leaked into organizer prompt:\n%s", lastPrompt)
	}
	if !strings.Contains(lastPrompt, "已删来源待办") {
		t.Fatalf("loop bound to deleted topic should still render its own title (without source title):\n%s", lastPrompt)
	}
}

func TestPostProactiveMessageResolvesInternalCueIDs(t *testing.T) {
	t.Parallel()
	mgr, st, _, _, now := setupCompanionTest(t)
	ctx := context.Background()
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	zero := 0
	if _, err := mgr.UpdateConfig(ctx, UpdateConfigInput{
		MaxProactivePerDay:     &zero,
		ProactiveCooldownHours: &zero,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}

	lp, err := mgr.CreateLoop(ctx, CreateLoopInput{
		Title: "搬家话题空转检查",
		Desc:  "检查是否仍在空转",
		DueAt: now.Add(24 * time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatalf("CreateLoop: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "搬家话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}

	cases := []struct {
		name     string
		cue      string
		wantNote string
	}{
		{name: "raw existing loop id", cue: lp.ID, wantNote: "proactive:搬家话题空转检查"},
		{name: "loop deep link", cue: "clowder://loop/" + lp.ID, wantNote: "proactive:搬家话题空转检查"},
		{name: "unknown raw loop id stripped", cue: "loop_d4a6e01f80ad", wantNote: "proactive"},
		{name: "markdown loop link fallback label", cue: "[搬家进度](clowder://loop/loop_deadbeef1234)", wantNote: "proactive:搬家进度"},
		{name: "markdown loop link with raw id label stripped", cue: "[loop_deadbeef1234](clowder://loop/loop_deadbeef1234)", wantNote: "proactive"},
		{name: "topic prefixed id", cue: "topic:" + tp.ID, wantNote: "proactive:搬家话题"},
		{name: "raw existing topic uuid", cue: tp.ID, wantNote: "proactive:搬家话题"},
		{name: "unknown topic uuid stripped", cue: "11111111-2222-3333-4444-555555555555", wantNote: "proactive"},
		{name: "known memory key localized", cue: "projects", wantNote: "proactive:近期项目与看法"},
		{name: "unknown raw mem id stripped", cue: "mem_abcdef123456", wantNote: "proactive"},
		{name: "human readable label preserved", cue: "头疼回访", wantNote: "proactive:头疼回访"},
	}

	for _, tc := range cases {
		res, err := mgr.PostProactiveMessage(ctx, "消息："+tc.name, tc.cue)
		if err != nil || !res.Sent {
			t.Fatalf("%s: PostProactiveMessage failed: res=%+v err=%v", tc.name, res, err)
		}
		msgs, err := st.ListMessages(ctx, snap.Config.TopicID, 0)
		if err != nil || len(msgs) == 0 {
			t.Fatalf("%s: ListMessages failed: len=%d err=%v", tc.name, len(msgs), err)
		}
		got := msgs[len(msgs)-1].RoutingNote
		if got != tc.wantNote {
			t.Fatalf("%s: RoutingNote = %q, want %q", tc.name, got, tc.wantNote)
		}
	}
}

func strPtr(s string) *string { return &s }

func TestOrganizerContextOverflow(t *testing.T) {
	t.Parallel()
	for loc, term := range map[i18n.Locale]string{i18n.LocaleEn: "context", i18n.LocaleZhCN: "上下文"} {
		msg, _ := formatOrganizeFailure(loc, errors.New("context_length_exceeded"))
		if !strings.Contains(msg, term) {
			t.Errorf("%s: %s", loc, msg)
		}
	}
}
