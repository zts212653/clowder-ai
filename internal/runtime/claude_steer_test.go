package runtime

import (
	"context"
	"io"
	"strings"
	"testing"
)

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
}

func TestClaudeRunHandleReplayAccountingCrossPlatform(t *testing.T) {
	t.Parallel()
	pr, pw := io.Pipe()
	go func() {
		_, _ = io.Copy(io.Discard, pr)
	}()
	h := &claudeRunHandle{
		stdin:         pw,
		sentMessages:  1,
		pendingSteers: map[string]struct{}{},
	}

	h.markUserReplay(claudeInitFrameUUID)
	if err := h.Steer(context.Background(), "steer-1"); err != nil {
		t.Fatalf("Steer 1 failed: %v", err)
	}
	// Result #1 arrives before steer-1 is replayed -> stdin must stay open.
	h.finishResult(false)
	if err := h.Steer(context.Background(), "steer-2"); err != nil {
		t.Fatalf("Steer 2 after result#1 failed (stdin closed prematurely): %v", err)
	}

	// Replaying steer-1 alone still leaves steer-2 pending -> stdin must stay open.
	h.markUserReplay("clowder-steer-1")
	h.finishResult(false)
	if h.closed.Load() {
		t.Fatalf("expected stdin still open while steer-2 is pending")
	}

	// Replaying steer-2 drains pendingSteers -> finishResult closes stdin cleanly.
	h.markUserReplay("clowder-steer-2")
	h.finishResult(false)
	if !h.closed.Load() {
		t.Fatalf("expected stdin closed once all steers replayed")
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
