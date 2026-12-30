package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func drainUsageSSE(ch <-chan SSEEvent, match func(*store.Usage) bool) bool {
	for {
		select {
		case ev := <-ch:
			if ev.Type != "message_usage_updated" {
				continue
			}
			if data, ok := ev.Data.(map[string]any); ok {
				if u, ok := data["usage"].(*store.Usage); ok && u != nil && match(u) {
					return true
				}
			}
		default:
			return false
		}
	}
}

func TestStreamingHydrationAndPersistenceMidTurn(t *testing.T) {
	t.Parallel()
	midTurnReady, releaseTurn := make(chan struct{}), make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-stream"})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "先定位问题"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "tool-1", ToolName: "Read", ToolInput: `{"file_path":"a.go"}`})
		exit0 := 0
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "tool-1", ToolName: "Read", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已经定位到一半"})
		close(midTurnReady)
		select {
		case <-releaseTurn:
		case <-ctx.Done():
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "，修复完成。"})
	})

	tp := mustTopicTitle(t, st, "切换话题保留流")
	mustPost(t, eng, tp.ID, "@claude 开始排查")
	waitSignal(t, midTurnReady, "timed out waiting for mid-turn state")

	// 1. HydrateStreamingMessages returns full in-memory progress immediately.
	var live store.Message
	waitUntil(t, 2*time.Second, func() bool {
		rawMsgs := mustMessages(t, st, tp.ID)
		eng.HydrateStreamingMessages(tp.ID, rawMsgs)
		if len(rawMsgs) == 2 && rawMsgs[1].Content == "已经定位到一半" {
			live = rawMsgs[1]
			return true
		}
		return false
	}, "hydrated partial content")
	if live.ID == "" {
		t.Fatalf("timed out waiting for hydrated partial content")
	}
	if live.Status != store.StatusStreaming {
		t.Fatalf("expected streaming status, got %q", live.Status)
	}
	if live.Thinking != "先定位问题" {
		t.Fatalf("expected hydrated thinking, got %q", live.Thinking)
	}
	if len(live.ToolEvents) != 3 {
		t.Fatalf("expected 3 hydrated toolEvents (thinking + tool_use + tool_result), got %d: %+v", len(live.ToolEvents), live.ToolEvents)
	}
	if live.StreamRev <= 0 {
		t.Fatalf("expected positive streamRev, got %d", live.StreamRev)
	}

	// 2. FlushActiveStreams persists partial progress into SQLite before completion.
	eng.FlushActiveStreams()
	waitUntil(t, 2*time.Second, func() bool {
		persisted, pErr := st.ListMessages(context.Background(), tp.ID, 0)
		return pErr == nil && len(persisted) == 2 && len(persisted[1].ToolEvents) == 3 && persisted[1].Thinking == "先定位问题"
	}, "flushed SQLite progress")
	persisted := mustMessages(t, st, tp.ID)
	if persisted[1].Thinking != "先定位问题" || len(persisted[1].ToolEvents) != 3 {
		t.Fatalf("expected flushed SQLite progress, got thinking=%q tools=%+v", persisted[1].Thinking, persisted[1].ToolEvents)
	}

	close(releaseTurn)
	eng.Wait()

	// 3. After completion, stream buffer is cleaned up and message is finalized.
	finalMsgs := mustMessages(t, st, tp.ID)
	eng.HydrateStreamingMessages(tp.ID, finalMsgs)
	if finalMsgs[1].Status != store.StatusComplete || finalMsgs[1].Content != "已经定位到一半，修复完成。" {
		t.Fatalf("unexpected finalized message: %+v", finalMsgs[1])
	}
	if finalMsgs[1].StreamRev != 0 {
		t.Fatalf("expected completed message streamRev=0, got %d", finalMsgs[1].StreamRev)
	}
}

func TestInterleavedTextOffsetsAndSegmentSeparators(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-interleave"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "🚀 已推送分支。"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"git push"}`})
		exit0 := 0
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Bash", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
		// Next text segment has no leading newline -> engine must auto-insert \n\n so sentences don't glue together.
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "发现竞态。\n"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t2", ToolName: "Edit", ToolInput: `{"file_path":"a.go"}`})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t2", ToolName: "Edit", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
		// Previous segment ended with \n -> should NOT double-insert \n\n.
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已修复完成。"})
	})

	tp := mustTopicTitle(t, st, "交替时间线偏移测试")
	mustPostWait(t, eng, tp.ID, "@claude 开始")

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(msgs))
	}
	got := msgs[1]
	wantContent := "🚀 已推送分支。\n\n发现竞态。\n已修复完成。"
	if got.Content != wantContent {
		t.Fatalf("unexpected content:\n got: %q\nwant: %q", got.Content, wantContent)
	}
	if len(got.ToolEvents) != 4 {
		t.Fatalf("expected 4 tool events, got %d: %+v", len(got.ToolEvents), got.ToolEvents)
	}
	// "🚀 已推送分支。" has 2 UTF-16 code units for 🚀 + 7 BMP chars = 9.
	wantOff1 := utf16CodeUnitLen("🚀 已推送分支。")
	wantOff2 := utf16CodeUnitLen("🚀 已推送分支。\n\n发现竞态。\n")
	if got.ToolEvents[0].TextOffset != wantOff1 || got.ToolEvents[1].TextOffset != wantOff1 {
		t.Fatalf("expected t1 TextOffset=%d, got use=%d result=%d", wantOff1, got.ToolEvents[0].TextOffset, got.ToolEvents[1].TextOffset)
	}
	if got.ToolEvents[2].TextOffset != wantOff2 || got.ToolEvents[3].TextOffset != wantOff2 {
		t.Fatalf("expected t2 TextOffset=%d, got use=%d result=%d", wantOff2, got.ToolEvents[2].TextOffset, got.ToolEvents[3].TextOffset)
	}
}

func TestEngineStreamsAndPersistsReroutedModelAndEffortSnapshot(t *testing.T) {
	t.Parallel()
	reroutedCh, releaseTurn := make(chan struct{}), make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-codex-1", Model: "gpt-6.3-astra"})
		emit(runtime.Event{Kind: runtime.EventModelUpdate, FromModel: "gpt-6.3-astra", Model: "gpt-6-luna"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已由实际模型完成回复。"})
		close(reroutedCh)
		<-releaseTurn
		// Even if a trailing EventUsage still reports the requested slug, rerouted actual model must win.
		emit(runtime.Event{Kind: runtime.EventUsage, Model: "gpt-6.3-astra", InputTokens: 200, OutputTokens: 50})
	})

	tp := mustTopic(t, st, store.Topic{Title: "服务端改模快照测试", AgentEfforts: map[string]string{"codex": "xhigh"}})
	sub, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	mustPost(t, eng, tp.ID, "@codex 检查")
	<-reroutedCh

	waitForHydratedSecondMessage(t, eng, st, tp.ID, func(m store.Message) bool {
		u := m.Usage
		return u != nil && u.Model == "gpt-6-luna" && u.RequestedModel == "gpt-6.3-astra" && u.ReasoningEffort == "xhigh" && u.EffortSource == "topic"
	})

	close(releaseTurn)
	eng.Wait()

	if !drainUsageSSE(sub, func(u *store.Usage) bool {
		return u.Model == "gpt-6-luna" && u.RequestedModel == "gpt-6.3-astra"
	}) {
		t.Fatalf("expected SSE message_usage_updated with rerouted model gpt-6-luna")
	}

	finalMsgs := mustMessages(t, st, tp.ID)
	if len(finalMsgs) != 2 || finalMsgs[1].Usage == nil {
		t.Fatalf("unexpected final messages: %+v", finalMsgs)
	}
	u := finalMsgs[1].Usage
	if u.Model != "gpt-6-luna" || u.RequestedModel != "gpt-6.3-astra" || u.ReasoningEffort != "xhigh" || u.EffortSource != "topic" {
		t.Fatalf("unexpected finalized usage snapshot: %+v", u)
	}
	if u.RequestedEffort != "" {
		t.Fatalf("expected empty RequestedEffort when effort applied cleanly, got %q", u.RequestedEffort)
	}
}

func TestEngineCanonicalizesRecordedModel(t *testing.T) {
	t.Parallel()
	streamedCh, releaseTurn := make(chan struct{}), make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-canon-1", Model: "a1b2c3d4e5f6"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		close(streamedCh)
		<-releaseTurn
		emit(runtime.Event{Kind: runtime.EventUsage, Model: "a1b2c3d4e5f6", InputTokens: 100, OutputTokens: 25})
	})
	eng.SetModelCanonicalizer(func(adapter, model string) string {
		if adapter == "mock" && model == "a1b2c3d4e5f6" {
			return "vendor-model-alpha"
		}
		return model
	})
	ag, err := st.GetAgent(context.Background(), "codex")
	if err != nil {
		t.Fatal(err)
	}
	ag.Model = "a1b2c3d4e5f6"
	if _, err := st.UpdateAgent(context.Background(), ag); err != nil {
		t.Fatal(err)
	}

	tp := mustTopic(t, st, store.Topic{Title: "模型别名归并记录测试"})
	mustPost(t, eng, tp.ID, "@codex hi")
	<-streamedCh

	waitForHydratedSecondMessage(t, eng, st, tp.ID, func(m store.Message) bool {
		return m.Usage != nil && m.Usage.Model == "vendor-model-alpha" && m.Usage.RequestedModel == "a1b2c3d4e5f6"
	})

	close(releaseTurn)
	eng.Wait()

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 2 || msgs[1].Usage == nil {
		t.Fatalf("unexpected final messages: %+v", msgs)
	}
	if msgs[1].Usage.Model != "vendor-model-alpha" || msgs[1].Usage.RequestedModel != "a1b2c3d4e5f6" {
		t.Fatalf("unexpected usage: %+v", msgs[1].Usage)
	}
}

func TestEngineStreamsAndPersistsEffortFallbackSnapshot(t *testing.T) {
	t.Parallel()

	t.Run("ACP explicit FromEffort fallback streams and persists requestedEffort", func(t *testing.T) {
		t.Parallel()
		updatedCh, releaseTurn := make(chan struct{}), make(chan struct{})

		eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-acp-1", Model: "glm-5.4", ReasoningEffort: "max"})
			emit(runtime.Event{Kind: runtime.EventModelUpdate, ReasoningEffort: "max", FromEffort: "xhigh"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已按实际档位完成回复。"})
			close(updatedCh)
			<-releaseTurn
			emit(runtime.Event{Kind: runtime.EventUsage, Model: "glm-5.4", InputTokens: 120, OutputTokens: 30})
		})

		tp := mustTopic(t, st, store.Topic{Title: "ACP 档位回退账面测试", AgentEfforts: map[string]string{"codex": "xhigh"}})
		sub, unsub := eng.Broker().Subscribe(tp.ID)
		defer unsub()

		mustPost(t, eng, tp.ID, "@codex 检查")
		<-updatedCh

		waitForHydratedSecondMessage(t, eng, st, tp.ID, func(m store.Message) bool {
			u := m.Usage
			return u != nil && u.ReasoningEffort == "max" && u.RequestedEffort == "xhigh" && u.EffortSource == "topic"
		})

		close(releaseTurn)
		eng.Wait()

		if !drainUsageSSE(sub, func(u *store.Usage) bool {
			return u.ReasoningEffort == "max" && u.RequestedEffort == "xhigh"
		}) {
			t.Fatalf("expected SSE message_usage_updated with requestedEffort=xhigh")
		}

		u := expectSingleAgentUsage(t, st, tp.ID)
		if u.ReasoningEffort != "max" || u.RequestedEffort != "xhigh" || u.EffortSource != "topic" {
			t.Fatalf("unexpected finalized effort fallback usage: %+v", u)
		}
	})

	simpleCases := []struct {
		name              string
		title             string
		topicEffort       string
		defaultEffort     string
		events            []runtime.Event
		wantEffort        string
		wantRequested     string
		wantSource        string
		checkJSONOmitKeys bool
	}{
		{
			name:        "non-ACP effort change without FromEffort infers requestedEffort from explicit override",
			title:       "非 ACP 档位回退推断",
			topicEffort: "xhigh",
			events: []runtime.Event{
				{Kind: runtime.EventSessionInit, SessionID: "s-codex-2", Model: "gpt-6-luna"},
				{Kind: runtime.EventModelUpdate, ReasoningEffort: "high"},
				{Kind: runtime.EventTextDelta, Text: "服务端档位调整完成。"},
			},
			wantEffort:    "high",
			wantRequested: "xhigh",
			wantSource:    "topic",
		},
		{
			name:        "compatible effort omits requestedEffort from persisted JSON",
			title:       "兼容档位不写 requestedEffort",
			topicEffort: "high",
			events: []runtime.Event{
				{Kind: runtime.EventSessionInit, SessionID: "s-ok-1", Model: "glm-5.4", ReasoningEffort: "high"},
				{Kind: runtime.EventTextDelta, Text: "档位兼容正常完成。"},
			},
			wantEffort:        "high",
			checkJSONOmitKeys: true,
		},
		{
			name:          "default effort without explicit request does not record requestedEffort",
			title:         "默认档位不误报回退",
			defaultEffort: "medium",
			events: []runtime.Event{
				{Kind: runtime.EventSessionInit, SessionID: "s-def-1", Model: "gpt-6-luna", ReasoningEffort: "medium"},
				{Kind: runtime.EventModelUpdate, ReasoningEffort: "high"},
				{Kind: runtime.EventTextDelta, Text: "默认档位切换。"},
			},
			wantEffort: "high",
		},
	}

	for _, tc := range simpleCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				for _, ev := range tc.events {
					emit(ev)
				}
			})
			if tc.defaultEffort != "" {
				eng.SetDefaultEffortLookup(func(_ context.Context, _, _ string) string { return tc.defaultEffort })
			}
			topic := store.Topic{Title: tc.title}
			if tc.topicEffort != "" {
				topic.AgentEfforts = map[string]string{"codex": tc.topicEffort}
			}
			tp := mustTopic(t, st, topic)
			mustPostWait(t, eng, tp.ID, "@codex 检查")

			u := expectSingleAgentUsage(t, st, tp.ID)
			if u.ReasoningEffort != tc.wantEffort || u.RequestedEffort != tc.wantRequested || (tc.wantSource != "" && u.EffortSource != tc.wantSource) {
				t.Fatalf("unexpected usage: %+v", u)
			}
			if tc.checkJSONOmitKeys {
				raw, err := json.Marshal(u)
				if err != nil {
					t.Fatalf("marshal usage: %v", err)
				}
				if strings.Contains(string(raw), "requestedEffort") {
					t.Fatalf("expected requestedEffort omitted from JSON when compatible, got %s", string(raw))
				}
			}
		})
	}
}

func TestResolveTurnEffortNormalizesSameAsDefault(t *testing.T) {
	t.Parallel()
	eng := New(nil, nil)
	eng.SetDefaultEffortLookup(func(_ context.Context, _, _ string) string { return "medium" })
	for _, tc := range []struct {
		name, global, topicOv, turnOv string
		wantRun, wantLast, wantSrc    string
	}{
		{"turn matches agent global", "xhigh", "", "XHIGH", "XHIGH", "XHIGH", "agent"},
		{"topic matches agent global", "xhigh", "xhigh", "", "xhigh", "xhigh", "agent"},
		{"turn matches cli default", "", "", "medium", "medium", "", "default"},
		{"topic matches cli default", "", "MEDIUM", "", "MEDIUM", "", "default"},
		{"turn overrides agent global", "high", "", "xhigh", "xhigh", "xhigh", "turn"},
		{"topic overrides cli default", "", "high", "", "high", "high", "topic"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tp := store.Topic{AgentEfforts: map[string]string{}}
			if tc.topicOv != "" {
				tp.AgentEfforts["codex"] = tc.topicOv
			}
			ag := store.Agent{ID: "codex", Adapter: "codex", ReasoningEffort: tc.global}
			run, last, eff, src := eng.resolveTurnEffort(context.Background(), tp, ag, "s1", "high", tc.turnOv)
			if run != tc.wantRun || last != tc.wantLast || eff != tc.wantRun || src != tc.wantSrc {
				t.Fatalf("got (%q,%q,%q,%q), want (%q,%q,%q,%q)", run, last, eff, src, tc.wantRun, tc.wantLast, tc.wantRun, tc.wantSrc)
			}
		})
	}
}

type scriptedStreamTurn struct {
	eng     *Engine
	st      *store.Store
	topicID string
	events  chan runtime.Event
	stop    chan struct{}
}

func startScriptedStreamTurn(t *testing.T, title, sessionID string) *scriptedStreamTurn {
	t.Helper()
	events := make(chan runtime.Event, 16)
	started, stop := make(chan struct{}), make(chan struct{})
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: sessionID})
		close(started)
		for {
			select {
			case ev := <-events:
				emit(ev)
			case <-stop:
				return
			case <-ctx.Done():
				return
			}
		}
	})
	tp := mustTopicTitle(t, st, title)
	mustPost(t, eng, tp.ID, "@claude 开始")
	waitSignal(t, started, "timed out waiting for mock turn to start")
	return &scriptedStreamTurn{eng: eng, st: st, topicID: tp.ID, events: events, stop: stop}
}

func (s *scriptedStreamTurn) finish(t *testing.T) {
	t.Helper()
	close(s.stop)
	s.eng.Wait()
}

func execRawSQL(t *testing.T, dbPath, stmt string) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(stmt); err != nil {
		t.Fatalf("exec raw sql %q: %v", stmt, err)
	}
}

func persistedAgentMessage(t *testing.T, st *store.Store, topicID string) store.Message {
	t.Helper()
	msgs := mustMessages(t, st, topicID)
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].SenderType == store.SenderAgent {
			return msgs[i]
		}
	}
	t.Fatalf("no persisted agent message found")
	return store.Message{}
}

func expectSingleAgentUsage(t *testing.T, st *store.Store, topicID string) *store.Usage {
	t.Helper()
	finalMsgs := mustMessages(t, st, topicID)
	if len(finalMsgs) != 2 || finalMsgs[1].Usage == nil {
		t.Fatalf("unexpected final messages: %+v", finalMsgs)
	}
	return finalMsgs[1].Usage
}

func waitForHydratedSecondMessage(t *testing.T, eng *Engine, st *store.Store, topicID string, match func(store.Message) bool) store.Message {
	t.Helper()
	var matched store.Message
	waitUntil(t, 2*time.Second, func() bool {
		msgs, err := st.ListMessages(context.Background(), topicID, 0)
		if err != nil || len(msgs) < 2 {
			return false
		}
		eng.HydrateStreamingMessages(topicID, msgs)
		if match(msgs[1]) {
			matched = msgs[1]
			return true
		}
		return false
	}, "hydrated second message")
	return matched
}

func waitForHydratedAgentMessage(t *testing.T, eng *Engine, st *store.Store, topicID string, match func(store.Message) bool) store.Message {
	t.Helper()
	var matched store.Message
	waitUntil(t, 3*time.Second, func() bool {
		msgs, err := st.ListMessages(context.Background(), topicID, 0)
		if err != nil || len(msgs) < 2 {
			return false
		}
		eng.HydrateStreamingMessages(topicID, msgs)
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent && match(m) {
				matched = m
				return true
			}
		}
		return false
	}, "hydrated agent message")
	return matched
}

func TestStreamFlushSkipsUnchangedColumns(t *testing.T) {
	t.Parallel()
	turn := startScriptedStreamTurn(t, "流式列增量刷新", "s-flush-columns")

	turn.events <- runtime.Event{Kind: runtime.EventThinkingDelta, Text: "先查代码"}
	turn.events <- runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Read", ToolInput: `{"file_path":"a.go"}`}
	turn.events <- runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Read", ToolOutput: "ok", ToolStatus: "ok"}
	turn.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "正在修复"}

	waitForHydratedAgentMessage(t, turn.eng, turn.st, turn.topicID, func(m store.Message) bool {
		return m.Content == "正在修复" && m.Thinking == "先查代码" && len(m.ToolEvents) == 3
	})
	turn.eng.FlushActiveStreams()
	if got := persistedAgentMessage(t, turn.st, turn.topicID); got.Content != "正在修复" || len(got.ToolEvents) != 3 {
		t.Fatalf("expected initial flush progress, got content=%q tools=%d", got.Content, len(got.ToolEvents))
	}

	// A text-only delta must flush without rewriting the unchanged tool_events_json column.
	execRawSQL(t, turn.st.Path(), `CREATE TRIGGER block_tool_events BEFORE UPDATE OF tool_events_json ON messages BEGIN SELECT RAISE(ABORT, 'unexpected tool_events_json write'); END;`)
	turn.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "，继续正文"}
	waitForHydratedAgentMessage(t, turn.eng, turn.st, turn.topicID, func(m store.Message) bool {
		return m.Content == "正在修复，继续正文"
	})
	turn.eng.FlushActiveStreams()
	got := persistedAgentMessage(t, turn.st, turn.topicID)
	if got.Content != "正在修复，继续正文" || len(got.ToolEvents) != 3 {
		t.Fatalf("text-only flush unexpected state: content=%q tools=%d", got.Content, len(got.ToolEvents))
	}
	execRawSQL(t, turn.st.Path(), `DROP TRIGGER block_tool_events;`)

	// A thinking-only delta must not rewrite the unchanged content column.
	execRawSQL(t, turn.st.Path(), `CREATE TRIGGER block_content BEFORE UPDATE OF content ON messages BEGIN SELECT RAISE(ABORT, 'unexpected content write'); END;`)
	turn.events <- runtime.Event{Kind: runtime.EventThinkingDelta, Text: "补充思考"}
	waitForHydratedAgentMessage(t, turn.eng, turn.st, turn.topicID, func(m store.Message) bool {
		return strings.Contains(m.Thinking, "补充思考")
	})
	turn.eng.FlushActiveStreams()
	got = persistedAgentMessage(t, turn.st, turn.topicID)
	if !strings.Contains(got.Thinking, "补充思考") || got.Content != "正在修复，继续正文" || len(got.ToolEvents) != 4 {
		t.Fatalf("thinking-only flush unexpected state: thinking=%q content=%q tools=%d", got.Thinking, got.Content, len(got.ToolEvents))
	}
	execRawSQL(t, turn.st.Path(), `DROP TRIGGER block_content;`)

	turn.finish(t)
	finalMsg := persistedAgentMessage(t, turn.st, turn.topicID)
	if finalMsg.Status != store.StatusComplete || finalMsg.Content != "正在修复，继续正文" || !strings.Contains(finalMsg.Thinking, "补充思考") || len(finalMsg.ToolEvents) != 4 {
		t.Fatalf("unexpected finalized message: status=%q content=%q thinking=%q tools=%d", finalMsg.Status, finalMsg.Content, finalMsg.Thinking, len(finalMsg.ToolEvents))
	}
	res, err := turn.st.Search(context.Background(), store.SearchOptions{Query: "继续正文"})
	if err != nil {
		t.Fatalf("search finalized message: %v", err)
	}
	found := false
	for _, hit := range res.Messages {
		if hit.MessageID == finalMsg.ID {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected finalized message %s to be searchable, got %+v", finalMsg.ID, res.Messages)
	}
}

func TestStreamFlushRetainsRevisionAfterWriteFailure(t *testing.T) {
	t.Parallel()
	turn := startScriptedStreamTurn(t, "流式写失败重试", "s-flush-retry")

	turn.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "第一段"}
	waitForHydratedAgentMessage(t, turn.eng, turn.st, turn.topicID, func(m store.Message) bool {
		return m.Content == "第一段"
	})
	turn.eng.FlushActiveStreams()
	if got := persistedAgentMessage(t, turn.st, turn.topicID); got.Content != "第一段" {
		t.Fatalf("expected first segment persisted, got %q", got.Content)
	}

	execRawSQL(t, turn.st.Path(), `CREATE TRIGGER block_progress BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;`)
	turn.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "第二段"}
	waitForHydratedAgentMessage(t, turn.eng, turn.st, turn.topicID, func(m store.Message) bool {
		return m.Content == "第一段第二段"
	})
	turn.eng.FlushActiveStreams()
	if got := persistedAgentMessage(t, turn.st, turn.topicID); got.Content != "第一段" {
		t.Fatalf("expected failed flush to keep old persisted content, got %q", got.Content)
	}
	execRawSQL(t, turn.st.Path(), `DROP TRIGGER block_progress;`)

	// Without any new event, retrying the flush must persist the retained revision.
	turn.eng.FlushActiveStreams()
	if got := persistedAgentMessage(t, turn.st, turn.topicID); got.Content != "第一段第二段" {
		t.Fatalf("expected retry flush to persist retained revision, got %q", got.Content)
	}

	turn.finish(t)
	finalMsg := persistedAgentMessage(t, turn.st, turn.topicID)
	if finalMsg.Status != store.StatusComplete || finalMsg.Content != "第一段第二段" {
		t.Fatalf("unexpected final message: status=%q content=%q", finalMsg.Status, finalMsg.Content)
	}
}

func TestStreamFlushPersistsCloseThinkingDuration(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {})
	ctx := context.Background()
	tp := mustTopicTitle(t, st, "思考时长落盘")
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    "claude",
		Status:     store.StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create message: %v", err)
	}

	sb := newStreamBuffer(tp.ID, msg.ID)
	seg := newRunSegment(eng, nil, queuedTask{topicID: tp.ID, agentID: "claude"}, msg, store.ChannelPublic, sb)
	start := time.Now().UTC()
	sb.appendThinking("先查代码", start)
	seg.flush()
	got, err := st.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message: %v", err)
	}
	if len(got.ToolEvents) != 1 || got.ToolEvents[0].DurationMS != 0 {
		t.Fatalf("expected persisted thinking event with zero duration, got %+v", got.ToolEvents)
	}

	sb.closeThinking(start.Add(150 * time.Millisecond))
	seg.flush()
	got, err = st.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatalf("get message after closeThinking: %v", err)
	}
	if len(got.ToolEvents) != 1 || got.ToolEvents[0].DurationMS != 150 {
		t.Fatalf("expected closeThinking to mark tools dirty and persist duration, got %+v", got.ToolEvents)
	}
}

func TestLiveUsageAcrossRetriesAndSegments(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"retry", "steer"} {
		t.Run(mode, func(t *testing.T) {
			first := make(chan struct{})
			eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steer <-chan string, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "session", Model: "test-model"})
				select {
				case <-first:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "after"})
					emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 20, OutputTokens: 2})
					return
				default:
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "before"})
				emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 5})
				emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 10, OutputTokens: 1, CacheReadTokens: 4, CacheWriteTokens: 2, ReasoningTokens: 1})
				close(first)
				if mode == "retry" {
					emit(runtime.Event{Kind: runtime.EventError, Err: "transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found."})
					return
				}
				select {
				case <-steer:
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Second):
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "after"})
				emit(runtime.Event{Kind: runtime.EventUsage, InputTokens: 30, OutputTokens: 3, CacheReadTokens: 4, CacheWriteTokens: 2, ReasoningTokens: 1})
			})
			eng.SetTransientRetryDelays([]time.Duration{time.Millisecond})
			tp := mustTopicTitle(t, st, "live usage")
			sub, unsubscribe := eng.Broker().Subscribe(tp.ID)
			defer unsubscribe()

			var live []int
			sealed := false
			collect := func(ev SSEEvent) {
				switch ev.Type {
				case "message_usage_updated":
					u := ev.Data.(map[string]any)["usage"].(*store.Usage)
					if u.InputTokens > 0 {
						live = append(live, u.InputTokens)
					}
				case "message_done":
					if m, ok := ev.Data.(store.Message); ok && m.Content == "before" {
						sealed = true
						if u := m.Usage; u == nil || u.Model != "test-model" || u.InputTokens+u.OutputTokens+u.CacheReadTokens+u.CacheWriteTokens+u.ReasoningTokens != 0 {
							t.Fatalf("sealed usage: %+v", u)
						}
					}
				}
			}
			mustPost(t, eng, tp.ID, "@claude start")
			if mode == "steer" {
				deadline := time.After(5 * time.Second)
				for len(live) == 0 || live[len(live)-1] != 10 {
					select {
					case ev := <-sub:
						collect(ev)
					case <-deadline:
						t.Fatalf("waiting for first segment usage, live=%v", live)
					}
				}
				mustPost(t, eng, tp.ID, "@claude continue")
			}
			eng.Wait()
			for len(sub) > 0 {
				collect(<-sub)
			}
			if len(live) != 3 || live[0] != 5 || live[1] != 10 || live[2] != 30 || (mode == "steer" && !sealed) {
				t.Fatalf("live=%v sealed=%v", live, sealed)
			}
			msgs := mustMessages(t, st, tp.ID)
			for i, m := range msgs {
				if i < len(msgs)-1 {
					if m.Usage != nil && m.Usage.InputTokens != 0 {
						t.Fatalf("earlier usage: %+v", m.Usage)
					}
					continue
				}
				if u := m.Usage; u == nil || u.InputTokens != 30 || u.OutputTokens != 3 || u.CacheReadTokens != 4 || u.CacheWriteTokens != 2 || u.ReasoningTokens != 1 {
					t.Fatalf("final usage: %+v", u)
				}
			}
		})
	}
}

func TestTailRunesBoundaries(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		in   string
		max  int
		want string
	}{
		{name: "empty", in: "", max: 10, want: ""},
		{name: "whitespace_only", in: "  \t\n  ", max: 10, want: ""},
		{name: "zero_max", in: "  hello  ", max: 0, want: "hello"},
		{name: "negative_max", in: "  hello  ", max: -3, want: "hello"},
		{name: "ascii_shorter", in: "abc", max: 5, want: "abc"},
		{name: "ascii_exact", in: "abcde", max: 5, want: "abcde"},
		{name: "ascii_longer", in: "abcdef", max: 5, want: "…bcdef"},
		{name: "trimmed_exact_no_ellipsis", in: "   abcde   ", max: 5, want: "abcde"},
		{name: "trimmed_longer", in: "  hello world  ", max: 5, want: "…world"},
		{name: "cjk_shorter", in: "你好", max: 4, want: "你好"},
		{name: "cjk_exact", in: "你好世界", max: 4, want: "你好世界"},
		{name: "cjk_over_by_one", in: "你好世界!", max: 4, want: "…好世界!"},
		{name: "emoji_4byte_boundary", in: "a🚀b🎉c", max: 3, want: "…b🎉c"},
		{name: "emoji_exact", in: "🚀🎉🔥", max: 3, want: "🚀🎉🔥"},
		{name: "mixed_cjk_emoji", in: "前导🚀中文字🎉尾", max: 5, want: "…中文字🎉尾"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tailRunes(tc.in, tc.max); got != tc.want {
				t.Fatalf("tailRunes(%q, %d) = %q, want %q", tc.in, tc.max, got, tc.want)
			}
		})
	}

	// Large input regression sanity check (must stay O(max), not O(N)).
	big := strings.Repeat("甲乙丙丁🚀", 20000) + "TAIL1234"
	if got := tailRunes(big, 8); got != "…TAIL1234" {
		t.Fatalf("large tailRunes = %q, want %q", got, "…TAIL1234")
	}
}

func TestStreamBufferThinkingBuilderMultiSegmentConsistency(t *testing.T) {
	t.Parallel()
	sb := newStreamBuffer("tp-think", "msg-think")
	base := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)

	var wantFirst strings.Builder
	for i := 0; i < 1000; i++ {
		chunk := "思考片段"
		wantFirst.WriteString(chunk)
		sb.appendThinking(chunk, base.Add(time.Duration(i+1)*time.Millisecond))
	}

	_, thinking1, tools1, _ := sb.snapshot()
	if thinking1 != wantFirst.String() {
		t.Fatalf("mid-stream thinking mismatch: len=%d want=%d", len(thinking1), wantFirst.Len())
	}
	if len(tools1) != 1 || tools1[0].Output != wantFirst.String() || tools1[0].DurationMS != 999 {
		t.Fatalf("unexpected mid-stream thinking tool event: count=%d len=%d dur=%d", len(tools1), len(tools1[0].Output), tools1[0].DurationMS)
	}

	sb.closeThinking(base.Add(1500 * time.Millisecond))
	sb.appendToolEvent(store.ToolEvent{ID: "call-1", Type: "tool_use", ToolName: "Read", Status: "pending"})

	var wantSecond strings.Builder
	for i := 0; i < 1000; i++ {
		chunk := "第二段"
		wantSecond.WriteString(chunk)
		sb.appendThinking(chunk, base.Add(time.Duration(2000+i)*time.Millisecond))
	}

	_, thinking2, tools2, rev2, _, _, _ := sb.flushSnapshot(0, 0, 0)
	if rev2 != 2001 {
		t.Fatalf("expected flushSnapshot rev=2001, got %d", rev2)
	}
	if thinking2 != wantFirst.String()+wantSecond.String() {
		t.Fatalf("combined thinking mismatch: len=%d want=%d", len(thinking2), wantFirst.Len()+wantSecond.Len())
	}
	if len(tools2) != 3 {
		t.Fatalf("expected 3 tool events (think-1, tool_use, think-2), got %d", len(tools2))
	}
	if tools2[0].Output != wantFirst.String() || tools2[0].DurationMS != 1499 {
		t.Fatalf("first thinking segment corrupted: len=%d dur=%d", len(tools2[0].Output), tools2[0].DurationMS)
	}
	if tools2[2].Output != wantSecond.String() || tools2[2].DurationMS != 999 {
		t.Fatalf("second thinking segment mismatch: len=%d dur=%d", len(tools2[2].Output), tools2[2].DurationMS)
	}
}

func TestHotHandoverPersistedStreamRevPreventsCrossSnapshotDuplication(t *testing.T) {
	t.Parallel()
	turn := startScriptedStreamTurn(t, "热交接 streamRev 快照防重字", "s-handover-rev")

	turn.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "A"}
	turn.events <- runtime.Event{Kind: runtime.EventTextDelta, Text: "B"}
	waitForHydratedAgentMessage(t, turn.eng, turn.st, turn.topicID, func(m store.Message) bool {
		return m.Content == "AB" && m.StreamRev == 2
	})
	turn.eng.FlushActiveStreams()

	// Successor engine shares SQLite store with NO local streamBuffer for this message.
	successor := New(turn.st, runtime.NewDefaultRegistry())
	msgs := mustMessages(t, turn.st, turn.topicID)
	successor.HydrateStreamingMessages(turn.topicID, msgs)

	var streamingMsg store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent {
			streamingMsg = m
		}
	}
	if streamingMsg.Status != store.StatusStreaming || streamingMsg.Content != "AB" {
		t.Fatalf("unexpected successor snapshot: status=%q content=%q", streamingMsg.Status, streamingMsg.Content)
	}
	if streamingMsg.StreamRev != 2 {
		t.Fatalf("successor snapshot must carry persisted streamRev=2 to deduplicate replayed B@2, got %d", streamingMsg.StreamRev)
	}

	turn.finish(t)
	for _, m := range mustMessages(t, turn.st, turn.topicID) {
		if m.ID == streamingMsg.ID && m.StreamRev != 0 {
			t.Fatalf("finalized message must clear streamRev, got %d", m.StreamRev)
		}
	}
}

func TestHotHandoverLegacyPredecessorWithoutStreamRevDeduplicatesReplayedDelta(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	st := openTestStore(t, filepath.Join(t.TempDir(), "legacy-handover.db"))
	tp := mustTopicTitle(t, st, "旧版热交接防重字")
	// Legacy predecessor (e.g. 75b7577) wrote "A" without stream_rev (stream_rev=0).
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		AgentID:    "claude",
		Content:    "A",
		Status:     store.StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming message: %v", err)
	}

	// Keep the socket path short: t.TempDir includes the full test name.
	sockBase := "/tmp"
	if goruntime.GOOS == "windows" {
		sockBase = ""
	}
	sockDir, err := os.MkdirTemp(sockBase, "clowder-legacy-br-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(sockDir)
	sock := filepath.Join(sockDir, "b")
	bs, err := handoff.StartBridgeServer(sock, nil)
	if err != nil {
		t.Fatalf("StartBridgeServer: %v", err)
	}
	defer bs.Close()

	successor := New(st, runtime.NewDefaultRegistry())
	sseCh, unsub := successor.Broker().Subscribe(tp.ID)
	defer unsub()

	successor.AttachUpstreams(ctx, []handoff.UpstreamBridge{{
		BridgeSock: sock,
		ActiveSlots: []handoff.ActiveSlot{{
			TopicID:   tp.ID,
			AgentID:   "claude",
			MessageID: msg.ID,
			Channel:   string(store.ChannelPublic),
		}},
	}})

	// Legacy predecessor emits B@2 over bridge, then its 1s flusher writes "AB" with stream_rev=0.
	deltaRaw, _ := json.Marshal(map[string]any{
		"messageId": msg.ID, "agentId": "claude", "kind": "text", "text": "B", "rev": 2,
	})
	bs.Emit(handoff.BridgeEvent{Kind: "sse", TopicID: tp.ID, EventType: "delta", EventData: deltaRaw})
	if ev := waitSignalTimeout(t, sseCh, 2*time.Second, "timed out waiting for bridged delta"); ev.Type != "delta" {
		t.Fatalf("expected bridged delta, got %+v", ev)
	}

	// Simulate legacy 75b7577 flusher writing "AB" without stream_rev.
	if err := st.UpdateStreamingProgress(ctx, msg.ID, store.StreamingProgress{Content: new("AB")}); err != nil {
		t.Fatalf("legacy flush: %v", err)
	}

	msgs := mustMessages(t, st, tp.ID)
	successor.HydrateStreamingMessages(tp.ID, msgs)
	if len(msgs) != 1 || msgs[0].Content != "AB" || msgs[0].StreamRev != 2 {
		t.Fatalf("expected hydrated legacy handover snapshot Content=%q StreamRev=2, got Content=%q StreamRev=%d", "AB", msgs[0].Content, msgs[0].StreamRev)
	}

	// Bridged message_done must clean up the remote stream mirror.
	doneRaw, _ := json.Marshal(store.Message{ID: msg.ID, TopicID: tp.ID, Status: store.StatusComplete, Content: "AB"})
	bs.Emit(handoff.BridgeEvent{Kind: "sse", TopicID: tp.ID, EventType: "message_done", EventData: doneRaw})
	if ev := waitSignalTimeout(t, sseCh, 2*time.Second, "timed out waiting for bridged message_done"); ev.Type != "message_done" {
		t.Fatalf("expected bridged message_done, got %+v", ev)
	}
	if sb := successor.getStreamBuffer(msg.ID); sb != nil {
		t.Fatalf("expected remote stream mirror cleaned up after message_done")
	}
}
