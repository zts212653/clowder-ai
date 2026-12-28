package main

import (
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func (u *desktopUpdater) makeProgressHandler(tag string) func(updater.UpdateProgress) {
	var lastEmitted *updater.UpdateProgress
	return func(p updater.UpdateProgress) {
		var (
			emitFull bool
			fullSnap updater.UpdateStatus
			fullCB   func(updater.UpdateStatus)
			emitLite bool
			liteEv   updater.UpdateProgressEvent
			liteCB   func(updater.UpdateProgressEvent)
			newMenu  string
		)
		u.mu.Lock()
		if !u.busy || (u.status.State != updater.UpdateStateDownloading && u.status.State != updater.UpdateStateInstalling) {
			u.mu.Unlock()
			return
		}
		nextState := updater.StateForProgressPhase(p.Phase)
		stateChanged := u.status.State != nextState
		emitFull, emitLite = updater.ShouldEmitProgress(u.status.Progress, lastEmitted, p, stateChanged)
		if !emitFull && !emitLite {
			u.mu.Unlock()
			return
		}
		cp := p
		lastEmitted = &cp
		u.status.State = nextState
		u.status.Progress = &cp
		if stateChanged {
			if nextState == updater.UpdateStateInstalling {
				newMenu = dt("正在安装更新 "+tag+"…", "Installing "+tag+"…")
			} else {
				newMenu = dt("正在下载更新 "+tag+"…", "Downloading "+tag+"…")
			}
		}
		if emitFull {
			fullSnap = u.copyStatusLocked()
			fullCB = u.onStateChange
		} else {
			liteEv = updater.UpdateProgressEvent{Progress: &cp}
			liteCB = u.onProgress
		}
		u.mu.Unlock()
		if newMenu != "" {
			u.setMenuLabel(newMenu, false)
		}
		if emitFull && fullCB != nil {
			fullCB(fullSnap)
		} else if emitLite && liteCB != nil {
			liteCB(liteEv)
		}
	}
}

func formatDesktopUpdateError(phase updater.UpdateProgressPhase, err error) string {
	return updater.FormatUpdateError(phase, err, dt)
}
