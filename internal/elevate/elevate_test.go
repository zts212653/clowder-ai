package elevate

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeLauncher struct {
	mu           sync.Mutex
	launchCount  int
	launchErr    error
	notElevated  bool
	badToken     bool
	runner       CommandRunner
	activeHelper atomic.Int32
}

func (f *fakeLauncher) Supported() bool { return true }

func (f *fakeLauncher) Launch(ctx context.Context, opts LaunchOptions) (*LaunchedHelper, error) {
	f.mu.Lock()
	f.launchCount++
	lErr := f.launchErr
	notElev := f.notElevated
	badTok := f.badToken
	runner := f.runner
	f.mu.Unlock()
	if lErr != nil {
		return nil, lErr
	}
	if runner == nil {
		runner = func(_ context.Context, req ExecRequest) (ExecResult, error) {
			return ExecResult{ExitCode: 0, Stdout: "ran:" + req.Command + " " + strings.Join(req.Args, ",")}, nil
		}
	}

	serverConn, clientConn := net.Pipe()
	expectedTok := "secret-token-123"
	sentTok := expectedTok
	if badTok {
		sentTok = "wrong-token"
	}

	f.activeHelper.Add(1)
	go func() {
		defer f.activeHelper.Add(-1)
		defer clientConn.Close()
		_ = ServeConn(context.Background(), clientConn, sentTok, 4242, !notElev, opts.SingleShot, opts.MaxLifetime, runner)
	}()

	return &LaunchedHelper{
		Conn:          serverConn,
		ExpectedToken: expectedTok,
	}, nil
}

func (f *fakeLauncher) launches() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.launchCount
}

func TestNormalizeRequestAndLimitedBuffer(t *testing.T) {
	t.Parallel()
	if _, err := NormalizeRequest(ExecRequest{}); err == nil {
		t.Fatal("expected empty command to fail")
	}
	if _, err := NormalizeRequest(ExecRequest{Command: "cmd\x00.exe"}); err == nil {
		t.Fatal("expected NUL byte in command to fail")
	}
	if _, err := NormalizeRequest(ExecRequest{Command: "cmd.exe", Args: []string{"ok", "bad\x00arg"}}); err == nil {
		t.Fatal("expected NUL byte in args to fail")
	}
	norm, err := NormalizeRequest(ExecRequest{Command: " netsh ", Args: []string{"show"}, Timeout: 2 * time.Second, MaxOutputBytes: 9999999})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if norm.Command != "netsh" || norm.Timeout != MinCommandTimeout || norm.MaxOutputBytes != MaxOutputBytesCap {
		t.Fatalf("unexpected normalized req: %+v", norm)
	}

	buf := NewLimitedBuffer(8)
	_, _ = buf.Write([]byte("12345"))
	_, _ = buf.Write([]byte("67890"))
	got, trunc := buf.StringAndTruncated()
	if got != "12345678" || !trunc {
		t.Fatalf("got=%q trunc=%v, want 12345678/true", got, trunc)
	}
}

func TestManagerSingleShotAndAuthRejection(t *testing.T) {
	t.Parallel()
	fl := &fakeLauncher{}
	mgr := NewManagerWithLauncher(fl)
	defer mgr.Close()

	out, err := mgr.RunOnce(context.Background(), "topic-a", ExecRequest{Command: "whoami", Args: []string{"/priv"}})
	if err != nil {
		t.Fatalf("RunOnce failed: %v", err)
	}
	if out.Result.Stdout != "ran:whoami /priv" || out.SessionGranted || out.SessionReused {
		t.Fatalf("unexpected outcome: %+v", out)
	}
	if fl.launches() != 1 {
		t.Fatalf("expected 1 launch, got %d", fl.launches())
	}
	// Single-shot must not retain any session.
	if _, ok := mgr.SessionForTopic("topic-a"); ok {
		t.Fatal("single-shot should not leave an active session")
	}

	// Bad auth token must be rejected.
	badTokLauncher := &fakeLauncher{badToken: true}
	mgrBadTok := NewManagerWithLauncher(badTokLauncher)
	defer mgrBadTok.Close()
	if _, err := mgrBadTok.RunOnce(context.Background(), "t", ExecRequest{Command: "whoami"}); err == nil {
		t.Fatal("expected auth failure on wrong token")
	}

	// Non-elevated helper must be rejected.
	unprivLauncher := &fakeLauncher{notElevated: true}
	mgrUnpriv := NewManagerWithLauncher(unprivLauncher)
	defer mgrUnpriv.Close()
	if _, err := mgrUnpriv.RunOnce(context.Background(), "t", ExecRequest{Command: "whoami"}); err == nil {
		t.Fatal("expected failure when helper reports elevated=false")
	}
}

func TestManagerTopicScopedSessionReuseAndIsolation(t *testing.T) {
	t.Parallel()
	fl := &fakeLauncher{}
	mgr := NewManagerWithLauncher(fl)
	defer mgr.Close()

	var changes []string
	var changeMu sync.Mutex
	mgr.SetOnSessionChange(func(tid string) {
		changeMu.Lock()
		changes = append(changes, tid)
		changeMu.Unlock()
	})

	// Grant 5m session on topic-1.
	first, err := mgr.RunOrGrant(context.Background(), "topic-1", "用户", 5*time.Minute, ExecRequest{Command: "sc", Args: []string{"stop", "demo"}})
	if err != nil {
		t.Fatalf("RunOrGrant failed: %v", err)
	}
	if !first.SessionGranted || first.Session == nil || first.Session.CommandCount != 1 {
		t.Fatalf("unexpected first outcome: %+v", first)
	}
	if fl.launches() != 1 {
		t.Fatalf("expected 1 launch, got %d", fl.launches())
	}

	// Follow-up command on topic-1 reuses the same helper without launching again.
	second, ok, err := mgr.TryRunInSession(context.Background(), "topic-1", ExecRequest{Command: "sc", Args: []string{"start", "demo"}})
	if err != nil || !ok {
		t.Fatalf("TryRunInSession failed: ok=%v err=%v", ok, err)
	}
	if !second.SessionReused || second.Session == nil || second.Session.CommandCount != 2 {
		t.Fatalf("unexpected second outcome: %+v", second)
	}
	if fl.launches() != 1 {
		t.Fatalf("expected still 1 launch on reuse, got %d", fl.launches())
	}

	// Different topic-2 MUST NOT reuse topic-1's elevated session.
	if _, ok, err := mgr.TryRunInSession(context.Background(), "topic-2", ExecRequest{Command: "whoami"}); ok || err != nil {
		t.Fatalf("topic-2 must not reuse topic-1 session: ok=%v err=%v", ok, err)
	}

	// Revoke topic-1 kills helper immediately.
	if !mgr.RevokeTopic("topic-1") {
		t.Fatal("expected RevokeTopic to return true")
	}
	if _, ok := mgr.SessionForTopic("topic-1"); ok {
		t.Fatal("expected session gone after revoke")
	}
	if _, ok, _ := mgr.TryRunInSession(context.Background(), "topic-1", ExecRequest{Command: "whoami"}); ok {
		t.Fatal("expected no reuse after revoke")
	}

	deadline := time.Now().Add(2 * time.Second)
	for fl.activeHelper.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if fl.activeHelper.Load() != 0 {
		t.Fatalf("expected helper goroutine to terminate after revoke, still active=%d", fl.activeHelper.Load())
	}
}

func TestManagerRevokeInterruptsInFlightCommandAndExpiryCleansUp(t *testing.T) {
	t.Parallel()
	started := make(chan struct{}, 2)
	canceled := make(chan struct{}, 2)
	fl := &fakeLauncher{
		runner: func(ctx context.Context, req ExecRequest) (ExecResult, error) {
			if req.Command == "block" {
				started <- struct{}{}
				<-ctx.Done()
				canceled <- struct{}{}
				return ExecResult{ExitCode: -1}, ErrCanceled
			}
			return ExecResult{ExitCode: 0, Stdout: "ok"}, nil
		},
	}
	mgr := NewManagerWithLauncher(fl)
	defer mgr.Close()

	if _, err := mgr.RunOrGrant(context.Background(), "topic-x", "用户", 5*time.Minute, ExecRequest{Command: "init"}); err != nil {
		t.Fatalf("init grant failed: %v", err)
	}

	errCh := make(chan error, 1)
	go func() {
		_, _, err := mgr.TryRunInSession(context.Background(), "topic-x", ExecRequest{Command: "block"})
		errCh <- err
	}()

	<-started
	mgr.RevokeTopic("topic-x")

	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("revoking session did not cancel in-flight command")
	}
	select {
	case <-errCh:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight TryRunInSession did not unblock after revoke")
	}

	// Short TTL expiry terminates helper automatically.
	if _, err := mgr.RunOrGrant(context.Background(), "topic-ttl", "用户", 60*time.Millisecond, ExecRequest{Command: "init"}); err != nil {
		t.Fatalf("ttl grant failed: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := mgr.SessionForTopic("topic-ttl"); !ok && fl.activeHelper.Load() == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, ok := mgr.SessionForTopic("topic-ttl"); ok {
		t.Fatal("expected short-TTL session to expire automatically")
	}
	if fl.activeHelper.Load() != 0 {
		t.Fatalf("expected helper to exit on TTL expiry, active=%d", fl.activeHelper.Load())
	}

	// Propagate UAC denial cleanly.
	uacDenied := &fakeLauncher{launchErr: ErrUACDenied}
	mgrDenied := NewManagerWithLauncher(uacDenied)
	if _, err := mgrDenied.RunOnce(context.Background(), "t", ExecRequest{Command: "whoami"}); !errors.Is(err, ErrUACDenied) {
		t.Fatalf("expected ErrUACDenied, got %v", err)
	}
}
