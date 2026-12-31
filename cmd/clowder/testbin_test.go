package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	sharedTestBinDir  string
	sharedTestBinOnce sync.Once
	sharedTestBinPath string
	sharedTestBinErr  error
)

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "clowder-testbin-*")
	if err == nil {
		sharedTestBinDir = dir
	}
	code := m.Run()
	if sharedTestBinDir != "" {
		_ = os.RemoveAll(sharedTestBinDir)
	}
	os.Exit(code)
}

// buildVersionedTestBinary builds the `clowder` binary once per package run (with -tags testversion)
// and hardlinks (or copies) it to a path carrying `@<version>` so multi-process lifecycle and hot
// reload tests exercise genuine native executables without paying 6x full Go link costs.
func buildVersionedTestBinary(t *testing.T, dir, ver string) string {
	t.Helper()
	sharedTestBinOnce.Do(func() {
		if prebuilt := os.Getenv("CLOWDER_TEST_PREBUILT_BIN"); prebuilt != "" {
			if info, err := os.Stat(prebuilt); err == nil && !info.IsDir() {
				sharedTestBinPath = prebuilt
				return
			}
		}
		if sharedTestBinDir == "" {
			sharedTestBinErr = fmt.Errorf("shared test binary temp dir unavailable")
			return
		}
		outPath := filepath.Join(sharedTestBinDir, binaryFilename(runtime.GOOS))
		cmd := exec.Command("go", "build", "-tags", "testversion", "-trimpath", "-o", outPath, ".")
		if out, err := cmd.CombinedOutput(); err != nil {
			sharedTestBinErr = fmt.Errorf("go build shared test binary: %v (%s)", err, string(out))
			return
		}
		sharedTestBinPath = outPath
	})
	if sharedTestBinErr != nil {
		t.Fatal(sharedTestBinErr)
	}
	name := "clowder@" + ver
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dst := filepath.Join(dir, name)
	if err := os.Link(sharedTestBinPath, dst); err == nil {
		return dst
	}
	src, err := os.Open(sharedTestBinPath)
	if err != nil {
		t.Fatalf("open shared test binary: %v", err)
	}
	defer src.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		t.Fatalf("create versioned test binary: %v", err)
	}
	if _, err := io.Copy(out, src); err != nil {
		_ = out.Close()
		t.Fatalf("copy versioned test binary: %v", err)
	}
	if err := out.Close(); err != nil {
		t.Fatalf("close versioned test binary: %v", err)
	}
	return dst
}

// isolatedCLITestEnv builds an isolated environment for spawned `clowder` CLI/daemon
// test subprocesses so they never read host credentials, real ~/.clowder-l, or host PATH CLIs.
func isolatedCLITestEnv(t *testing.T, extra ...string) []string {
	t.Helper()
	return procutil.IsolatedTestEnv(nil, t.TempDir(), t.TempDir(), extra...)
}
