package elevate

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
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

type blockingLauncher struct {
	*fakeLauncher
	waiting chan struct{}
	resume  chan struct{}
}

func (l *blockingLauncher) Launch(ctx context.Context, opts LaunchOptions) (*LaunchedHelper, error) {
	close(l.waiting)
	select {
	case <-l.resume:
		return l.fakeLauncher.Launch(ctx, opts)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestManagerLifecycleHardeningCounterexamples(t *testing.T) {
	t.Parallel()

	t.Run("closed_manager_blocks_run_once", func(t *testing.T) {
		t.Parallel()
		fl := &fakeLauncher{}
		m := NewManagerWithLauncher(fl)
		m.Close()
		if _, err := m.RunOnce(context.Background(), "t", ExecRequest{Command: "noop"}); !errors.Is(err, ErrSessionExpired) {
			t.Fatalf("expected ErrSessionExpired after Close, got %v", err)
		}
		if fl.launches() != 0 {
			t.Fatalf("expected 0 launches after Close, got %d", fl.launches())
		}
	})

	t.Run("single_shot_rejects_second_exec_on_same_conn", func(t *testing.T) {
		t.Parallel()
		a, b := net.Pipe()
		defer a.Close()
		defer b.Close()
		var calls atomic.Int32
		go func() {
			_ = ServeConn(context.Background(), b, "tok", 1, true, true, time.Minute, func(context.Context, ExecRequest) (ExecResult, error) {
				calls.Add(1)
				return ExecResult{}, nil
			})
		}()
		rd := bufio.NewReader(a)
		if _, err := rd.ReadBytes('\n'); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"a", "b"} {
			if err := json.NewEncoder(a).Encode(wireClientMsg{Type: "exec", ID: id, Request: &ExecRequest{Command: "noop"}}); err != nil {
				break
			}
			if _, err := rd.ReadBytes('\n'); err != nil {
				break
			}
		}
		if calls.Load() != 1 {
			t.Fatalf("expected strictly 1 command execution in singleShot mode, got %d", calls.Load())
		}
	})

	t.Run("close_does_not_block_when_peer_stops_reading", func(t *testing.T) {
		t.Parallel()
		a, b := net.Pipe()
		defer b.Close()
		go func() { _, _ = io.WriteString(b, "{\"type\":\"hello\",\"token\":\"tok\",\"elevated\":true}\n") }()
		c, _, err := dialHelperClient(context.Background(), a, "tok", nil)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() { _ = c.Close(); close(done) }()
		select {
		case <-done:
		case <-time.After(300 * time.Millisecond):
			t.Fatal("helperClient.Close blocked waiting on unresponsive peer")
		}
	})

	t.Run("immediate_notify_and_queued_caller_blocked_after_expiry", func(t *testing.T) {
		t.Parallel()
		start, release := make(chan struct{}), make(chan struct{})
		var notices, queuedRan atomic.Int32
		fl := &fakeLauncher{runner: func(_ context.Context, r ExecRequest) (ExecResult, error) {
			if r.Command == "first" {
				close(start)
				<-release
			} else {
				queuedRan.Add(1)
			}
			return ExecResult{}, nil
		}}
		m := NewManagerWithLauncher(fl)
		defer m.Close()
		notified := make(chan struct{}, 4)
		m.SetOnSessionChange(func(string) {
			notices.Add(1)
			select {
			case notified <- struct{}{}:
			default:
			}
		})

		grantErr := make(chan error, 1)
		go func() {
			_, err := m.RunOrGrant(context.Background(), "t", "human", 150*time.Millisecond, ExecRequest{Command: "first"})
			grantErr <- err
		}()
		<-start
		if _, active := m.SessionForTopic("t"); !active || notices.Load() < 1 {
			t.Fatalf("expected active session and immediate notification during first command: active=%v notices=%d", active, notices.Load())
		}

		queuedErr := make(chan error, 1)
		go func() {
			_, used, err := m.TryRunInSession(context.Background(), "t", ExecRequest{Command: "queued"})
			if !used {
				queuedErr <- errors.New("expected used=true when session existed")
				return
			}
			queuedErr <- err
		}()
		// Wait until expiry notification arrives.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if _, active := m.SessionForTopic("t"); !active {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		close(release)
		if err := <-grantErr; err != nil {
			t.Fatalf("first command should complete cleanly: %v", err)
		}
		if err := <-queuedErr; !errors.Is(err, ErrSessionExpired) {
			t.Fatalf("expected queued command rejected with ErrSessionExpired after wall expiry, got %v", err)
		}
		if queuedRan.Load() != 0 {
			t.Fatalf("queued command must not start after expiry, ran=%d", queuedRan.Load())
		}
	})

	t.Run("cancelled_queued_caller_never_executes", func(t *testing.T) {
		t.Parallel()
		start, release := make(chan struct{}), make(chan struct{})
		var queuedRan atomic.Int32
		fl := &fakeLauncher{runner: func(_ context.Context, r ExecRequest) (ExecResult, error) {
			if r.Command == "first" {
				close(start)
				<-release
			} else {
				queuedRan.Add(1)
			}
			return ExecResult{}, nil
		}}
		m := NewManagerWithLauncher(fl)
		defer m.Close()

		grantErr := make(chan error, 1)
		go func() {
			_, err := m.RunOrGrant(context.Background(), "t", "human", time.Minute, ExecRequest{Command: "first"})
			grantErr <- err
		}()
		<-start

		ctx, cancel := context.WithCancel(context.Background())
		queuedErr := make(chan error, 1)
		go func() {
			_, _, err := m.TryRunInSession(ctx, "t", ExecRequest{Command: "queued"})
			queuedErr <- err
		}()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			m.mu.Lock()
			inFlight := m.sessions["t"].inFlight
			m.mu.Unlock()
			if inFlight == 2 {
				break
			}
			time.Sleep(2 * time.Millisecond)
		}
		cancel()
		close(release)
		<-grantErr
		if err := <-queuedErr; !errors.Is(err, ErrCanceled) {
			t.Fatalf("expected ErrCanceled for canceled queued caller, got %v", err)
		}
		if queuedRan.Load() != 0 {
			t.Fatalf("canceled queued caller must not run, ran=%d", queuedRan.Load())
		}
	})

	t.Run("revoke_mid_run_never_retries_or_regrants", func(t *testing.T) {
		t.Parallel()
		for _, grant := range []bool{false, true} {
			start := make(chan struct{})
			var ran atomic.Int32
			fl := &fakeLauncher{runner: func(ctx context.Context, r ExecRequest) (ExecResult, error) {
				if r.Command == "work" && ran.Add(1) == 1 {
					close(start)
					<-ctx.Done()
					return ExecResult{}, ctx.Err()
				}
				return ExecResult{}, nil
			}}
			m := NewManagerWithLauncher(fl)
			if _, err := m.RunOrGrant(context.Background(), "t", "human", time.Minute, ExecRequest{Command: "init"}); err != nil {
				t.Fatal(err)
			}
			go func() { <-start; m.RevokeTopic("t") }()
			var err error
			if grant {
				_, err = m.RunOrGrant(context.Background(), "t", "human", time.Minute, ExecRequest{Command: "work"})
			} else {
				_, err = m.RunOnce(context.Background(), "t", ExecRequest{Command: "work"})
			}
			_, active := m.SessionForTopic("t")
			m.Close()
			if !errors.Is(err, ErrSessionExpired) {
				t.Fatalf("grant=%v expected ErrSessionExpired after revoke, got %v", grant, err)
			}
			if ran.Load() != 1 || active {
				t.Fatalf("grant=%v must not retry or re-grant after revoke: ran=%d active=%v", grant, ran.Load(), active)
			}
		}
	})

	t.Run("revoke_cancels_pending_launch", func(t *testing.T) {
		t.Parallel()
		bl := &blockingLauncher{fakeLauncher: &fakeLauncher{}, waiting: make(chan struct{}), resume: make(chan struct{})}
		m := NewManagerWithLauncher(bl)
		defer m.Close()
		done := make(chan error, 1)
		go func() {
			_, err := m.RunOrGrant(context.Background(), "t", "human", time.Minute, ExecRequest{Command: "noop"})
			done <- err
		}()
		<-bl.waiting
		if !m.RevokeTopic("t") {
			t.Fatal("expected RevokeTopic to report true for pending launch")
		}
		close(bl.resume)
		if err := <-done; !errors.Is(err, ErrSessionExpired) {
			t.Fatalf("expected ErrSessionExpired for revoked pending launch, got %v", err)
		}
		if _, active := m.SessionForTopic("t"); active {
			t.Fatal("revoked pending launch must not leave active session")
		}
	})
}
