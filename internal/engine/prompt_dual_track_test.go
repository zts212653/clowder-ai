package engine

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func checkHistoryBudget(t *testing.T, r TurnPromptResult) {
	t.Helper()
	_, rest, ok := strings.Cut(r.Prompt, "[#")
	body, _, end := strings.Cut(rest, "\n[/对话历史]")
	if !ok || !end || utf8.RuneCountInString(body)+2 > maxHistoryRunes {
		t.Fatalf("missing or oversized history: %d", utf8.RuneCountInString(body)+2)
	}
}

func appendReports(msgs []store.Message, n int, agent string) []store.Message {
	for i := 0; i < n; i++ {
		seq := len(msgs) + 1
		msgs = append(msgs, store.Message{ID: fmt.Sprintf("report%d", seq), Seq: int64(seq), SenderType: store.SenderAgent, AgentID: agent, Status: store.StatusComplete, Content: strings.Repeat("文", 3800)})
	}
	return msgs
}

func TestHistoryDualCold(t *testing.T) {
	t.Parallel()
	for _, history := range [][]store.Message{nil, {{ID: "card", SenderType: store.SenderSystem, ApprovalID: "a"}}} {
		r := zhHistoryPrompt(t, history, store.Message{ID: "trigger"}, false, nil, maxHistoryRunes, maxPerMsgRunes)
		if len(r.DeliveredMessageIDs) != 1 || r.OmittedHistoryCount != 0 {
			t.Fatal(r.DeliveredMessageIDs)
		}
	}
	msgs := appendReports([]store.Message{{ID: "first", Seq: 1, SenderType: store.SenderUser, Content: "原始目标"}, {ID: "card", Seq: 2, SenderType: store.SenderSystem, ApprovalID: "approval"}, {ID: "receipt", Seq: 3, SenderType: store.SenderSystem, TriggerMessageID: "card", Content: "选定方案"}}, 35, "codex")
	r := zhHistoryPrompt(t, msgs, store.Message{ID: "trigger"}, false, nil, maxHistoryRunes, maxPerMsgRunes)
	checkHistoryBudget(t, r)
	if !strings.Contains(r.Prompt, "原始目标") || !strings.Contains(r.Prompt, "选定方案") || containsID(r.DeliveredMessageIDs, "card") || r.OmittedHistoryCount+len(r.DeliveredMessageIDs) != 38 {
		t.Fatal(r.DeliveredMessageIDs)
	}
}

func TestHistoryDualResume(t *testing.T) {
	t.Parallel()
	msgs := appendReports([]store.Message{{ID: "first", Seq: 1, SenderType: store.SenderUser, Content: strings.Repeat("旧", 1500)}}, 10, "codex")
	trigger := store.Message{ID: "trigger"}
	cold := zhHistoryPrompt(t, msgs, trigger, false, nil, maxHistoryRunes, maxPerMsgRunes)
	seen := map[string]bool{}
	for _, id := range cold.DeliveredMessageIDs {
		seen[id] = true
	}
	for i := 0; i < 3; i++ {
		r := zhHistoryPrompt(t, msgs, trigger, true, seen, maxHistoryRunes, maxPerMsgRunes)
		if len(r.DeliveredMessageIDs) != 1 || r.OmittedHistoryCount != 0 {
			t.Fatal(r.DeliveredMessageIDs)
		}
	}
	msgs = append(msgs, store.Message{ID: "new", Seq: 12, SenderType: store.SenderUser, Content: "新要求"})
	msgs = appendReports(msgs, 6, "claude")
	r := zhHistoryPrompt(t, msgs, trigger, true, seen, maxHistoryRunes, maxPerMsgRunes)
	if len(r.DeliveredMessageIDs) != 2 || !containsID(r.DeliveredMessageIDs, "new") {
		t.Fatal(r.DeliveredMessageIDs)
	}
}

func TestHistoryDualBurst(t *testing.T) {
	t.Parallel()
	msgs := []store.Message{{ID: "first", Seq: 1, SenderType: store.SenderUser, Content: strings.Repeat("头", 5000) + strings.Repeat("尾", 5000)}}
	for i := 1; i <= 30; i++ {
		msgs = append(msgs, store.Message{ID: fmt.Sprint(i), Seq: int64(i + 1), SenderType: store.SenderUser, Content: strings.Repeat("短", 500)})
	}
	msgs = appendReports(msgs, 10, "codex")
	r := zhHistoryPrompt(t, msgs, store.Message{ID: "trigger"}, false, nil, maxHistoryRunes, maxPerMsgRunes)
	checkHistoryBudget(t, r)
	if strings.Count(r.Prompt, "头") != 1050 || strings.Count(r.Prompt, "尾") != 450 || !containsID(r.DeliveredMessageIDs, "30") || containsID(r.DeliveredMessageIDs, "1") {
		t.Fatal(r.DeliveredMessageIDs)
	}
	_, body, _ := strings.Cut(r.Prompt, "[#")
	firstReport := strings.Index(body, "文")
	if firstReport < 0 {
		t.Fatal("missing main history")
	}
	end := strings.LastIndex(body[:firstReport], "\n\n[#")
	if end < 0 {
		t.Fatal("missing history separator")
	}
	humans := body[:end]
	if utf8.RuneCountInString(humans)+2 > 6000 {
		t.Fatal("human reserve exceeded")
	}
}

func TestHistoryDualReceipt(t *testing.T) {
	t.Parallel()
	e, st := setupTestEngine(t, nil)
	ctx := context.Background()
	tp := mustTopicTitle(t, st, "decision")
	card, err := e.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "方向"})
	if err != nil {
		t.Fatal(err)
	}
	note := strings.Repeat("批", 1999) + "末"
	_, err = e.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: card.ID, Decision: "choose", Option: card.Options[0].ID, Reason: note})
	if err != nil {
		t.Fatal(err)
	}
	e.Wait()
	saved, err := st.GetApproval(ctx, card.ID)
	if err != nil || saved.DecisionReason != note {
		t.Fatalf("saved note: %v", err)
	}
	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) < 2 || !strings.Contains(msgs[1].Content, note) {
		t.Fatal("incomplete receipt")
	}
	msgs = append(msgs, store.Message{ID: "event", Seq: 3, SenderType: store.SenderEvent, Content: strings.Repeat("外", 3000)}, store.Message{ID: "dm", Seq: 4, Channel: store.ChannelDM, SenderType: store.SenderUser, RecipientAgentID: "claude", Content: "私聊"})
	r := zhHistoryPrompt(t, appendReports(msgs, 10, "codex"), store.Message{ID: "trigger"}, false, nil, maxHistoryRunes, maxPerMsgRunes)
	if !strings.Contains(r.Prompt, note) || containsID(r.DeliveredMessageIDs, "event") || containsID(r.DeliveredMessageIDs, "dm") {
		t.Fatal(r.DeliveredMessageIDs)
	}
}

func TestHistoryDualLongConversationShortHumanLongAgent(t *testing.T) {
	t.Parallel()
	msgs := []store.Message{
		{ID: "first", Seq: 1, SenderType: store.SenderUser, Content: "初始核心目标：验证长程推导历史平衡"},
		{ID: "card", Seq: 2, SenderType: store.SenderSystem, ApprovalID: "ap-1"},
		{ID: "receipt", Seq: 3, SenderType: store.SenderSystem, TriggerMessageID: "card", Content: "拍板方案 B"},
	}
	seq := 4
	for i := 1; i <= 200; i++ {
		msgs = append(msgs,
			store.Message{ID: fmt.Sprintf("u%d", i), Seq: int64(seq), SenderType: store.SenderUser, Content: fmt.Sprintf("第%d轮简短指令：继续推进并核对结论", i)},
			store.Message{ID: fmt.Sprintf("a%d", i), Seq: int64(seq + 1), SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusComplete, Content: fmt.Sprintf("第%d轮详细推导结论：", i) + strings.Repeat("推", 2000)},
		)
		seq += 2
	}

	r := zhHistoryPrompt(t, msgs, store.Message{ID: "trigger", Seq: int64(seq)}, false, nil, maxHistoryRunes, maxPerMsgRunes)
	checkHistoryBudget(t, r)
	if !strings.Contains(r.Prompt, "初始核心目标") || !strings.Contains(r.Prompt, "拍板方案 B") {
		t.Fatalf("opening goal or approval receipt lost:\n%s", r.Prompt[:min(len(r.Prompt), 400)])
	}
	var humanCount, agentCount int
	for _, id := range r.DeliveredMessageIDs {
		switch {
		case strings.HasPrefix(id, "u"):
			humanCount++
		case strings.HasPrefix(id, "a"):
			agentCount++
		}
	}
	// Short human turns must not greedily burn the 6000-rune reserve on 100+ orphaned turns;
	// freed budget must carry a continuous tail of recent alternating human+agent turns.
	if humanCount > 15 {
		t.Fatalf("too many orphaned human turns (%d) crowded cold history; agentCount=%d", humanCount, agentCount)
	}
	if agentCount < 7 {
		t.Fatalf("expected >=7 recent agent replies preserved in 20k budget, got agentCount=%d humanCount=%d", agentCount, humanCount)
	}
	for i := 194; i <= 200; i++ {
		if !containsID(r.DeliveredMessageIDs, fmt.Sprintf("u%d", i)) || !containsID(r.DeliveredMessageIDs, fmt.Sprintf("a%d", i)) {
			t.Fatalf("missing recent alternating turn %d (delivered=%v)", i, r.DeliveredMessageIDs)
		}
	}
}
