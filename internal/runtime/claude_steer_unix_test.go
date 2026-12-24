//go:build darwin || linux

package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestClaudeRunnerKeepsStdinOpenUntilSteersReplayed(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	script := filepath.Join(tmpDir, "fake-claude-steer.sh")
	body := `#!/bin/sh
IFS= read -r line1 || exit 1
printf '{"type":"system","subtype":"init","session_id":"sess-replay-1","model":"claude-sonnet-4-6"}\n'
printf '{"type":"user","isReplay":true,"uuid":"clowder-init","message":{"role":"user","content":"initial"}}\n'
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"TURN1"}]}}\n'
sleep 0.15
printf '{"type":"result","subtype":"success","session_id":"sess-replay-1","duration_ms":100,"duration_api_ms":80,"total_cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":5}}\n'

IFS= read -r line2 || exit 2
printf '{"type":"user","isReplay":true,"uuid":"clowder-steer-1","message":{"role":"user","content":"steer1"}}\n'
printf '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"TURN2"}]}}\n'
sleep 0.15
printf '{"type":"result","subtype":"success","session_id":"sess-replay-1","duration_ms":250,"duration_api_ms":180,"total_cost_usd":0.025,"usage":{"input_tokens":20,"output_tokens":8}}\n'

IFS= read -r line3 || exit 3
printf '{"type":"user","isReplay":true,"uuid":"clowder-steer-2","message":{"role":"user","content":"steer2"}}\n'
printf '{"type":"assistant","message":{"id":"m3","content":[{"type":"text","text":"TURN3"}]}}\n'
printf '{"type":"result","subtype":"success","session_id":"sess-replay-1","duration_ms":400,"duration_api_ms":300,"total_cost_usd":0.04,"usage":{"input_tokens":30,"output_tokens":12}}\n'

IFS= read -r _eof && exit 4
exit 0
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("write fake claude script: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	runner := &ClaudeRunner{Binary: script}
	handle, err := runner.Run(ctx, RunRequest{Prompt: "hello"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	var texts []string
	var lastUsage Event
	var gotErr string
	sent1, sent2 := false, false
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventTextDelta:
			texts = append(texts, ev.Text)
			if ev.Text == "TURN1" && !sent1 {
				sent1 = true
				if sErr := handle.Steer(ctx, "first steer"); sErr != nil {
					t.Fatalf("first Steer failed: %v", sErr)
				}
			}
			if ev.Text == "TURN2" && !sent2 {
				sent2 = true
				if sErr := handle.Steer(ctx, "second steer during turn 2"); sErr != nil {
					t.Fatalf("second Steer failed (stdin closed prematurely?): %v", sErr)
				}
			}
		case EventUsage:
			lastUsage = ev
		case EventError:
			gotErr = ev.Err
		}
	}
	if gotErr != "" {
		t.Fatalf("unexpected error: %s", gotErr)
	}
	if joined := strings.Join(texts, "|"); joined != "TURN1|TURN2|TURN3" {
		t.Fatalf("expected all 3 turns delivered, got %q", joined)
	}
	if lastUsage.InputTokens != 60 || lastUsage.OutputTokens != 25 {
		t.Fatalf("expected accumulated token usage (60/25), got %+v", lastUsage)
	}
}

func TestClaudeRunnerReplayFallbackAndLegacyNoReplayCloseCleanly(t *testing.T) {
	t.Parallel()

	t.Run("server-generated random uuid replay does not hang", func(t *testing.T) {
		tmpDir := t.TempDir()
		script := filepath.Join(tmpDir, "fake-claude-rand-uuid.sh")
		body := `#!/bin/sh
IFS= read -r _l1 || exit 1
printf '{"type":"user","isReplay":true,"uuid":"srv-uuid-1","message":{"role":"user","content":"init"}}\n'
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"T1"}]}}\n'
sleep 0.1
printf '{"type":"result","subtype":"success","usage":{"input_tokens":1,"output_tokens":1}}\n'
IFS= read -r _l2 || exit 2
printf '{"type":"user","isReplay":true,"uuid":"srv-uuid-2","message":{"role":"user","content":"steer"}}\n'
printf '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"T2"}]}}\n'
printf '{"type":"result","subtype":"success","usage":{"input_tokens":2,"output_tokens":2}}\n'
IFS= read -r _eof && exit 3
exit 0
`
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatalf("write script: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		h, err := (&ClaudeRunner{Binary: script}).Run(ctx, RunRequest{Prompt: "init"})
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		var out strings.Builder
		for ev := range h.Events() {
			if ev.Kind == EventTextDelta {
				out.WriteString(ev.Text)
				if ev.Text == "T1" {
					if sErr := h.Steer(ctx, "steer"); sErr != nil {
						t.Fatalf("Steer: %v", sErr)
					}
				}
			}
			if ev.Kind == EventError {
				t.Fatalf("unexpected error: %s", ev.Err)
			}
		}
		if out.String() != "T1T2" {
			t.Fatalf("expected T1T2, got %q", out.String())
		}
	})

	t.Run("legacy script without replay closes stdin on first result", func(t *testing.T) {
		tmpDir := t.TempDir()
		script := filepath.Join(tmpDir, "fake-claude-legacy.sh")
		body := `#!/bin/sh
IFS= read -r _l1 || exit 1
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"LEGACY"}]}}\n'
printf '{"type":"result","subtype":"success","usage":{"input_tokens":1,"output_tokens":1}}\n'
IFS= read -r _eof && exit 2
exit 0
`
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatalf("write script: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		h, err := (&ClaudeRunner{Binary: script}).Run(ctx, RunRequest{Prompt: "init"})
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		var out strings.Builder
		for ev := range h.Events() {
			if ev.Kind == EventTextDelta {
				out.WriteString(ev.Text)
			}
			if ev.Kind == EventError {
				t.Fatalf("unexpected error: %s", ev.Err)
			}
		}
		if out.String() != "LEGACY" {
			t.Fatalf("expected LEGACY, got %q", out.String())
		}
	})
}
