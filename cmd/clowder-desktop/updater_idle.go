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
	"github.com/wailsapp/wails/v3/pkg/application"
)

func (u *desktopUpdater) queryWorking(backendURL string) ([]string, error) {
	if u.queryWorkingFn != nil {
		return u.queryWorkingFn(backendURL)
	}
	if strings.TrimSpace(backendURL) == "" {
		return nil, errors.New("backend URL is unavailable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	rt, err := handoff.QueryRuntime(ctx, backendURL)
	if err == nil {
		return rt.WorkingTopics, nil
	}
	if errors.Is(err, handoff.ErrHandoverNotSupported) {
		return updater.QueryWorkingTopics(backendURL)
	}
	return nil, err
}

func (u *desktopUpdater) armIdleRestartWatcher(install *updater.DesktopInstall, tag string) {
	if install == nil {
		return
	}
	watchCtx, cancel, pollInterval, stableTicks := u.armIdleWatchState()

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
						u.setWaitingIdleWorkingTopics(working)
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
	dataPath, win := u.quietRestartTarget()
	if dataPath == "" {
		return
	}
	// Cocoa also considers a fully occluded window invisible.
	hidden := (u.trayHidden != nil && u.trayHidden()) || (win != nil && win.IsMinimised())
	if err := updater.MarkQuietRestart(filepath.Dir(dataPath), hidden); err != nil {
		log.Printf("warn: mark quiet restart: %v", err)
	}
}

func (u *desktopUpdater) preparePlannedRestart(ctx context.Context, backendURL, reason string) error {
	if u.preparePlannedRestartFn != nil {
		return u.preparePlannedRestartFn(ctx, reason)
	}
	if strings.TrimSpace(backendURL) != "" {
		_, err := handoff.RequestPlannedRestart(ctx, backendURL, handoff.PlannedRestartRequest{Reason: reason})
		return err
	}
	return nil
}

func (u *desktopUpdater) clearPlannedRestart(ctx context.Context, backendURL string) error {
	if u.clearPlannedRestartFn != nil {
		return u.clearPlannedRestartFn(ctx)
	}
	if strings.TrimSpace(backendURL) != "" {
		return handoff.ClearPlannedRestart(ctx, backendURL)
	}
	return nil
}

func (u *desktopUpdater) scheduleRelaunch(install *updater.DesktopInstall, delay time.Duration) error {
	if u.scheduleRelaunchFn != nil {
		return u.scheduleRelaunchFn(install, delay)
	}
	return updater.ScheduleDesktopRelaunch(install, delay)
}

// quitForRelaunch terminates the outgoing desktop process cleanly after a
// relauncher has been scheduled, armed with a bounded watchdog so a stalled
// UI/WebView2/background teardown can never leave the relauncher blocked on
// the OS single-instance lock.
func (u *desktopUpdater) quitForRelaunch() {
	u.StopIdleWatcher()
	if u.quitting != nil {
		u.quitting.Store(true)
	}
	if u.forceExitFn != nil {
		timeout := u.quitWatchdogTimeout
		if timeout <= 0 {
			timeout = defaultQuitWatchdogTimeout
		}
		exitFn := u.forceExitFn
		backendURL, attached := u.getBackend()
		keepBackend := u.keepBackendOnQuit != nil && u.keepBackendOnQuit.Load()
		go func() {
			timer := time.NewTimer(timeout)
			defer timer.Stop()
			<-timer.C
			log.Printf("warn: desktop quit exceeded %s during update relaunch; forcing exit so updated app can start", timeout)
			releaseDesktopInstance()
			if !keepBackend && !attached && strings.TrimSpace(backendURL) != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = handoff.RequestShutdown(ctx, backendURL, "desktop update relaunch timeout")
				cancel()
			}
			exitFn(0)
		}()
	}
	if u.quitAppFn != nil {
		u.quitAppFn()
		return
	}
	if u.app != nil {
		win := u.mainWin
		app := u.app
		application.InvokeAsync(func() {
			if win != nil {
				win.Hide()
			}
			app.Quit()
		})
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
