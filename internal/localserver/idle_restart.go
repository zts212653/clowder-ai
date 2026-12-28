package localserver

import (
	"context"
	"errors"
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
	inst.idleRestartMu.Lock()
	defer inst.idleRestartMu.Unlock()
	return inst.startColdRestartLocked(server.DeferRestartRequest{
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
	defer inst.idleRestartMu.Unlock()
	if req.Immediate {
		if err := inst.startColdRestartLocked(req); err != nil {
			return server.DeferRestartResult{}, err
		}
		if inst.idleRestartCancel != nil {
			inst.idleRestartCancel()
			inst.idleRestartCancel = nil
		}
		return server.DeferRestartResult{Armed: true, Mode: "immediate", WorkingTopics: working}, nil
	}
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
				inst.idleRestartMu.Lock()
				defer inst.idleRestartMu.Unlock()
				if watchCtx.Err() != nil {
					return
				}
				if err := inst.startColdRestartLocked(req); err != nil {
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

// ColdRestartCommand prevents a host-launched helper from inheriting agent identity.
func ColdRestartCommand(exe, data string) *exec.Cmd {
	cmd := procutil.Command(exe, "restart", "--data", data, "--force", "--cold")
	cmd.Env = procutil.SetEnv(procutil.SetEnv(os.Environ(), "CLOWDER_AGENT_ID", ""), "CLOWDER_TOPIC_ID", "")
	return cmd
}

func (inst *Instance) startColdRestartLocked(req server.DeferRestartRequest) error {
	if inst.restartRunning {
		return errors.New("已有冷重启正在执行")
	}
	if inst.idleRestartExecFn != nil {
		err := inst.idleRestartExecFn(req)
		inst.restartRunning = err == nil
		return err
	}
	exe := strings.TrimSpace(req.CLIBinPath)
	if exe == "" {
		resolved, err := ResolveExecutablePath()
		if err != nil {
			return err
		}
		exe = strings.TrimSuffix(resolved, " (deleted)")
	}
	cmd := ColdRestartCommand(exe, inst.dataPath)
	if addr := strings.TrimSpace(req.Addr); addr != "" {
		cmd.Args = append(cmd.Args, "--addr", addr)
	} else if strings.TrimSpace(inst.addr) != "" {
		cmd.Args = append(cmd.Args, "--addr", inst.addr)
	}
	if bkp := strings.TrimSpace(req.BackupBinPath); bkp != "" {
		cmd.Args = append(cmd.Args, "--verify-backup", bkp)
	}
	if req.RestartDesktop && strings.TrimSpace(req.DesktopPath) != "" {
		cmd.Args = append(cmd.Args, "--restart-desktop", strings.TrimSpace(req.DesktopPath))
	}
	if logFile, err := os.OpenFile(LogPath(inst.dataPath), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
		defer logFile.Close()
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	inst.restartRunning = true
	go func() {
		err := cmd.Wait()
		inst.idleRestartMu.Lock()
		inst.restartRunning = false
		inst.idleRestartMu.Unlock()
		if err != nil {
			log.Printf("cold restart helper failed: %v", err)
		}
	}()
	return nil
}
