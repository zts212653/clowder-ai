package engine

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func anchorTestMessage(t *testing.T, st *store.Store, topicID string, m store.Message) store.Message {
	t.Helper()
	m.TopicID = topicID
	if m.Status == "" {
		m.Status = store.StatusComplete
	}
	saved, err := st.CreateMessage(context.Background(), m)
	if err != nil {
		t.Fatalf("CreateMessage(%q): %v", m.Content, err)
	}
	return saved
}

func anchorTestDecision(
	t *testing.T,
	st *store.Store,
	topicID, title, chosen, reason, summary string,
	status store.ApprovalStatus,
) store.Approval {
	t.Helper()
	ctx := context.Background()
	created, err := st.CreateApproval(ctx, store.Approval{
		TopicID: topicID,
		Kind:    store.ApprovalKindDecision,
		Title:   title,
		Summary: summary,
		Options: []store.ApprovalOption{{ID: "opt", Label: chosen}},
	})
	if err != nil {
		t.Fatalf("CreateApproval(%q): %v", title, err)
	}
	if status == "" || status == store.ApprovalPending {
		return created
	}
	time.Sleep(2 * time.Millisecond)
	if status == store.ApprovalCanceled {
		canceled, _, cErr := st.CancelApprovalCAS(ctx, created.ID, "withdrawn")
		if cErr != nil {
			t.Fatalf("CancelApprovalCAS(%q): %v", title, cErr)
		}
		return canceled
	}
	settled, _, rErr := st.ResolveApprovalCAS(ctx, created.ID, status, chosen, reason, "用户")
	if rErr != nil {
		t.Fatalf("ResolveApprovalCAS(%q): %v", title, rErr)
	}
	return settled
}

func TestTopicAnchorPublicTurnRendering(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "话题热锚主路径")

	origin := anchorTestMessage(t, st, tp.ID, store.Message{
		SenderType: store.SenderUser, SenderName: "丰哥",
		Content: "原始目标：修复多轮讨论失忆，禁止偏移主线。",
	})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderAgent, AgentID: "codex", Content: "收到，开始定位。"})
	latestA := anchorTestMessage(t, st, tp.ID, store.Message{
		SenderType: store.SenderUser, SenderName: "丰哥",
		Content: "补充口径：先消除拍板附言腰斩。",
	})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderAgent, AgentID: "codex", Content: "已核对规格。"})
	latestB := anchorTestMessage(t, st, tp.ID, store.Message{
		SenderType: store.SenderUser, SenderName: "丰哥",
		Content: "最新要求：保持纯后端，不动界面。",
	})
	trigger := anchorTestMessage(t, st, tp.ID, store.Message{
		SenderType: store.SenderUser, SenderName: "丰哥",
		Content: "TRIGGER_ONLY_TOKEN_9281",
	})

	anchorTestDecision(t, st, tp.ID, "是否顺带改前端界面", "", "本轮纯后端，不动 UI", "", store.ApprovalRejected)
	time.Sleep(2 * time.Millisecond)
	anchorTestDecision(t, st, tp.ID, "已取消拍板", "某方案", "取消", "", store.ApprovalCanceled)
	time.Sleep(2 * time.Millisecond)
	anchorTestDecision(t, st, tp.ID, "无附言跳过项", "", "", "", store.ApprovalRejected)
	time.Sleep(2 * time.Millisecond)
	anchorTestDecision(t, st, tp.ID, "待处理拍板", "某方案", "等待", "", "")
	time.Sleep(2 * time.Millisecond)
	anchorTestDecision(t, st, tp.ID, "是否采用双轨历史保真槽", "按双轨方案推进", "优先保证早期人话不丢", "不该显示的摘要", store.ApprovalApproved)

	msgs := mustMessages(t, st, tp.ID)
	anchor := e.buildTopicAnchor(ctx, tp, msgs, trigger, false, i18n.LocaleZhCN)
	if got := utf8.RuneCountInString(anchor); got > maxAnchorRunes {
		t.Fatalf("anchor runes = %d, want <= %d:\n%s", got, maxAnchorRunes, anchor)
	}
	for _, want := range []string{
		"[话题热锚] 冲突裁决：新人工口径 / 已决拍板 > 原始诉求 #1",
		"拍板「是否采用双轨历史保真槽」→ 选定「按双轨方案推进」 · 附言：优先保证早期人话不丢",
		"拍板「是否顺带改前端界面」→ 拒绝 · 附言：本轮纯后端，不动 UI",
		"最新人话 #" + itoaSeq(latestB.Seq) + "：最新要求：保持纯后端，不动界面。",
		"最新人话 #" + itoaSeq(latestA.Seq) + "：补充口径：先消除拍板附言腰斩。",
		"原始诉求 #" + itoaSeq(origin.Seq) + "：原始目标：修复多轮讨论失忆，禁止偏移主线。",
	} {
		if !strings.Contains(anchor, want) {
			t.Errorf("anchor missing %q:\n%s", want, anchor)
		}
	}
	for _, banned := range []string{
		"不该显示的摘要", "已取消拍板", "无附言跳过项", "待处理拍板", "TRIGGER_ONLY_TOKEN_9281",
	} {
		if strings.Contains(anchor, banned) {
			t.Errorf("anchor should exclude %q:\n%s", banned, anchor)
		}
	}
	if strings.Count(anchor, "拍板「") != 2 {
		t.Errorf("anchor decision line count = %d, want 2:\n%s", strings.Count(anchor, "拍板「"), anchor)
	}
	if strings.Count(anchor, "原始目标：修复多轮讨论失忆") != 1 {
		t.Errorf("origin message must not be duplicated:\n%s", anchor)
	}
	headerAt := strings.Index(anchor, "[话题热锚]")
	decisionAt := strings.Index(anchor, "是否采用双轨历史保真槽")
	latestAt := strings.Index(anchor, "\n- 最新人话 #")
	originAt := strings.Index(anchor, "\n- 原始诉求 #")
	if !(headerAt == 0 && decisionAt > headerAt && latestAt > decisionAt && originAt > latestAt) {
		t.Errorf("anchor ordering wrong (header=%d decision=%d latest=%d origin=%d):\n%s", headerAt, decisionAt, latestAt, originAt, anchor)
	}
}

func itoaSeq(seq int64) string {
	if seq == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for seq > 0 {
		i--
		buf[i] = byte('0' + seq%10)
		seq /= 10
	}
	return string(buf[i:])
}

func TestTopicAnchorSummaryOnlyWhenNoNote(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "拍板摘要")
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "原始约定"})
	longSummary := strings.Repeat("摘", 200)
	anchorTestDecision(t, st, tp.ID, "无附言拍板", "方案甲", "", longSummary, store.ApprovalApproved)

	anchor := e.buildTopicAnchor(ctx, tp, mustMessages(t, st, tp.ID), store.Message{}, false, i18n.LocaleZhCN)
	wantSummary := clipAnchorText(longSummary, anchorSummaryRunes)
	if !strings.Contains(anchor, "选定「方案甲」 ("+wantSummary+")") {
		t.Errorf("anchor missing clipped summary %q:\n%s", wantSummary, anchor)
	}
	if strings.Contains(anchor, "附言：") {
		t.Errorf("summary-only decision must not render note label:\n%s", anchor)
	}
}

func TestTopicAnchorHardCapWithFiveLongDecisions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "热锚硬顶")
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "原始诉求" + strings.Repeat("始", 180)})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderAgent, AgentID: "codex", Content: strings.Repeat("中", 300)})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "最新人话" + strings.Repeat("新", 160)})

	titles := []string{"方案甲", "方案乙", "方案丙", "方案丁", "方案戊"}
	for _, tag := range titles {
		title := "决定" + tag + strings.Repeat("长", 80)
		chosen := "选项" + tag + strings.Repeat("选", 80)
		reason := "附言" + tag + strings.Repeat("言", 500)
		anchorTestDecision(t, st, tp.ID, title, chosen, reason, strings.Repeat("摘", 80), store.ApprovalApproved)
	}

	anchor := e.buildTopicAnchor(ctx, tp, mustMessages(t, st, tp.ID), store.Message{}, false, i18n.LocaleZhCN)
	if got := utf8.RuneCountInString(anchor); got > maxAnchorRunes {
		t.Fatalf("anchor runes = %d, want <= %d:\n%s", got, maxAnchorRunes, anchor)
	}
	if strings.Count(anchor, "拍板「") != 2 {
		t.Fatalf("anchor decision lines = %d, want 2:\n%s", strings.Count(anchor, "拍板「"), anchor)
	}
	if !strings.Contains(anchor, "决定方案戊") || !strings.Contains(anchor, "决定方案丁") {
		t.Errorf("anchor lost two newest decisions:\n%s", anchor)
	}
	for _, older := range []string{"决定方案甲", "决定方案乙", "决定方案丙"} {
		if strings.Contains(anchor, older) {
			t.Errorf("anchor kept older decision %q:\n%s", older, anchor)
		}
	}
	if !strings.Contains(anchor, "…") {
		t.Errorf("anchor should carry truncation markers:\n%s", anchor)
	}
}

func TestTopicAnchorSkipDMAndFriendTopics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(t.TempDir() + "/anchor-skip.db")
	if err != nil {
		t.Fatal(err)
	}
	e := New(st, nil)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "隔离"}, nil)
	if err != nil {
		_ = st.Close()
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "公开话题人话", Status: store.StatusComplete,
	})
	if err != nil {
		_ = st.Close()
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	if got := e.buildTopicAnchor(ctx, tp, []store.Message{msg}, store.Message{}, true, i18n.LocaleZhCN); got != "" {
		t.Fatalf("DM turn should skip anchor without queries, got:\n%s", got)
	}
	friendTP := tp
	friendTP.ExternalKey = store.FriendTopicExternalKey("dev-anchor")
	if got := e.buildTopicAnchor(ctx, friendTP, []store.Message{msg}, store.Message{}, false, i18n.LocaleZhCN); got != "" {
		t.Fatalf("friend topic should skip anchor without queries, got:\n%s", got)
	}

	e2, st2 := setupTestEngine(t, nil)
	tp2 := mustTopicTitle(t, st2, "公屏隔离")
	anchorTestMessage(t, st2, tp2.ID, store.Message{SenderType: store.SenderUser, Content: "公开原始诉求"})
	anchorTestDecision(t, st2, tp2.ID, "公屏拍板标题", "选定方案", "附言内容", "", store.ApprovalApproved)
	trigger := anchorTestMessage(t, st2, tp2.ID, store.Message{SenderType: store.SenderUser, Content: "DM 触发"})
	tr := &turnRunner{
		e: e2, ctx: ctx, agent: historyTestSelf(), tp: tp2, agentNames: historyTestNames(),
		task: queuedTask{topicID: tp2.ID, trigger: trigger}, channel: store.ChannelDM, turnLocale: i18n.LocaleZhCN,
	}
	res, _ := tr.preparePrompt("")
	if strings.Contains(res.Prompt, "[话题热锚]") || strings.Contains(res.Prompt, "公屏拍板标题") {
		t.Fatalf("DM preparePrompt rendered public anchor:\n%s", res.Prompt)
	}

	friendTP2 := mustTopic(t, st2, store.Topic{Title: "friend-topic", ExternalKey: store.FriendTopicExternalKey("dev-anchor-2")})
	anchorTestMessage(t, st2, friendTP2.ID, store.Message{SenderType: store.SenderUser, Content: "好友TEAM原始诉求"})
	anchorTestDecision(t, st2, friendTP2.ID, "好友拍板标题", "好友选定", "好友附言", "", store.ApprovalApproved)
	friendTrigger := anchorTestMessage(t, st2, friendTP2.ID, store.Message{SenderType: store.SenderUser, Content: "好友触发"})
	trFriend := &turnRunner{
		e: e2, ctx: ctx, agent: historyTestSelf(), tp: friendTP2, agentNames: historyTestNames(),
		task: queuedTask{topicID: friendTP2.ID, trigger: friendTrigger}, channel: store.ChannelPublic, turnLocale: i18n.LocaleZhCN,
	}
	resFriend, _ := trFriend.preparePrompt("")
	if strings.Contains(resFriend.Prompt, "[话题热锚]") || strings.Contains(resFriend.Prompt, "公屏拍板标题") {
		t.Fatalf("friend topic preparePrompt rendered anchor:\n%s", resFriend.Prompt)
	}
}

func TestTopicAnchorEnglishLocaleAndSubtopicSpawn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "subtopic-anchor")
	anchorTestMessage(t, st, tp.ID, store.Message{
		SenderType: store.SenderUser, Content: "spawn: investigate long-thread amnesia in parent topic",
	})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderAgent, AgentID: "codex", Content: "Started."})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "keep the backend-only scope"})
	trigger := anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "continue"})
	anchorTestDecision(t, st, tp.ID, "Use dual-track history", "Ship backend fix", "Keep early human constraints", "", store.ApprovalApproved)

	anchor := e.buildTopicAnchor(ctx, tp, mustMessages(t, st, tp.ID), trigger, false, i18n.LocaleEn)
	for _, want := range []string{
		"[Topic Hot Anchor] Conflict rule:",
		"- Decision \"Use dual-track history\" → chose \"Ship backend fix\" · Note: Keep early human constraints",
		"- Latest human #",
		"keep the backend-only scope",
		"- Original request #",
		"spawn: investigate long-thread amnesia in parent topic",
	} {
		if !strings.Contains(anchor, want) {
			t.Errorf("en anchor missing %q:\n%s", want, anchor)
		}
	}
	for _, zh := range []string{"话题热锚", "拍板", "原始诉求", "最新人话", "附言"} {
		if strings.Contains(anchor, zh) {
			t.Errorf("en anchor leaked zh template %q:\n%s", zh, anchor)
		}
	}
	if strings.Contains(anchor, "continue") {
		t.Errorf("en anchor leaked trigger content:\n%s", anchor)
	}
}

func TestTopicAnchorEmptyAndSystemOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	tp := mustTopicTitle(t, st, "空话题")
	if got := e.buildTopicAnchor(ctx, tp, nil, store.Message{}, false, i18n.LocaleZhCN); got != "" {
		t.Fatalf("empty topic anchor = %q, want empty", got)
	}
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderSystem, Content: "系统消息"})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderAgent, AgentID: "codex", Content: "成员输出"})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderSchedule, Content: "定时任务"})
	if got := e.buildTopicAnchor(ctx, tp, mustMessages(t, st, tp.ID), store.Message{}, false, i18n.LocaleZhCN); got != "" {
		t.Fatalf("system-only anchor = %q, want empty", got)
	}
}

func TestClipAnchorTextHeadTail70(t *testing.T) {
	t.Parallel()
	input := strings.Repeat("头", 100) + strings.Repeat("尾", 100)
	clipped := clipAnchorText(input, 20)
	if got := utf8.RuneCountInString(clipped); got != 20 {
		t.Fatalf("clipped runes = %d, want 20: %q", got, clipped)
	}
	if !strings.HasPrefix(clipped, strings.Repeat("头", 13)) || !strings.HasSuffix(clipped, strings.Repeat("尾", 6)) || !strings.Contains(clipped, "…") {
		t.Fatalf("unexpected 70/30 split: %q", clipped)
	}
	if got := clipAnchorText("short", 20); got != "short" {
		t.Fatalf("short text changed: %q", got)
	}
	if got := clipAnchorText("abcdef", 1); got != "…" {
		t.Fatalf("single rune clip = %q", got)
	}
}

func TestTopicAnchorInjectionOrderEndlessAndNoSeenPollution(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e, st := setupTestEngine(t, nil)
	tp := mustTopic(t, st, store.Topic{
		Title:       "无穷模式锚点",
		LeadAgentID: "claude",
		EndlessMode: true,
		EndlessGoal: "目标：守住主线不跑偏",
	})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "原始目标：定位多轮讨论失忆"})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderAgent, AgentID: "codex", Content: "收到"})
	anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "补充：先修拍板附言"})
	trigger := anchorTestMessage(t, st, tp.ID, store.Message{SenderType: store.SenderUser, Content: "TRIGGER_ONLY_TOKEN_9281"})
	decision := anchorTestDecision(t, st, tp.ID, "采用双轨方案", "按推荐推进", "别丢早期人话", "", store.ApprovalApproved)

	msgs := mustMessages(t, st, tp.ID)
	anchor := e.buildTopicAnchor(ctx, tp, msgs, trigger, false, i18n.LocaleZhCN)
	if strings.Contains(anchor, "TRIGGER_ONLY_TOKEN_9281") {
		t.Fatalf("anchor repeated trigger content:\n%s", anchor)
	}
	seen, err := st.ListSeenMessageIDs(ctx, tp.ID, "claude")
	if err != nil {
		t.Fatal(err)
	}
	if len(seen) != 0 {
		t.Fatalf("anchor polluted seen IDs: %v", seen)
	}
	tr := &turnRunner{
		e: e, ctx: ctx, agent: historyTestSelf(), tp: tp, agentNames: historyTestNames(),
		task: queuedTask{topicID: tp.ID, trigger: trigger}, channel: store.ChannelPublic, turnLocale: i18n.LocaleZhCN,
		exhaustedPeers: []ExhaustedPeerHint{{AgentID: "codex", DisplayName: "Codex", Reason: "额度已耗尽"}},
	}
	goalPrefix := formatEndlessGoalPrefixForTurn(tp, tr.agent, false, i18n.LocaleZhCN)
	if goalPrefix == "" {
		t.Fatal("expected endless goal prefix")
	}
	quotaNotice := FormatExhaustedPeersNotice(tr.exhaustedPeers, i18n.LocaleZhCN)
	if quotaNotice == "" {
		t.Fatal("expected quota notice")
	}
	for _, sess := range []string{"", "sess-anchor"} {
		res, _ := tr.preparePrompt(sess)
		if !strings.HasPrefix(res.Prompt, goalPrefix) {
			t.Fatalf("sess=%q prompt must start with endless goal:\n%s", sess, res.Prompt)
		}
		goalAt := strings.Index(res.Prompt, goalPrefix)
		anchorAt := strings.Index(res.Prompt, "[话题热锚]")
		quotaAt := strings.Index(res.Prompt, quotaNotice)
		historyAt := strings.Index(res.Prompt, "[对话历史")
		if !(goalAt == 0 && anchorAt > goalAt && quotaAt > anchorAt && historyAt > quotaAt) {
			t.Fatalf("sess=%q injection order wrong (goal=%d anchor=%d quota=%d history=%d):\n%s",
				sess, goalAt, anchorAt, quotaAt, historyAt, res.Prompt)
		}
		for _, want := range []string{"采用双轨方案", "按推荐推进", "别丢早期人话", "原始目标：定位多轮讨论失忆"} {
			if !strings.Contains(res.Prompt[anchorAt:historyAt], want) {
				t.Errorf("sess=%q anchor missing %q:\n%s", sess, want, res.Prompt[anchorAt:historyAt])
			}
		}
		if strings.Contains(res.Prompt[anchorAt:quotaAt], "TRIGGER_ONLY_TOKEN_9281") {
			t.Errorf("sess=%q anchor repeated trigger:\n%s", sess, res.Prompt[anchorAt:quotaAt])
		}
		if containsID(res.DeliveredMessageIDs, decision.ID) {
			t.Errorf("sess=%q delivered IDs polluted by decision ID: %v", sess, res.DeliveredMessageIDs)
		}
	}
	seenAfter, err := st.ListSeenMessageIDs(ctx, tp.ID, "claude")
	if err != nil {
		t.Fatal(err)
	}
	if len(seenAfter) != 0 {
		t.Fatalf("preparePrompt must not mark anchor content seen: %v", seenAfter)
	}
}
