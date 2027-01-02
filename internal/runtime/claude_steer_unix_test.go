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
	uuidLog := filepath.Join(tmpDir, "uuids.log")
	script := filepath.Join(tmpDir, "fake-claude-steer.sh")
	body := `#!/bin/sh
extract_uuid() {
	printf '%s\n' "$1" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p'
}
IFS= read -r line1 || exit 1
u1=$(extract_uuid "$line1")
printf '%s\n' "$u1" >> "` + uuidLog + `"
printf '{"type":"system","subtype":"init","session_id":"sess-replay-1","model":"claude-sonnet-4-6"}\n'
printf '{"type":"user","isReplay":true,"uuid":"%s","message":{"role":"user","content":"initial"}}\n' "$u1"
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"TURN1"}]}}\n'
sleep 0.15
printf '{"type":"result","subtype":"success","session_id":"sess-replay-1","duration_ms":100,"duration_api_ms":80,"total_cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":5}}\n'

IFS= read -r line2 || exit 2
u2=$(extract_uuid "$line2")
printf '%s\n' "$u2" >> "` + uuidLog + `"
printf '{"type":"user","isReplay":true,"uuid":"%s","message":{"role":"user","content":"steer1"}}\n' "$u2"
printf '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"TURN2"}]}}\n'
sleep 0.15
printf '{"type":"result","subtype":"success","session_id":"sess-replay-1","duration_ms":250,"duration_api_ms":180,"total_cost_usd":0.025,"usage":{"input_tokens":20,"output_tokens":8}}\n'

IFS= read -r line3 || exit 3
u3=$(extract_uuid "$line3")
printf '%s\n' "$u3" >> "` + uuidLog + `"
printf '{"type":"user","isReplay":true,"uuid":"%s","message":{"role":"user","content":"steer2"}}\n' "$u3"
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
	rawLog, err := os.ReadFile(uuidLog)
	if err != nil {
		t.Fatalf("read uuid log: %v", err)
	}
	uuids := strings.Fields(string(rawLog))
	if len(uuids) != 3 {
		t.Fatalf("expected 3 logged UUIDs, got %v", uuids)
	}
	seen := map[string]bool{}
	for _, u := range uuids {
		assertUUIDv4(t, u)
		if seen[u] {
			t.Fatalf("duplicate UUID across init/steers: %v", uuids)
		}
		seen[u] = true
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

func TestClaudeRunnerUniqueUUIDAcrossRunsAndExitGrace(t *testing.T) {
	t.Parallel()

	t.Run("distinct UUIDv4 across resumed runs", func(t *testing.T) {
		tmpDir := t.TempDir()
		uuidLog := filepath.Join(tmpDir, "run-uuids.log")
		script := filepath.Join(tmpDir, "fake-claude-resume.sh")
		body := `#!/bin/sh
IFS= read -r line1 || exit 1
u1=$(printf '%s\n' "$line1" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p')
printf '%s\n' "$u1" >> "` + uuidLog + `"
printf '{"type":"user","isReplay":true,"uuid":"%s","message":{"role":"user","content":"p"}}\n' "$u1"
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"OK"}]}}\n'
printf '{"type":"result","subtype":"success","session_id":"sess-1","usage":{"input_tokens":1,"output_tokens":1}}\n'
IFS= read -r _eof && exit 2
exit 0
`
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatalf("write script: %v", err)
		}
		runner := &ClaudeRunner{Binary: script}
		for _, sessID := range []string{"", "sess-1"} {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			h, err := runner.Run(ctx, RunRequest{Prompt: "hello", SessionID: sessID})
			if err != nil {
				cancel()
				t.Fatalf("Run(session=%q): %v", sessID, err)
			}
			for ev := range h.Events() {
				if ev.Kind == EventError {
					t.Fatalf("unexpected error: %s", ev.Err)
				}
			}
			cancel()
		}
		raw, err := os.ReadFile(uuidLog)
		if err != nil {
			t.Fatalf("read uuid log: %v", err)
		}
		uuids := strings.Fields(string(raw))
		if len(uuids) != 2 {
			t.Fatalf("expected 2 run UUIDs, got %v", uuids)
		}
		assertUUIDv4(t, uuids[0])
		assertUUIDv4(t, uuids[1])
		if uuids[0] == uuids[1] {
			t.Fatalf("expected distinct initial UUIDs across runs, got %q twice", uuids[0])
		}
	})

	t.Run("stale task notification on resume does not start the exit grace", func(t *testing.T) {
		script := filepath.Join(t.TempDir(), "fake-claude-stale.sh")
		body := `#!/bin/sh
IFS= read -r _l1 || exit 1
printf '{"type":"result","subtype":"success","num_turns":0,"origin":{"kind":"task-notification"}}\n'
printf '{"type":"user","isReplay":true,"uuid":"u1","message":{"role":"user","content":"p"}}\n'
sleep 0.6
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"WORKED"}]}}\n'
printf '{"type":"result","subtype":"success","num_turns":1}\n'
IFS= read -r _eof && exit 2
exit 0
`
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatalf("write script: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		h, err := (&ClaudeRunner{Binary: script, resultExitGrace: 150 * time.Millisecond}).Run(ctx, RunRequest{Prompt: "p", SessionID: "sess-1"})
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		var out strings.Builder
		for ev := range h.Events() {
			switch ev.Kind {
			case EventTextDelta:
				out.WriteString(ev.Text)
			case EventError:
				t.Fatalf("unexpected error: %s", ev.Err)
			}
		}
		if out.String() != "WORKED" {
			t.Fatalf("turn was cut short, got %q", out.String())
		}
	})

	t.Run("lingering child after result is killed cleanly without error", func(t *testing.T) {
		tmpDir := t.TempDir()
		script := filepath.Join(tmpDir, "fake-claude-linger.sh")
		body := `#!/bin/sh
IFS= read -r line1 || exit 1
u1=$(printf '%s\n' "$line1" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p')
printf '{"type":"user","isReplay":true,"uuid":"%s","message":{"role":"user","content":"p"}}\n' "$u1"
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"DONE"}]}}\n'
printf '{"type":"result","subtype":"success","session_id":"sess-linger","usage":{"input_tokens":2,"output_tokens":1}}\n'
IFS= read -r _eof || true
sleep 30
`
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatalf("write script: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		start := time.Now()
		runner := &ClaudeRunner{Binary: script, resultExitGrace: 150 * time.Millisecond}
		h, err := runner.Run(ctx, RunRequest{Prompt: "linger"})
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		var out strings.Builder
		sawDone := false
		for ev := range h.Events() {
			switch ev.Kind {
			case EventTextDelta:
				out.WriteString(ev.Text)
			case EventError:
				t.Fatalf("expected no error when lingering child is reaped after success result, got %q", ev.Err)
			case EventDone:
				sawDone = true
			}
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("expected grace kill well under 2s, took %v", elapsed)
		}
		if !sawDone || out.String() != "DONE" {
			t.Fatalf("expected DONE + EventDone, got text=%q done=%v", out.String(), sawDone)
		}
	})
}

func TestClaudeRunnerAppliesCacheTTLEnvToSubprocess(t *testing.T) {
	tmpDir := t.TempDir()
	script := filepath.Join(tmpDir, "fake-claude-env.sh")
	body := `#!/bin/sh
IFS= read -r _line || exit 1
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"ttl=%s|1h=%s"}]}}\n' "${CLAUDE_CODE_PROMPT_CACHE_TTL:-<unset>}" "${ENABLE_PROMPT_CACHING_1H:-<unset>}"
printf '{"type":"result","subtype":"success","session_id":"s1"}\n'
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("write script: %v", err)
	}
	t.Setenv("ENABLE_PROMPT_CACHING_1H", "1")
	t.Setenv("CLAUDE_CODE_PROMPT_CACHE_TTL", "host")

	for _, tc := range []struct {
		ttl  string
		want string
	}{
		{"", "ttl=host|1h=1"},
		{"5m", "ttl=5m|1h=<unset>"},
		{"1h", "ttl=1h|1h=1"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		h, err := (&ClaudeRunner{Binary: script}).Run(ctx, RunRequest{Prompt: "hi", ClaudeCacheTTL: tc.ttl})
		if err != nil {
			cancel()
			t.Fatalf("ttl=%q Run: %v", tc.ttl, err)
		}
		var out strings.Builder
		for ev := range h.Events() {
			if ev.Kind == EventTextDelta {
				out.WriteString(ev.Text)
			}
		}
		cancel()
		if out.String() != tc.want {
			t.Fatalf("ttl=%q subprocess env = %q, want %q", tc.ttl, out.String(), tc.want)
		}
	}
}
