package engine

import (
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	defaultModelStallTimeout = 10 * time.Minute
	defaultToolStallTimeout  = 30 * time.Minute
	defaultWakeStallGrace    = 2 * time.Minute
	defaultWakeJumpThreshold = 60 * time.Second
	defaultStallCheckTick    = 15 * time.Second
	stallCancelDrainTimeout  = 5 * time.Second
	maxTurnStallRetries      = 1
)

type turnStallConfig struct {
	modelTimeout  time.Duration
	toolTimeout   time.Duration
	wakeGrace     time.Duration
	wakeJump      time.Duration
	checkInterval time.Duration
	now           func() time.Time
}

func defaultTurnStallConfig() turnStallConfig {
	return turnStallConfig{
		modelTimeout:  defaultModelStallTimeout,
		toolTimeout:   defaultToolStallTimeout,
		wakeGrace:     defaultWakeStallGrace,
		wakeJump:      defaultWakeJumpThreshold,
		checkInterval: defaultStallCheckTick,
	}
}

type turnStallInfo struct {
	toolPending bool
	toolName    string
	afterWake   bool
	silentFor   time.Duration
	threshold   time.Duration
}

type turnStallWatchdog struct {
	cfg            turnStallConfig
	nowFn          func() time.Time
	lastActivityAt time.Time
	lastCheckAt    time.Time
	wakeDeadline   time.Time
}

func newTurnStallWatchdog(cfg turnStallConfig) *turnStallWatchdog {
	nowFn := cfg.now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	return &turnStallWatchdog{cfg: cfg, nowFn: nowFn, lastActivityAt: now, lastCheckAt: now}
}

func (w *turnStallWatchdog) sleepThreshold() time.Duration {
	if w.cfg.wakeGrace <= 0 || w.cfg.wakeJump <= 0 {
		return 0
	}
	return w.cfg.checkInterval + w.cfg.wakeJump
}

func (w *turnStallWatchdog) onEvent(progressed bool) {
	now := w.nowFn()
	if progressed {
		w.lastActivityAt, w.lastCheckAt, w.wakeDeadline = now, now, time.Time{}
		return
	}
	if th := w.sleepThreshold(); th == 0 || (now.Round(0).Sub(w.lastCheckAt.Round(0)) < th && now.Sub(w.lastCheckAt) < th) {
		w.lastCheckAt = now
	}
}

func (st *attemptStreamState) pendingToolWait() (bool, string) {
	var oldestAt time.Time
	var oldestName string
	found := false
	for id, span := range st.toolSpans {
		if span.modelMoved {
			continue
		}
		if !found || span.startedAt.Before(oldestAt) {
			found, oldestAt, oldestName = true, span.startedAt, strings.TrimSpace(st.toolUses[id].name)
		}
	}
	return found, oldestName
}

func (tr *turnRunner) checkStallTick(wd *turnStallWatchdog, st *attemptStreamState, attempt int) *turnStallInfo {
	now := wd.nowFn()
	wallDelta := now.Round(0).Sub(wd.lastCheckAt.Round(0))
	monoDelta := now.Sub(wd.lastCheckAt)
	wd.lastCheckAt = now
	toolPending, toolName := st.pendingToolWait()

	if th := wd.sleepThreshold(); th > 0 && (wallDelta >= th || monoDelta >= th) {
		wd.wakeDeadline, wd.lastActivityAt = now.Add(wd.cfg.wakeGrace), now
		applog.Warn("engine", "turn.wake_detected",
			"topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter,
			"wallDelta", wallDelta.Round(time.Second), "monoDelta", monoDelta.Round(time.Second),
			"grace", wd.cfg.wakeGrace, "toolPending", toolPending)
		return nil
	}

	var stall *turnStallInfo
	if !wd.wakeDeadline.IsZero() {
		if !now.Before(wd.wakeDeadline) {
			stall = &turnStallInfo{toolPending: toolPending, toolName: toolName, afterWake: true, silentFor: now.Sub(wd.lastActivityAt), threshold: wd.cfg.wakeGrace}
		}
	} else {
		limit := wd.cfg.modelTimeout
		if toolPending {
			limit = wd.cfg.toolTimeout
		}
		if limit > 0 {
			if silent := now.Sub(wd.lastActivityAt); silent >= limit {
				stall = &turnStallInfo{toolPending: toolPending, toolName: toolName, silentFor: silent, threshold: limit}
			}
		}
	}
	if stall == nil {
		return nil
	}
	phase := "model"
	if stall.toolPending {
		phase = "tool"
	}
	applog.Warn("engine", "turn.stall",
		"topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter,
		"attempt", attempt, "phase", phase, "tool", stall.toolName,
		"afterWake", stall.afterWake, "silentFor", stall.silentFor.Round(time.Millisecond), "threshold", stall.threshold)
	return stall
}

func (tr *turnRunner) drainStalledEvents(evCh <-chan runtime.Event, st *attemptStreamState) {
	timer := time.NewTimer(stallCancelDrainTimeout)
	defer timer.Stop()
	for {
		select {
		case ev, ok := <-evCh:
			if !ok {
				return
			}
			if ev.Kind == runtime.EventUsage {
				tr.handleUsageEvent(st, ev)
			}
		case <-tr.ctx.Done():
			return
		case <-timer.C:
			return
		}
	}
}

// handleTurnStall handles silent-turn timeouts detected by turnStallWatchdog.
// Model-wait stalls auto-recover once; tool-wait stalls stop immediately to avoid
// re-executing side-effecting tool calls.
func (tr *turnRunner) handleTurnStall(runReqSessID string, stall turnStallInfo) bool {
	reason := formatTurnStallError(stall)
	canResume := tr.newSessID != ""
	if !stall.toolPending && tr.stallRetries < maxTurnStallRetries && (canResume || !tr.hasModelProgress) {
		tr.stallRetries++
		resumeMidTurn := tr.hasModelProgress && canResume
		action := "重试"
		if resumeMidTurn {
			action = "续跑"
		}
		stepInput := fmt.Sprintf("%s，立即自动%s (%d/%d)", reason, action, tr.stallRetries, maxTurnStallRetries)
		applog.Warn("engine", "turn.stall_retry",
			"topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter,
			"attempt", tr.stallRetries, "resumeMid", resumeMidTurn, "afterWake", stall.afterWake, "reason", reason)
		if !tr.recordRecoveryStep(fmt.Sprintf("stall-retry-%d", tr.stallRetries), "静默超时自动续跑", stepInput, reason, 0) {
			return false
		}
		if resumeMidTurn {
			tr.requestedSessID = tr.newSessID
			tr.currentPrompt = fmt.Sprintf("[系统自动恢复] 上一轮因%s被中止，请直接从中断处继续完成剩余工作，不要重复已完成的操作。", reason)
			tr.currentAttachments = nil
			tr.seg.markSegSep()
			return true
		}
		tr.restoreSessionAfterZeroProgress(runReqSessID)
		return true
	}

	summary, hint := "长时间无新事件超时", "发送「继续」即可接着当前进度续跑"
	if stall.toolPending {
		summary, hint = "工具长时间无响应超时", "为避免重复执行带副作用的工具未自动重试，请确认现场后再发「继续」"
	} else if stall.afterWake {
		summary = "系统休眠唤醒后无响应"
	}
	tr.errText, tr.errPhase = reason, "执行超时"
	tr.finalCls = ClassifiedError{Kind: ErrorKindTransient, Summary: summary, Hint: hint}
	return false
}

func formatTurnStallError(stall turnStallInfo) string {
	dur := formatStallDuration(stall.threshold)
	name := strings.TrimSpace(stall.toolName)
	var detail string
	switch {
	case stall.afterWake && stall.toolPending && name != "":
		return fmt.Sprintf("系统休眠唤醒后工具无响应（%s，唤醒 %s 无新事件）", name, dur)
	case stall.afterWake && stall.toolPending:
		return fmt.Sprintf("系统休眠唤醒后工具无响应（唤醒 %s 无新事件）", dur)
	case stall.afterWake:
		return fmt.Sprintf("系统休眠唤醒后模型无响应（唤醒 %s 无新事件）", dur)
	case stall.toolPending && name != "":
		detail = name + "，连续 " + dur + " 无新事件"
		return fmt.Sprintf("工具执行超时（%s）", detail)
	case stall.toolPending:
		return fmt.Sprintf("工具执行超时（连续 %s 无新事件）", dur)
	default:
		return fmt.Sprintf("模型响应超时（连续 %s 无新事件）", dur)
	}
}

func formatStallDuration(d time.Duration) string {
	if d >= time.Minute && d%time.Minute == 0 {
		return fmt.Sprintf("%d 分钟", int(d/time.Minute))
	}
	if d >= time.Second && d%time.Second == 0 {
		return fmt.Sprintf("%d 秒", int(d/time.Second))
	}
	return d.String()
}
