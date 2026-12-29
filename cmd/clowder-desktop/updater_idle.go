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
	// Cocoa also considers a fully occluded window invisible.
	hidden := (u.trayHidden != nil && u.trayHidden()) || (win != nil && win.IsMinimised())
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
