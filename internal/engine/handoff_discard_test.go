package engine

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestDiscardedHandoffOnTurnErrorLogsAndNotifies(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "discard-err.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "米米", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "失败丢弃交接"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var logBuf syncLogBuffer
	restoreLog := applog.SetOutputForTest(&logBuf)
	defer restoreLog()

	var dispatched atomic.Int32
	var eng *Engine
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID != "claude" {
				dispatched.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "unexpected"})
				return
			}
			if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     tp.ID,
				FromAgentID: "claude",
				Targets:     []string{"codex"},
				Goal:        "实现接口",
			}); hErr != nil {
				t.Errorf("queue handoff 1: %v", hErr)
			}
			if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID:     tp.ID,
				FromAgentID: "claude",
				Targets:     []string{"gemini"},
				Goal:        "补齐界面",
			}); hErr != nil {
				t.Errorf("queue handoff 2: %v", hErr)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "处理中遇到错误"})
			emit(runtime.Event{Kind: runtime.EventError, Err: "model crashed mid-turn"})
		},
	})

	eng = New(st, reg)
	defer eng.CancelAll()

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@claude 开始干活",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	if dispatched.Load() != 0 {
		t.Fatalf("expected targets not to run after error, got %d runs", dispatched.Load())
	}

	gotTopic, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotTopic.Status != store.TopicError {
		t.Fatalf("expected topic status error, got %q", gotTopic.Status)
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var foundNotice bool
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, "克劳德") &&
			strings.Contains(m.Content, "执行失败") &&
			strings.Contains(m.Content, "@砚砚") &&
			strings.Contains(m.Content, "@米米") &&
			strings.Contains(m.Content, "未发出") {
			foundNotice = true
			break
		}
	}
	if !foundNotice {
		t.Fatalf("expected discarded handoff system notice covering all targets, got messages: %+v", msgs)
	}

	logs := logBuf.String()
	if !strings.Contains(logs, "handoff.discarded") ||
		!strings.Contains(logs, "targets=codex,gemini") ||
		!strings.Contains(logs, "status=error") {
		t.Fatalf("expected handoff.discarded warning in server logs, got:\n%s", logs)
	}
}

func TestDiscardedHandoffOnTurnReplaceInterruptLogsAndNotifies(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "discard-interrupt.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "打断丢弃交接"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var logBuf syncLogBuffer
	restoreLog := applog.SetOutputForTest(&logBuf)
	defer restoreLog()

	handoffRegistered := make(chan struct{})
	var claudeTurns atomic.Int32
	var codexRuns atomic.Int32
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "codex" {
				codexRuns.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ran"})
				return
			}
			turn := claudeTurns.Add(1)
			if turn == 1 {
				if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "claude",
					Targets:     []string{"codex"},
					Goal:        "请接手实现",
				}); hErr != nil {
					t.Errorf("queue handoff: %v", hErr)
				}
				close(handoffRegistered)
				<-runCtx.Done()
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到新指令，按新方向处理"})
		},
	})

	eng = New(st, reg)
	defer eng.CancelAll()

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@claude 先做第一版",
	}); err != nil {
		t.Fatalf("first PostUserMessage: %v", err)
	}

	select {
	case <-handoffRegistered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for handoff registration")
	}

	// Simulate user follow-up interrupting the active turn (DeliveryInterrupt / turn.replace).
	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID:  tp.ID,
		Content:  "@claude 先别急，改一下思路",
		Delivery: DeliveryInterrupt,
	}); err != nil {
		t.Fatalf("interrupt PostUserMessage: %v", err)
	}
	eng.Wait()

	if codexRuns.Load() != 0 {
		t.Fatalf("expected discarded handoff target not to run, got %d runs", codexRuns.Load())
	}
	if claudeTurns.Load() != 2 {
		t.Fatalf("expected replacement turn to complete, got %d claude turns", claudeTurns.Load())
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var foundNotice bool
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, "克劳德") &&
			strings.Contains(m.Content, "已中断") &&
			strings.Contains(m.Content, "@砚砚") &&
			strings.Contains(m.Content, "未发出") {
			foundNotice = true
			break
		}
	}
	if !foundNotice {
		t.Fatalf("expected interrupted handoff system notice, got messages: %+v", msgs)
	}

	logs := logBuf.String()
	if !strings.Contains(logs, "handoff.discarded") ||
		!strings.Contains(logs, "targets=codex") ||
		!strings.Contains(logs, "status=interrupted") {
		t.Fatalf("expected handoff.discarded warning for interrupted turn, got:\n%s", logs)
	}
}

func TestDiscardedHandoffInParallelWorkerDoesNotSuppressGroupReturn(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "parallel-discard.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "lead", Name: "Lead", DisplayName: "统筹", Adapter: "mock", Available: true},
		{ID: "worker1", Name: "Worker1", DisplayName: "工位一", Adapter: "mock", Available: true},
		{ID: "worker2", Name: "Worker2", DisplayName: "工位二", Adapter: "mock", Available: true},
		{ID: "extra", Name: "Extra", DisplayName: "外援", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并行组丢弃交接仍回流", LeadAgentID: "lead"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var leadTurns atomic.Int32
	var extraRuns atomic.Int32
	var eng *Engine

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			switch req.AgentID {
			case "lead":
				n := leadTurns.Add(1)
				if n == 1 {
					if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
						TopicID:     tp.ID,
						FromAgentID: "lead",
						Targets:     []string{"worker1", "worker2"},
						Parallel:    true,
						Goal:        "并行调研",
						ThenNotify:  "lead",
					}); hErr != nil {
						t.Errorf("lead parallel handoff: %v", hErr)
					}
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已分派并行任务"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "汇总收口完成"})
			case "worker1":
				if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID:     tp.ID,
					FromAgentID: "worker1",
					Targets:     []string{"extra"},
					Goal:        "请协助排查",
				}); hErr != nil {
					t.Errorf("worker1 handoff: %v", hErr)
				}
				emit(runtime.Event{Kind: runtime.EventError, Err: "worker1 failed"})
			case "worker2":
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "工位二完成"})
			case "extra":
				extraRuns.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "unexpected"})
			}
		},
	})

	eng = New(st, reg)
	defer eng.CancelAll()

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@lead 启动并行任务",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	if extraRuns.Load() != 0 {
		t.Fatalf("expected failed worker's handoff target not to run, got %d", extraRuns.Load())
	}
	if leadTurns.Load() != 2 {
		t.Fatalf("expected parallel group to still return to lead after discarded worker handoff, got %d lead turns", leadTurns.Load())
	}
}
