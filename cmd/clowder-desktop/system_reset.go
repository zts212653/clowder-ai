package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

const factoryResetShutdownTimeout = 15 * time.Second

func (c *desktopSystemController) Reset(expectedDir string) (int, any) {
	if c.shell != nil && c.shell.backendCtrl != nil {
		syncCtx, syncCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		_, _, _ = c.shell.backendCtrl.syncTargetIdentity(syncCtx)
		syncCancel()
	}
	curURL, attached := c.currentBackend()
	if attached || strings.TrimSpace(curURL) == "" {
		return http.StatusForbidden, map[string]string{"error": "desktop-managed backend required"}
	}
	dir, _ := c.dataAndLogPaths()
	if !filepath.IsAbs(dir) || !procutil.SamePath(dir, expectedDir) {
		return http.StatusConflict, map[string]string{"error": "data directory changed"}
	}
	if !c.restartInFlight.CompareAndSwap(false, true) {
		return http.StatusConflict, map[string]string{"error": "restart in progress"}
	}
	accepted := false
	var rollback func()
	defer func() {
		if !accepted {
			if rollback != nil {
				rollback()
			}
			c.restartInFlight.Store(false)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	db := c.shell.dataPath
	var topics []handoff.ResetTopic
	var err error
	if c.beginResetFn != nil {
		var resume func()
		topics, resume, err = c.beginResetFn(ctx, db)
		rollback = resume
	} else {
		var res handoff.BeginFactoryResetResult
		res, err = handoff.RequestBeginFactoryReset(ctx, curURL, db)
		if err == nil {
			topics = res.WorkingTopics
			if res.Paused {
				rollback = func() {
					rCtx, rCancel := context.WithTimeout(context.Background(), 2*time.Second)
					defer rCancel()
					_ = handoff.RequestResumeFactoryReset(rCtx, curURL)
				}
			}
		}
	}
	if err != nil {
		if errors.Is(err, handoff.ErrDesktopManagedRequired) {
			return http.StatusForbidden, map[string]string{"error": err.Error()}
		}
		return http.StatusConflict, map[string]string{"error": err.Error()}
	}
	if len(topics) > 0 {
		return http.StatusConflict, map[string]any{"error": "active topics", "workingTopics": topics}
	}
	if clearErr := handoff.ClearPlannedRestart(ctx, curURL); clearErr != nil && !errors.Is(clearErr, handoff.ErrHandoverNotSupported) {
		return http.StatusInternalServerError, map[string]string{"error": clearErr.Error()}
	}

	// Stop the managed clowder serve and CONFIRM it has exited and released SQLite/lock
	// BEFORE writing the reset marker. Any ownership loss, shutdown error, or timeout
	// aborts and rolls back the pause so we never leave a reset marker behind while
	// a server still runs or after an independent server replaced the port.
	stopCtx, stopCancel := context.WithTimeout(context.Background(), factoryResetShutdownTimeout)
	var stopErr error
	if c.shell != nil && c.shell.backendCtrl != nil {
		stopErr = c.shell.backendCtrl.StopManagedForReset(stopCtx, "factory reset")
	} else {
		stopErr = handoff.RequestShutdown(stopCtx, curURL, "factory reset")
	}
	stopCancel()
	if stopErr != nil {
		if errors.Is(stopErr, handoff.ErrDesktopManagedRequired) {
			return http.StatusForbidden, map[string]string{"error": stopErr.Error()}
		}
		return http.StatusInternalServerError, map[string]string{"error": fmt.Sprintf("stop managed server before factory reset: %v", stopErr)}
	}
	// Backend is confirmed stopped; rollback no longer needs to call remote resume.
	rollback = nil

	nonce, err := storage.WriteFactoryReset(db)
	if err != nil {
		return http.StatusInternalServerError, map[string]string{"error": err.Error()}
	}
	if err = scheduleFactoryReset(nonce); err != nil {
		err = errors.Join(err, storage.CancelFactoryReset(db))
		return http.StatusInternalServerError, map[string]string{"error": err.Error()}
	}

	accepted = true
	if c.shell != nil {
		c.shell.keepBackendOnQuit.Store(true)
	}
	c.StopIdleWatcher()
	time.AfterFunc(manualRestartDispatchDelay, c.quitForRestart)
	return http.StatusAccepted, map[string]string{"status": "restarting"}
}
