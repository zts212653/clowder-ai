package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func assertUUIDv4(t *testing.T, raw string) {
	t.Helper()
	parsed, err := uuid.Parse(raw)
	if err != nil {
		t.Fatalf("expected valid UUID, got %q: %v", raw, err)
	}
	if parsed.Version() != 4 {
		t.Fatalf("expected UUIDv4, got v%d (%q)", parsed.Version(), raw)
	}
}

func TestClaudeStreamParserHandlesReplayStringContent(t *testing.T) {
	t.Parallel()
	p := newClaudeStreamParser()
	var replayed []string
	p.onUserReplay = func(uuid string) {
		replayed = append(replayed, uuid)
	}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	isRes := p.HandleLine([]byte(`{"type":"user","isReplay":true,"uuid":"clowder-steer-1","message":{"role":"user","content":"plain steer text"}}`), emit)
	if isRes {
		t.Fatalf("replay user frame must not be treated as result")
	}
	if len(replayed) != 1 || replayed[0] != "clowder-steer-1" {
		t.Fatalf("expected uuid clowder-steer-1 replayed, got %v", replayed)
	}
	if len(events) != 0 {
		t.Fatalf("expected no emitted events for replay frame, got %+v", events)
	}

	// Subagent user replay (with parent_tool_use_id) must not satisfy top-level replay accounting.
	p.HandleLine([]byte(`{"type":"user","isReplay":true,"parent_tool_use_id":"tu-sub","uuid":"clowder-steer-2","message":{"role":"user","content":"sub"}}`), emit)
	if len(replayed) != 1 {
		t.Fatalf("expected subagent replay ignored, got %v", replayed)
	}

	// Nor may a background-task notification, or it would pass for a steer still in flight.
	p.HandleLine([]byte(`{"type":"user","isReplay":true,"uuid":"u3","origin":{"kind":"task-notification"},"message":{"role":"user","content":"<task-notification>"}}`), emit)
	if len(replayed) != 1 {
		t.Fatalf("expected task notification replay ignored, got %v", replayed)
	}
}

func TestClaudeStreamParserEmptyTaskNotificationResultIsNotTurnEnd(t *testing.T) {
	t.Parallel()
	const origin = `"origin":{"kind":"task-notification","runId":"r1"}`
	for name, tc := range map[string]struct {
		line string
		want bool
	}{
		"stale or merged notification": {`{"type":"result","subtype":"success","num_turns":0,` + origin + `}`, false},
		"reply to a notification":      {`{"type":"result","subtype":"success","num_turns":1,` + origin + `}`, true},
		"failed notification":          {`{"type":"result","subtype":"error_during_execution","num_turns":0,` + origin + `}`, true},
		"notification, no num_turns":   {`{"type":"result","subtype":"success",` + origin + `}`, true},
		"user turn":                    {`{"type":"result","subtype":"success","num_turns":2}`, true},
		"no num_turns, no origin":      {`{"type":"result","subtype":"success"}`, true},
	} {
		if got := newClaudeStreamParser().HandleLine([]byte(tc.line), func(Event) {}); got != tc.want {
			t.Errorf("%s: turn end = %v, want %v", name, got, tc.want)
		}
	}

	// It does settle a turn held open for that report, until Claude moves on to a new message.
	p := newClaudeStreamParser()
	p.background.held = true
	empty := []byte(`{"type":"result","subtype":"success","num_turns":0,` + origin + `}`)
	if !p.HandleLine(empty, func(Event) {}) {
		t.Error("empty report left the held turn hanging")
	}
	p.HandleLine([]byte(`{"type":"user","isReplay":true,"uuid":"u","message":{"role":"user","content":"steer"}}`), func(Event) {})
	if p.HandleLine(empty, func(Event) {}) {
		t.Error("empty report cut off the answer to a steer")
	}
}

func TestClaudeRunHandleReplayAccountingCrossPlatform(t *testing.T) {
	t.Parallel()
	pr, pw := io.Pipe()
	uuidsCh := make(chan string, 4)
	go func() {
		sc := bufio.NewScanner(pr)
		for sc.Scan() {
			var frame struct {
				UUID string `json:"uuid"`
			}
			if err := json.Unmarshal(sc.Bytes(), &frame); err == nil {
				uuidsCh <- frame.UUID
			}
		}
		close(uuidsCh)
	}()
	h := &claudeRunHandle{
		stdin:         pw,
		sentMessages:  1,
		pendingSteers: map[string]struct{}{},
		resultClosed:  make(chan struct{}),
	}

	h.markUserReplay(uuid.NewString())
	if err := h.Steer(context.Background(), "steer-1"); err != nil {
		t.Fatalf("Steer 1 failed: %v", err)
	}
	steer1UUID := <-uuidsCh
	assertUUIDv4(t, steer1UUID)

	// Result #1 arrives before steer-1 is replayed -> stdin must stay open.
	if h.finishResult(false) {
		t.Fatalf("expected stdin to remain open while steer-1 is pending")
	}
	if err := h.Steer(context.Background(), "steer-2"); err != nil {
		t.Fatalf("Steer 2 after result#1 failed (stdin closed prematurely): %v", err)
	}
	steer2UUID := <-uuidsCh
	assertUUIDv4(t, steer2UUID)
	if steer1UUID == steer2UUID {
		t.Fatalf("expected distinct steer UUIDs, both were %q", steer1UUID)
	}

	// Replaying steer-1 alone still leaves steer-2 pending -> stdin must stay open.
	h.markUserReplay(steer1UUID)
	if h.finishResult(false) || h.closed.Load() {
		t.Fatalf("expected stdin still open while steer-2 is pending")
	}

	// A steer arriving while the turn waits for a background report lifts that deadline.
	h.markUserReplay(steer2UUID)
	if !h.holdForBackground(&claudeBackground{unreported: map[string]bool{"run": true}}, 50*time.Millisecond) {
		t.Fatalf("expected the turn to wait for the unreported task")
	}
	if err := h.Steer(context.Background(), "steer-3"); err != nil {
		t.Fatalf("Steer 3 failed: %v", err)
	}
	steer3UUID := <-uuidsCh
	time.Sleep(100 * time.Millisecond)
	if h.closed.Load() {
		t.Fatalf("background deadline cut off an unanswered steer")
	}

	// Replaying the last steer drains pendingSteers -> finishResult closes stdin cleanly once.
	h.markUserReplay(steer3UUID)
	if !h.finishResult(false) || !h.closed.Load() {
		t.Fatalf("expected stdin closed once all steers replayed")
	}
	if h.finishResult(false) {
		t.Fatalf("expected second finishResult not to report closing stdin again")
	}
	if err := h.Steer(context.Background(), "late"); err != ErrSteerClosed {
		t.Fatalf("expected ErrSteerClosed after close, got %v", err)
	}
	_ = pr.Close()
}

func TestClaudeBuildArgsIncludesReplayUserMessages(t *testing.T) {
	t.Parallel()
	args := buildClaudeArgs(RunRequest{Model: "claude-sonnet-4-6"}, "")
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "--replay-user-messages") {
		t.Fatalf("expected --replay-user-messages in claude args, got %v", args)
	}
}
