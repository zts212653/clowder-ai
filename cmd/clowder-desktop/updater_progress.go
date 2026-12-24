package main

import (
	"errors"
	"fmt"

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
	switch {
	case errors.Is(err, updater.ErrDownloadStalled):
		return dt(
			"下载中断：超过 60 秒未收到新数据，可点击重试",
			"Download stalled: no new data received for over 60 seconds. Click retry to try again.",
		)
	case errors.Is(err, updater.ErrDownloadTimeout):
		if phase == updater.UpdatePhaseChecksum {
			return dt(
				"下载校验文件超时（超过 30 秒），请检查网络后重试",
				"Checksum download timed out after 30 seconds. Check your network and retry.",
			)
		}
		return dt(
			"下载超时：已超过 15 分钟总时长上限，请检查网络后重试",
			"Download timed out after 15 minutes. Check your network and retry.",
		)
	}
	stageZH, stageEN := "更新", "Update"
	switch phase {
	case updater.UpdatePhaseRelease:
		stageZH, stageEN = "获取发布信息", "Fetching release info"
	case updater.UpdatePhaseChecksum:
		stageZH, stageEN = "下载校验文件", "Downloading checksum"
	case updater.UpdatePhaseConnecting, updater.UpdatePhaseDownloading:
		stageZH, stageEN = "下载安装包", "Downloading package"
	case updater.UpdatePhaseVerifying:
		stageZH, stageEN = "校验安装包", "Verifying package"
	case updater.UpdatePhaseInstalling:
		stageZH, stageEN = "安装更新", "Installing update"
	}
	return dt(
		fmt.Sprintf("%s失败：%v", stageZH, err),
		fmt.Sprintf("%s failed: %v", stageEN, err),
	)
}
