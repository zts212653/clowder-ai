package localserver

import (
	"context"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

const (
	defaultIdleRestartPollInterval = 2 * time.Second
	defaultIdleRestartStableTicks  = 2
)

// SetDeferRestartHandler overrides the default headless-server deferred-restart handler
// (e.g. so the desktop host can coordinate quiet desktop relaunch when idle).
func (inst *Instance) SetDeferRestartHandler(fn func(ctx context.Context, req server.DeferRestartRequest) (server.DeferRestartResult, error)) {
	if inst == nil || inst.srv == nil {
		return
	}
	inst.srv.SetDeferRestartHandler(fn)
}

func (inst *Instance) stopIdleRestartWatcher() {
	if inst == nil {
		return
	}
	inst.idleRestartMu.Lock()
	cancel := inst.idleRestartCancel
	inst.idleRestartCancel = nil
	inst.idleRestartMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// ActiveTopicTitles returns the titles (or IDs) of currently active topics.
func (inst *Instance) ActiveTopicTitles(ctx context.Context) []string {
	return inst.activeTopicTitles(ctx)
}

func (inst *Instance) handleColdRestart(_ context.Context, reason string) error {
	return inst.spawnDeferredColdRestart(server.DeferRestartRequest{
		TargetVersion: inst.version,
		Reason:        reason,
	})
}

func (inst *Instance) activeTopicTitles(ctx context.Context) []string {
	if inst == nil || inst.eng == nil {
		return nil
	}
	ids := inst.eng.ActiveTopicIDs()
	if len(ids) == 0 {
		return nil
	}
	titles := make([]string, 0, len(ids))
	for _, id := range ids {
		titles = append(titles, inst.topicTitle(ctx, id))
	}
	return titles
}

func (inst *Instance) topicTitle(ctx context.Context, id string) string {
	title := id
	if inst.st != nil {
		if tp, err := inst.st.GetTopic(ctx, id); err == nil && strings.TrimSpace(tp.Title) != "" {
			title = strings.TrimSpace(tp.Title)
		}
	}
	return title
}

// handleDeferRestart arms an in-process background watcher for headless `clowder serve`
// instances: once all working topics remain idle for consecutive polls, it launches the
// updated CLI to perform a guarded cold restart (with health verification and rollback).
func (inst *Instance) handleDeferRestart(ctx context.Context, req server.DeferRestartRequest) (server.DeferRestartResult, error) {
	working := inst.activeTopicTitles(ctx)

	inst.idleRestartMu.Lock()
	if inst.idleRestartCancel != nil {
		inst.idleRestartCancel()
	}
	watchCtx, cancel := context.WithCancel(context.Background())
	inst.idleRestartCancel = cancel
	pollInterval := inst.idlePollInterval
	if pollInterval <= 0 {
		pollInterval = defaultIdleRestartPollInterval
	}
	stableTicks := inst.idleStableTicks
	if stableTicks <= 0 {
		stableTicks = defaultIdleRestartStableTicks
	}
	execFn := inst.idleRestartExecFn
	if execFn == nil {
		execFn = inst.spawnDeferredColdRestart
	}
	inst.idleRestartMu.Unlock()

	log.Printf("deferred idle restart armed (target=%s, working=%d, reason=%s)",
		strings.TrimSpace(req.TargetVersion), len(working), strings.TrimSpace(req.Reason))

	go func() {
		defer cancel()
		ticker := time.NewTicker(pollInterval)
		defer ticker.Stop()

		idleCount := 0
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-ticker.C:
				if inst.handedOff.Load() {
					return
				}
				if inst.eng != nil && len(inst.eng.ActiveTopicIDs()) > 0 {
					idleCount = 0
					continue
				}
				idleCount++
				if idleCount < stableTicks {
					continue
				}
				log.Printf("all topics idle; executing deferred restart into %s", strings.TrimSpace(req.TargetVersion))
				if err := execFn(req); err != nil {
					log.Printf("warn: deferred idle restart failed: %v", err)
				}
				return
			}
		}
	}()

	return server.DeferRestartResult{
		Armed:         true,
		Mode:          "server",
		TargetVersion: strings.TrimSpace(req.TargetVersion),
		WorkingTopics: working,
	}, nil
}

func (inst *Instance) spawnDeferredColdRestart(req server.DeferRestartRequest) error {
	exe := strings.TrimSpace(req.CLIBinPath)
	if exe == "" {
		resolved, err := ResolveExecutablePath()
		if err != nil {
			return err
		}
		exe = strings.TrimSuffix(resolved, " (deleted)")
	}
	args := []string{"restart", "--data", inst.dataPath, "--force", "--cold"}
	if strings.TrimSpace(inst.addr) != "" {
		args = append(args, "--addr", inst.addr)
	}
	if bkp := strings.TrimSpace(req.BackupBinPath); bkp != "" {
		args = append(args, "--verify-backup", bkp)
	}
	if req.RestartDesktop && strings.TrimSpace(req.DesktopPath) != "" {
		args = append(args, "--restart-desktop", strings.TrimSpace(req.DesktopPath))
	}
	cmd := exec.Command(exe, args...)
	procutil.HideWindow(cmd)
	cmd.Stdin = nil
	if logFile, err := os.OpenFile(LogPath(inst.dataPath), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
		defer logFile.Close()
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}
