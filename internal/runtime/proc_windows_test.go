package runtime

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func treeHelper(role string) *exec.Cmd {
	cmd := procutil.Command(os.Args[0], "-test.run=^TestWindowsTreeHelper$")
	cmd.Env = append(os.Environ(), "CLOWDER_TREE_TEST_ROLE="+role)
	return cmd
}

func TestWindowsTreeHelper(t *testing.T) {
	t.Parallel()
	role := os.Getenv("CLOWDER_TREE_TEST_ROLE")
	if role == "" {
		return
	}
	if role != "leaf" {
		next := "child"
		if role == "child" {
			next = "leaf"
		}
		cmd := treeHelper(next)
		cmd.Stdout = os.Stdout
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		fmt.Println(cmd.Process.Pid)
	}
	time.Sleep(time.Minute)
}

func TestWindowsTreeIsolation(t *testing.T) {
	t.Parallel()
	sibling := treeHelper("leaf")
	if err := sibling.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sibling.Process.Kill(); _ = sibling.Wait() }()
	for _, mode := range []string{"probe", "procutil", "guard", "no-job", "root-first", "concurrent"} {
		t.Run(mode, func(t *testing.T) {
			cmd := treeHelper("root")
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			defer w.Close()
			cmd.Stdout = w
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if mode == "probe" {
				cmd, _ = startProbeCmd(ctx, os.Args[0], "-test.run=^TestWindowsTreeHelper$")
				cmd.Env = append(cmd.Env, "CLOWDER_TREE_TEST_ROLE=root")
				// Force os/exec to copy stdout so Wait depends on the grandchild closing it.
				cmd.Stdout = struct{ io.Writer }{w}
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
			if mode != "probe" {
				w.Close()
			}
			var g *processGuard
			if mode == "guard" {
				g = attachProcessGuard(cmd)
			} else if mode != "procutil" && mode != "probe" {
				g = &processGuard{}
				if err := cmd.Process.WithHandle(func(h uintptr) {
					g.root = procutil.ProcessIdentity{PID: uint32(cmd.Process.Pid), Created: procutil.ProcessCreation(windows.Handle(h))}
				}); err != nil {
					t.Fatal(err)
				}
			}
			defer g.Close()
			var handles []windows.Handle
			for range 2 {
				var pid uint32
				if _, err := fmt.Fscan(r, &pid); err != nil {
					t.Fatal(err)
				}
				h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_TERMINATE, false, pid)
				if err != nil {
					t.Fatal(err)
				}
				defer windows.CloseHandle(h)
				defer windows.TerminateProcess(h, 1)
				handles = append(handles, h)
			}
			switch mode {
			case "probe":
				done := make(chan error, 1)
				go func() { done <- cmd.Wait() }()
				cancel()
				select {
				case err := <-done:
					if err == nil {
						t.Fatal("probe succeeded after cancellation")
					}
				case <-time.After(10 * time.Second):
					t.Fatal("probe Wait blocked on inherited stdout")
				}
			case "procutil":
				if err := procutil.KillProcessTree(cmd); err != nil {
					t.Fatal(err)
				}
				_ = cmd.Wait()
				if err := procutil.KillProcessTree(cmd); err != nil {
					t.Fatal(err)
				}
			case "root-first", "concurrent":
				g.SnapshotTree(cmd)
				if err := cmd.Process.Kill(); err != nil {
					t.Fatal(err)
				}
				p := managedProcess{cmd: cmd, guard: g, doneProc: make(chan struct{})}
				if mode == "concurrent" {
					go p.waitAndFinish()
					g.KillNow(cmd)
					<-p.doneProc
				} else {
					_ = p.waitAndFinish()
				}
			default:
				g.Terminate(cmd, 0, nil)
			}
			for _, h := range handles {
				if s, err := windows.WaitForSingleObject(h, 5000); err != nil || s != windows.WAIT_OBJECT_0 {
					t.Fatalf("descendant survived: %d %v", s, err)
				}
			}
			if g != nil {
				g.KillNow(cmd)
			}
			if err := sibling.Process.WithHandle(func(h uintptr) {
				if s, err := windows.WaitForSingleObject(windows.Handle(h), 0); err != nil || s != uint32(windows.WAIT_TIMEOUT) {
					t.Errorf("sibling lost: %d %v", s, err)
				}
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
