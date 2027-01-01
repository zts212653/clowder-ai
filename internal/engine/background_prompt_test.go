package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestBackgroundLeftPromptRespectsQueuedOutcome(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cases := []struct {
		name  string
		queue func(eng *Engine, st *store.Store, topicID string) error
		steer bool // a human steer then moves the turn on to a new message
		asks  bool
	}{
		{name: "nothing queued", asks: true},
		{name: "handoff", queue: func(eng *Engine, _ *store.Store, topicID string) error {
			_, err := eng.QueueHandoff(ctx, QueueHandoffInput{TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "审校"})
			return err
		}},
		{name: "ping", queue: func(eng *Engine, _ *store.Store, topicID string) error {
			_, err := eng.PingHuman(ctx, PingHumanInput{TopicID: topicID, FromAgentID: "claude", Reason: "选哪个"})
			return err
		}},
		{name: "decision card staged by a successor process before a steer", steer: true, queue: func(eng *Engine, st *store.Store, topicID string) error {
			eng.mu.Lock()
			msgID := eng.slots[slotKey{topicID: topicID, agentID: "claude"}].activeMsgID
			eng.mu.Unlock()
			_, err := st.CreateApproval(ctx, store.Approval{
				TopicID: topicID, AgentID: "claude", SourceMessageID: msgID, Title: "选哪个", Status: store.ApprovalDeferred,
			})
			return err
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var eng *Engine
			var st *store.Store
			var topicID, prompt, again string
			eng, st = setupSteerTestEngine(t, func(_ context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
				if req.AgentID != "claude" {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s1"})
				if tc.queue != nil {
					if err := tc.queue(eng, st, topicID); err != nil {
						t.Errorf("queue: %v", err)
					}
				}
				if tc.steer {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "先看一眼。"})
					waitUntil(t, 2*time.Second, func() bool {
						eng.mu.Lock()
						slot := eng.slots[slotKey{topicID: topicID, agentID: "claude"}]
						var seg *runSegment
						if slot != nil {
							seg = slot.activeSeg
						}
						eng.mu.Unlock()
						if seg == nil {
							return false
						}
						seg.mu.Lock()
						progressed := seg.hasProgress
						seg.mu.Unlock()
						return progressed
					}, "engine ingests pre-steer delta")
					mustPost(t, eng, topicID, "@claude 补充一句")
					<-steerCh
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "检查在后台跑。"})
				waitUntil(t, 2*time.Second, func() bool {
					msgs := mustMessages(t, st, topicID)
					return !tc.steer || len(msgs) == 4
				}, "steer splits the reply")
				running := []string{"跑测试", "开发服务"}
				prompt, again = req.BackgroundPrompt(running), req.BackgroundPrompt(running)
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s1"})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "检查通过。"})
			})
			tp := mustTopicTitle(t, st, "后台任务")
			topicID = tp.ID
			mustPostWait(t, eng, tp.ID, "@claude 跑一下检查")

			if asks := strings.Contains(prompt, "还有 2 个后台任务在跑：跑测试、开发服务"); asks != tc.asks || (!tc.asks && prompt != "") || again != "" {
				t.Fatalf("prompt = %q, again = %q", prompt, again)
			}
			var replies []string
			for _, m := range mustMessages(t, st, tp.ID) {
				if m.AgentID == "claude" && m.ApprovalID == "" {
					replies = append(replies, m.Content)
				}
			}
			if got := replies[len(replies)-1]; got != "检查在后台跑。\n\n检查通过。" {
				t.Fatalf("follow-up answer not separated: %q", replies)
			}
		})
	}
}
