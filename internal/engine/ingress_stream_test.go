package engine

import (
	"context"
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
			res, err := eng.IngestEvent(ctx, EventInput{SourceID: "ci", TopicID: topic, Targets: []string{"claude"}, Body: "review", Mode: store.EventModeWake})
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
		in := EventInput{SourceID: "ci", Targets: []string{"claude"}, Body: "one", Mode: store.EventModeWake}
		first, err := eng.IngestEvent(ctx, in)
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-ready:
		case <-time.After(3 * time.Second):
			t.Fatal("no turn")
		}
		in.TopicID = first.TopicID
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
			res, err := eng.IngestEvent(ctx, EventInput{SourceID: "ci", TopicID: topic, Targets: []string{"claude"}, Body: "review", Mode: store.EventModeWake})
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
