package main

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func (c *desktopSystemController) Reset(expectedDir string) (int, any) {
	_, attached, inst := c.currentBackend()
	if attached || inst == nil {
		return http.StatusForbidden, map[string]string{"error": "embedded backend required"}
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
	begin := inst.BeginFactoryReset
	if c.beginResetFn != nil {
		begin = c.beginResetFn
	}
	topics, resume, err := begin(ctx, db)
	rollback = resume
	if err != nil {
		return http.StatusConflict, map[string]string{"error": err.Error()}
	}
	if len(topics) > 0 {
		return http.StatusConflict, map[string]any{"error": "active topics", "workingTopics": topics}
	}
	if err = inst.ClearPlannedRestart(ctx); err == nil {
		var nonce string
		nonce, err = storage.WriteFactoryReset(db)
		if err == nil {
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
