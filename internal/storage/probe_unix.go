//go:build !windows

package storage

import (
	"context"
	"os/exec"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func probeUsage(ctx context.Context, paths []string, r *WorktreeResult) {
	if _, err := exec.LookPath("lsof"); err != nil {
		r.ProbeUnavailable = true
		return
	}
	// Explicit paths keep lsof within the walk budget, unlike +D.
	for len(paths) > 0 && ctx.Err() == nil {
		n := min(len(paths), 128)
		args := append([]string{"-nP", "-Fpcn", "--"}, paths[:n]...)
		// perf:allow batched lsof invocation in chunks of 128 paths to respect argv limits
		out, _ := procutil.CommandContext(ctx, "lsof", args...).Output()
		var pid int
		var process string
		for _, line := range strings.Split(string(out), "\n") {
			if len(line) < 2 {
				continue
			}
			switch line[0] {
			case 'p':
				pid, _ = strconv.Atoi(line[1:])
				process = ""
			case 'c':
				process = line[1:]
			case 'n':
				if pid > 0 {
					r.Reason = "in_use"
					r.File = line[1:]
					r.PID = pid
					r.Process = process
					return
				}
			}
		}
		paths = paths[n:]
	}
}
