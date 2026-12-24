package runtime

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"sync"
	"time"
)

// MockRunner is a deterministic in-process runner for tests and offline UI demos.
type MockRunner struct {
	mu               sync.Mutex
	BeforeRun        func(req RunRequest) error
	Handler          func(ctx context.Context, req RunRequest, emit func(Event))
	SteerHandler     func(ctx context.Context, req RunRequest, steerCh <-chan string, emit func(Event))
	Calls            []RunRequest
	SteerAttachments [][]Attachment
}

func NewMockRunner() *MockRunner {
	return &MockRunner{}
}

type mockRunHandle struct {
	owner   *MockRunner
	events  <-chan Event
	steerCh chan string

	mu     sync.Mutex
	closed bool
}

func (h *mockRunHandle) Events() <-chan Event { return h.events }

func (h *mockRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return ErrSteerClosed
	}
	ch := h.steerCh
	owner := h.owner
	h.mu.Unlock()

	if owner != nil && len(attachments) > 0 {
		owner.mu.Lock()
		cp := append([]Attachment(nil), attachments...)
		owner.SteerAttachments = append(owner.SteerAttachments, cp)
		owner.mu.Unlock()
	}

	select {
	case ch <- text:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (h *mockRunHandle) markClosed() {
	h.mu.Lock()
	h.closed = true
	h.mu.Unlock()
}

func (m *MockRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	m.mu.Lock()
	m.Calls = append(m.Calls, req)
	beforeRun := m.BeforeRun
	handler := m.Handler
	steerHandler := m.SteerHandler
	m.mu.Unlock()

	if beforeRun != nil {
		if err := beforeRun(req); err != nil {
			return nil, err
		}
	}

	ch := make(chan Event, 32)
	if steerHandler != nil {
		steerCh := make(chan string, 16)
		handle := &mockRunHandle{owner: m, events: ch, steerCh: steerCh}
		go func() {
			defer func() {
				handle.markClosed()
				close(ch)
			}()
			emit := func(ev Event) {
				select {
				case ch <- ev:
				case <-ctx.Done():
				}
			}
			steerHandler(ctx, req, steerCh, emit)
			emit(Event{Kind: EventDone})
		}()
		return handle, nil
	}

	go func() {
		defer close(ch)
		emit := func(ev Event) {
			select {
			case ch <- ev:
			case <-ctx.Done():
			}
		}

		if handler != nil {
			handler(ctx, req, emit)
			emit(Event{Kind: EventDone})
			return
		}

		emit(Event{Kind: EventSessionInit, SessionID: "mock-sess-" + req.AgentID})
		emit(Event{Kind: EventThinkingDelta, Text: "正在理解上下文..."})
		delay := 20 * time.Millisecond
		if raw := os.Getenv("CLOWDER_MOCK_DELAY_MS"); raw != "" {
			if ms, err := strconv.Atoi(raw); err == nil && ms > 0 {
				delay = time.Duration(ms) * time.Millisecond
			}
		}
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			emit(Event{Kind: EventError, Err: "已取消执行"})
			emit(Event{Kind: EventDone})
			return
		}
		reply := fmt.Sprintf("[%s] 已收到你的消息。当前工作目录：`%s`。", req.AgentID, req.Cwd)
		emit(Event{Kind: EventTextDelta, Text: reply})
		emit(Event{Kind: EventUsage, InputTokens: 120, OutputTokens: 32})
		emit(Event{Kind: EventDone})
	}()
	return staticRunHandle{events: ch}, nil
}
