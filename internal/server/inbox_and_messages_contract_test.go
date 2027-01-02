package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPInboxAttentionTopicsAndResponseShape(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	proj, err := st.EnsureProject(ctx, "demo", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	for i := 0; i < 40; i++ {
		status := store.TopicIdle
		if i == 5 {
			status = store.TopicNeedsReply
		} else if i == 25 {
			status = store.TopicError
		}
		tp, err := st.CreateTopic(ctx, store.Topic{
			Title: fmt.Sprintf("T-%02d", i), Status: status, LeadAgentID: "antigravity",
		}, []string{proj.ID})
		if err != nil {
			t.Fatalf("create topic %d: %v", i, err)
		}
		if status != store.TopicIdle {
			if _, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
				AgentID: "codex", Content: "please check", Status: store.StatusComplete,
			}); err != nil {
				t.Fatalf("create msg: %v", err)
			}
		}
	}
	if _, err := st.CreateTopic(ctx, store.Topic{
		Title: "Archived Needs Reply", Status: store.TopicNeedsReply, Archived: true,
	}, []string{proj.ID}); err != nil {
		t.Fatalf("create archived: %v", err)
	}

	var out struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
		AttentionTopics  []store.Topic    `json:"attentionTopics"`
	}
	getJSON(t, h, "/api/v1/inbox", &out)
	if len(out.AttentionTopics) != 2 {
		t.Fatalf("expected 2 attention topics, got %d: %+v", len(out.AttentionTopics), out.AttentionTopics)
	}
	for _, tp := range out.AttentionTopics {
		if tp.Archived || len(tp.Projects) != 1 || tp.Projects[0].ID != proj.ID || tp.UnreadCount != 1 || len(tp.ParticipantAgentIDs) != 2 {
			t.Fatalf("unexpected attention topic shape: %+v", tp)
		}
	}
}

func TestHTTPInboxAttentionMessageTargets(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)

	// 1. Ping topic: selects latest public ping_reason message (ignoring DM & later plain replies).
	tpPing, err := st.CreateTopic(ctx, store.Topic{
		Title: "Ping Topic", Status: store.TopicNeedsReply, NeedsReplyNote: "Codex @了你：请确认方案", LeadAgentID: "antigravity",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	pingMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpPing.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "codex", Content: "请拍板方案 A/B", PingReason: "请确认方案", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range []store.Message{
		{TopicID: tpPing.ID, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "claude", Content: "dm", PingReason: "should-ignore-dm", Status: store.StatusComplete},
		{TopicID: tpPing.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "antigravity", Content: "sibling reply without ping", Status: store.StatusComplete},
	} {
		if _, err := st.CreateMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}

	// 2. Error topic: selects latest public error message (ignoring older ping_reason).
	tpErr, err := st.CreateTopic(ctx, store.Topic{
		Title: "Error Topic", Status: store.TopicError, StatusNote: "执行失败", LeadAgentID: "antigravity",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpErr.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "codex", Content: "earlier ping", PingReason: "old ping", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	errMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpErr.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "claude", ErrorText: "boom", Status: store.StatusError,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 3. External notify event topic: selects the event message marked as needs_reply.
	tpEvt, err := st.CreateTopic(ctx, store.Topic{
		Title: "Event Topic", Status: store.TopicNeedsReply, NeedsReplyNote: "磁盘告警",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	evtMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tpEvt.ID, Channel: store.ChannelPublic, SenderType: store.SenderEvent,
		Content: "disk 95%", RoutingNote: "已标为等你回复", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	var out struct {
		AttentionTopics []store.Topic `json:"attentionTopics"`
	}
	getJSON(t, srv.Handler(), "/api/v1/inbox", &out)
	byID := make(map[string]store.Topic, len(out.AttentionTopics))
	for _, tp := range out.AttentionTopics {
		byID[tp.ID] = tp
	}
	if got := byID[tpPing.ID]; got.AttentionMessageID != pingMsg.ID || got.AttentionAgentID != "codex" {
		t.Fatalf("ping target = (%q, %q), want (%q, codex)", got.AttentionMessageID, got.AttentionAgentID, pingMsg.ID)
	}
	if got := byID[tpErr.ID]; got.AttentionMessageID != errMsg.ID || got.AttentionAgentID != "claude" {
		t.Fatalf("error target = (%q, %q), want (%q, claude)", got.AttentionMessageID, got.AttentionAgentID, errMsg.ID)
	}
	if got := byID[tpEvt.ID]; got.AttentionMessageID != evtMsg.ID || got.AttentionAgentID != "" {
		t.Fatalf("event target = (%q, %q), want (%q, '')", got.AttentionMessageID, got.AttentionAgentID, evtMsg.ID)
	}

	if gotPing, err := st.GetTopic(ctx, tpPing.ID); err != nil || gotPing.AttentionMessageID != pingMsg.ID || gotPing.AttentionAgentID != "codex" {
		t.Fatalf("GetTopic ping mismatch: %+v (err=%v)", gotPing, err)
	}
}

func TestHTTPInboxExcludesCatGroupAttentionAndReadClearsGroupAttention(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "mock", Available: true,
	})
	h := srv.Handler()

	// 1. Cat-group topics in needs_reply and error states stay out of inbox attentionTopics.
	grpPing, err := st.CreateTopic(ctx, store.Topic{
		Title: "猫猫观察局", ExternalKey: store.GroupTopicExternalKey("rg_ping_1"),
		Status: store.TopicNeedsReply, NeedsReplyNote: "斑斑 @了你：请确认是否发群", StatusNote: "斑斑 @了你：请确认是否发群",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	m1, err := st.CreateMessage(ctx, store.Message{
		TopicID: grpPing.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "antigravity", Content: "已请主人确认", PingReason: "请确认是否发群", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := st.CreateMessage(ctx, store.Message{
		TopicID: grpPing.ID, Channel: store.ChannelPublic, SenderType: store.SenderEvent,
		Content: "后续群消息", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	grpErr, err := st.CreateTopic(ctx, store.Topic{
		Title: "猫猫报错群", ExternalKey: store.GroupTopicExternalKey("rg_err_1"),
		Status: store.TopicError, StatusNote: "执行失败",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 2. Regular topic stays in inbox and is NOT auto-cleared by MarkTopicRead.
	regTopic, err := st.CreateTopic(ctx, store.Topic{
		Title: "常规工作话题", Status: store.TopicNeedsReply, NeedsReplyNote: "砚砚 @了你：请拍板",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: regTopic.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "codex", Content: "请拍板", PingReason: "请拍板", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// 3. Structured approval inside cat group still surfaces in pendingApprovals.
	apr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: grpPing.ID, FromAgentID: "antigravity", Kind: store.ApprovalKindDecision,
		Title: "是否允许分享本机用量？", Options: []store.ApprovalOption{{ID: "yes", Label: "允许"}, {ID: "no", Label: "拒绝"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	var inboxOut struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		AttentionTopics  []store.Topic    `json:"attentionTopics"`
	}
	getJSON(t, h, "/api/v1/inbox", &inboxOut)
	if len(inboxOut.AttentionTopics) != 1 || inboxOut.AttentionTopics[0].ID != regTopic.ID {
		t.Fatalf("expected only regular topic in attentionTopics, got %+v", inboxOut.AttentionTopics)
	}
	if len(inboxOut.PendingApprovals) != 1 || inboxOut.PendingApprovals[0].ID != apr.ID {
		t.Fatalf("expected group structured approval preserved in pendingApprovals, got %+v", inboxOut.PendingApprovals)
	}

	// 4. Partial read on cat group keeps needs_reply intact.
	var afterPartial, afterFull, afterErrRead, afterReg store.Topic
	postJSON(t, h, "/api/v1/topics/"+grpPing.ID+"/read", fmt.Sprintf(`{"upToSeq":%d}`, m1.Seq), http.StatusOK, &afterPartial)
	if afterPartial.UnreadCount == 0 || afterPartial.Status != store.TopicNeedsReply {
		t.Fatalf("partial group read should keep needs_reply, got status=%s unread=%d", afterPartial.Status, afterPartial.UnreadCount)
	}

	// 5. Full read on cat group clears needs_reply without bumping updatedAt; approval remains pending.
	beforeRead, err := st.GetTopic(ctx, grpPing.ID)
	if err != nil {
		t.Fatal(err)
	}
	postJSON(t, h, "/api/v1/topics/"+grpPing.ID+"/read", `{}`, http.StatusOK, &afterFull)
	if afterFull.Status != store.TopicIdle || afterFull.NeedsReplyNote != "" || afterFull.StatusNote != "" {
		t.Fatalf("full group read did not clear attention: status=%s note=%q (m2.seq=%d)", afterFull.Status, afterFull.NeedsReplyNote, m2.Seq)
	}
	if !afterFull.UpdatedAt.Equal(beforeRead.UpdatedAt) {
		t.Fatalf("group read clear bumped updatedAt: before=%v after=%v", beforeRead.UpdatedAt, afterFull.UpdatedAt)
	}
	if gotApr, err := st.GetApproval(ctx, apr.ID); err != nil || gotApr.Status != store.ApprovalPending {
		t.Fatalf("group approval should stay pending, got %+v err=%v", gotApr, err)
	}

	// 6. Cat group with 0 unread and error status clears on read.
	postJSON(t, h, "/api/v1/topics/"+grpErr.ID+"/read", `{}`, http.StatusOK, &afterErrRead)
	if afterErrRead.Status != store.TopicIdle || afterErrRead.StatusNote != "" {
		t.Fatalf("group error did not clear on read: %+v", afterErrRead)
	}

	// 7. Regular topic full read preserves needs_reply.
	postJSON(t, h, "/api/v1/topics/"+regTopic.ID+"/read", `{}`, http.StatusOK, &afterReg)
	if afterReg.Status != store.TopicNeedsReply || afterReg.NeedsReplyNote == "" {
		t.Fatalf("regular topic read must keep needs_reply: %+v", afterReg)
	}
}

func TestHTTPListMessagesSQLPaginationAndDMFiltering(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "DM Flood Pagination"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// seq 1: DM, seq 2: public, seq 3: public, seq 4..8: 5 DMs, seq 9: public (with long thinking/tool output)
	channels := []store.MessageChannel{
		store.ChannelDM,
		store.ChannelPublic,
		store.ChannelPublic,
		store.ChannelDM, store.ChannelDM, store.ChannelDM, store.ChannelDM, store.ChannelDM,
		store.ChannelPublic,
	}
	for i, ch := range channels {
		msg := store.Message{
			TopicID: tp.ID, Channel: ch, SenderType: store.SenderAgent,
			AgentID: "antigravity", Content: fmt.Sprintf("m-%d", i+1), Status: store.StatusComplete,
		}
		if i == len(channels)-1 {
			msg.Thinking = strings.Repeat("t", 2000)
			msg.ToolEvents = []store.ToolEvent{{ID: "te-1", Type: "tool_result", ToolName: "bash", Output: strings.Repeat("x", 1000)}}
		}
		if _, err := st.CreateMessage(ctx, msg); err != nil {
			t.Fatalf("create msg %d: %v", i+1, err)
		}
	}

	// Page 1: compact=1&limit=2 skips 5 trailing DMs, returns public seq [3, 9] with hasMore=true,
	// and compacts oversized thinking/tool outputs.
	var p1, p2 struct {
		Messages  []store.Message `json:"messages"`
		HasMore   bool            `json:"hasMore"`
		OldestSeq int64           `json:"oldestSeq"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=2", &p1)
	if len(p1.Messages) != 2 || p1.Messages[0].Seq != 3 || p1.Messages[1].Seq != 9 || !p1.HasMore || p1.OldestSeq != 3 {
		t.Fatalf("unexpected page1: %+v", p1)
	}
	if len(p1.Messages[1].Thinking) > 1205 || len(p1.Messages[1].ToolEvents) != 1 || len(p1.Messages[1].ToolEvents[0].Output) > 405 {
		t.Fatalf("compact=1 failed to truncate thinking/tool output: thinking=%d toolOut=%d",
			len(p1.Messages[1].Thinking), len(p1.Messages[1].ToolEvents[0].Output))
	}

	// Page 2: beforeSeq=3 returns public seq [2] with hasMore=false (seq 1 is DM).
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=2&beforeSeq=3", &p2)
	if len(p2.Messages) != 1 || p2.Messages[0].Seq != 2 || p2.HasMore || p2.OldestSeq != 2 {
		t.Fatalf("unexpected page2: %+v", p2)
	}

	// Backward compatibility: omitting limit/beforeSeq/compact returns all 9 messages and omits hasMore.
	var fullRaw map[string]any
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", &fullRaw)
	if _, hasKey := fullRaw["hasMore"]; hasKey {
		t.Fatalf("expected hasMore omitted for legacy full list, got %v", fullRaw["hasMore"])
	}
	if msgsAny, _ := fullRaw["messages"].([]any); len(msgsAny) != len(channels) {
		t.Fatalf("expected %d messages for full list, got %d", len(channels), len(msgsAny))
	}

	// Non-existent topic returns 404.
	doJSON(t, h, http.MethodGet, "/api/v1/topics/nonexistent-topic-id/messages?limit=10", nil, http.StatusNotFound, nil)
}

func TestHTTPListEndpointsLimitAndPaginationBudget(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	proj, err := st.EnsureProject(ctx, "budget-proj", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Budget Topic"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 120; i++ {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
			AgentID: "antigravity", Content: fmt.Sprintf("budget_needle message #%03d", i), Status: store.StatusComplete,
		}); err != nil {
			t.Fatalf("create msg %d: %v", i, err)
		}
	}
	for i := 0; i < 60; i++ {
		if _, _, err := st.PublishWork(ctx, store.PublishWorkParams{
			Slug: fmt.Sprintf("budget-work-%03d", i), Title: fmt.Sprintf("Budget Work %03d", i),
			Kind: store.WorkKindHTML, TopicID: tp.ID, TopicTitle: tp.Title, ProjectName: proj.Name,
			AgentID: "antigravity", AgentName: "Banban", FileName: "index.html", MimeType: "text/html; charset=utf-8",
		}, func(workID string, version int) (string, int64, error) {
			return fmt.Sprintf("%s/v%d/index.html", workID, version), 32, nil
		}); err != nil {
			t.Fatalf("publish work %d: %v", i, err)
		}
	}

	var msgResp struct {
		Messages []store.Message `json:"messages"`
		HasMore  bool            `json:"hasMore"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages?compact=1&limit=15", &msgResp)
	if len(msgResp.Messages) != 15 || !msgResp.HasMore {
		t.Fatalf("expected 15 messages with hasMore=true, got len=%d hasMore=%v", len(msgResp.Messages), msgResp.HasMore)
	}

	var worksResp struct {
		Works []store.Work `json:"works"`
	}
	getJSON(t, h, "/api/v1/works?limit=10", &worksResp)
	if len(worksResp.Works) != 10 {
		t.Fatalf("expected 10 works for limit=10, got %d", len(worksResp.Works))
	}

	var searchResp, searchDefResp store.SearchResult
	getJSON(t, h, "/api/v1/search?q=budget_needle&limit=12", &searchResp)
	if len(searchResp.Messages) != 12 {
		t.Fatalf("expected 12 search hits for limit=12, got %d", len(searchResp.Messages))
	}
	getJSON(t, h, "/api/v1/search?q=budget_needle", &searchDefResp)
	if len(searchDefResp.Messages) > 30 || len(searchDefResp.Messages) == 0 {
		t.Fatalf("expected default search limit in (0, 30], got %d", len(searchDefResp.Messages))
	}
}

func TestListMessagesStepsSummaryAndDetailContract(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Heavy Steps Topic"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	otherTopic, err := st.CreateTopic(ctx, store.Topic{Title: "Other Topic"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	bigInput := `{"CommandLine":"` + strings.Repeat("echo hello; ", 800) + `"}`
	bigOutput := strings.Repeat("stdout line\n", 1200)
	bigThinking := strings.Repeat("deep reasoning thought ", 80)
	bigToolName := "set -e\n" + strings.Repeat("echo script_line\n", 120)
	exitZero := 0
	ts := time.Now().UTC().Truncate(time.Second)

	doneMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "antigravity", Content: "Done prose reply", Thinking: bigThinking, Status: store.StatusComplete,
		ToolEvents: []store.ToolEvent{
			{ID: "th-1", Type: "thinking", ToolName: "Thinking", Output: bigThinking, DurationMS: 420, Timestamp: ts},
			{ID: "t-1", Type: "tool_use", ToolName: "run_command", Input: bigInput, Status: "ok", TextOffset: 0, Timestamp: ts},
			{
				ID: "t-1", Type: "tool_result", ToolName: "run_command", Output: bigOutput, Status: "ok",
				ExitCode: &exitZero, DurationMS: 1250,
				Images:    []store.ToolImage{{URL: "/api/v1/topics/" + tp.ID + "/attachments/timg_abc", Name: "shot.png"}},
				Timestamp: ts.Add(time.Second),
			},
			{ID: "t-1b", Type: "tool_use", ToolName: "run_command", Input: `{"cmd":"ls"}`, Status: "pending", TextOffset: 0, Timestamp: ts.Add(1100 * time.Millisecond)},
			{ID: "t-1b", Type: "tool_result", ToolName: "run_command", Output: "ok", Status: "ok", ExitCode: &exitZero, DurationMS: 100, Timestamp: ts.Add(1200 * time.Millisecond)},
			{ID: "t-2", Type: "tool_use", ToolName: bigToolName, Status: "ok", Timestamp: ts.Add(1500 * time.Millisecond)},
			{ID: "st-1", Type: "steer", ToolName: "steer", Input: "用户", Output: "改下方案", RefMessageID: "ref-1", TextOffset: 5, Timestamp: ts.Add(2 * time.Second)},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	liveMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "antigravity", Content: "Streaming...", Status: store.StatusStreaming,
		ToolEvents: []store.ToolEvent{
			{ID: "live-1", Type: "tool_use", ToolName: "run_command", Input: `{"command":"make test"}`, Output: "live tail", Status: "pending", Timestamp: ts},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	recFull := getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages?limit=20", nil)
	var sumResp struct {
		Messages []store.Message `json:"messages"`
	}
	recSummary := getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages?limit=20&steps=summary", &sumResp)
	if recSummary.Body.Len() >= recFull.Body.Len()/4 {
		t.Fatalf("expected summary (%d bytes) << full (%d bytes)", recSummary.Body.Len(), recFull.Body.Len())
	}
	if len(sumResp.Messages) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(sumResp.Messages))
	}

	gotDone := sumResp.Messages[0]
	if !gotDone.ToolEventsSlimmed || len(gotDone.ToolEvents) != 4 {
		t.Fatalf("unexpected slimmed done message (want 4 aggregated events): %+v", gotDone.ToolEvents)
	}
	// Block 0: thinking placeholder carries exact wall-clock span [ts-250ms, ts+1500ms] = 1750ms.
	if gotDone.ToolEvents[0].Type != "thinking" || gotDone.ToolEvents[0].Output != "…" || gotDone.ToolEvents[0].DurationMS != 1750 {
		t.Fatalf("expected thinking summary with exact block span 1750ms, got %+v", gotDone.ToolEvents[0])
	}
	// Both paired run_command calls collapse into 1 summary tool_result with count=2 and preserved image.
	if gotDone.ToolEvents[1].Type != "tool_result" || gotDone.ToolEvents[1].ToolName != "run_command" ||
		gotDone.ToolEvents[1].Count != 2 || gotDone.ToolEvents[1].Input != "" || gotDone.ToolEvents[1].Output != "" ||
		len(gotDone.ToolEvents[1].Images) != 1 {
		t.Fatalf("expected aggregated run_command summary with count=2 & image, got %+v", gotDone.ToolEvents[1])
	}
	if gotDone.ToolEvents[2].Type != "tool_result" || len(gotDone.ToolEvents[2].ToolName) > 80 {
		t.Fatalf("expected oversized toolName truncated, got %+v", gotDone.ToolEvents[2])
	}
	if gotDone.ToolEvents[3].Type != "steer" || gotDone.ToolEvents[3].Input != "用户" || gotDone.ToolEvents[3].Output != "改下方案" || gotDone.ToolEvents[3].RefMessageID != "ref-1" {
		t.Fatalf("expected steer event intact, got %+v", gotDone.ToolEvents[3])
	}

	// compact=1&steps=summary must combine DM/image stripping with block-level summary slimming (never inflate).
	var compactSumResp struct {
		Messages []store.Message `json:"messages"`
	}
	recCompactSummary := getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages?limit=20&steps=summary&compact=1", &compactSumResp)
	if recCompactSummary.Body.Len() > recSummary.Body.Len() {
		t.Fatalf("expected compact=1&steps=summary (%d) <= steps=summary (%d)", recCompactSummary.Body.Len(), recSummary.Body.Len())
	}
	if len(compactSumResp.Messages) != 2 || !compactSumResp.Messages[0].ToolEventsSlimmed || len(compactSumResp.Messages[0].ToolEvents[1].Images) != 0 {
		t.Fatalf("expected compact+summary slimmed with images stripped, got %+v", compactSumResp.Messages)
	}

	gotLive := sumResp.Messages[1]
	if gotLive.ID != liveMsg.ID || gotLive.ToolEventsSlimmed || len(gotLive.ToolEvents) != 1 || gotLive.ToolEvents[0].Input == "" || gotLive.ToolEvents[0].Output != "live tail" {
		t.Fatalf("expected streaming tool event intact, got %+v", gotLive)
	}

	// Detail endpoint returns full thinking and toolEvents; cross-topic & unknown IDs return 404.
	var detailResp struct {
		MessageID  string            `json:"messageId"`
		Thinking   string            `json:"thinking"`
		ToolEvents []store.ToolEvent `json:"toolEvents"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages/"+doneMsg.ID+"/steps", &detailResp)
	if detailResp.MessageID != doneMsg.ID || detailResp.Thinking != bigThinking ||
		len(detailResp.ToolEvents) != 7 || detailResp.ToolEvents[1].Input != bigInput ||
		detailResp.ToolEvents[2].Output != bigOutput || detailResp.ToolEvents[5].ToolName != bigToolName {
		t.Fatalf("unexpected detail response: id=%s thinkingLen=%d events=%d", detailResp.MessageID, len(detailResp.Thinking), len(detailResp.ToolEvents))
	}
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+otherTopic.ID+"/messages/"+doneMsg.ID+"/steps", nil, http.StatusNotFound, nil)
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/messages/no-such-msg/steps", nil, http.StatusNotFound, nil)
}

func TestGetInboxPendingOnlySkipsHandledApprovals(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Pending Attention", Status: store.TopicNeedsReply}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "test.pending", Title: "Need OK", Status: store.ApprovalPending,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "test.done", Title: "Old Handled", Status: store.ApprovalApproved,
	}); err != nil {
		t.Fatal(err)
	}

	var fullResp, pendingResp struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
		AttentionTopics  []store.Topic    `json:"attentionTopics"`
	}
	getJSON(t, h, "/api/v1/inbox", &fullResp)
	if len(fullResp.PendingApprovals) != 1 || len(fullResp.HandledApprovals) != 1 || len(fullResp.AttentionTopics) != 1 {
		t.Fatalf("unexpected full inbox: pending=%d handled=%d attention=%d", len(fullResp.PendingApprovals), len(fullResp.HandledApprovals), len(fullResp.AttentionTopics))
	}
	getJSON(t, h, "/api/v1/inbox?pendingOnly=1", &pendingResp)
	if len(pendingResp.PendingApprovals) != 1 || len(pendingResp.HandledApprovals) != 0 || len(pendingResp.AttentionTopics) != 1 {
		t.Fatalf("unexpected pendingOnly inbox: pending=%d handled=%d attention=%d", len(pendingResp.PendingApprovals), len(pendingResp.HandledApprovals), len(pendingResp.AttentionTopics))
	}
}

func TestListTopicsSlimDeduplicatesProjectsAndOmitsPreview(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	proj, err := st.EnsureProject(ctx, "demo-repo", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		tp, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprintf("T%d", i)}, []string{proj.ID})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
			SenderName: "Alice", Content: strings.Repeat("hello preview ", 8), Status: store.StatusComplete,
		}); err != nil {
			t.Fatal(err)
		}
	}

	var fullResp struct {
		Topics []store.Topic `json:"topics"`
	}
	recFull := getJSON(t, h, "/api/v1/topics", &fullResp)
	if len(fullResp.Topics) != 3 || fullResp.Topics[0].LastMessagePreview == "" || len(fullResp.Topics[0].Projects) != 1 {
		t.Fatalf("expected full topics with preview and nested projects, got %+v", fullResp.Topics)
	}

	var slimResp struct {
		Topics   []map[string]any `json:"topics"`
		Projects []store.Project  `json:"projects"`
	}
	recSlim := getJSON(t, h, "/api/v1/topics?slim=1", &slimResp)
	if len(slimResp.Topics) != 3 || len(slimResp.Projects) != 1 || slimResp.Projects[0].ID != proj.ID {
		t.Fatalf("expected 3 slim topics + 1 deduplicated project, got topics=%d projects=%d", len(slimResp.Topics), len(slimResp.Projects))
	}
	for _, tp := range slimResp.Topics {
		for _, omitted := range []string{"lastMessagePreview", "lastMessageSender", "projects", "endlessMode", "freshLoopMode", "pinned", "muted", "archived"} {
			if _, exists := tp[omitted]; exists {
				t.Fatalf("expected %q omitted in slim topic wire, got %+v", omitted, tp)
			}
		}
		pids, _ := tp["projectIds"].([]any)
		if len(pids) != 1 || pids[0] != proj.ID {
			t.Fatalf("unexpected slim topic projectIds: %+v", tp["projectIds"])
		}
	}
	if recSlim.Body.Len() >= recFull.Body.Len() {
		t.Fatalf("expected slim (%d) < full (%d)", recSlim.Body.Len(), recFull.Body.Len())
	}
}

func TestSlimHarnessesForAgentsKeepsDefaultAndActiveModelsOnly(t *testing.T) {
	t.Parallel()
	harnesses := []runtime.DetectedHarness{{
		ID:           "claude",
		DefaultModel: "sonnet",
		Models:       []string{"sonnet", "opus", "unused-1", "unused-2"},
		ModelOptions: []runtime.ModelOption{
			{ID: "sonnet", IsDefault: true},
			{ID: "opus", ResolvedModel: "claude-opus-4"},
			{ID: "unused-1"},
			{ID: "unused-2"},
		},
	}}
	agents := []store.Agent{{ID: "a1", Adapter: "claude", Model: "claude-opus-4"}}
	slim := slimHarnessesForAgents(harnesses, agents)
	if len(slim) != 1 || len(slim[0].ModelOptions) != 2 || len(slim[0].Models) != 1 {
		t.Fatalf("expected default + active agent model retained, got %+v", slim)
	}
}

func TestSlimFriendsAndGroupsAvatarOptions(t *testing.T) {
	t.Parallel()
	const imgA = "data:image/png;base64,AAAA"
	const imgB = "data:image/webp;base64,BBBB"

	fSnap := friends.SnapshotView{
		Profile:     friends.ProfileConfig{DisplayName: "Me", Avatar: imgA},
		ExposedCats: []friends.FriendCat{{ID: "c1", Name: "Cat", Avatar: imgB}, {ID: "c2", Name: "Emoji", Avatar: "🐱"}},
		Friends:     []friends.FriendView{{DeviceID: "d1", Name: "F1", Avatar: imgA, Cats: []friends.FriendCat{{ID: "fc1", Avatar: imgB}}}},
	}
	strippedFriends := maybeSlimFriendsSnapshot("0", fSnap)
	if strippedFriends.Profile.Avatar != "" || strippedFriends.ExposedCats[0].Avatar != "" || strippedFriends.ExposedCats[1].Avatar != "🐱" || strippedFriends.Friends[0].Avatar != "" || strippedFriends.Friends[0].Cats[0].Avatar != "" {
		t.Fatalf("expected data:image avatars stripped and emoji kept, got %+v", strippedFriends)
	}
	if fSnap.Profile.Avatar != imgA {
		t.Fatalf("expected input snapshot not mutated")
	}

	gSnap := friends.GroupSnapshotView{
		MyDeviceID: "me",
		Groups: []friends.GroupView{{
			ID: "g1",
			Members: []store.CatGroupMember{
				{DeviceID: "me", Avatar: imgA, Cats: []store.CatGroupCat{{ID: "c1", Avatar: imgB}, {ID: "c2", Avatar: "mono:cat"}}},
				{DeviceID: "d1", Avatar: imgA, Cats: []store.CatGroupCat{{ID: "c3", Avatar: imgA}}},
			},
		}},
	}
	rawDedup, err := json.Marshal(maybeSlimGroupsSnapshot("1", "", gSnap))
	if err != nil {
		t.Fatal(err)
	}
	var dedup struct {
		Avatars map[string]string   `json:"avatars"`
		Groups  []friends.GroupView `json:"groups"`
	}
	if err := json.Unmarshal(rawDedup, &dedup); err != nil {
		t.Fatal(err)
	}
	if len(dedup.Avatars) != 2 || dedup.Groups[0].Members[0].Avatar != dedup.Groups[0].Members[1].Avatar || !strings.HasPrefix(dedup.Groups[0].Members[0].Avatar, "@av") {
		t.Fatalf("expected 2 deduplicated avatars with @av refs, got %+v", dedup)
	}
	if dedup.Groups[0].Members[0].Cats[1].Avatar != "mono:cat" {
		t.Fatalf("expected non-data avatar kept, got %q", dedup.Groups[0].Members[0].Cats[1].Avatar)
	}

	rawNoAv, err := json.Marshal(maybeSlimGroupsSnapshot("1", "0", gSnap))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawNoAv), "data:image/") || strings.Contains(string(rawNoAv), `"avatars"`) {
		t.Fatalf("expected data:image and avatars map omitted when avatars=0, got %s", string(rawNoAv))
	}
}

func TestServeImageResizeParamAndCache(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	writePNG := func(name string, w, h int, alpha uint8) string {
		img := image.NewNRGBA(image.Rect(0, 0, w, h))
		c := color.NRGBA{R: 40, G: 120, B: 220, A: alpha}
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				img.SetNRGBA(x, y, c)
			}
		}
		p := filepath.Join(dir, name)
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	opaquePath := writePNG("opaque.png", 1600, 1000, 255)
	alphaPath := writePNG("alpha.png", 1600, 1000, 128)
	smallPath := writePNG("small.png", 320, 200, 255)
	gifPath := filepath.Join(dir, "anim.gif")
	{
		var buf bytes.Buffer
		pal := image.NewPaletted(image.Rect(0, 0, 1200, 800), color.Palette{color.Black, color.White})
		if err := gif.Encode(&buf, pal, nil); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(gifPath, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	serve := func(url, path string, isSafeImg, download bool) *httptest.ResponseRecorder {
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, url, nil)
		serveFileOrRemotePreview(rec, req, f, info, filepath.Base(path), isSafeImg, download)
		return rec
	}

	rec1 := serve("/api/v1/attachments/a1?w=640", opaquePath, true, false)
	if rec1.Code != http.StatusOK || rec1.Header().Get("X-Clowder-Resized") != "1" || rec1.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("expected resized JPEG, got status=%d ct=%q hdr=%q", rec1.Code, rec1.Header().Get("Content-Type"), rec1.Header().Get("X-Clowder-Resized"))
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(rec1.Body.Bytes()))
	if err != nil || cfg.Width != 640 || cfg.Height != 400 {
		t.Fatalf("expected 640x400 decoded size, got %dx%d err=%v", cfg.Width, cfg.Height, err)
	}
	rec1Hit := serve("/api/v1/attachments/a1?w=640", opaquePath, true, false)
	if !bytes.Equal(rec1.Body.Bytes(), rec1Hit.Body.Bytes()) {
		t.Fatalf("expected cached bytes to match")
	}

	recAlpha := serve("/api/v1/attachments/a2?w=640", alphaPath, true, false)
	if recAlpha.Code != http.StatusOK || recAlpha.Header().Get("Content-Type") != "image/png" || recAlpha.Header().Get("X-Clowder-Resized") != "1" {
		t.Fatalf("expected resized PNG for transparent image, got ct=%q hdr=%q", recAlpha.Header().Get("Content-Type"), recAlpha.Header().Get("X-Clowder-Resized"))
	}

	for _, tc := range []struct {
		name     string
		url      string
		path     string
		download bool
	}{
		{"no_upscale", "/api/v1/attachments/s?w=640", smallPath, false},
		{"download", "/api/v1/attachments/a1?w=640&download=1", opaquePath, true},
		{"no_param", "/api/v1/attachments/a1", opaquePath, false},
		{"gif_skip", "/api/v1/attachments/g?w=640", gifPath, false},
	} {
		rec := serve(tc.url, tc.path, true, tc.download)
		if rec.Code != http.StatusOK || rec.Header().Get("X-Clowder-Resized") != "" {
			t.Fatalf("%s: expected original untouched, got status=%d hdr=%q", tc.name, rec.Code, rec.Header().Get("X-Clowder-Resized"))
		}
	}
}
