package store

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestListTopicsAttentionHydrationMatchesGetTopic locks the list hydration
// contract: every topic returned by ListTopics/ListAttentionTopics carries the
// same AttentionMessageID/AttentionAgentID as GetTopic, while archived topics
// and DM-only signal messages never surface as attention targets.
func TestListTopicsAttentionHydrationMatchesGetTopic(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "list-topics-attention.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	proj, err := st.EnsureProject(ctx, "p-attn", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	projectIDs := []string{proj.ID}

	// 1. normal: idle, no signal message -> no attention target.
	normal, err := st.CreateTopic(ctx, Topic{Title: "normal", Status: TopicIdle}, projectIDs)
	if err != nil {
		t.Fatalf("create normal: %v", err)
	}

	// 2. needs_reply: ping message is the attention target.
	needsReply, err := st.CreateTopic(ctx, Topic{Title: "needs-reply", Status: TopicNeedsReply}, projectIDs)
	if err != nil {
		t.Fatalf("create needs_reply: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: needsReply.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "need your answer", PingReason: "@human", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create ping msg: %v", err)
	}
	pingMsg, err := st.CreateMessage(ctx, Message{
		TopicID: needsReply.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "latest ping", PingReason: "@human 请确认", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create latest ping msg: %v", err)
	}

	// 3. error: the error-status message is the attention target.
	errTopic, err := st.CreateTopic(ctx, Topic{Title: "error", Status: TopicError}, projectIDs)
	if err != nil {
		t.Fatalf("create error topic: %v", err)
	}
	errMsg, err := st.CreateMessage(ctx, Message{
		TopicID: errTopic.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "claude", Content: "failed", ErrorText: "boom", Status: StatusError,
	})
	if err != nil {
		t.Fatalf("create error msg: %v", err)
	}

	// 4. note-only: idle with NeedsReplyNote (non-empty) stays in ListTopics and
	// hydrates its attention target even though ListAttentionTopics excludes it.
	noteOnly, err := st.CreateTopic(ctx, Topic{
		Title: "note-only", Status: TopicIdle, NeedsReplyNote: "人工确认",
	}, projectIDs)
	if err != nil {
		t.Fatalf("create note-only: %v", err)
	}
	noteMsg, err := st.CreateMessage(ctx, Message{
		TopicID: noteOnly.ID, Channel: ChannelPublic, SenderType: SenderEvent,
		Content: "event", RoutingNote: "需要查看", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create note msg: %v", err)
	}

	// 5. archived: never receives attention target, even with a ping message.
	archived, err := st.CreateTopic(ctx, Topic{Title: "archived", Status: TopicNeedsReply, Archived: true}, projectIDs)
	if err != nil {
		t.Fatalf("create archived: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: archived.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "archived ping", PingReason: "@human", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create archived ping: %v", err)
	}

	// 6. dm-only: only a DM ping exists, so it must not become an attention target.
	dmOnly, err := st.CreateTopic(ctx, Topic{Title: "dm-only", Status: TopicNeedsReply}, projectIDs)
	if err != nil {
		t.Fatalf("create dm-only: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: dmOnly.ID, Channel: ChannelDM, SenderType: SenderAgent,
		AgentID: "codex", RecipientAgentID: "claude", Content: "secret", PingReason: "@human", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create dm ping: %v", err)
	}

	// 7. dm-error: newer DM error overrides older public error without leaking DM ID or drifting with topic updated_at.
	dmErr, err := st.CreateTopic(ctx, Topic{Title: "dm-error", Status: TopicError, LeadAgentID: "antigravity"}, projectIDs)
	if err != nil {
		t.Fatalf("create dm-error: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: dmErr.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "claude", Content: "old pub err", ErrorText: "old boom", Status: StatusError,
	}); err != nil {
		t.Fatalf("create old pub err: %v", err)
	}
	dmErrMsg, err := st.CreateMessage(ctx, Message{
		TopicID: dmErr.ID, Channel: ChannelDM, SenderType: SenderAgent,
		AgentID: "deepseek", RecipientAgentID: "codex", Content: "secret dm error", ErrorText: "transport failed", Status: StatusError,
	})
	if err != nil {
		t.Fatalf("create dm err msg: %v", err)
	}
	wantDMErrAt := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	if _, err := st.db.ExecContext(ctx, `UPDATE messages SET created_at = ?, updated_at = ? WHERE id = ?`,
		wantDMErrAt.Format(time.RFC3339Nano), wantDMErrAt.Format(time.RFC3339Nano), dmErrMsg.ID); err != nil {
		t.Fatalf("pin dm err timestamp: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: dmErr.ID, Channel: ChannelPublic, SenderType: SenderUser, Content: "later follow-up", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("create follow-up msg: %v", err)
	}

	listed, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	byID := make(map[string]Topic, len(listed))
	for _, tp := range listed {
		byID[tp.ID] = tp
	}
	if len(listed) != 6 {
		t.Fatalf("ListTopics returned %d active topics, want 6 (archived excluded)", len(listed))
	}
	if _, ok := byID[archived.ID]; ok {
		t.Fatalf("archived topic %s must not appear in ListTopics", archived.ID)
	}

	wantTargets := map[string][2]string{
		normal.ID:     {"", ""},
		needsReply.ID: {pingMsg.ID, "codex"},
		errTopic.ID:   {errMsg.ID, "claude"},
		noteOnly.ID:   {noteMsg.ID, ""},
		dmOnly.ID:     {"", ""},
		dmErr.ID:      {"", "deepseek"},
	}
	for id, want := range wantTargets {
		got, ok := byID[id]
		if !ok {
			t.Fatalf("ListTopics missing topic %s", id)
		}
		if got.AttentionMessageID != want[0] || got.AttentionAgentID != want[1] {
			t.Fatalf("ListTopics attention target for %s = (%q, %q), want (%q, %q)",
				id, got.AttentionMessageID, got.AttentionAgentID, want[0], want[1])
		}
		single, err := st.GetTopic(ctx, id)
		if err != nil {
			t.Fatalf("GetTopic %s: %v", id, err)
		}
		if single.AttentionMessageID != got.AttentionMessageID || single.AttentionAgentID != got.AttentionAgentID {
			t.Fatalf("GetTopic attention target for %s = (%q, %q), want (%q, %q)",
				id, single.AttentionMessageID, single.AttentionAgentID, got.AttentionMessageID, got.AttentionAgentID)
		}
		if len(got.Projects) != 1 || len(single.Projects) != 1 {
			t.Fatalf("project hydration mismatch for %s: list=%d get=%d", id, len(got.Projects), len(single.Projects))
		}
	}
	if got := byID[dmErr.ID]; got.AttentionAt == nil || !got.AttentionAt.Equal(wantDMErrAt) {
		t.Fatalf("dm-error AttentionAt = %v, want %v", got.AttentionAt, wantDMErrAt)
	}

	attention, err := st.ListAttentionTopics(ctx)
	if err != nil {
		t.Fatalf("ListAttentionTopics: %v", err)
	}
	attByID := make(map[string]Topic, len(attention))
	for _, tp := range attention {
		attByID[tp.ID] = tp
	}
	if len(attention) != 4 {
		t.Fatalf("ListAttentionTopics returned %d topics, want 4 (needs_reply + error + dm-only + dm-error)", len(attention))
	}
	if _, ok := attByID[noteOnly.ID]; ok {
		t.Fatalf("ListAttentionTopics must not include note-only topic %s", noteOnly.ID)
	}
	if isArchived, ok := attByID[archived.ID]; ok {
		t.Fatalf("ListAttentionTopics must not include archived topic %s (%+v)", archived.ID, isArchived)
	}
	dmEntry, ok := attByID[dmOnly.ID]
	if !ok {
		t.Fatalf("ListAttentionTopics missing dm-only topic %s", dmOnly.ID)
	}
	if want := wantTargets[needsReply.ID]; attByID[needsReply.ID].AttentionMessageID != want[0] || attByID[needsReply.ID].AttentionAgentID != want[1] {
		t.Fatalf("ListAttentionTopics needs_reply target = (%q, %q), want (%q, %q)",
			attByID[needsReply.ID].AttentionMessageID, attByID[needsReply.ID].AttentionAgentID, want[0], want[1])
	}
	if want := wantTargets[errTopic.ID]; attByID[errTopic.ID].AttentionMessageID != want[0] || attByID[errTopic.ID].AttentionAgentID != want[1] {
		t.Fatalf("ListAttentionTopics error target = (%q, %q), want (%q, %q)",
			attByID[errTopic.ID].AttentionMessageID, attByID[errTopic.ID].AttentionAgentID, want[0], want[1])
	}
	if dmEntry.AttentionMessageID != "" || dmEntry.AttentionAgentID != "" {
		t.Fatalf("ListAttentionTopics dm-only target = (%q, %q), want empty", dmEntry.AttentionMessageID, dmEntry.AttentionAgentID)
	}
	if got := attByID[dmErr.ID]; got.AttentionMessageID != "" || got.AttentionAgentID != "deepseek" || got.AttentionAt == nil || !got.AttentionAt.Equal(wantDMErrAt) {
		t.Fatalf("ListAttentionTopics dm-error = (%q, %q, %v), want ('', 'deepseek', %v)",
			got.AttentionMessageID, got.AttentionAgentID, got.AttentionAt, wantDMErrAt)
	}
}

// TestListTopicsOrderEmptyAndPagination locks the externally visible list
// contract after the []*Topic -> []Topic copy: empty lists are non-nil, pinned
// topics stay anchored on top, unpinned topics float by last activity, and
// SQL-level pagination slices the ordered result without duplicates or gaps.
func TestListTopicsOrderEmptyAndPagination(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "list-topics-order.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	empty, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics empty: %v", err)
	}
	if empty == nil || len(empty) != 0 {
		t.Fatalf("ListTopics on empty db = %#v, want non-nil empty slice", empty)
	}

	created := make([]Topic, 0, 8)
	for i := 0; i < 8; i++ {
		tp, err := st.CreateTopic(ctx, Topic{Title: "order-" + string(rune('a'+i))}, nil)
		if err != nil {
			t.Fatalf("create topic %d: %v", i, err)
		}
		created = append(created, tp)
	}
	// Pin the oldest topic last and give it the lowest sort_order so it must
	// outrank every unpinned topic regardless of activity.
	pinned, err := st.UpdateTopic(ctx, Topic{ID: created[0].ID, Pinned: true})
	if err != nil {
		t.Fatalf("pin oldest topic: %v", err)
	}
	// Bump activity on one previously old unpinned topic so it floats upward.
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: created[2].ID, Channel: ChannelPublic, SenderType: SenderUser,
		Content: "fresh activity", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("bump activity: %v", err)
	}

	all, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	if len(all) != 8 {
		t.Fatalf("ListTopics returned %d topics, want 8", len(all))
	}
	if all[0].ID != pinned.ID {
		t.Fatalf("first topic = %s, want pinned %s", all[0].ID, pinned.ID)
	}
	if got := all[1].ID; got != created[2].ID {
		t.Fatalf("first unpinned topic = %s, want most recently active %s", got, created[2].ID)
	}

	page1, err := st.ListTopicsPage(ctx, "", TopicListOptions{Limit: 3})
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	page2, err := st.ListTopicsPage(ctx, "", TopicListOptions{Limit: 3, Offset: 3})
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	paged := append(append([]Topic{}, page1...), page2...)
	if len(page1) != 3 || len(page2) != 3 {
		t.Fatalf("paged lengths = %d, %d; want 3, 3", len(page1), len(page2))
	}
	for i, tp := range paged {
		if tp.ID != all[i].ID {
			t.Fatalf("paged[%d] = %s, want %s", i, tp.ID, all[i].ID)
		}
	}
	if page1[0].ID != pinned.ID {
		t.Fatalf("page1 first = %s, want pinned %s", page1[0].ID, pinned.ID)
	}
}

// TestListTopicsLargeListHydration verifies the 300-topic list (the regression
// size) keeps full coverage, per-topic project/preferred-agent/effort/participant
// hydration and attention targets. Capacity is intentionally not asserted: it is
// not part of the list contract, and the regression is guarded by
// BenchmarkListTopics300 and Core Perf Diff instead.
func TestListTopicsLargeListHydration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "list-topics-large.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	proj, err := st.EnsureProject(ctx, "p-large", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	const n = 300
	createdIDs := make([]string, 0, n)
	for i := 0; i < n; i++ {
		status := TopicIdle
		if i%60 == 0 {
			status = TopicNeedsReply
		}
		tp, err := st.CreateTopic(ctx, Topic{
			Title:             "large-" + string(rune('a'+i%26)) + "-" + string(rune('0'+i%10)),
			Status:            status,
			PreferredAgentIDs: []string{"agent-x"},
			AgentEfforts:      map[string]string{"agent-x": "high"},
			NeedsReplyNote:    "",
		}, []string{proj.ID})
		if err != nil {
			t.Fatalf("create topic %d: %v", i, err)
		}
		createdIDs = append(createdIDs, tp.ID)
	}

	listed, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	if len(listed) != n {
		t.Fatalf("ListTopics returned %d topics, want %d", len(listed), n)
	}
	seen := make(map[string]bool, n)
	for _, tp := range listed {
		if seen[tp.ID] {
			t.Fatalf("duplicate topic %s in list", tp.ID)
		}
		seen[tp.ID] = true
		if len(tp.Projects) != 1 || tp.Projects[0].ID != proj.ID {
			t.Fatalf("topic %s projects = %+v, want project %s", tp.ID, tp.Projects, proj.ID)
		}
		if len(tp.PreferredAgentIDs) != 1 || tp.PreferredAgentIDs[0] != "agent-x" {
			t.Fatalf("topic %s preferred agents = %v, want [agent-x]", tp.ID, tp.PreferredAgentIDs)
		}
		if tp.AgentEfforts["agent-x"] != "high" {
			t.Fatalf("topic %s agent efforts = %v, want agent-x=high", tp.ID, tp.AgentEfforts)
		}
		if len(tp.ParticipantAgentIDs) < 1 || tp.ParticipantAgentIDs[0] != "agent-x" {
			t.Fatalf("topic %s participants = %v, want agent-x first", tp.ID, tp.ParticipantAgentIDs)
		}
	}
	for _, id := range createdIDs {
		if !seen[id] {
			t.Fatalf("topic %s missing from list", id)
		}
	}
}

type failingScanner struct{ err error }

func (f failingScanner) Scan(dest ...any) error { return f.err }

// TestScanTopicErrorPropagation locks that both scanTopic and topicScanScratch.scanInto
// surface scanner errors unchanged and never return a partially populated topic.
func TestScanTopicErrorPropagation(t *testing.T) {
	t.Parallel()
	want := errors.New("scan boom")
	if got, err := scanTopic(failingScanner{err: want}); !errors.Is(err, want) || got.ID != "" {
		t.Fatalf("scanTopic err = %v, topic = %+v; want %v", err, got, want)
	}
	var scratch topicScanScratch
	var dst Topic
	if err := scratch.scanInto(failingScanner{err: want}, &dst); !errors.Is(err, want) || dst.ID != "" {
		t.Fatalf("scanInto err = %v, topic = %+v; want zero topic and %v", err, dst, want)
	}
}

// TestListTopicsOrderDeterministicUnderFrozenClock verifies that Store.nowUTC
// keeps topic activity ordering and incremental message watermarks strictly
// monotonic even when the OS wall clock does not advance between rapid writes
// (the worst case of Windows coarse clock granularity).
func TestListTopicsOrderDeterministicUnderFrozenClock(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "frozen-clock.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	fixed := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	st.setNowFn(func() time.Time { return fixed })

	created := make([]Topic, 0, 8)
	for i := 0; i < 8; i++ {
		tp, err := st.CreateTopic(ctx, Topic{Title: "frozen-" + string(rune('a'+i))}, nil)
		if err != nil {
			t.Fatalf("create topic %d: %v", i, err)
		}
		if i > 0 && !tp.LastActivityAt.After(created[i-1].LastActivityAt) {
			t.Fatalf("topic %d last_activity_at (%v) did not advance past previous (%v)", i, tp.LastActivityAt, created[i-1].LastActivityAt)
		}
		created = append(created, tp)
	}

	pinned, err := st.UpdateTopic(ctx, Topic{ID: created[0].ID, Pinned: true})
	if err != nil {
		t.Fatalf("pin topic: %v", err)
	}
	bumpMsg, err := st.CreateMessage(ctx, Message{
		TopicID: created[2].ID, Channel: ChannelPublic, SenderType: SenderUser,
		Content: "fresh activity under frozen clock", Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}

	all, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	wantOrder := []string{
		pinned.ID,
		created[2].ID,
		created[7].ID,
		created[6].ID,
		created[5].ID,
		created[4].ID,
		created[3].ID,
		created[1].ID,
	}
	if len(all) != len(wantOrder) {
		t.Fatalf("ListTopics len = %d, want %d", len(all), len(wantOrder))
	}
	for i, wantID := range wantOrder {
		if all[i].ID != wantID {
			t.Fatalf("all[%d] = %s, want %s", i, all[i].ID, wantID)
		}
	}

	// Verify incremental message watermarks advance under a frozen clock too.
	streamMsg, err := st.CreateMessage(ctx, Message{
		TopicID: created[3].ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "codex", Content: "", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming message: %v", err)
	}
	streamMsg.Content = "finalized under frozen clock"
	streamMsg.Status = StatusComplete
	if _, err := st.FinalizeMessage(ctx, streamMsg); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	delta, err := st.ListRecentPublicMessagesSince(ctx, bumpMsg.CreatedAt, 10)
	if err != nil {
		t.Fatalf("ListRecentPublicMessagesSince: %v", err)
	}
	if len(delta) != 1 || delta[0].MessageID != streamMsg.ID {
		t.Fatalf("incremental scan under frozen clock = %+v, want [%s]", delta, streamMsg.ID)
	}

	// Verify concurrent nowUTC calls remain unique and race-free.
	const goroutines, perG = 4, 64
	results := make([][]int64, goroutines)
	var wg sync.WaitGroup
	for g := 0; g < goroutines; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			local := make([]int64, perG)
			for i := 0; i < perG; i++ {
				local[i] = st.nowUTC().UnixNano()
				if i > 0 && local[i] <= local[i-1] {
					t.Errorf("non-monotonic nowUTC in goroutine %d: %d <= %d", id, local[i], local[i-1])
				}
			}
			results[id] = local
		}(g)
	}
	wg.Wait()
	seen := make(map[int64]struct{}, goroutines*perG)
	for _, local := range results {
		for _, ts := range local {
			if _, dup := seen[ts]; dup {
				t.Fatalf("duplicate timestamp %d from concurrent nowUTC", ts)
			}
			seen[ts] = struct{}{}
		}
	}
}

func TestListTopicsAndGetTopicSocialLastMessagePreview(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "social-preview.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	workTp, err := st.CreateTopic(ctx, Topic{Title: "work"}, nil)
	if err != nil {
		t.Fatalf("create work topic: %v", err)
	}
	groupTp, err := st.CreateTopic(ctx, Topic{
		Title:       "猫咖核心群",
		ExternalKey: GroupTopicExternalKeyPrefix + "grp-1",
	}, nil)
	if err != nil {
		t.Fatalf("create group topic: %v", err)
	}
	directTp, err := st.CreateTopic(ctx, Topic{
		Title:       "好友 · YYC",
		ExternalKey: FriendTopicExternalKeyPrefix + "dev-yyc",
	}, nil)
	if err != nil {
		t.Fatalf("create friend topic: %v", err)
	}
	attTp, err := st.CreateTopic(ctx, Topic{
		Title:       "附件群",
		ExternalKey: GroupTopicExternalKeyPrefix + "grp-att",
	}, nil)
	if err != nil {
		t.Fatalf("create attachment group topic: %v", err)
	}

	// Regular workspace topic hydrates public preview and strips lightweight Markdown, while skipping DM.
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: workTp.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "antigravity", SenderName: "斑斑",
		Content: "## 总结\n**已合入** [main](https://example.com) 的 `B1` 改动", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("seed work msg: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: workTp.ID, Channel: ChannelDM, SenderType: SenderAgent,
		AgentID: "codex", SenderName: "砚砚", Content: "内部私聊绝不可泄露", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("seed work dm msg: %v", err)
	}

	// Group topic: public remote event -> newer internal DM + error/streaming MUST be skipped.
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: groupTp.ID, Channel: ChannelPublic, SenderType: SenderEvent,
		SenderName: "Felix", Content: "第一行\n\n第二行   已合入 main", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("seed group public msg: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: groupTp.ID, Channel: ChannelDM, SenderType: SenderAgent,
		AgentID: "codex", SenderName: "砚砚", Content: "机密内部私聊绝不可泄露", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("seed group dm msg: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: groupTp.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "banban", SenderName: "斑斑", Content: "streaming half token", Status: StatusStreaming,
	}); err != nil {
		t.Fatalf("seed group streaming msg: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: groupTp.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "banban", SenderName: "斑斑", Content: "error trace", Status: StatusError,
	}); err != nil {
		t.Fatalf("seed group error msg: %v", err)
	}

	// Direct friend topic: human own message leaves LastMessageSender empty.
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: directTp.ID, Channel: ChannelPublic, SenderType: SenderUser,
		SenderName: "我", Content: "刚跑完真机打包", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("seed direct msg: %v", err)
	}

	// Attachment-only message formats cleanly.
	if _, err := st.CreateMessage(ctx, Message{
		TopicID: attTp.ID, Channel: ChannelPublic, SenderType: SenderEvent,
		SenderName: "Landy", Content: "", Status: StatusComplete,
		Attachments: []Attachment{{ID: "a1", Name: "report.pdf", MimeType: "application/pdf"}},
	}); err != nil {
		t.Fatalf("seed att msg: %v", err)
	}

	listed, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	byID := make(map[string]Topic, len(listed))
	for _, tp := range listed {
		byID[tp.ID] = tp
	}
	if got := byID[workTp.ID]; got.LastMessagePreview != "总结 已合入 main 的 B1 改动" || got.LastMessageSender != "斑斑" {
		t.Fatalf("workspace preview mismatch: preview=%q sender=%q", got.LastMessagePreview, got.LastMessageSender)
	}
	if got := byID[groupTp.ID]; got.LastMessagePreview != "第一行 第二行 已合入 main" || got.LastMessageSender != "Felix" {
		t.Fatalf("group preview mismatch: preview=%q sender=%q", got.LastMessagePreview, got.LastMessageSender)
	}
	if got := byID[directTp.ID]; got.LastMessagePreview != "刚跑完真机打包" || got.LastMessageSender != "" {
		t.Fatalf("direct preview mismatch: preview=%q sender=%q", got.LastMessagePreview, got.LastMessageSender)
	}
	if got := byID[attTp.ID]; got.LastMessagePreview != "📎 report.pdf" || got.LastMessageSender != "Landy" {
		t.Fatalf("attachment preview mismatch: preview=%q sender=%q", got.LastMessagePreview, got.LastMessageSender)
	}

	// GetTopic matches ListTopics hydration so live SSE topic_updated stays consistent.
	gotGroup, err := st.GetTopic(ctx, groupTp.ID)
	if err != nil {
		t.Fatalf("GetTopic(group): %v", err)
	}
	if gotGroup.LastMessagePreview != byID[groupTp.ID].LastMessagePreview || gotGroup.LastMessageSender != byID[groupTp.ID].LastMessageSender {
		t.Fatalf("GetTopic mismatch with ListTopics: got=(%q,%q) want=(%q,%q)",
			gotGroup.LastMessagePreview, gotGroup.LastMessageSender, byID[groupTp.ID].LastMessagePreview, byID[groupTp.ID].LastMessageSender)
	}

	// Archived topics hide preview on read, and unarchiving immediately restores it.
	if _, _, err := st.ArchiveTopicTx(ctx, workTp.ID, time.Now().UTC(), "test"); err != nil {
		t.Fatalf("ArchiveTopicTx: %v", err)
	}
	archived, err := st.ListArchivedTopics(ctx)
	if err != nil {
		t.Fatalf("ListArchivedTopics: %v", err)
	}
	if len(archived) != 1 || archived[0].LastMessagePreview != "" {
		t.Fatalf("archived topic should not expose preview, got %+v", archived)
	}

	// Streaming -> FinalizeMessage updates persisted topic preview atomically.
	streamTp, err := st.CreateTopic(ctx, Topic{Title: "stream-preview"}, nil)
	if err != nil {
		t.Fatalf("create stream topic: %v", err)
	}
	streamMsg, err := st.CreateMessage(ctx, Message{
		TopicID: streamTp.ID, Channel: ChannelPublic, SenderType: SenderAgent,
		AgentID: "antigravity", SenderName: "斑斑", Content: "", Status: StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming msg: %v", err)
	}
	streamMsg.Content = "**最终**搞定了"
	streamMsg.Status = StatusComplete
	if _, err := st.FinalizeMessage(ctx, streamMsg); err != nil {
		t.Fatalf("FinalizeMessage: %v", err)
	}
	gotStream, err := st.GetTopic(ctx, streamTp.ID)
	if err != nil || gotStream.LastMessagePreview != "最终搞定了" || gotStream.LastMessageSender != "斑斑" {
		t.Fatalf("FinalizeMessage preview mismatch: tp=%+v err=%v", gotStream, err)
	}

	// Upgrade backfill: clearing persisted columns + flag and reopening repopulates previews.
	if _, err := st.db.ExecContext(ctx, `UPDATE topics SET last_message_preview = '', last_message_sender = ''`); err != nil {
		t.Fatalf("clear previews: %v", err)
	}
	if err := st.SetSetting(ctx, settingTopicPreviewsBackfilledV1, ""); err != nil {
		t.Fatalf("clear backfill setting: %v", err)
	}
	if err := st.migrateTopicLastMessagePreviews(ctx); err != nil {
		t.Fatalf("migrateTopicLastMessagePreviews: %v", err)
	}
	reloadedGroup, err := st.GetTopic(ctx, groupTp.ID)
	if err != nil || reloadedGroup.LastMessagePreview != "第一行 第二行 已合入 main" || reloadedGroup.LastMessageSender != "Felix" {
		t.Fatalf("backfill mismatch: tp=%+v err=%v", reloadedGroup, err)
	}

	// Scale contract: 25 additional topics read previews directly from topics in <= 3 O(1) queries.
	ids := make([]string, 0, 25)
	for i := 0; i < 25; i++ {
		tp, err := st.CreateTopic(ctx, Topic{
			Title:       fmt.Sprintf("scale-grp-%d", i),
			ExternalKey: fmt.Sprintf("%sscale-%d", GroupTopicExternalKeyPrefix, i),
		}, nil)
		if err != nil {
			t.Fatalf("create scale group %d: %v", i, err)
		}
		ids = append(ids, tp.ID)
		for j := 0; j < 4; j++ {
			if _, err := st.CreateMessage(ctx, Message{
				TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderEvent,
				SenderName: "Peer", Content: fmt.Sprintf("msg-%d-%d", i, j), Status: StatusComplete,
			}); err != nil {
				t.Fatalf("seed scale msg %d-%d: %v", i, j, err)
			}
		}
	}
	qlog := wrapStoreWithQueryCounter(t, st)
	qlog.reset()
	scaleTopics, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics(scale): %v", err)
	}
	queries := qlog.snapshot()
	if len(queries) > 3 {
		t.Fatalf("expected <= 3 O(1) queries for ListTopics with persisted previews, got %d", len(queries))
	}
	scaleByID := make(map[string]Topic, len(scaleTopics))
	for _, tp := range scaleTopics {
		scaleByID[tp.ID] = tp
	}
	if got := scaleByID[ids[0]]; got.LastMessagePreview != "msg-0-3" || got.LastMessageSender != "Peer" {
		t.Fatalf("unexpected persisted preview result: %+v", got)
	}
}

func TestShortTopicIDGenerationAndPrefixResolution(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "short-topic-id.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	// 1. Newly created and imported topics default to 10-char lowercase hex IDs.
	created, err := st.CreateTopic(ctx, Topic{Title: "新短 ID 话题"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if len(created.ID) != ShortTopicIDLen || !IsGeneratedTopicID(created.ID) {
		t.Fatalf("expected 10-char generated topic ID, got %q", created.ID)
	}
	if _, err := st.CreateImportedTopic(ctx, Topic{Title: "导入话题", ExternalKey: "ext:import-short"}, nil); err != nil {
		t.Fatalf("create imported topic: %v", err)
	}
	imported, err := st.GetTopicByExternalKey(ctx, "ext:import-short")
	if err != nil || len(imported.ID) != ShortTopicIDLen || !IsGeneratedTopicID(imported.ID) {
		t.Fatalf("expected imported topic to get short ID, got %+v err=%v", imported, err)
	}

	// 2. IsGeneratedTopicID accepts both 10-char hex and legacy 36-char lowercase UUIDs, rejecting unsafe/arbitrary names.
	for _, tc := range []struct {
		id   string
		want bool
	}{
		{created.ID, true},
		{"0303603c-1be7-4a00-b9e7-386dcac07408", true},
		{"0303603C-1BE7-4A00-B9E7-386DCAC07408", false},
		{"0303603c1", false},
		{"0303603c123", false},
		{"0303603c1g", false},
		{"notes", false},
		{"my-project", false},
		{"../outside", false},
	} {
		if got := IsGeneratedTopicID(tc.id); got != tc.want {
			t.Errorf("IsGeneratedTopicID(%q) = %v, want %v", tc.id, got, tc.want)
		}
	}

	// 3. Seed legacy UUID, short custom ID, and colliding prefixes to verify ResolveTopicID.
	legacyUUID := "0303603c-1be7-4a00-b9e7-386dcac07408"
	for _, seed := range []Topic{
		{ID: legacyUUID, Title: "老 UUID 话题"},
		{ID: "t1", Title: "自定义极短 ID"},
		{ID: "deadbe0101", Title: "碰撞 A"},
		{ID: "deadbe0202", Title: "碰撞 B"},
		{ID: "deadbe0303", Title: "碰撞 C"},
		{ID: "deadbe0404", Title: "碰撞 D"},
		{ID: "deadbe0505", Title: "碰撞 E"},
		{ID: "deadbe0606", Title: "碰撞 F"},
	} {
		if _, err := st.CreateTopic(ctx, seed, nil); err != nil {
			t.Fatalf("seed %s: %v", seed.ID, err)
		}
	}

	for _, tc := range []struct {
		ref     string
		wantID  string
		wantErr error
	}{
		{created.ID, created.ID, nil},
		{created.ID[:6], created.ID, nil},
		{strings.ToUpper(created.ID[:7]), created.ID, nil},
		{legacyUUID, legacyUUID, nil},
		{"0303603c", legacyUUID, nil},
		{"030360", legacyUUID, nil},
		{"t1", "t1", nil},
		{"03036", "", ErrNotFound},     // < MinTopicIDPrefixLen
		{"030360%", "", ErrNotFound},   // unsafe wildcard char
		{"../030360", "", ErrNotFound}, // path traversal
		{"", "", ErrNotFound},
		{"deadbe", "", ErrAmbiguousTopicID},
		{"deadbe01", "deadbe0101", nil},
	} {
		got, err := st.ResolveTopicID(ctx, tc.ref)
		if tc.wantErr != nil {
			if !errors.Is(err, tc.wantErr) {
				t.Errorf("ResolveTopicID(%q): got (%q, %v), want err %v", tc.ref, got, err, tc.wantErr)
			}
			continue
		}
		if err != nil || got != tc.wantID {
			t.Errorf("ResolveTopicID(%q): got (%q, %v), want (%q, nil)", tc.ref, got, err, tc.wantID)
		}
	}

	// Verify ambiguous error exposes candidates and truncates above 5.
	_, err = st.ResolveTopicID(ctx, "deadbe")
	var ambErr *AmbiguousTopicIDError
	if !errors.As(err, &ambErr) || len(ambErr.Matches) != 5 || !ambErr.Truncated {
		t.Fatalf("expected truncated AmbiguousTopicIDError with 5 matches, got %#v (%v)", ambErr, err)
	}
	if !strings.Contains(ambErr.Error(), "deadbe0101 (碰撞 A)") || !strings.HasSuffix(ambErr.Error(), ", ...") {
		t.Fatalf("unexpected ambiguous error text: %q", ambErr.Error())
	}
}
