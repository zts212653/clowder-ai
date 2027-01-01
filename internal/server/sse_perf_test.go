package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newSSETestServer(t *testing.T) *Server {
	t.Helper()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "sse.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv
}

type recordingFlushWriter struct {
	mu      sync.Mutex
	header  http.Header
	status  int
	buf     bytes.Buffer
	flushes atomic.Int64
	notify  chan struct{}
	blockCh chan struct{}
}

func newRecordingFlushWriter() *recordingFlushWriter {
	return &recordingFlushWriter{
		header: make(http.Header),
		notify: make(chan struct{}, 256),
	}
}

func (w *recordingFlushWriter) Header() http.Header { return w.header }

func (w *recordingFlushWriter) WriteHeader(code int) {
	w.mu.Lock()
	if w.status == 0 {
		w.status = code
	}
	w.mu.Unlock()
}

func (w *recordingFlushWriter) setBlockCh(ch chan struct{}) {
	w.mu.Lock()
	w.blockCh = ch
	w.mu.Unlock()
}

func (w *recordingFlushWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	block := w.blockCh
	w.mu.Unlock()
	if block != nil {
		<-block
	}
	w.mu.Lock()
	n, err := w.buf.Write(p)
	w.mu.Unlock()
	return n, err
}

func (w *recordingFlushWriter) Flush() {
	w.flushes.Add(1)
	select {
	case w.notify <- struct{}{}:
	default:
	}
}

func (w *recordingFlushWriter) body() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

type parsedSSEFrame struct {
	Event string
	Data  string
}

func parseSSEFrames(raw string) []parsedSSEFrame {
	blocks := strings.Split(raw, "\n\n")
	out := make([]parsedSSEFrame, 0, len(blocks))
	for _, blk := range blocks {
		blk = strings.TrimSpace(blk)
		if blk == "" {
			continue
		}
		var frame parsedSSEFrame
		for _, line := range strings.Split(blk, "\n") {
			if strings.HasPrefix(line, "event: ") {
				frame.Event = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				frame.Data = strings.TrimPrefix(line, "data: ")
			}
		}
		if frame.Event != "" {
			out = append(out, frame)
		}
	}
	return out
}

func waitForSSECondition(t *testing.T, w *recordingFlushWriter, timeout time.Duration, pred func(string) bool) string {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		body := w.body()
		if pred(body) {
			return body
		}
		rem := time.Until(deadline)
		if rem <= 0 {
			t.Fatalf("timed out waiting for SSE condition; flushes=%d body_len=%d", w.flushes.Load(), len(body))
		}
		select {
		case <-w.notify:
		case <-time.After(min(rem, 15*time.Millisecond)):
		}
	}
}

func TestSSEFirstTokenAndNonDeltaFlushImmediately(t *testing.T) {
	t.Parallel()
	srv := newSSETestServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/tp-ttft/events", nil).WithContext(ctx)
	req.SetPathValue("id", "tp-ttft")
	rw := newRecordingFlushWriter()

	done := make(chan struct{})
	go func() {
		defer close(done)
		srv.handleTopicEvents(rw, req)
	}()

	waitForSSECondition(t, rw, time.Second, func(b string) bool {
		return strings.Contains(b, "event: ready")
	})

	// 1. message_created flushes immediately.
	srv.engine.Broker().Publish("tp-ttft", engine.SSEEvent{
		Type: "message_created",
		Data: store.Message{ID: "m1", TopicID: "tp-ttft", Status: store.StatusStreaming},
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, "event: message_created")
	})

	// 2. First delta for m1 flushes immediately (TTFT).
	srv.engine.Broker().Publish("tp-ttft", engine.SSEEvent{
		Type: "delta",
		Data: map[string]any{"messageId": "m1", "agentId": "claude", "kind": "text", "text": "首", "rev": 1},
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, `"rev":1`)
	})

	// 3. Subsequent delta + message_done flushes immediately together on completion.
	srv.engine.Broker().Publish("tp-ttft", engine.SSEEvent{
		Type: "delta",
		Data: map[string]any{"messageId": "m1", "agentId": "claude", "kind": "text", "text": "字", "rev": 2},
	})
	srv.engine.Broker().Publish("tp-ttft", engine.SSEEvent{
		Type: "message_done",
		Data: store.Message{ID: "m1", TopicID: "tp-ttft", Status: store.StatusComplete, Content: "首字"},
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, "event: message_done") && strings.Contains(b, `"rev":2`)
	})

	cancel()
	<-done
}

func TestSSEConcurrentStreamingCoalescesFlushesPreservingIndependentDeltas(t *testing.T) {
	t.Parallel()
	srv := newSSETestServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/tp-burst/events", nil).WithContext(ctx)
	req.SetPathValue("id", "tp-burst")
	rw := newRecordingFlushWriter()

	done := make(chan struct{})
	go func() {
		defer close(done)
		srv.handleTopicEvents(rw, req)
	}()

	waitForSSECondition(t, rw, time.Second, func(b string) bool {
		return strings.Contains(b, "event: ready")
	})

	const (
		agents      = 4
		deltasPerAg = 50
	)
	var wg sync.WaitGroup
	for a := 0; a < agents; a++ {
		wg.Add(1)
		go func(agentIdx int) {
			defer wg.Done()
			msgID := fmt.Sprintf("msg-%d", agentIdx)
			agentID := fmt.Sprintf("agent-%d", agentIdx)
			for rev := 1; rev <= deltasPerAg; rev++ {
				srv.engine.Broker().Publish("tp-burst", engine.SSEEvent{
					Type: "delta",
					Data: map[string]any{
						"messageId": msgID,
						"agentId":   agentID,
						"kind":      "text",
						"text":      fmt.Sprintf("c%d-", rev),
						"rev":       rev,
					},
				})
				time.Sleep(time.Millisecond)
			}
			srv.engine.Broker().Publish("tp-burst", engine.SSEEvent{
				Type: "message_done",
				Data: store.Message{ID: msgID, TopicID: "tp-burst", Status: store.StatusComplete},
			})
		}(a)
	}
	wg.Wait()

	body := waitForSSECondition(t, rw, 2*time.Second, func(b string) bool {
		return strings.Count(b, "event: message_done") == agents
	})
	cancel()
	<-done

	frames := parseSSEFrames(body)
	deltaByMsg := map[string][]int{}
	doneCount := 0
	for _, fr := range frames {
		switch fr.Event {
		case "delta":
			var d struct {
				MessageID string `json:"messageId"`
				Text      string `json:"text"`
				Rev       int    `json:"rev"`
			}
			if err := json.Unmarshal([]byte(fr.Data), &d); err != nil {
				t.Fatalf("unmarshal delta %q: %v", fr.Data, err)
			}
			deltaByMsg[d.MessageID] = append(deltaByMsg[d.MessageID], d.Rev)
			wantText := fmt.Sprintf("c%d-", d.Rev)
			if d.Text != wantText {
				t.Fatalf("delta text was altered/merged for %s rev %d: got %q want %q", d.MessageID, d.Rev, d.Text, wantText)
			}
		case "message_done":
			doneCount++
		}
	}
	if doneCount != agents {
		t.Fatalf("expected %d message_done frames, got %d", agents, doneCount)
	}
	for a := 0; a < agents; a++ {
		msgID := fmt.Sprintf("msg-%d", a)
		revs := deltaByMsg[msgID]
		if len(revs) != deltasPerAg {
			t.Fatalf("message %s expected %d independent deltas, got %d", msgID, deltasPerAg, len(revs))
		}
		for i, r := range revs {
			if r != i+1 {
				t.Fatalf("message %s rev sequence broken at idx %d: got %d want %d", msgID, i, r, i+1)
			}
		}
	}

	totalEvents := agents*deltasPerAg + agents // 204 events (+1 ready = 205 without coalescing)
	flushes := rw.flushes.Load()
	if flushes >= int64(totalEvents/3) {
		t.Fatalf("expected SSE flush coalescing to converge flushes well below %d, got %d flushes for %d events", totalEvents/3, flushes, totalEvents)
	}
}

func TestSSEBrokerOverflowEmitsResyncEvent(t *testing.T) {
	t.Parallel()
	srv := newSSETestServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/tp-lag/events", nil).WithContext(ctx)
	req.SetPathValue("id", "tp-lag")
	rw := newRecordingFlushWriter()

	done := make(chan struct{})
	go func() {
		defer close(done)
		srv.handleTopicEvents(rw, req)
	}()

	waitForSSECondition(t, rw, time.Second, func(b string) bool {
		return strings.Contains(b, "event: ready")
	})

	// Stall the HTTP writer so the SSE goroutine blocks on its next write/flush,
	// letting the broker subscriber buffer overflow and enqueue a resync frame.
	stall := make(chan struct{})
	rw.setBlockCh(stall)

	// Send a non-delta event so streamSSE enters w.Write and blocks on stall.
	srv.engine.Broker().Publish("tp-lag", engine.SSEEvent{
		Type: "message_created",
		Data: store.Message{ID: "m-lag", TopicID: "tp-lag", Status: store.StatusStreaming},
	})
	time.Sleep(15 * time.Millisecond)

	// Overflow subscriber queue (>256 events) while streamSSE is blocked in w.Write.
	for i := 1; i <= 400; i++ {
		srv.engine.Broker().Publish("tp-lag", engine.SSEEvent{
			Type: "delta",
			Data: map[string]any{"messageId": "m-lag", "text": "x", "rev": i},
		})
	}
	srv.engine.Broker().Publish("tp-lag", engine.SSEEvent{
		Type: "message_done",
		Data: store.Message{ID: "m-lag", TopicID: "tp-lag", Status: store.StatusComplete},
	})

	// Unblock writer; client must receive event: resync.
	close(stall)
	body := waitForSSECondition(t, rw, time.Second, func(b string) bool {
		return strings.Contains(b, "event: resync")
	})
	cancel()
	<-done

	frames := parseSSEFrames(body)
	foundResync := false
	for _, fr := range frames {
		if fr.Event == "resync" && strings.Contains(fr.Data, `"reason":"lagged"`) && strings.Contains(fr.Data, `"topicId":"tp-lag"`) {
			foundResync = true
			break
		}
	}
	if !foundResync {
		t.Fatalf("expected resync frame with reason=lagged and topicId=tp-lag, got frames=%+v", frames)
	}
}

func TestSSEFirstTextDeltaFlushesImmediatelyAfterThinkingAndAcrossBridgedMessages(t *testing.T) {
	t.Parallel()
	srv := newSSETestServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/tp-ttft-edge/events", nil).WithContext(ctx)
	req.SetPathValue("id", "tp-ttft-edge")
	rw := newRecordingFlushWriter()

	done := make(chan struct{})
	go func() {
		defer close(done)
		srv.handleTopicEvents(rw, req)
	}()

	waitForSSECondition(t, rw, time.Second, func(b string) bool {
		return strings.Contains(b, "event: ready")
	})

	// 1. Same message emits thinking deltas first, then first text delta:
	// first text delta MUST flush immediately (<15ms, not delayed by 32ms coalescing window).
	srv.engine.Broker().Publish("tp-ttft-edge", engine.SSEEvent{
		Type: "delta",
		Data: map[string]any{"messageId": "m-think", "agentId": "claude", "kind": "thinking", "text": "思", "rev": 1},
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, `"text":"思"`)
	})
	srv.engine.Broker().Publish("tp-ttft-edge", engine.SSEEvent{
		Type: "delta",
		Data: map[string]any{"messageId": "m-think", "agentId": "claude", "kind": "thinking", "text": "考", "rev": 2},
	})
	srv.engine.Broker().Publish("tp-ttft-edge", engine.SSEEvent{
		Type: "delta",
		Data: map[string]any{"messageId": "m-think", "agentId": "claude", "kind": "text", "text": "答", "rev": 3},
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, `"text":"答"`)
	})

	// 2. Hot-handover bridged deltas arrive as json.RawMessage; distinct messages must each flush first token immediately.
	srv.engine.Broker().Publish("tp-ttft-edge", engine.SSEEvent{
		Type: "delta",
		Data: json.RawMessage(`{"messageId":"m-bridge-1","agentId":"claude","kind":"text","text":"一","rev":1}`),
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, `"messageId":"m-bridge-1"`)
	})
	srv.engine.Broker().Publish("tp-ttft-edge", engine.SSEEvent{
		Type: "delta",
		Data: json.RawMessage(`{"messageId":"m-bridge-2","agentId":"codex","kind":"text","text":"二","rev":1}`),
	})
	waitForSSECondition(t, rw, 15*time.Millisecond, func(b string) bool {
		return strings.Contains(b, `"messageId":"m-bridge-2"`)
	})

	cancel()
	<-done
}
