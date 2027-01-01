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

// Frame shapes recorded from Claude Code 2.1.358.
const fakeClaudeBackground = `#!/bin/sh
say() { printf '{"type":"assistant","message":{"id":"%s","content":[{"type":"text","text":"%s"}]}}\n' "$1" "$1"; }
result() { printf '{"type":"result","subtype":"success","num_turns":1}\n'; }
running() { printf '{"type":"system","subtype":"background_tasks_changed","tasks":[%s]}\n' "$1"; }
task() { printf '{"task_id":"%s","run_id":"%s","description":"task %s"}' "$1" "$1" "$1"; }
ended() { printf '{"type":"system","subtype":"task_notification","run_id":"%s","status":"%s"}\n' "$1" "$2"; }
init() { printf '{"type":"system","subtype":"init","session_id":"s1"}\n'; }
replay() { printf '{"type":"user","isReplay":true,"uuid":"%s","message":{"role":"user","content":"p"}}\n' "$1"; }
reported() { printf '{"type":"%s","subtype":"success","num_turns":%s,"isReplay":true,"origin":{"kind":"task-notification","runId":"%s"}}\n' "$1" "$2" "$3"; }
receive() { IFS= read -r line || exit 7; u=$(printf '%s\n' "$line" | sed -n 's/.*"uuid":"\([^"]*\)".*/\1/p'); init; replay "$u"; }
receive
`

func TestClaudeRunnerSettlesBackgroundTasksBeforeEnding(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name, script, want string
		grace              time.Duration // default outlasts the test, so a needless wait fails it
		decline            bool          // the engine has nothing to ask
		asked              int
		wantErr            bool
	}{
		{name: "finished task is followed up, however long the answer takes",
			script: `running "$(task a)"; ended a completed; running ''; say ONE; result; init; sleep 0.8; say TWO; reported result 1 a`, want: "ONE|TWO", grace: 300 * time.Millisecond},
		{name: "task reported inside the answer needs no wait",
			script: `running "$(task a)"; ended a failed; running ''; reported user 0 a; say ONE; result`, want: "ONE"},
		{name: "merged notification closes empty before the real follow-up",
			script: `running "$(task a),$(task b)"; ended a completed; ended b completed; running ''; say ONE; result; reported result 0 a; init; say TWO; reported result 1 b`, want: "ONE|TWO"},
		{name: "empty notification alone ends the held turn",
			script: `running "$(task a)"; ended a completed; running ''; say ONE; result; init; reported result 0 a`, want: "ONE"},
		{name: "silent follow-up gives up after the grace",
			script: `running "$(task a)"; ended a completed; running ''; say ONE; result`, want: "ONE", grace: 200 * time.Millisecond},
		{name: "stopped, subagent-owned and foreground tasks are not waited for",
			script: `running "$(task a),{\"run_id\":\"n\",\"parent_task_id\":\"x\"}"; ended a stopped; ended n completed; ended fg completed; running ''; say ONE; result`, want: "ONE"},
		{name: "running task is asked about, then left alone",
			script: `running "$(task a)"; say ONE; result; receive; say TWO; result`, want: "ONE|TWO", asked: 2},
		{name: "result awaited after being asked is still collected",
			script: `running "$(task a)"; say ONE; result; receive; ended a completed; running ''; say TWO; result; init; say THREE; reported result 1 a`, want: "ONE|TWO|THREE", asked: 1},
		{name: "declined question ends the turn at once",
			script: `running "$(task a)"; say ONE; result`, want: "ONE", decline: true, asked: 1},
		{name: "dying after the question is not a success",
			script: `running "$(task a)"; say ONE; result; receive; exit 0`, want: "ONE", asked: 1, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			script := filepath.Join(t.TempDir(), "fake-claude.sh")
			// Any frame beyond the script means the runner spoke out of turn.
			body := fakeClaudeBackground + tc.script + "\nIFS= read -r _eof && say EXTRA\nexit 0\n"
			if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			grace := tc.grace
			if grace == 0 {
				grace = time.Minute
			}
			asked := 0
			h, err := (&ClaudeRunner{Binary: script, resultExitGrace: grace}).Run(ctx, RunRequest{Prompt: "p", BackgroundPrompt: func(running []string) string {
				if asked++; asked > 1 {
					return ""
				}
				if got := strings.Join(running, ","); got != "task a" {
					t.Errorf("asked about %q", got)
				}
				if tc.decline {
					return ""
				}
				return "still running"
			}})
			if err != nil {
				t.Fatal(err)
			}
			var texts []string
			var gotErr string
			for ev := range h.Events() {
				switch ev.Kind {
				case EventTextDelta:
					texts = append(texts, ev.Text)
				case EventError:
					gotErr = ev.Err
				}
			}
			if got := strings.Join(texts, "|"); got != tc.want || asked != tc.asked || (gotErr != "") != tc.wantErr {
				t.Fatalf("texts=%q asked=%d err=%q", got, asked, gotErr)
			}
		})
	}
}
