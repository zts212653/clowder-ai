package memory

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func decodeUserMessages(t *testing.T, raw string) []string {
	t.Helper()
	var payload struct {
		UserMessages []string `json:"userMessages"`
	}
	must(t, json.Unmarshal([]byte(raw), &payload) == nil, "decode batch payload %q", raw)
	return payload.UserMessages
}

func TestExtractBatchTriggersByCountCharsAndIdle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("count_12", func(t *testing.T) {
		var mu sync.Mutex
		var calls [][]string
		var events chan<- Event
		comp := func(_ context.Context, _, _, user string) (string, error) {
			mu.Lock()
			calls = append(calls, decodeUserMessages(t, user))
			mu.Unlock()
			return `{"facts":[]}`, nil
		}
		svc := openSvc(t, t.TempDir(), WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp), withTickInterval(30*time.Millisecond))
		_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)
		proj := filepath.Join(t.TempDir(), "p-count")
		for i := 1; i <= 11; i++ {
			events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: fmt.Sprintf("第%d条长期约束", i)}
		}
		time.Sleep(100 * time.Millisecond)
		mu.Lock()
		must(t, len(calls) == 0, "expected 0 calls before 12 items, got %d", len(calls))
		mu.Unlock()
		events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: "第12条长期约束"}
		waitFor(t, func() bool {
			mu.Lock()
			defer mu.Unlock()
			return len(calls) == 1
		})
		mu.Lock()
		defer mu.Unlock()
		must(t, len(calls) == 1 && len(calls[0]) == 12, "expected 1 call with 12 msgs, got %+v", calls)
	})

	t.Run("chars_2000", func(t *testing.T) {
		var mu sync.Mutex
		var calls [][]string
		var events chan<- Event
		comp := func(_ context.Context, _, _, user string) (string, error) {
			mu.Lock()
			calls = append(calls, decodeUserMessages(t, user))
			mu.Unlock()
			return `{"facts":[]}`, nil
		}
		svc := openSvc(t, t.TempDir(), WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp), withTickInterval(30*time.Millisecond))
		_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)
		proj := filepath.Join(t.TempDir(), "p-chars")
		events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: strings.Repeat("记", 1999)}
		time.Sleep(100 * time.Millisecond)
		mu.Lock()
		must(t, len(calls) == 0, "expected 0 calls at 1999 runes, got %d", len(calls))
		mu.Unlock()
		events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: "住"}
		waitFor(t, func() bool {
			mu.Lock()
			defer mu.Unlock()
			return len(calls) == 1
		})
		mu.Lock()
		defer mu.Unlock()
		must(t, len(calls) == 1 && len(calls[0]) == 2, "expected 1 call with 2 msgs, got %+v", calls)
	})

	t.Run("idle_10m", func(t *testing.T) {
		var mu sync.Mutex
		var calls [][]string
		var events chan<- Event
		var nowMs atomic.Int64
		nowMs.Store(time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
		comp := func(_ context.Context, _, _, user string) (string, error) {
			mu.Lock()
			calls = append(calls, decodeUserMessages(t, user))
			mu.Unlock()
			return `{"facts":[]}`, nil
		}
		svc := openSvc(t, t.TempDir(),
			WithNotifier(func(ch chan<- Event) { events = ch }),
			WithCompleter(comp),
			WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }),
			withTickInterval(30*time.Millisecond),
		)
		_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)
		proj := filepath.Join(t.TempDir(), "p-idle")
		events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: "以后发布前先看 CI"}
		time.Sleep(80 * time.Millisecond)
		nowMs.Add((9*time.Minute + 59*time.Second).Milliseconds())
		time.Sleep(100 * time.Millisecond)
		mu.Lock()
		must(t, len(calls) == 0, "expected 0 calls before 10m idle, got %d", len(calls))
		mu.Unlock()
		nowMs.Add((2 * time.Second).Milliseconds())
		waitFor(t, func() bool {
			mu.Lock()
			defer mu.Unlock()
			return len(calls) == 1
		})
		mu.Lock()
		defer mu.Unlock()
		must(t, len(calls) == 1 && len(calls[0]) == 1 && calls[0][0] == "以后发布前先看 CI", "unexpected idle batch: %+v", calls)
	})
}

func TestExtractBatchDedupResendShortRuleAndActorIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var mu sync.Mutex
	var calls [][]string
	var events chan<- Event
	var nowMs atomic.Int64
	nowMs.Store(time.Date(2026, 2, 1, 1, 0, 0, 0, time.UTC).UnixMilli())
	comp := func(_ context.Context, _, _, user string) (string, error) {
		msgs := decodeUserMessages(t, user)
		mu.Lock()
		calls = append(calls, msgs)
		mu.Unlock()
		return `{"facts":[{"text":"` + msgs[0] + `","kind":"fact"}]}`, nil
	}
	svc := openSvc(t, t.TempDir(),
		WithNotifier(func(ch chan<- Event) { events = ch }),
		WithCompleter(comp),
		WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }),
		withTickInterval(30*time.Millisecond),
	)
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "set config: %v", err)

	// 289-rune message followed 15s later by a resend with leading @mention -> deduped to 1 item, 1 call.
	projA := filepath.Join(t.TempDir(), "p-a")
	projB := filepath.Join(t.TempDir(), "p-b")
	msg289 := strings.Repeat("规", 289)
	events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: msg289}
	time.Sleep(80 * time.Millisecond)
	nowMs.Add((15 * time.Second).Milliseconds())
	events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: "@cat-memory  " + msg289}

	// Short铁律 must NOT be dropped by any length filter; also goes to a different actor (projB).
	events <- Event{Kind: "turn", Project: projB, Channel: "public", UserText: "不要用英文"}

	time.Sleep(80 * time.Millisecond)
	nowMs.Add((11 * time.Minute).Milliseconds())
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(calls) == 2
	})
	mu.Lock()
	defer mu.Unlock()
	must(t, len(calls) == 2, "expected 2 isolated actor calls, got %d (%+v)", len(calls), calls)
	var saw289, sawShort bool
	for _, batch := range calls {
		must(t, len(batch) == 1, "expected deduped single message batch, got %+v", batch)
		if batch[0] == msg289 {
			saw289 = true
		}
		if batch[0] == "不要用英文" {
			sawShort = true
		}
	}
	must(t, saw289 && sawShort, "missing expected batch contents: %+v", calls)
}

func TestExtractBatchDropsPendingOnDisableAndClose(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var calls atomic.Int32
	var events chan<- Event
	comp := func(_ context.Context, _, _, _ string) (string, error) {
		calls.Add(1)
		return `{"facts":[]}`, nil
	}
	svc := openSvc(t, t.TempDir(),
		WithNotifier(func(ch chan<- Event) { events = ch }),
		WithCompleter(comp),
		withTickInterval(30*time.Millisecond),
	)
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "set config: %v", err)
	events <- Event{Kind: "turn", Project: filepath.Join(t.TempDir(), "p-drop"), Channel: "public", UserText: "未刷盘消息"}
	time.Sleep(60 * time.Millisecond)

	// Disabling stops worker and discards pending unflushed batch.
	_, err = svc.SetConfig(ctx, Config{Enabled: false, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil && !svc.WorkerRunning(), "disable worker: %v", err)
	must(t, calls.Load() == 0, "pending batch should be discarded on disable, got %d calls", calls.Load())

	// Re-enable, queue another pending batch, then Close -> discarded cleanly with no leak.
	_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "re-enable: %v", err)
	events <- Event{Kind: "turn", Project: filepath.Join(t.TempDir(), "p-drop2"), Channel: "public", UserText: "停机丢弃消息"}
	time.Sleep(60 * time.Millisecond)
	must(t, svc.Close() == nil && !svc.WorkerRunning(), "close worker")
	must(t, calls.Load() == 0, "pending batch should be discarded on close, got %d calls", calls.Load())
}
