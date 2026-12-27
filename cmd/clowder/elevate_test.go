package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/elevate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type cliFakeElevateLauncher struct {
	runner elevate.CommandRunner
}

func (*cliFakeElevateLauncher) Supported() bool { return true }
func (l *cliFakeElevateLauncher) Launch(_ context.Context, opts elevate.LaunchOptions) (*elevate.LaunchedHelper, error) {
	sc, cc := net.Pipe()
	const tok = "cli-elev-tok"
	r := l.runner
	if r == nil {
		r = func(_ context.Context, req elevate.ExecRequest) (elevate.ExecResult, error) {
			return elevate.ExecResult{ExitCode: 0, Stdout: "ok:" + req.Command + ":" + strings.Join(req.Args, "|")}, nil
		}
	}
	go func() {
		defer cc.Close()
		_ = elevate.ServeConn(context.Background(), cc, tok, 2002, true, opts.SingleShot, opts.MaxLifetime, r)
	}()
	return &elevate.LaunchedHelper{Conn: sc, ExpectedToken: tok}, nil
}

func TestElevateCLIEndToEnd(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	t.Cleanup(eng.Wait)
	srv := server.New(st, eng, reg)
	mgr := elevate.NewManagerWithLauncher(&cliFakeElevateLauncher{
		runner: func(_ context.Context, req elevate.ExecRequest) (elevate.ExecResult, error) {
			if req.Command == "fail.exe" {
				return elevate.ExecResult{ExitCode: 9, Stderr: "boom"}, nil
			}
			return elevate.ExecResult{ExitCode: 0, Stdout: "ran:" + req.Command + ":" + strings.Join(req.Args, "|")}, nil
		},
	})
	srv.SetElevateManager(mgr)
	t.Cleanup(func() { srv.Close() })

	if _, err := st.CreateAgent(ctx, store.Agent{ID: "mock-cli", Name: "mock-cli", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 提权测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. Cold start submits approval card and prints pending guidance.
	var out, errOut bytes.Buffer
	if err := runElevateCLI([]string{
		"--api", ts.URL, "--topic", tp.ID, "--from", "mock-cli",
		"--title", "查服务", "--powershell", "Get-Service Demo",
	}, dbPath, &out, &errOut); err != nil {
		t.Fatalf("cold elevate CLI failed: %v", err)
	}
	if !strings.Contains(out.String(), "审批卡") && !strings.Contains(out.String(), "approval card") {
		t.Fatalf("expected approval guidance, got %q", out.String())
	}

	// 2. Grant 5-minute session via engine approval resolve.
	pending, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 5})
	if err != nil || len(pending) != 1 {
		t.Fatalf("expected 1 pending approval, got %d err=%v", len(pending), err)
	}
	if _, err := eng.ResolveApproval(ctx, engine.ResolveApprovalInput{
		ApprovalID: pending[0].ID,
		Decision:   "approve",
		Option:     "session_5m",
	}); err != nil {
		t.Fatalf("ResolveApproval failed: %v", err)
	}

	// 3. Status reports active session.
	out.Reset()
	if err := runElevateCLI([]string{"status", "--api", ts.URL, "--topic", tp.ID}, dbPath, &out, &errOut); err != nil {
		t.Fatalf("elevate status failed: %v", err)
	}
	if !strings.Contains(out.String(), "有效") && !strings.Contains(out.String(), "active") {
		t.Fatalf("expected active status, got %q", out.String())
	}

	// 4. Follow-up direct command runs immediately with stdout returned.
	out.Reset()
	errOut.Reset()
	if err := runElevateCLI([]string{
		"--api", ts.URL, "--topic", tp.ID, "--from", "mock-cli",
		"--", "sc.exe", "query", "Demo",
	}, dbPath, &out, &errOut); err != nil {
		t.Fatalf("fast-path elevate failed: %v", err)
	}
	if !strings.Contains(out.String(), "ran:sc.exe:query|Demo") {
		t.Fatalf("unexpected stdout: %q", out.String())
	}

	// 5. Non-zero target command returns cliExitCodeError with exact exit code.
	out.Reset()
	errOut.Reset()
	err = runElevateCLI([]string{
		"--api", ts.URL, "--topic", tp.ID, "--from", "mock-cli",
		"--", "fail.exe",
	}, dbPath, &out, &errOut)
	var ec cliExitCodeError
	if !errors.As(err, &ec) || ec.code != 9 {
		t.Fatalf("expected cliExitCodeError{9}, got %v", err)
	}
	if !strings.Contains(errOut.String(), "boom") {
		t.Fatalf("expected stderr 'boom', got %q", errOut.String())
	}

	// 6. Revoke clears session.
	out.Reset()
	if err := runElevateCLI([]string{"revoke", "--api", ts.URL, "--topic", tp.ID}, dbPath, &out, &errOut); err != nil {
		t.Fatalf("elevate revoke failed: %v", err)
	}
	if !strings.Contains(out.String(), "已收回") && !strings.Contains(out.String(), "Revoked") {
		t.Fatalf("unexpected revoke output: %q", out.String())
	}
}
