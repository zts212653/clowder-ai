//go:build windows

package elevate

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsProtectedPipeAndBootstrapAndJobCommand(t *testing.T) {
	t.Parallel()
	// 1. Protected bootstrap file creation with explicit DACL.
	bootPath, err := writeProtectedBootstrapFile([]byte(`{"ok":true}`))
	if err != nil {
		t.Fatalf("writeProtectedBootstrapFile failed: %v", err)
	}
	defer os.Remove(bootPath)
	raw, err := os.ReadFile(bootPath)
	if err != nil || string(raw) != `{"ok":true}` {
		t.Fatalf("read bootstrap failed: %q err=%v", string(raw), err)
	}

	// 2. Real Windows named pipe with SDDL + FILE_FLAG_FIRST_PIPE_INSTANCE + SECURITY_IDENTIFICATION
	//    + GetNamedPipeClientProcessId + GetNamedPipeServerProcessId + full ServeConn / helperClient loop.
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		t.Fatal(err)
	}
	pipeName := `\\.\pipe\clowder-elev-test-` + hex.EncodeToString(rnd[:])
	serverPipe, err := createProtectedPipe(pipeName)
	if err != nil {
		t.Fatalf("createProtectedPipe failed: %v", err)
	}

	// Duplicate pipe creation with FILE_FLAG_FIRST_PIPE_INSTANCE must fail (anti-squatting).
	if dup, dupErr := createProtectedPipe(pipeName); dupErr == nil {
		_ = windows.CloseHandle(dup)
		t.Fatal("expected duplicate FIRST_PIPE_INSTANCE creation to fail")
	}

	clientDone := make(chan error, 1)
	const token = "win-pipe-token-xyz"
	go func() {
		ch, err := dialProtectedPipe(pipeName)
		if err != nil {
			clientDone <- err
			return
		}
		srvPID, err := getPipeServerPID(ch)
		if err != nil || srvPID != uint32(os.Getpid()) {
			_ = windows.CloseHandle(ch)
			clientDone <- err
			return
		}
		cc, err := newPipeConn(ch)
		if err != nil {
			_ = windows.CloseHandle(ch)
			clientDone <- err
			return
		}
		defer cc.Close()
		clientDone <- ServeConn(context.Background(), cc, token, os.Getpid(), true, false, 30*time.Second, runElevatedCommand)
	}()

	if err := waitNamedPipeConnect(context.Background(), serverPipe, 0); err != nil {
		_ = windows.CloseHandle(serverPipe)
		t.Fatalf("waitNamedPipeConnect failed: %v", err)
	}
	cliPID, err := getPipeClientPID(serverPipe)
	if err != nil || cliPID != uint32(os.Getpid()) {
		_ = windows.CloseHandle(serverPipe)
		t.Fatalf("GetNamedPipeClientProcessId mismatch: pid=%d err=%v", cliPID, err)
	}
	sc, err := newPipeConn(serverPipe)
	if err != nil {
		_ = windows.CloseHandle(serverPipe)
		t.Fatalf("newPipeConn failed: %v", err)
	}

	client, _, err := dialHelperClient(context.Background(), sc, token, nil)
	if err != nil {
		t.Fatalf("dialHelperClient failed: %v", err)
	}

	// Execute a real Windows command through the pipe + Job Object.
	res, err := client.Exec(context.Background(), ExecRequest{
		Command:        "cmd.exe",
		Args:           []string{"/d", "/c", "echo clowder-win-elevate-ok && exit /b 0"},
		Cwd:            t.TempDir(),
		Timeout:        15 * time.Second,
		MaxOutputBytes: 4096,
	}, nil)
	if err != nil {
		t.Fatalf("Exec cmd.exe failed: %v", err)
	}
	if res.ExitCode != 0 || !strings.Contains(res.Stdout, "clowder-win-elevate-ok") {
		t.Fatalf("unexpected Exec result: %+v", res)
	}

	// Non-zero exit code returns structured result without transport error.
	resNZ, err := client.Exec(context.Background(), ExecRequest{
		Command:        "cmd.exe",
		Args:           []string{"/d", "/c", "echo fail-msg 1>&2 && exit /b 7"},
		Timeout:        15 * time.Second,
		MaxOutputBytes: 4096,
	}, nil)
	if err != nil {
		t.Fatalf("non-zero Exec returned transport err: %v", err)
	}
	if resNZ.ExitCode != 7 || !strings.Contains(resNZ.Stderr, "fail-msg") {
		t.Fatalf("unexpected non-zero result: %+v", resNZ)
	}

	// 3. RunHelper must refuse non-bootstrap filenames and invalid bootstrap payloads
	//    without ever deleting any file from High-IL.
	victim := t.TempDir() + `\not-a-bootstrap.txt`
	if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := RunHelper(context.Background(), victim); err == nil {
		t.Fatal("expected RunHelper to reject arbitrary filename")
	}
	if _, err := os.Stat(victim); err != nil {
		t.Fatalf("RunHelper must not delete rejected arbitrary file: %v", err)
	}
	badBoot := t.TempDir() + `\clowder-elev-bad.json`
	if err := os.WriteFile(badBoot, []byte(`{"pipe":"C:\\Windows\\win.ini","token":"x","serverPid":1,"serverCreated":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := RunHelper(context.Background(), badBoot); err == nil {
		t.Fatal("expected RunHelper to reject non-elevate pipe prefix")
	}
	if _, err := os.Stat(badBoot); err != nil {
		t.Fatalf("RunHelper must not delete bootstrap file from High-IL: %v", err)
	}

	// Closing client immediately unblocks ServeConn without deadlock.
	_ = client.Close()
	select {
	case err := <-clientDone:
		if err != nil {
			t.Fatalf("ServeConn returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("ServeConn did not exit cleanly after pipe Close()")
	}
}
