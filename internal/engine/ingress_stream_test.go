package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestIngressReplyDelegation(t *testing.T) {
	t.Parallel()
	for _, parallel := range []bool{false, true} {
		t.Run(map[bool]string{false: "handoff", true: "parallel"}[parallel], func(t *testing.T) {
			ctx := context.Background()
			var topic string
			delegated := false
			eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				text := "worker"
				if req.AgentID == "claude" {
					text = "summary"
				}
				if req.AgentID == "codex" && !parallel {
					if _, err := eng.PingHuman(ctx, PingHumanInput{TopicID: topic, FromAgentID: "codex", Reason: "choose"}); err != nil {
						t.Error(err)
					}
				}
				if req.AgentID == "claude" && !delegated {
					delegated = true
					targets := []string{"codex"}
					then := ""
					if parallel {
						targets = append(targets, "gemini")
						then = "claude"
					}
					if _, err := eng.QueueHandoff(ctx, QueueHandoffInput{TopicID: topic, FromAgentID: "claude", Targets: targets, Goal: "review", Parallel: parallel, ThenNotify: then}); err != nil {
						t.Error(err)
					}
					text = "delegating"
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: text})
			})
			topic = mustTopicTitle(t, st, "external").ID
			res, err := eng.IngestEvent(ctx, EventInput{SourceID: "ci", DefaultTopicID: topic, DefaultTargets: []string{"claude"}, Body: "review", Mode: store.EventModeWake})
			if err != nil {
				t.Fatal(err)
			}
			eng.Wait()
			replies, err := st.IngressReplies(ctx, "ci", res.MessageID, false, 0)
			if err != nil || len(replies) < 2 {
				t.Fatalf("%+v %v", replies, err)
			}
			for _, r := range replies[:len(replies)-1] {
				if r.Final {
					t.Fatalf("early final %+v", r)
				}
			}
			last := replies[len(replies)-1]
			if !last.Final || parallel && (last.Content != "summary" || last.Status != "complete") || !parallel && (last.Content != "worker" || last.Status != "needs_reply") {
				t.Fatalf("%+v", replies)
			}
		})
	}
}

func TestIngressReplySteer(t *testing.T) {
	t.Parallel()
	for _, split := range []bool{false, true} {
		ready := make(chan struct{})
		ctx := context.Background()
		eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steer <-chan string, emit func(runtime.Event)) {
			if split {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "first"})
			}
			close(ready)
			select {
			case <-steer:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "second"})
			case <-time.After(3 * time.Second):
				t.Error("no steer")
			}
		})
		in := EventInput{SourceID: "ci", DefaultTargets: []string{"claude"}, Body: "one", Mode: store.EventModeWake}
		first, err := eng.IngestEvent(ctx, in)
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-ready:
		case <-time.After(3 * time.Second):
			t.Fatal("no turn")
		}
		if split {
			deadline := time.Now().Add(3 * time.Second)
			for {
				eng.mu.Lock()
				slot := eng.slots[slotKey{topicID: first.TopicID, agentID: "claude"}]
				var seg *runSegment
				if slot != nil {
					seg = slot.activeSeg
				}
				eng.mu.Unlock()
				progressed := false
				if seg != nil {
					seg.mu.Lock()
					progressed = seg.hasProgress
					seg.mu.Unlock()
				}
				if progressed {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("engine did not ingest pre-steer delta in time")
				}
				time.Sleep(time.Millisecond)
			}
		}
		in.DefaultTopicID = first.TopicID
		in.Body = "two"
		in.SourceID = "other"
		second, err := eng.IngestEvent(ctx, in)
		if err != nil || second.Action != "steered" {
			t.Fatalf("%+v %v", second, err)
		}
		eng.Wait()
		replies, err := st.IngressReplies(ctx, "other", second.MessageID, false, 0)
		if err != nil || len(replies) == 0 || !replies[len(replies)-1].Final || replies[len(replies)-1].Content != "second" {
			t.Fatalf("split=%t %+v %v", split, replies, err)
		}
		prior, err := st.IngressReplies(ctx, "ci", "", false, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(prior) == 0 || !prior[len(prior)-1].Final {
			t.Fatalf("missing prior terminal: %+v", prior)
		}
		for _, r := range prior {
			if split && r.Content != "first" || !split && (r.Status != "error" || r.Content != "") {
				t.Fatalf("misrouted %+v", r)
			}
		}
	}
}

func TestRunSegmentSteerAfterPreSteerPromotionSplitsCleanly(t *testing.T) {
	t.Parallel()
	for _, commitFirst := range []bool{false, true} {
		t.Run(map[bool]string{false: "output_before_commit", true: "commit_before_output"}[commitFirst], func(t *testing.T) {
			ctx := context.Background()
			eng, st := setupTestEngine(t, nil)
			tp := mustTopicTitle(t, st, "steer-promote-race")
			first, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderEvent, SenderName: "ci", Content: "one", Status: store.StatusComplete,
			})
			if err != nil {
				t.Fatal(err)
			}
			initial, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "claude", SenderName: "Claude",
				Status: store.StatusStreaming, TriggerMessageID: first.ID,
			})
			if err != nil {
				t.Fatal(err)
			}
			seg := newRunSegment(eng, nil, queuedTask{topicID: tp.ID, agentID: "claude"}, initial, store.ChannelPublic, newStreamBuffer(tp.ID, initial.ID))

			// Steer event is persisted in SQLite before beginSteer runs, raising LatestVisiblePublicSeq above initial.Seq.
			second, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderEvent, SenderName: "other", Content: "two", Status: store.StatusComplete,
			})
			if err != nil {
				t.Fatal(err)
			}

			// Pre-steer first token arrives between DB insert and beginSteer, promoting seg.msg past second.Seq while keeping first.ID.
			seg.appendTextDelta("first", 0)
			if seg.msg.Seq <= second.Seq || seg.msg.TriggerMessageID != first.ID {
				t.Fatalf("expected pre-steer promotion past steer seq(%d), got seq=%d trigger=%s", second.Seq, seg.msg.Seq, seg.msg.TriggerMessageID)
			}

			tok := seg.beginSteerWithMeta(second.ID, nil, false)
			if commitFirst {
				if !seg.commitSteerWithMeta(tok, second.ID, nil) {
					t.Fatal("commitSteerWithMeta returned false")
				}
				seg.appendTextDelta("second", 0)
			} else {
				seg.appendTextDelta("second", 0)
				if !seg.commitSteerWithMeta(tok, second.ID, nil) {
					t.Fatal("commitSteerWithMeta returned false")
				}
			}

			if seg.msg.TriggerMessageID != second.ID || len(seg.tracks) != 2 {
				t.Fatalf("expected rotated segment trigger=%s (2 msgs), got trigger=%s tracks=%+v", second.ID, seg.msg.TriggerMessageID, seg.tracks)
			}
			firstReply, err := st.GetMessage(ctx, seg.tracks[0].msgID)
			if err != nil {
				t.Fatal(err)
			}
			if firstReply.TriggerMessageID != first.ID || firstReply.Content != "first" {
				t.Fatalf("unexpected first segment: trigger=%s content=%q", firstReply.TriggerMessageID, firstReply.Content)
			}
			if got, _, _, _ := seg.sb.snapshot(); got != "second" {
				t.Fatalf("unexpected second segment content: %q", got)
			}
		})
	}
}

func TestRunSegmentSteerAttribution(t *testing.T) {
	t.Parallel()
	cases := []string{
		"second_cancels",
		"both_commit",
		"late_tool_result_preserves_pending_receipt",
		"forward_late_failure",
		"reverse_late_failure",
		"reverse_late_success",
		"reverse_both_before_text",
		"empty_multi_delta",
		"empty_eof",
		"warm_eof",
		"separate_bursts_B_then_C",
		"separate_bursts_C_then_B",
		"overlap_earlier_ack_live",
		"overlap_earlier_ack_eof",
		"overlap_earlier_ack_seal",
		"overlap_after_late_tool_live",
		"overlap_after_late_tool_eof",
		"overlap_after_late_tool_seal",
		"cancel_rollback_sole",
		"cancel_rollback_overlapping",
		"older_commit_keeps_newer_fallback",
	}
	for _, tc := range cases {
		t.Run(tc, func(t *testing.T) {
			ctx := context.Background()
			st := openTestStore(t, "")
			eng := New(st, runtime.NewDefaultRegistry())
			tp := mustTopicTitle(t, st, "steer-attr-"+tc)

			mkMsg := func(sender store.SenderType, content string) store.Message {
				m, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: sender, Content: content, Status: store.StatusComplete})
				mustNoErr(t, err)
				return m
			}
			mkEvent := func(src, body string) store.Message {
				m, err := st.CreateMessage(ctx, store.Message{
					TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderEvent, SenderName: src, Content: body, Status: store.StatusComplete,
					EventMeta: &store.EventMeta{SourceID: src, ReplyTracked: true},
				})
				mustNoErr(t, err)
				_, _, err = st.ClaimEventReceipt(ctx, src, src+"-"+m.ID)
				mustNoErr(t, err)
				mustNoErr(t, st.CompleteEventReceipt(ctx, store.EventReceipt{
					SourceID: src, IdempotencyKey: src + "-" + m.ID, TopicID: tp.ID, MessageID: m.ID, Action: "woken", Woke: true,
				}))
				return m
			}
			srcA := mkEvent("one", "req one")
			reply, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "codex", TriggerMessageID: srcA.ID, Status: store.StatusStreaming,
			})
			mustNoErr(t, err)
			seg := newRunSegment(eng, nil, queuedTask{topicID: tp.ID, agentID: "codex"}, reply, store.ChannelPublic, eng.registerStream(tp.ID, reply.ID))

			commit := func(tok uint64, id string) {
				t.Helper()
				if !seg.commitSteerWithMeta(tok, id, nil) {
					t.Fatalf("%s: commitSteerWithMeta(%d) returned false", tc, tok)
				}
			}
			finalizeCur := func() (store.Message, bool, bool, []string, []string) {
				msg, _, content, _, _, hasProgress, didSplit, allIDs, unanswered := seg.finish()
				msg.Content, msg.Status = content, store.StatusComplete
				_, fErr := st.FinalizeMessage(ctx, msg)
				mustNoErr(t, fErr)
				_, _, rErr := st.RecordIngressReplies(ctx, tp.ID, true)
				mustNoErr(t, rErr)
				return msg, hasProgress, didSplit, allIDs, unanswered
			}
			assertReplies := func(src, wantFinal, forbid string) {
				t.Helper()
				rs, rErr := st.IngressReplies(ctx, src, "", false, 0)
				mustNoErr(t, rErr)
				for _, r := range rs {
					if forbid != "" && strings.Contains(r.Content, forbid) {
						t.Fatalf("%s source=%s leaked %q in %+v", tc, src, forbid, r)
					}
				}
				if wantFinal != "" && (len(rs) == 0 || !rs[len(rs)-1].Final || rs[len(rs)-1].Content != wantFinal) {
					t.Fatalf("%s source=%s replies=%+v, want final %q", tc, src, rs, wantFinal)
				}
			}

			switch tc {
			case "second_cancels", "both_commit":
				seg.appendTextDelta("pre-steer", 0)
				u1, u2 := mkEvent("two", "u1"), mkEvent("three", "u2")
				tok1, tok2 := seg.beginSteerWithMeta(u1.ID, nil, false), seg.beginSteerWithMeta(u2.ID, nil, false)
				if tc == "second_cancels" {
					seg.cancelSteer(tok2)
					commit(tok1, u1.ID)
				} else {
					commit(tok1, u1.ID)
					commit(tok2, u2.ID)
				}
				_, _, _, _, _, hasProgress, didSplit, _, unanswered := seg.finish()
				want := u1.ID
				if tc == "both_commit" {
					want = u1.ID + "," + u2.ID
				}
				if !didSplit || hasProgress || strings.Join(unanswered, ",") != want {
					t.Fatalf("%s: didSplit=%v hasProgress=%v unanswered=%v want=%s", tc, didSplit, hasProgress, unanswered, want)
				}
			case "late_tool_result_preserves_pending_receipt":
				seg.appendTextDelta("pre-steer", 0)
				seg.appendToolUse(store.ToolEvent{ID: "old", Type: "tool_use", ToolName: "bash"})
				ev := mkEvent("two", "ci-ping")
				commit(seg.beginSteerWithMeta(ev.ID, nil, false), ev.ID)
				receipt := mkMsg(store.SenderSystem, "approval receipt")
				tokRec := seg.beginSteerWithMeta(receipt.ID, nil, true)
				seg.appendToolResult(store.ToolEvent{ID: "old", Type: "tool_result", Output: "last result"})
				commit(tokRec, receipt.ID)
				msg, _, _, _, _, hasProgress, didSplit, allIDs, unanswered := seg.finish()
				if !didSplit || hasProgress || len(allIDs) != 3 || msg.TriggerMessageID != receipt.ID || strings.Join(unanswered, ",") != receipt.ID {
					t.Fatalf("expected empty receipt split tail, got didSplit=%v hasProgress=%v msgs=%d trig=%s unanswered=%v", didSplit, hasProgress, len(allIDs), msg.TriggerMessageID, unanswered)
				}
			case "forward_late_failure", "reverse_late_failure", "reverse_late_success", "reverse_both_before_text":
				seg.appendTextDelta("initial", 0)
				u1, u2 := mkEvent("two", "u1"), mkEvent("three", "u2")
				tok1, tok2 := seg.beginSteerWithMeta(u1.ID, nil, false), seg.beginSteerWithMeta(u2.ID, nil, false)
				wantSrc, forbidSrc := "three", "two"
				switch tc {
				case "forward_late_failure":
					wantSrc, forbidSrc = "two", "three"
					commit(tok1, u1.ID)
					seg.appendTextDelta("reply", 0)
					seg.cancelSteer(tok2)
				case "reverse_late_failure":
					commit(tok2, u2.ID)
					seg.appendTextDelta("reply", 0)
					seg.cancelSteer(tok1)
				case "reverse_late_success":
					commit(tok2, u2.ID)
					seg.appendTextDelta("reply", 0)
					commit(tok1, u1.ID)
				case "reverse_both_before_text":
					commit(tok2, u2.ID)
					commit(tok1, u1.ID)
					seg.appendTextDelta("reply", 0)
				}
				_, hasProgress, didSplit, allIDs, unanswered := finalizeCur()
				if !didSplit || !hasProgress || len(allIDs) != 2 || len(unanswered) != 0 {
					t.Fatalf("%s: didSplit=%v hasProgress=%v msgs=%d unanswered=%v", tc, didSplit, hasProgress, len(allIDs), unanswered)
				}
				assertReplies(wantSrc, "reply", "")
				assertReplies(forbidSrc, "", "reply")
			case "empty_multi_delta":
				srcB := mkEvent("two", "req two")
				tokB := seg.beginSteerWithMeta(srcB.ID, nil, false)
				seg.appendTextDelta("B-first", 0)
				if seg.msg.TriggerMessageID != "" {
					t.Fatalf("expected detached trigger before ack, got %q", seg.msg.TriggerMessageID)
				}
				seg.appendTextDelta("-last", 0)
				if len(seg.tracks) != 1 {
					t.Fatalf("unexpected split on second delta: tracks=%d", len(seg.tracks))
				}
				commit(tokB, srcB.ID)
				finalizeCur()
				assertReplies("one", "", "B-first")
				assertReplies("two", "B-first-last", "")
			case "empty_eof", "warm_eof":
				if tc == "warm_eof" {
					seg.appendTextDelta("original", 0)
				}
				srcB := mkEvent("two", "req two")
				tokB := seg.beginSteerWithMeta(srcB.ID, nil, false)
				seg.appendTextDelta("B-first", 0)
				finalizeCur()
				if seg.commitSteerWithMeta(tokB, srcB.ID, nil) {
					t.Fatal("commit after EOF must return false")
				}
				wantA := ""
				if tc == "warm_eof" {
					wantA = "original"
				}
				assertReplies("one", wantA, "B-first")
			case "separate_bursts_B_then_C", "separate_bursts_C_then_B":
				seg.appendTextDelta("initial", 0)
				srcB := mkEvent("two", "req two")
				tokB := seg.beginSteerWithMeta(srcB.ID, nil, false)
				seg.appendTextDelta("B-only", 0)
				srcC := mkEvent("three", "req three")
				tokC := seg.beginSteerWithMeta(srcC.ID, nil, false)
				seg.appendTextDelta("C-only", 0)
				_, _, rErr := st.RecordIngressReplies(ctx, tp.ID, false)
				mustNoErr(t, rErr)
				assertReplies("one", "", "B-only")
				if tc == "separate_bursts_B_then_C" {
					commit(tokB, srcB.ID)
					commit(tokC, srcC.ID)
				} else {
					commit(tokC, srcC.ID)
					commit(tokB, srcB.ID)
				}
				finalizeCur()
				assertReplies("one", "initial", "B-only")
				assertReplies("two", "B-only", "C-only")
				assertReplies("three", "C-only", "B-only")
			case "overlap_earlier_ack_live", "overlap_earlier_ack_eof", "overlap_earlier_ack_seal",
				"overlap_after_late_tool_live", "overlap_after_late_tool_eof", "overlap_after_late_tool_seal":
				withLateTool := strings.Contains(tc, "late_tool")
				seg.appendTextDelta("initial", 0)
				if withLateTool {
					seg.appendToolUse(store.ToolEvent{ID: "old", Type: "tool_use", ToolName: "bash"})
				}
				srcB, srcC := mkEvent("two", "req two"), mkEvent("three", "req three")
				tokB, tokC := seg.beginSteerWithMeta(srcB.ID, nil, false), seg.beginSteerWithMeta(srcC.ID, nil, false)
				commit(tokB, srcB.ID)
				if withLateTool {
					seg.appendToolResult(store.ToolEvent{ID: "old", Type: "tool_result", Output: "last result"})
				}
				seg.appendTextDelta("C-only", 0)
				isSeal := strings.HasSuffix(tc, "_seal")
				if isSeal {
					mkMsg(store.SenderEvent, "recorded only")
					seg.appendTextDelta("C-rest", 0)
				}
				if strings.HasSuffix(tc, "_eof") {
					finalizeCur()
					if seg.commitSteerWithMeta(tokC, srcC.ID, nil) {
						t.Fatal("commit after EOF must return false")
					}
					assertReplies("two", "", "C-only")
					return
				}
				commit(tokC, srcC.ID)
				finalizeCur()
				assertReplies("two", "", "C-only")
				if isSeal {
					rs, rErr := st.IngressReplies(ctx, "three", "", false, 0)
					mustNoErr(t, rErr)
					if len(rs) < 2 || rs[0].Content != "C-only" || rs[0].Final {
						t.Fatalf("%s expected non-final progress C-only, got %+v", tc, rs)
					}
					assertReplies("three", "C-rest", "")
				} else {
					assertReplies("three", "C-only", "")
				}
			case "cancel_rollback_sole":
				srcB := mkEvent("two", "req two")
				tokB := seg.beginSteerWithMeta(srcB.ID, nil, false)
				seg.appendTextDelta("A-answer", 0)
				seg.cancelSteer(tokB)
				finalizeCur()
				assertReplies("one", "A-answer", "")
				assertReplies("two", "", "A-answer")
			case "cancel_rollback_overlapping":
				seg.appendTextDelta("initial", 0)
				srcB, srcC := mkEvent("two", "req two"), mkEvent("three", "req three")
				tokB, tokC := seg.beginSteerWithMeta(srcB.ID, nil, false), seg.beginSteerWithMeta(srcC.ID, nil, false)
				seg.appendTextDelta("B-answer", 0)
				commit(tokB, srcB.ID)
				if seg.msg.TriggerMessageID != "" {
					t.Fatalf("expected detached while newer C still pending, got %q", seg.msg.TriggerMessageID)
				}
				seg.cancelSteer(tokC)
				finalizeCur()
				assertReplies("one", "initial", "B-answer")
				assertReplies("two", "B-answer", "")
				assertReplies("three", "", "B-answer")
			case "older_commit_keeps_newer_fallback":
				seg.appendTextDelta("initial", 0)
				srcOld, srcMid := mkEvent("two", "req old"), mkEvent("three", "req mid")
				tokOld, tokMid := seg.beginSteerWithMeta(srcOld.ID, nil, false), seg.beginSteerWithMeta(srcMid.ID, nil, false)
				commit(tokMid, srcMid.ID)
				srcNew := mkEvent("four", "req new")
				tokNew := seg.beginSteerWithMeta(srcNew.ID, nil, false)
				seg.appendTextDelta("mid-answer", 0)
				commit(tokOld, srcOld.ID)
				seg.cancelSteer(tokNew)
				finalizeCur()
				assertReplies("two", "", "mid-answer")
				assertReplies("three", "mid-answer", "")
				assertReplies("four", "", "mid-answer")
			}
		})
	}
}

func TestIngressReplyPendingHops(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"clear", "delete", "delegate"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			ready := make(chan struct{})
			eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				select {
				case <-ready:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "reviewed"})
				case <-ctx.Done():
				}
			})
			topic := mustTopicTitle(t, st, "external").ID
			res, err := eng.IngestEvent(ctx, EventInput{SourceID: "ci", DefaultTopicID: topic, DefaultTargets: []string{"claude"}, Body: "review", Mode: store.EventModeWake})
			if err != nil {
				t.Fatal(err)
			}
			if mode == "delegate" {
				eng.beginIngressDelegate(topic)
				eng.beginIngressDelegate(topic)
				close(ready)
				eng.Wait()
				eng.finishIngressDelegate(topic)
				eng.recordIngressReplies(topic)
				rows, err := st.IngressReplies(ctx, "ci", res.MessageID, false, 0)
				if err != nil || len(rows) == 0 || rows[len(rows)-1].Final {
					t.Fatalf("early terminal during delegation: %+v %v", rows, err)
				}
				eng.finishIngressDelegate(topic)
				rows, err = st.IngressReplies(ctx, "ci", res.MessageID, false, 0)
				if err != nil || len(rows) == 0 || !rows[len(rows)-1].Final || rows[len(rows)-1].Status != "complete" {
					t.Fatalf("missing terminal after delegation: %+v %v", rows, err)
				}
				return
			}
			mu := eng.topicDrainLock(topic)
			mu.Lock()
			if _, err := st.SetTopicQueuePaused(ctx, topic, true, "seed"); err != nil {
				mu.Unlock()
				close(ready)
				t.Fatal(err)
			}
			entry, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
				TopicID: topic, SourceType: store.QueueSourceHandoff, SourceMessageID: res.MessageID,
				SenderName: "ci", Content: "queued work", PendingTargets: []string{"codex"}, Mode: "ideate",
			})
			mu.Unlock()
			close(ready)
			if err != nil {
				t.Fatal(err)
			}
			eng.Wait()
			replies, _ := st.IngressReplies(ctx, "ci", res.MessageID, false, 0)
			if n := len(replies); n == 0 || replies[n-1].Final {
				t.Fatalf("chain must stay open while a hop is queued: %+v", replies)
			}

			if mode == "clear" {
				_, err = eng.ClearTopicQueue(ctx, topic)
			} else {
				_, err = eng.DeleteTopicQueueEntry(ctx, topic, entry.ID, false)
			}
			if err != nil {
				t.Fatal(err)
			}
			replies, _ = st.IngressReplies(ctx, "ci", res.MessageID, false, 0)
			if n := len(replies); n == 0 || !replies[n-1].Final {
				t.Fatalf("%s must settle the ingress root: %+v", mode, replies)
			}
		})
	}
}
