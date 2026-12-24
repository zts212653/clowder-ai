package main

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func (c *desktopSystemController) Reset(expectedDir string) (int, any) {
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
		return http.StatusConflict, map[string]string{"error": err.Error()}
	}
	if len(topics) > 0 {
		return http.StatusConflict, map[string]any{"error": "active topics", "workingTopics": topics}
	}
	if clearErr := handoff.ClearPlannedRestart(ctx, curURL); clearErr != nil && !errors.Is(clearErr, handoff.ErrHandoverNotSupported) {
		// Non-fatal if no planned restart was armed; only abort if writing reset marker fails.
		err = clearErr
	}
	if err == nil {
		var nonce string
		nonce, err = storage.WriteFactoryReset(db)
		if err == nil {
			// Stop the managed clowder serve before launching the reset child so SQLite
			// file handles and server.json are released cleanly (especially on Windows).
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 3*time.Second)
			if c.shell != nil && c.shell.backendCtrl != nil {
				_ = c.shell.backendCtrl.ShutdownManaged(stopCtx, "factory reset")
			} else {
				_ = handoff.RequestShutdown(stopCtx, curURL, "factory reset")
			}
			stopCancel()

			if err = scheduleFactoryReset(nonce); err != nil {
				err = errors.Join(err, storage.CancelFactoryReset(db))
			}
		}
	}
	if err != nil {
		return http.StatusInternalServerError, map[string]string{"error": err.Error()}
	}
	accepted = true
	c.StopIdleWatcher()
	time.AfterFunc(manualRestartDispatchDelay, c.quitForRestart)
	return http.StatusAccepted, map[string]string{"status": "restarting"}
}
