package main

import (
	"fmt"
	"io"
	"os"

	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func isTTYWriter(w io.Writer) bool {
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}

func formatCLIBytes(n int64) string {
	const mb = 1024 * 1024
	const kb = 1024
	switch {
	case n >= mb:
		return fmt.Sprintf("%.1f MB", float64(n)/mb)
	case n >= kb:
		return fmt.Sprintf("%.0f KB", float64(n)/kb)
	default:
		return fmt.Sprintf("%d B", n)
	}
}

func formatCLIProgressLine(p updater.UpdateProgress) string {
	target := "CLI"
	if p.Target == updater.UpdateTargetDesktop {
		target = "桌面端"
	}
	elapsed := p.ElapsedMs / 1000
	switch p.Phase {
	case updater.UpdatePhaseRelease:
		return fmt.Sprintf("[%s] 正在获取发布信息…", target)
	case updater.UpdatePhaseChecksum:
		return fmt.Sprintf("[%s] 正在下载校验文件…", target)
	case updater.UpdatePhaseConnecting:
		if p.Stalled {
			return fmt.Sprintf("[%s] 等待响应中（已 %ds 无数据）…", target, p.IdleMs/1000)
		}
		return fmt.Sprintf("[%s] 正在连接下载服务…", target)
	case updater.UpdatePhaseDownloading:
		var base string
		if p.TotalBytes > 0 {
			pct := int(p.DownloadedBytes * 100 / p.TotalBytes)
			if pct > 100 {
				pct = 100
			}
			base = fmt.Sprintf("[%s] 下载 %d%% (%s / %s)", target, pct, formatCLIBytes(p.DownloadedBytes), formatCLIBytes(p.TotalBytes))
		} else {
			base = fmt.Sprintf("[%s] 已下载 %s", target, formatCLIBytes(p.DownloadedBytes))
		}
		if p.Stalled {
			return fmt.Sprintf("%s · 已 %ds 未收到数据 · 已用 %ds", base, p.IdleMs/1000, elapsed)
		}
		if p.BytesPerSecond > 0 {
			return fmt.Sprintf("%s · %s/s · 已用 %ds", base, formatCLIBytes(p.BytesPerSecond), elapsed)
		}
		return fmt.Sprintf("%s · 已用 %ds", base, elapsed)
	case updater.UpdatePhaseVerifying:
		return fmt.Sprintf("[%s] 正在校验 SHA-256…", target)
	case updater.UpdatePhaseInstalling:
		return fmt.Sprintf("[%s] 正在解压并安装…", target)
	default:
		return fmt.Sprintf("[%s] 正在处理…", target)
	}
}

func newCLIProgressReporter(out io.Writer) (func(updater.UpdateProgress), func()) {
	if out == nil {
		return nil, func() {}
	}
	tty := isTTYWriter(out)
	var (
		lastPhase   updater.UpdateProgressPhase
		lastTarget  updater.UpdateTarget
		lastStalled bool
		inlineOpen  bool
	)
	cb := func(p updater.UpdateProgress) {
		edge := p.Phase != lastPhase || p.Target != lastTarget || p.Stalled != lastStalled
		line := formatCLIProgressLine(p)
		if tty {
			if edge && inlineOpen {
				fmt.Fprint(out, "\n")
				inlineOpen = false
			}
			fmt.Fprintf(out, "\r%-72s", line)
			inlineOpen = true
		} else if edge {
			fmt.Fprintln(out, line)
		}
		lastPhase = p.Phase
		lastTarget = p.Target
		lastStalled = p.Stalled
	}
	finish := func() {
		if tty && inlineOpen {
			fmt.Fprint(out, "\n")
			inlineOpen = false
		}
	}
	return cb, finish
}
