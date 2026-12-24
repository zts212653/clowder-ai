package main

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func (u *desktopUpdater) SetDataPath(dataPath string) {
	u.mu.Lock()
	u.dataPath = strings.TrimSpace(dataPath)
	u.mu.Unlock()
}

func (u *desktopUpdater) StopIdleWatcher() {
	u.mu.Lock()
	cancel := u.idleCancel
	u.idleCancel = nil
	u.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (u *desktopUpdater) queryWorking(backendURL string) ([]string, error) {
	if u.queryWorkingFn != nil {
		return u.queryWorkingFn(backendURL)
	}
	return updater.QueryWorkingTopics(backendURL)
}

// ArmDeferredRestart handles POST /api/v1/local/defer-restart on an embedded desktop
// backend (e.g. triggered by `clowder update --from-source` while topics are active):
// it records the pending update and watches for all topics to settle idle before
// performing a quiet relaunch.
func (u *desktopUpdater) ArmDeferredRestart(_ context.Context, req handoff.DeferRestartRequest) (handoff.DeferRestartResult, error) {
	var install *updater.DesktopInstall
	if p := strings.TrimSpace(req.DesktopPath); p != "" {
		if detected, ok := updater.DetectDesktopInstall(p); ok {
			install = detected
		}
	}
	if install == nil {
		u.mu.Lock()
		install = u.pendingInstall
		u.mu.Unlock()
	}
	if install == nil {
		if detected, ok := updater.DetectCurrentDesktopInstall(); ok {
			install = detected
		}
	}
	if install == nil {
		return handoff.DeferRestartResult{Armed: false, Mode: "desktop"}, errors.New("无法定位当前桌面端安装路径")
	}

	tag := strings.TrimSpace(req.TargetVersion)
	if tag == "" {
		tag = "new"
	}
	backendURL, _ := u.getBackend()
	working, _ := u.queryWorking(backendURL)

	u.mu.Lock()
	u.pendingRestart = true
	u.pendingTag = tag
	u.pendingInstall = install
	u.mu.Unlock()

	u.setMenuLabel(dt("已就绪 "+tag+" · 空闲后自动重启", "Ready "+tag+" · Auto-Restart When Idle"), true)
	u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateWaitingIdle
		st.LatestVersion = tag
		st.WorkingTopics = working
		st.Error = ""
	})
	u.armIdleRestartWatcher(install, tag)
	return handoff.DeferRestartResult{
		Armed:         true,
		Mode:          "desktop",
		TargetVersion: tag,
		WorkingTopics: working,
	}, nil
}

func (u *desktopUpdater) armIdleRestartWatcher(install *updater.DesktopInstall, tag string) {
	if install == nil {
		return
	}
	u.mu.Lock()
	if u.idleCancel != nil {
		u.idleCancel()
	}
	watchCtx, cancel := context.WithCancel(context.Background())
	u.idleCancel = cancel
	pollInterval := u.idlePollInterval
	if pollInterval <= 0 {
		pollInterval = defaultIdlePollInterval
	}
	stableTicks := u.idleStableTicks
	if stableTicks <= 0 {
		stableTicks = defaultIdleStableTicks
	}
	u.mu.Unlock()

	go func() {
		defer cancel()
		ticker := time.NewTicker(pollInterval)
		defer ticker.Stop()

		idleCount := 0
		var lastWorking []string
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-ticker.C:
				if u.quitting != nil && u.quitting.Load() {
					return
				}
				backendURL, _ := u.getBackend()
				working, err := u.queryWorking(backendURL)
				if err != nil {
					idleCount = 0
					continue
				}
				if len(working) > 0 {
					idleCount = 0
					if !sameStringSlice(lastWorking, working) {
						lastWorking = append([]string(nil), working...)
						u.updateStatus(func(st *updater.UpdateStatus) {
							if st.State == updater.UpdateStateWaitingIdle {
								st.WorkingTopics = working
							}
						})
					}
					continue
				}
				idleCount++
				if idleCount < stableTicks {
					continue
				}
				u.markQuietRestartForIdle()
				u.tryRestartNow(install, tag, false)
				return
			}
		}
	}()
}

func (u *desktopUpdater) markQuietRestartForIdle() {
	u.mu.Lock()
	dataPath := u.dataPath
	win := u.mainWin
	u.mu.Unlock()
	if dataPath == "" {
		return
	}
	hidden := win != nil && (!win.IsVisible() || win.IsMinimised())
	if err := updater.MarkQuietRestart(filepath.Dir(dataPath), hidden); err != nil {
		log.Printf("warn: mark quiet restart: %v", err)
	}
}

func sameStringSlice(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
