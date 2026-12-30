package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

func TestACPAbnormalStopReasons(t *testing.T) {
	t.Parallel()
	if got := acpAbnormalStopError(""); got != nil {
		t.Fatalf("empty stopReason should be nil, got %v", got)
	}
	if got := acpAbnormalStopError("end_turn"); got != nil {
		t.Fatalf("end_turn should be nil, got %v", got)
	}
	for _, tc := range []struct {
		reason string
		want   string
	}{
		{"max_tokens", "stopReason=max_tokens"},
		{"max_turn_requests", "stopReason=max_turn_requests"},
		{"refusal", "stopReason=refusal"},
		{"cancelled", "stopReason=cancelled"},
		{"mystery_stop", "stopReason=mystery_stop"},
	} {
		err := acpAbnormalStopError(tc.reason)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("acpAbnormalStopError(%q) = %v, want substring %q", tc.reason, err, tc.want)
		}
	}

	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell mock script")
	}

	tmpDir := t.TempDir()
	script := filepath.Join(tmpDir, "fake-acp.sh")
	body := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"name":"fake"}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-stop-1"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-stop-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"半截回复"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"%s"}}\n' "$id" "${FAKE_STOP_REASON:-max_tokens}"
      ;;
  esac
done
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("write fake acp script: %v", err)
	}

	for _, reason := range []string{"max_tokens", "refusal", "cancelled"} {
		t.Run(reason, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			runner := &ACPRunner{Binary: script}
			handle, err := runner.Run(ctx, RunRequest{
				Prompt: "test",
				Env:    map[string]string{"FAKE_STOP_REASON": reason},
			})
			if err != nil {
				t.Fatalf("Run failed: %v", err)
			}
			var gotErr string
			var gotText strings.Builder
			for ev := range handle.Events() {
				switch ev.Kind {
				case EventTextDelta:
					gotText.WriteString(ev.Text)
				case EventError:
					gotErr = ev.Err
				}
			}
			if gotText.String() != "半截回复" {
				t.Fatalf("expected streamed partial text preserved, got %q", gotText.String())
			}
			want := fmt.Sprintf("stopReason=%s", reason)
			if !strings.Contains(gotErr, want) {
				t.Fatalf("expected EventError containing %q, got %q", want, gotErr)
			}
		})
	}
}

func TestCodexTurnCompletedAbnormalStatusEmitsError(t *testing.T) {
	t.Parallel()
	for _, status := range []string{"interrupted", "incomplete"} {
		p := &codexAppServerParser{}
		var gotErr string
		done := p.HandleNotification("turn/completed", json.RawMessage(fmt.Sprintf(`{"turn":{"status":%q}}`, status)), func(ev Event) {
			if ev.Kind == EventError {
				gotErr = ev.Err
			}
		})
		if !done {
			t.Fatalf("expected turn/completed to return done=true for %q", status)
		}
		if !strings.Contains(gotErr, "status="+status) {
			t.Fatalf("expected EventError for status=%q, got %q", status, gotErr)
		}
	}
}

func TestPiLengthTruncationPreservesTextAndEmitsError(t *testing.T) {
	t.Parallel()
	t.Run("emits length error on settle when unrecovered", func(t *testing.T) {
		t.Parallel()
		p := &piEventParser{expectSettled: true}
		var gotText strings.Builder
		var gotErr string
		emit := func(ev Event) {
			switch ev.Kind {
			case EventTextDelta:
				gotText.WriteString(ev.Text)
			case EventError:
				gotErr = ev.Err
			}
		}
		p.HandleEvent([]byte(`{"type":"message_end","message":{"role":"assistant","stopReason":"length","content":[{"type":"text","text":"被截断的前半句"}]}}`), emit)
		if p.HandleEvent([]byte(`{"type":"agent_end","willRetry":false}`), emit) {
			t.Fatal("modern Pi parser must wait for agent_settled")
		}
		if !p.HandleEvent([]byte(`{"type":"agent_settled"}`), emit) {
			t.Fatal("expected agent_settled to settle turn")
		}
		if gotText.String() != "被截断的前半句" {
			t.Fatalf("expected partial text flushed before truncation error, got %q", gotText.String())
		}
		if !strings.Contains(gotErr, "stopReason=length") {
			t.Fatalf("expected stopReason=length EventError, got %q", gotErr)
		}
	})

	t.Run("clears length error when compaction recovers and resumes", func(t *testing.T) {
		t.Parallel()
		p := &piEventParser{expectSettled: true}
		var errs []string
		var compactions []Event
		emit := func(ev Event) {
			if ev.Kind == EventError {
				errs = append(errs, ev.Err)
			} else if ev.Kind == EventCompaction {
				compactions = append(compactions, ev)
			}
		}
		lines := []string{
			`{"type":"message_end","message":{"role":"assistant","stopReason":"length","content":[{"type":"text","text":"partial"}]}}`,
			`{"type":"agent_end","willRetry":false}`,
			`{"type":"compaction_start","reason":"overflow"}`,
			`{"type":"compaction_end","reason":"overflow","result":{"summary":"kept","tokensBefore":120000,"estimatedTokensAfter":24000},"aborted":false,"willRetry":true}`,
			`{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"recovered"}]}}`,
			`{"type":"agent_end","willRetry":false}`,
			`{"type":"agent_settled"}`,
		}
		settled := false
		for i, ln := range lines {
			if p.HandleEvent([]byte(ln), emit) {
				if i != len(lines)-1 {
					t.Fatalf("settled prematurely at line %d: %s", i, ln)
				}
				settled = true
			}
		}
		if !settled || len(errs) != 0 || len(compactions) != 2 {
			t.Fatalf("settled=%v errs=%v compactions=%+v", settled, errs, compactions)
		}
	})
}

func TestClaudePrematureExitWithoutResultEmitsError(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell mock script")
	}

	tmpDir := t.TempDir()
	script := filepath.Join(tmpDir, "fake-claude.sh")
	body := `#!/bin/sh
IFS= read -r _prompt_line
printf '{"type":"system","subtype":"init","session_id":"claude-early-1","model":"claude-sonnet"}\n'
printf '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"说到一半进程退了"}]}}\n'
exit 0
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatalf("write fake claude script: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	runner := &ClaudeRunner{Binary: script}
	handle, err := runner.Run(ctx, RunRequest{Prompt: "hi"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	var gotErr string
	var gotText strings.Builder
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventTextDelta:
			gotText.WriteString(ev.Text)
		case EventError:
			gotErr = ev.Err
		}
	}
	if gotText.String() != "说到一半进程退了" {
		t.Fatalf("expected partial text preserved, got %q", gotText.String())
	}
	if !strings.Contains(gotErr, "未返回结果事件即提前退出") {
		t.Fatalf("expected premature exit EventError, got %q", gotErr)
	}
}
