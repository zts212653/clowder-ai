package engine

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type lastEventHarness struct {
	tr     *turnRunner
	slot   *agentSlot
	st     *attemptStreamState
	events <-chan SSEEvent
}

func newLastEventHarness(t *testing.T) *lastEventHarness {
	t.Helper()
	broker := NewBroker()
	events, unsub := broker.Subscribe("topic-last-event")
	t.Cleanup(unsub)

	eng := &Engine{broker: broker}
	slot := &agentSlot{slotTurnState: slotTurnState{startedAt: time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)}}
	sb := newStreamBuffer("topic-last-event", "msg-1")
	sb.appendToolEvent(store.ToolEvent{ID: "t1", Type: "tool_use", ToolName: "bash", Status: "pending", Timestamp: time.Now().UTC()})
	sb.appendToolEvent(store.ToolEvent{ID: "t2", Type: "tool_use", ToolName: "bash", Status: "pending", Timestamp: time.Now().UTC()})

	task := queuedTask{topicID: "topic-last-event", agentID: "agent-1"}
	seg := newRunSegment(eng, slot, task, store.Message{ID: "msg-1", TopicID: "topic-last-event"}, store.ChannelPublic, sb)
	tr := &turnRunner{
		e:       eng,
		ctx:     context.Background(),
		slot:    slot,
		task:    task,
		agent:   store.Agent{ID: "agent-1", DisplayName: "Agent", Adapter: "mock"},
		channel: store.ChannelPublic,
		seg:     seg,
	}
	st := &attemptStreamState{
		toolSpans: map[string]*activeToolSpan{},
		toolUses:  map[string]toolUseRecord{},
		progressEmitter: newToolProgressEmitter(toolProgressSSEThrottle, func(payload map[string]any) {
			broker.Publish("topic-last-event", SSEEvent{Type: "tool_progress", Data: payload})
		}),
		lastEmptyProgressEmit: map[string]time.Time{},
	}
	return &lastEventHarness{tr: tr, slot: slot, st: st, events: events}
}

func waitLastEventSSE(t *testing.T, ch <-chan SSEEvent, wantType string) map[string]any {
	t.Helper()
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for {
		select {
		case ev := <-ch:
			if ev.Type != wantType {
				continue
			}
			data, _ := ev.Data.(map[string]any)
			return data
		case <-timer.C:
			t.Fatalf("timed out waiting for %s SSE", wantType)
		}
	}
}

func TestToolProgressOnlyAdvancesLastEventAtOnRealUpdate(t *testing.T) {
	t.Parallel()
	t.Run("unchanged progress keeps existing timestamp", func(t *testing.T) {
		h := newLastEventHarness(t)
		original := time.Date(2000, 1, 2, 3, 4, 5, 0, time.UTC)
		h.slot.lastEventAt = original

		h.tr.handleToolProgress(h.st, runtime.Event{
			Kind:              runtime.EventToolProgress,
			ToolUseID:         "t1",
			ToolName:          "bash",
			ToolOutput:        "",
			ToolOutputReplace: true,
		})
		if !h.slot.lastEventAt.Equal(original) {
			t.Fatalf("unchanged tool_progress advanced lastEventAt: got=%v want=%v", h.slot.lastEventAt, original)
		}
		data := waitLastEventSSE(t, h.events, "agent_status")
		if got, _ := data["lastEventAt"].(string); got != original.Format(time.RFC3339Nano) {
			t.Fatalf("throttled agent_status must carry the existing lastEventAt: got=%q want=%q", got, original.Format(time.RFC3339Nano))
		}

		h.tr.handleToolProgress(h.st, runtime.Event{
			Kind:              runtime.EventToolProgress,
			ToolUseID:         "t1",
			ToolName:          "bash",
			ToolOutput:        "real output",
			ToolOutputReplace: true,
		})
		if !h.slot.lastEventAt.After(original) {
			t.Fatalf("real tool_progress did not advance lastEventAt: got=%v original=%v", h.slot.lastEventAt, original)
		}
		waitLastEventSSE(t, h.events, "tool_progress")
	})

	t.Run("zero timestamp is omitted from throttled status", func(t *testing.T) {
		h := newLastEventHarness(t)
		if !h.slot.lastEventAt.IsZero() {
			t.Fatalf("expected zero initial lastEventAt")
		}
		h.tr.handleToolProgress(h.st, runtime.Event{
			Kind:              runtime.EventToolProgress,
			ToolUseID:         "t2",
			ToolName:          "bash",
			ToolOutput:        "",
			ToolOutputReplace: true,
		})
		if !h.slot.lastEventAt.IsZero() {
			t.Fatalf("unchanged tool_progress must not initialize lastEventAt: got=%v", h.slot.lastEventAt)
		}
		data := waitLastEventSSE(t, h.events, "agent_status")
		if _, exists := data["lastEventAt"]; exists {
			t.Fatalf("zero lastEventAt must be omitted from agent_status payload: %v", data)
		}
	})

	t.Run("empty replace after real output keeps preview and timestamp", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			h := newLastEventHarness(t)
			h.tr.handleToolProgress(h.st, runtime.Event{
				Kind:              runtime.EventToolProgress,
				ToolUseID:         "t1",
				ToolName:          "bash",
				ToolOutput:        "real output",
				ToolOutputReplace: true,
			})
			afterReal := h.slot.lastEventAt
			if afterReal.IsZero() {
				t.Fatal("real tool_progress did not set lastEventAt")
			}
			if got := toolPreview(h, "t1"); got != "real output" {
				t.Fatalf("real tool_progress preview = %q, want %q", got, "real output")
			}
			waitLastEventSSE(t, h.events, "tool_progress")

			time.Sleep(20 * time.Millisecond)
			h.tr.handleToolProgress(h.st, runtime.Event{
				Kind:              runtime.EventToolProgress,
				ToolUseID:         "t1",
				ToolName:          "bash",
				ToolOutput:        "",
				ToolOutputReplace: true,
			})
			if !h.slot.lastEventAt.Equal(afterReal) {
				t.Fatalf("empty replace advanced lastEventAt: got=%v want=%v", h.slot.lastEventAt, afterReal)
			}
			if got := toolPreview(h, "t1"); got != "real output" {
				t.Fatalf("empty replace wiped preview: got=%q want=%q", got, "real output")
			}
			waitLastEventSSE(t, h.events, "agent_status")

			time.Sleep(20 * time.Millisecond)
			h.tr.handleToolProgress(h.st, runtime.Event{
				Kind:              runtime.EventToolProgress,
				ToolUseID:         "t1",
				ToolName:          "bash",
				ToolOutput:        "real output",
				ToolOutputReplace: true,
			})
			if !h.slot.lastEventAt.Equal(afterReal) {
				t.Fatalf("repeated unchanged output advanced lastEventAt: got=%v want=%v", h.slot.lastEventAt, afterReal)
			}
			if got := toolPreview(h, "t1"); got != "real output" {
				t.Fatalf("repeated unchanged output changed preview: got=%q want=%q", got, "real output")
			}
		})
	})
}

func toolPreview(h *lastEventHarness, toolID string) string {
	_, _, events, _ := h.tr.seg.sb.snapshot()
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].ID == toolID && events[i].Type == "tool_use" {
			return events[i].Output
		}
	}
	return ""
}

func TestUsageOnlyAdvancesLastEventAtWhenTokenCountsAdvance(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		h := newLastEventHarness(t)
		h.tr.handleUsageEvent(h.st, runtime.Event{
			Kind:         runtime.EventUsage,
			InputTokens:  10,
			OutputTokens: 5,
		})
		first := h.slot.lastEventAt
		if first.IsZero() {
			t.Fatal("initial usage did not set lastEventAt")
		}

		time.Sleep(20 * time.Millisecond)
		h.tr.handleUsageEvent(h.st, runtime.Event{
			Kind:         runtime.EventUsage,
			InputTokens:  10,
			OutputTokens: 5,
		})
		if !h.slot.lastEventAt.Equal(first) {
			t.Fatalf("non-advancing usage refreshed lastEventAt: got=%v want=%v", h.slot.lastEventAt, first)
		}

		time.Sleep(20 * time.Millisecond)
		h.tr.handleUsageEvent(h.st, runtime.Event{
			Kind:         runtime.EventUsage,
			InputTokens:  10,
			OutputTokens: 6,
		})
		if !h.slot.lastEventAt.After(first) {
			t.Fatalf("advancing usage did not refresh lastEventAt: got=%v first=%v", h.slot.lastEventAt, first)
		}
	})
}
