package engine

import (
	"bytes"
	"context"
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
	t.Parallel()
	var logBuf syncLogBuffer
	restoreLog := applog.AddOutputTapForTest(func(line string) { _, _ = logBuf.Write([]byte(line + "\n")) })
	defer restoreLog()

	var dispatched atomic.Int32
	var topicID string
	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID != "claude" {
			dispatched.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "unexpected"})
			return
		}
		for _, h := range []QueueHandoffInput{
			{TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "实现接口"},
			{TopicID: topicID, FromAgentID: "claude", Targets: []string{"gemini"}, Goal: "补齐界面"},
		} {
			if _, hErr := eng.QueueHandoff(runCtx, h); hErr != nil {
				t.Errorf("queue handoff: %v", hErr)
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "处理中遇到错误"})
		emit(runtime.Event{Kind: runtime.EventError, Err: "model crashed mid-turn"})
	},
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
		store.Agent{ID: "gemini", Name: "Gemini", DisplayName: "米米", Adapter: "mock", Available: true},
	)
	defer eng.CancelAll()

	tp := mustTopicTitle(t, st, "失败丢弃交接")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@claude 开始干活")

	if dispatched.Load() != 0 {
		t.Fatalf("expected targets not to run after error, got %d runs", dispatched.Load())
	}
	if gotTopic := mustGetTopic(t, st, tp.ID); gotTopic.Status != store.TopicError {
		t.Fatalf("expected topic status error, got %q", gotTopic.Status)
	}
	var foundNotice bool
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, "克劳德") && strings.Contains(m.Content, "执行失败") &&
			strings.Contains(m.Content, "@砚砚") && strings.Contains(m.Content, "@米米") && strings.Contains(m.Content, "未发出") {
			foundNotice = true
			break
		}
	}
	if !foundNotice {
		t.Fatalf("expected discarded handoff system notice covering all targets")
	}
	logs := logBuf.String()
	if !strings.Contains(logs, "handoff.discarded") || !strings.Contains(logs, "targets=codex,gemini") || !strings.Contains(logs, "status=error") {
		t.Fatalf("expected handoff.discarded warning in server logs, got:\n%s", logs)
	}
}

func TestDiscardedHandoffOnTurnReplaceInterruptLogsAndNotifies(t *testing.T) {
	t.Parallel()
	var logBuf syncLogBuffer
	restoreLog := applog.AddOutputTapForTest(func(line string) { _, _ = logBuf.Write([]byte(line + "\n")) })
	defer restoreLog()

	handoffRegistered := make(chan struct{})
	var claudeTurns, codexRuns atomic.Int32
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			codexRuns.Add(1)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ran"})
			return
		}
		if claudeTurns.Add(1) == 1 {
			if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "请接手实现",
			}); hErr != nil {
				t.Errorf("queue handoff: %v", hErr)
			}
			close(handoffRegistered)
			<-runCtx.Done()
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到新指令，按新方向处理"})
	},
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "克劳德", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
	)
	defer eng.CancelAll()

	tp := mustTopicTitle(t, st, "打断丢弃交接")
	topicID = tp.ID
	mustPost(t, eng, tp.ID, "@claude 先做第一版")
	waitSignalTimeout(t, handoffRegistered, 5*time.Second, "timed out waiting for handoff registration")

	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@claude 先别急，改一下思路", Delivery: DeliveryInterrupt})
	eng.Wait()

	if codexRuns.Load() != 0 || claudeTurns.Load() != 2 {
		t.Fatalf("unexpected run counts: codex=%d claude=%d", codexRuns.Load(), claudeTurns.Load())
	}
	var foundNotice bool
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, "克劳德") && strings.Contains(m.Content, "已中断") &&
			strings.Contains(m.Content, "@砚砚") && strings.Contains(m.Content, "未发出") {
			foundNotice = true
			break
		}
	}
	if !foundNotice {
		t.Fatalf("expected interrupted handoff system notice")
	}
	logs := logBuf.String()
	if !strings.Contains(logs, "handoff.discarded") || !strings.Contains(logs, "targets=codex") || !strings.Contains(logs, "status=interrupted") {
		t.Fatalf("expected handoff.discarded warning for interrupted turn, got:\n%s", logs)
	}
}

func TestDiscardedHandoffInParallelWorkerDoesNotSuppressGroupReturn(t *testing.T) {
	t.Parallel()
	var leadTurns, extraRuns atomic.Int32
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "lead":
			if leadTurns.Add(1) == 1 {
				if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
					TopicID: topicID, FromAgentID: "lead", Targets: []string{"worker1", "worker2"},
					Parallel: true, Goal: "并行调研", ThenNotify: "lead",
				}); hErr != nil {
					t.Errorf("lead parallel handoff: %v", hErr)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已分派并行任务"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "汇总收口完成"})
		case "worker1":
			if _, hErr := eng.QueueHandoff(runCtx, QueueHandoffInput{
				TopicID: topicID, FromAgentID: "worker1", Targets: []string{"extra"}, Goal: "请协助排查",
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
		store.Agent{ID: "lead", Name: "Lead", DisplayName: "统筹", Adapter: "mock", Available: true},
		store.Agent{ID: "worker1", Name: "Worker1", DisplayName: "工位一", Adapter: "mock", Available: true},
		store.Agent{ID: "worker2", Name: "Worker2", DisplayName: "工位二", Adapter: "mock", Available: true},
		store.Agent{ID: "extra", Name: "Extra", DisplayName: "外援", Adapter: "mock", Available: true},
	)
	defer eng.CancelAll()

	tp := mustTopic(t, st, store.Topic{Title: "并行组丢弃交接仍回流", LeadAgentID: "lead"})
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@lead 启动并行任务")

	if extraRuns.Load() != 0 {
		t.Fatalf("expected failed worker's handoff target not to run, got %d", extraRuns.Load())
	}
	if leadTurns.Load() != 2 {
		t.Fatalf("expected parallel group to still return to lead after discarded worker handoff, got %d lead turns", leadTurns.Load())
	}
}
