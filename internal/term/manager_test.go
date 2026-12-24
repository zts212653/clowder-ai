package term

import (
	"bytes"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRingBufferWrapAndClear(t *testing.T) {
	t.Parallel()
	rb := newRingBuffer(8)
	rb.Write([]byte("12345"))
	if got := string(rb.Bytes()); got != "12345" {
		t.Fatalf("got %q, want 12345", got)
	}
	rb.Write([]byte("67890"))
	if got := string(rb.Bytes()); got != "34567890" {
		t.Fatalf("wrapped got %q, want 34567890", got)
	}
	rb.Write([]byte("abcdefghijkl"))
	if got := string(rb.Bytes()); got != "efghijkl" {
		t.Fatalf("oversized got %q, want efghijkl", got)
	}
	rb.Clear()
	if got := rb.Bytes(); len(got) != 0 {
		t.Fatalf("expected empty after clear, got %q", got)
	}
}

func TestManagerRealPTYRoundTripAndReplay(t *testing.T) {
	t.Parallel()
	mgr := NewManager()
	defer mgr.Close()

	dir := t.TempDir()
	info, err := mgr.Create(CreateRequest{Cwd: dir, Cols: 100, Rows: 30})
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	if !info.Alive || info.Cols != 100 || info.Rows != 30 {
		t.Fatalf("unexpected info: %+v", info)
	}

	sess, ok := mgr.Get(info.ID)
	if !ok {
		t.Fatalf("session %q missing", info.ID)
	}

	sub, _, _ := sess.Subscribe()
	defer sess.Unsubscribe(sub)

	if err := sess.Resize(120, 40); err != nil {
		t.Fatalf("resize: %v", err)
	}
	if got := sess.Info(); got.Cols != 120 || got.Rows != 40 {
		t.Fatalf("resize not reflected: %+v", got)
	}

	const marker = "CLOWDER_TERM_OK_9876"
	eol := "\n"
	waitTimeout := 5 * time.Second
	if runtime.GOOS == "windows" {
		// Windows ConPTY / PSReadLine expects carriage return (Enter) and cold pwsh
		// startup can take a few seconds before its prompt accepts input.
		eol = "\r"
		waitTimeout = 15 * time.Second
		select {
		case <-sub.Data:
		case <-sub.Done:
			t.Fatal("session exited before producing initial prompt output")
		case <-time.After(waitTimeout):
			t.Fatal("timed out waiting for Windows PTY shell startup")
		}
	}
	if err := sess.Write([]byte("echo " + marker + eol)); err != nil {
		t.Fatalf("write echo: %v", err)
	}

	var out bytes.Buffer
	deadline := time.After(waitTimeout)
	for !strings.Contains(out.String(), marker) {
		select {
		case chunk := <-sub.Data:
			out.Write(chunk)
		case <-sub.Done:
			t.Fatalf("session exited early before marker, output=%q", out.String())
		case <-deadline:
			t.Fatalf("timed out waiting for marker, output=%q", out.String())
		}
	}

	// Second subscriber should receive historical output from ring buffer immediately.
	sub2, hist, _ := sess.Subscribe()
	sess.Unsubscribe(sub2)
	if !strings.Contains(string(hist), marker) {
		t.Fatalf("expected replay history to contain %q, got %q", marker, string(hist))
	}

	// Clear scrollback buffer.
	if !mgr.Clear(info.ID) {
		t.Fatal("expected Clear to return true")
	}
	sub3, histAfterClear, _ := sess.Subscribe()
	sess.Unsubscribe(sub3)
	if len(histAfterClear) != 0 {
		t.Fatalf("expected empty history after clear, got %d bytes", len(histAfterClear))
	}

	// Exit shell cleanly and observe exit status.
	if err := sess.Write([]byte("exit 0" + eol)); err != nil {
		t.Fatalf("write exit: %v", err)
	}
	select {
	case <-sub.Done:
	case <-time.After(waitTimeout):
		t.Fatal("timed out waiting for shell exit")
	}
	finalInfo := sess.Info()
	if finalInfo.Alive || finalInfo.ExitCode == nil || *finalInfo.ExitCode != 0 {
		t.Fatalf("expected clean exit 0, got %+v", finalInfo)
	}
}
