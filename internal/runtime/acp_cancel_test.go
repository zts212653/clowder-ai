package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestACPCancelHelperProcess acts as a deterministic mock ACP server subprocess
// (and optional grandchild sleeper) when invoked with GO_WANT_ACP_CANCEL_HELPER=1.
func TestACPCancelHelperProcess(t *testing.T) {
	t.Parallel()
	mode := os.Getenv("GO_WANT_ACP_CANCEL_HELPER")
	if mode == "" {
		return
	}
	defer os.Exit(0)

	if mode == "grandchild" {
		// Hold inherited stdout/stderr open until killed by parent Job Object / pgid.
		if pidFile := os.Getenv("ACP_HELPER_CHILD_PID_FILE"); pidFile != "" {
			_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0600)
		}
		time.Sleep(60 * time.Second)
		return
	}

	markerFile := os.Getenv("ACP_HELPER_MARKER_FILE")
	scanner := bufio.NewScanner(os.Stdin)
	writeMsg := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	var activePromptID json.RawMessage
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}

		switch req.Method {
		case "initialize":
			if mode == "hang_init" {
				time.Sleep(60 * time.Second)
				return
			}
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1},
			})
		case "session/new":
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"sessionId": "test-sess-1"},
			})
		case "session/prompt":
			activePromptID = append(json.RawMessage(nil), req.ID...)
			if mode == "ignore_cancel_with_grandchild" || mode == "crash_with_grandchild" {
				// Spawn a grandchild that inherits stdio; if teardown fails to kill
				// the full process tree, stdout/stderr/stdin will never hit EOF.
				child := exec.Command(os.Args[0], "-test.run=TestACPCancelHelperProcess")
				child.Env = append(os.Environ(), "GO_WANT_ACP_CANCEL_HELPER=grandchild")
				child.Stdin = os.Stdin
				child.Stdout = os.Stdout
				child.Stderr = os.Stderr
				_ = child.Start()
				if mode == "crash_with_grandchild" {
					// Wait briefly for the grandchild PID marker, emit stderr diagnostics,
					// and exit immediately without returning a JSON-RPC prompt response.
					if pidFile := os.Getenv("ACP_HELPER_CHILD_PID_FILE"); pidFile != "" {
						deadline := time.Now().Add(2 * time.Second)
						for time.Now().Before(deadline) {
							if _, err := os.Stat(pidFile); err == nil {
								break
							}
							time.Sleep(15 * time.Millisecond)
						}
					}
					_, _ = os.Stderr.WriteString("fatal stream abort: upstream closed unexpectedly\n")
					os.Exit(1)
				}
			}
			// Emit one chunk so the caller knows prompt is actively streaming.
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "test-sess-1",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "streaming"},
					},
				},
			})
		case "session/cancel":
			if markerFile != "" {
				_ = os.WriteFile(markerFile, []byte("cancelled"), 0600)
			}
			if mode == "honors_cancel" && len(activePromptID) > 0 {
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      activePromptID,
					"result":  map[string]any{"stopReason": "cancelled"},
				})
				activePromptID = nil
			}
		}
	}
	if mode == "ignore_cancel_with_grandchild" {
		// Even after stdin EOF, keep hanging until killed.
		time.Sleep(60 * time.Second)
	}
}

func TestACPRunnerCancelSendsSessionCancelBeforeClose(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	marker := filepath.Join(tmpDir, "cancel.marker")

	r := &ACPRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestACPCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env: map[string]string{
			"GO_WANT_ACP_CANCEL_HELPER": "honors_cancel",
			"ACP_HELPER_MARKER_FILE":    marker,
		},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	var sawStream, sawCancelErr, sawDone bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ev := range handle.Events() {
			switch ev.Kind {
			case EventTextDelta:
				if !sawStream {
					sawStream = true
					cancel()
				}
			case EventError:
				if ev.Err == "已取消执行" {
					sawCancelErr = true
				}
			case EventDone:
				sawDone = true
			}
		}
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("ACP cancel timed out waiting for Events() to close")
	}

	if !sawStream {
		t.Fatal("expected initial streaming delta before cancel")
	}
	if !sawCancelErr || !sawDone {
		t.Fatalf("expected deterministic cancel error and done events, got err=%v done=%v", sawCancelErr, sawDone)
	}
	raw, err := os.ReadFile(marker)
	if err != nil || strings.TrimSpace(string(raw)) != "cancelled" {
		t.Fatalf("expected server to receive session/cancel before stdin close, got %q (err=%v)", string(raw), err)
	}
}

func TestACPRunnerCancelKillsHangingServerAndGrandchild(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	childPIDFile := filepath.Join(tmpDir, "child.pid")

	r := &ACPRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestACPCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env: map[string]string{
			"GO_WANT_ACP_CANCEL_HELPER": "ignore_cancel_with_grandchild",
			"ACP_HELPER_CHILD_PID_FILE": childPIDFile,
		},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	var sawCancelErr, sawDone bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ev := range handle.Events() {
			if ev.Kind == EventTextDelta {
				// Wait briefly for grandchild PID file to be written so we verify real grandchild kill.
				deadline := time.Now().Add(2 * time.Second)
				for time.Now().Before(deadline) {
					if _, err := os.Stat(childPIDFile); err == nil {
						break
					}
					time.Sleep(25 * time.Millisecond)
				}
				cancel()
			}
			if ev.Kind == EventError && ev.Err == "已取消执行" {
				sawCancelErr = true
			}
			if ev.Kind == EventDone {
				sawDone = true
			}
		}
	}()

	start := time.Now()
	select {
	case <-done:
	case <-time.After(6 * time.Second):
		t.Fatal("ACP cancel hung when server ignored session/cancel and grandchild held stdout")
	}
	elapsed := time.Since(start)
	if !sawCancelErr || !sawDone {
		t.Fatalf("expected cancel error and done events, got err=%v done=%v (elapsed=%v)", sawCancelErr, sawDone, elapsed)
	}

	if raw, err := os.ReadFile(childPIDFile); err == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && pid > 0 {
			// Verify grandchild is actually gone (no leaked process holding TempDir / pipes).
			if proc, findErr := os.FindProcess(pid); findErr == nil {
				// Give OS a brief moment to reap the terminated Job Object member.
				time.Sleep(150 * time.Millisecond)
				if err := probeProcessDead(pid); err != nil {
					_ = proc.Kill()
					t.Fatalf("grandchild pid %d survived ACP cancel: %v", pid, err)
				}
			}
		}
	}
}

func TestACPRunnerCancelDuringHandshake(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	r := &ACPRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=TestACPCancelHelperProcess"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(200*time.Millisecond, cancel)

	start := time.Now()
	_, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env: map[string]string{
			"GO_WANT_ACP_CANCEL_HELPER": "hang_init",
		},
	})
	if err == nil {
		t.Fatal("expected handshake cancel error")
	}
	if time.Since(start) > 4*time.Second {
		t.Fatalf("handshake cancel took too long: %v", time.Since(start))
	}
}

func TestACPRunnerDetectsRootExitWithOrphanGrandchild(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	childPIDFile := filepath.Join(tmpDir, "orphan.pid")

	r := &ACPRunner{
		Binary:                     os.Args[0],
		Args:                       []string{"-test.run=TestACPCancelHelperProcess"},
		AllowConcurrentPromptSteer: true,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	handle, err := r.Run(ctx, RunRequest{
		Cwd:    tmpDir,
		Prompt: "hello",
		Env: map[string]string{
			"GO_WANT_ACP_CANCEL_HELPER": "crash_with_grandchild",
			"ACP_HELPER_CHILD_PID_FILE": childPIDFile,
		},
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	var errText string
	var sawDone bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ev := range handle.Events() {
			switch ev.Kind {
			case EventError:
				errText = ev.Err
			case EventDone:
				sawDone = true
			}
		}
	}()

	start := time.Now()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("ACP turn hung after root exit while orphan grandchild held inherited stdio pipes")
	}
	if !sawDone {
		t.Fatalf("expected EventDone after root crash (elapsed=%v)", time.Since(start))
	}
	if !strings.Contains(errText, "ACP 子进程未返回回合结束信号即提前退出 (stream closed)") || !strings.Contains(errText, "fatal stream abort") {
		t.Fatalf("expected premature exit error with stderr tail, got %q", errText)
	}
	if steerErr := handle.Steer(ctx, "still alive?"); steerErr == nil {
		t.Fatal("expected Steer after root exit to fail, got nil")
	}

	raw, err := os.ReadFile(childPIDFile)
	if err != nil {
		t.Fatalf("expected orphan grandchild pid file: %v", err)
	}
	if pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && pid > 0 {
		time.Sleep(150 * time.Millisecond)
		if err := probeProcessDead(pid); err != nil {
			if proc, findErr := os.FindProcess(pid); findErr == nil {
				_ = proc.Kill()
			}
			t.Fatalf("orphan grandchild pid %d survived root exit teardown: %v", pid, err)
		}
	}
}

func probeProcessDead(pid int) error {
	if pid <= 0 {
		return nil
	}
	if os.PathSeparator == '\\' {
		out, err := exec.Command("tasklist", "/FI", fmt.Sprintf("PID eq %d", pid), "/NH").CombinedOutput()
		if err != nil {
			return nil
		}
		if strings.Contains(string(out), strconv.Itoa(pid)) {
			return fmt.Errorf("process still present in tasklist: %s", strings.TrimSpace(string(out)))
		}
		return nil
	}
	return nil
}
