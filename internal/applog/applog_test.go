package applog

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRotatingWriterCapsFilesAndSize(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "server.log")

	rw, err := NewRotatingWriter(logPath, 200, 2)
	if err != nil {
		t.Fatalf("NewRotatingWriter: %v", err)
	}
	defer rw.Close()

	line := strings.Repeat("a", 70) + "\n"
	for i := 0; i < 20; i++ {
		if _, err := rw.Write([]byte(fmt.Sprintf("%02d %s", i, line))); err != nil {
			t.Fatalf("Write %d: %v", i, err)
		}
	}

	// Active + .1 + .2 must exist; .3 must never exist.
	for _, p := range []string{logPath, logPath + ".1", logPath + ".2"} {
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatalf("expected %s to exist: %v", p, err)
		}
		if fi.Size() > 260 {
			t.Fatalf("file %s exceeded expected cap: %d bytes", p, fi.Size())
		}
	}
	if _, err := os.Stat(logPath + ".3"); !os.IsNotExist(err) {
		t.Fatalf("expected .3 not to exist, got err=%v", err)
	}
}

func TestRotatingWriterDetectsExternalRotation(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "server.log")

	rw, err := NewRotatingWriter(logPath, 1024, 2)
	if err != nil {
		t.Fatalf("NewRotatingWriter: %v", err)
	}
	defer rw.Close()

	if _, err := rw.Write([]byte("before-external-rotate\n")); err != nil {
		t.Fatalf("write before: %v", err)
	}

	// Simulate another process rotating server.log -> server.log.1.
	// On Windows, open handles without FILE_SHARE_DELETE reject Rename, so
	// rotateLocked falls back to copyFile + Truncate.
	if runtime.GOOS == "windows" {
		if err := copyFile(logPath, logPath+".1"); err != nil {
			t.Fatalf("external copy: %v", err)
		}
		if err := os.Truncate(logPath, 0); err != nil {
			t.Fatalf("external truncate: %v", err)
		}
	} else {
		if err := os.Rename(logPath, logPath+".1"); err != nil {
			t.Fatalf("external rename: %v", err)
		}
	}
	// Force next Write to re-stat immediately.
	rw.mu.Lock()
	rw.lastStatAt = time.Time{}
	rw.mu.Unlock()

	postLine := "after-external-rotate\n"
	if _, err := rw.Write([]byte(postLine)); err != nil {
		t.Fatalf("write after: %v", err)
	}

	active, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read active log: %v", err)
	}
	if string(active) != postLine {
		t.Fatalf("expected active log %q, got %q", postLine, string(active))
	}
	backup, err := os.ReadFile(logPath + ".1")
	if err != nil {
		t.Fatalf("read backup log: %v", err)
	}
	if !strings.Contains(string(backup), "before-external-rotate") {
		t.Fatalf("expected backup log to keep pre-rotation line, got %q", string(backup))
	}
	rw.mu.Lock()
	gotSize := rw.size
	rw.mu.Unlock()
	if gotSize != int64(len(postLine)) {
		t.Fatalf("expected tracked size %d after external rotation, got %d", len(postLine), gotSize)
	}
}

func TestRotatingWriterDetectsExternalTruncate(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "server.log")

	rw, err := NewRotatingWriter(logPath, 1024, 2)
	if err != nil {
		t.Fatalf("NewRotatingWriter: %v", err)
	}
	defer rw.Close()

	if _, err := rw.Write([]byte("before-truncate\n")); err != nil {
		t.Fatalf("write before: %v", err)
	}
	if err := os.Truncate(logPath, 0); err != nil {
		t.Fatalf("external truncate: %v", err)
	}
	rw.mu.Lock()
	rw.lastStatAt = time.Time{}
	rw.mu.Unlock()

	postLine := "after-truncate\n"
	if _, err := rw.Write([]byte(postLine)); err != nil {
		t.Fatalf("write after: %v", err)
	}
	active, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read active log: %v", err)
	}
	if string(active) != postLine {
		t.Fatalf("expected active log %q, got %q", postLine, string(active))
	}
	rw.mu.Lock()
	gotSize := rw.size
	rw.mu.Unlock()
	if gotSize != int64(len(postLine)) {
		t.Fatalf("expected tracked size %d after truncate, got %d", len(postLine), gotSize)
	}
}

func TestRotatingWriterConcurrentSafe(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "server.log")

	rw, err := NewRotatingWriter(logPath, 512, 2)
	if err != nil {
		t.Fatalf("NewRotatingWriter: %v", err)
	}
	defer rw.Close()

	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 30; i++ {
				_, _ = rw.Write([]byte(fmt.Sprintf("g=%d i=%d payload=hello-world\n", id, i)))
			}
		}(g)
	}
	wg.Wait()
}

// serial: mutates global applog and standard log output
func TestFormatRedactionAndLevels(t *testing.T) {
	var buf bytes.Buffer
	restore := SetOutputForTest(&buf)
	defer restore()

	prevLevel := CurrentLevel()
	SetLevel(LevelInfo)
	defer SetLevel(prevLevel)

	Debug("engine", "debug.hidden", "k", "v")
	Info("engine", "turn.start",
		"topic", ShortID("33d0db7d-cc95-4cb4-8ec5-86c52a390685"),
		"agent", "codex",
		"empty", "",
		"dur", 1520*time.Millisecond,
		"api_key", "sk-secret1234567890123456",
	)
	Error("runtime", "cli.exit",
		"err", errors.New("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefg failed with sk-abc123456789012345"),
	)

	out := buf.String()
	if strings.Contains(out, "debug.hidden") {
		t.Fatalf("debug log should be filtered at info level: %s", out)
	}
	if !strings.Contains(out, "INF [engine] turn.start topic=33d0db7d agent=codex dur=1.5s api_key=[REDACTED]") {
		t.Fatalf("unexpected info line: %s", out)
	}
	if strings.Contains(out, "empty=") {
		t.Fatalf("empty string field should be omitted: %s", out)
	}
	if strings.Contains(out, "eyJhbGciOiJIUzI1NiJ9") || strings.Contains(out, "sk-abc123456789012345") {
		t.Fatalf("secret leaked into error log: %s", out)
	}
	if !strings.Contains(out, "ERR [runtime] cli.exit") {
		t.Fatalf("missing error line: %s", out)
	}
}

// serial: mutates global applog and standard log output
func TestStdLogBridgeClassification(t *testing.T) {
	var buf bytes.Buffer
	restore := SetOutputForTest(&buf)
	defer restore()

	prevLevel := CurrentLevel()
	SetLevel(LevelInfo)
	defer SetLevel(prevLevel)

	log.Printf("warn: something degraded")
	log.Printf("[browser] idle-reaped 2 tab(s)")
	log.Println("client error [web/error] msg=\"boom\"")

	out := buf.String()
	if !strings.Contains(out, "WRN [app] something degraded") {
		t.Fatalf("expected warn classification: %s", out)
	}
	if !strings.Contains(out, "INF [browser] idle-reaped 2 tab(s)") {
		t.Fatalf("expected [browser] tag extraction: %s", out)
	}
	if !strings.Contains(out, "ERR [web] client error [web/error]") {
		t.Fatalf("expected client error classification: %s", out)
	}
}

// serial: mutates global applog and standard log output
func TestInitFileIdempotent(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "server.log")

	close1, err := InitFile(logPath)
	if err != nil {
		t.Fatalf("InitFile 1: %v", err)
	}
	defer close1()

	close2, err := InitFile(logPath)
	if err != nil {
		t.Fatalf("InitFile 2: %v", err)
	}
	if err := close2(); err != nil {
		t.Fatalf("close2: %v", err)
	}

	Info("server", "hello.world", "ok", true)
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	if !strings.Contains(string(data), "INF [server] hello.world ok=true") {
		t.Fatalf("expected log line in file, got %q", string(data))
	}
}

// serial: mutates global applog and standard log output
func TestInitAndSetOutputConcurrentWithStdLogNoDeadlock(t *testing.T) {
	restore := SetOutputForTest(io.Discard)
	defer restore()

	dir := t.TempDir()
	paths := []string{
		filepath.Join(dir, "a.log"),
		filepath.Join(dir, "b.log"),
		filepath.Join(dir, "c.log"),
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		var wg sync.WaitGroup
		stop := make(chan struct{})

		for g := 0; g < 4; g++ {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				for i := 0; ; i++ {
					select {
					case <-stop:
						return
					default:
					}
					log.Printf("warn: [worker-%d] concurrent std log line %d", id, i)
					Info("applog_test", "concurrent.emit", "worker", id, "seq", i)
				}
			}(g)
		}

		var initWG sync.WaitGroup
		for g := 0; g < 2; g++ {
			initWG.Add(1)
			go func(id int) {
				defer initWG.Done()
				for i := 0; i < 40; i++ {
					closer, err := InitFile(paths[(i+id)%len(paths)])
					if err != nil {
						t.Errorf("InitFile failed: %v", err)
						return
					}
					log.Printf("after init worker=%d iter=%d", id, i)
					if err := closer(); err != nil {
						t.Errorf("closer failed: %v", err)
						return
					}
				}
			}(g)
		}

		initWG.Add(1)
		go func() {
			defer initWG.Done()
			for i := 0; i < 40; i++ {
				unswap := SetOutputForTest(io.Discard)
				log.Printf("during SetOutputForTest iter=%d", i)
				unswap()
			}
		}()

		initWG.Wait()
		close(stop)
		wg.Wait()
	}()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("deadlock detected during concurrent applog.InitFile / SetOutputForTest and log.Printf")
	}
}
