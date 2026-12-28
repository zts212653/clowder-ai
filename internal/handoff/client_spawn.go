package handoff

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// SpawnOptions configures launching a detached `clowder serve` backend process.
type SpawnOptions struct {
	CLIBinPath       string
	Addr             string
	DataPath         string
	ManagedByDesktop bool
	ReadyTimeout     time.Duration
}

// SpawnedServer describes a detached `clowder serve` process that has passed health checks.
type SpawnedServer struct {
	URL string
	PID int
}

// SpawnServe launches a detached `clowder serve` process (loose-coupled so a desktop UI crash
// leaves active agents alive for instant re-attach) and waits until it becomes healthy.
func SpawnServe(ctx context.Context, opts SpawnOptions) (SpawnedServer, error) {
	cliBin := strings.TrimSpace(opts.CLIBinPath)
	if cliBin == "" {
		return SpawnedServer{}, errors.New("clowder CLI binary path is empty")
	}
	if fi, err := os.Stat(cliBin); err != nil || fi.IsDir() {
		return SpawnedServer{}, fmt.Errorf("clowder CLI binary not found at %s", cliBin)
	}
	addr := strings.TrimSpace(opts.Addr)
	if addr == "" {
		addr = DefaultListenAddr
	}
	dataPath := strings.TrimSpace(opts.DataPath)
	if dataPath == "" {
		dataPath = DefaultDBPath()
	}
	timeout := opts.ReadyTimeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}

	args := []string{"serve", "--addr", addr, "--data", dataPath}
	if opts.ManagedByDesktop {
		args = append(args, "--managed-by-desktop")
	}
	cmd := procutil.Command(cliBin, args...)
	cmd.Env = procutil.CleanDaemonEnv(os.Environ())
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	configureDetachedServeProcess(cmd)

	if err := cmd.Start(); err != nil {
		return SpawnedServer{}, fmt.Errorf("launch clowder serve: %w", err)
	}
	pid := cmd.Process.Pid

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	deadline := time.Now().Add(timeout)
	ticker := time.NewTicker(80 * time.Millisecond)
	defer ticker.Stop()

	for {
		if st, err := ReadState(dataPath); err == nil && st != nil && st.PID == pid && strings.TrimSpace(st.Addr) != "" {
			if _, ok := QueryHealth(st.Addr); ok {
				return SpawnedServer{
					URL: NormalizeLoopbackURL(st.Addr),
					PID: pid,
				}, nil
			}
		}
		if addr != "127.0.0.1:0" {
			if _, ok := QueryHealth(addr); ok {
				if st, err := ReadState(dataPath); err == nil && st != nil && st.PID == pid && strings.TrimSpace(st.Addr) != "" {
					return SpawnedServer{
						URL: NormalizeLoopbackURL(st.Addr),
						PID: pid,
					}, nil
				}
			}
		}

		select {
		case <-ctx.Done():
			return SpawnedServer{}, ctx.Err()
		case err := <-waitDone:
			if err == nil {
				return SpawnedServer{}, errors.New("clowder serve exited before becoming healthy")
			}
			return SpawnedServer{}, fmt.Errorf("clowder serve exited before becoming healthy: %w", err)
		case <-ticker.C:
			if time.Now().After(deadline) {
				return SpawnedServer{}, fmt.Errorf("timed out after %s waiting for clowder serve (pid=%d) to become healthy", timeout, pid)
			}
		}
	}
}
