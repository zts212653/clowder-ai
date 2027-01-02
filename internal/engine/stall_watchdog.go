package engine

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	defaultActiveSubtopicCheckInterval = 30 * time.Minute

	defaultModelStallTimeout = 10 * time.Minute
	defaultToolStallTimeout  = 30 * time.Minute
	defaultWakeStallGrace    = 2 * time.Minute
	defaultWakeJumpThreshold = 60 * time.Second
	defaultStallCheckTick    = 15 * time.Second
	stallCancelDrainTimeout  = 5 * time.Second
	maxTurnStallRetries      = 1
)

type turnStallConfig struct {
	activeSubtopicCheckInterval time.Duration

	modelTimeout  time.Duration
	toolTimeout   time.Duration
	wakeGrace     time.Duration
	wakeJump      time.Duration
	checkInterval time.Duration
	now           func() time.Time
}

func defaultTurnStallConfig() turnStallConfig {
	return turnStallConfig{
		activeSubtopicCheckInterval: defaultActiveSubtopicCheckInterval,

		modelTimeout:  defaultModelStallTimeout,
		toolTimeout:   defaultToolStallTimeout,
		wakeGrace:     defaultWakeStallGrace,
		wakeJump:      defaultWakeJumpThreshold,
		checkInterval: defaultStallCheckTick,
	}
}

type turnStallInfo struct {
	toolPending   bool
	toolName      string
	afterWake     bool
	silentFor     time.Duration
	threshold     time.Duration
	underlyingErr string
}

type turnStallWatchdog struct {
	turnStartedAt     time.Time
	nextActiveCheckAt time.Time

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
	return &turnStallWatchdog{cfg: cfg, nowFn: nowFn, lastActivityAt: now, lastCheckAt: now,
		turnStartedAt: now, nextActiveCheckAt: now.Add(cfg.activeSubtopicCheckInterval)}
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

type pendingWaitInfo struct {
	toolPending        bool
	toolName           string
	scheduled          bool
	scheduledRecurring bool
	scheduledDeadline  time.Time
}

func parseScheduledWaitSpec(toolName, rawInput string) (wait time.Duration, recurring bool, ok bool) {
	norm := strings.ToLower(strings.TrimSpace(toolName))
	norm = strings.TrimPrefix(norm, "run ")
	norm = strings.ReplaceAll(norm, "-", "_")
	norm = strings.ReplaceAll(norm, " ", "_")
	if norm != "schedule" {
		return 0, false, false
	}
	var payload struct {
		DurationSeconds float64 `json:"DurationSeconds"`
		CronExpression  string  `json:"CronExpression"`
	}
	if err := json.Unmarshal([]byte(rawInput), &payload); err != nil {
		return 0, false, false
	}
	if payload.DurationSeconds > 0 && !math.IsNaN(payload.DurationSeconds) && !math.IsInf(payload.DurationSeconds, 0) && payload.DurationSeconds <= 365*24*3600 {
		return time.Duration(payload.DurationSeconds * float64(time.Second)), false, true
	}
	if strings.TrimSpace(payload.CronExpression) != "" {
		return 0, true, true
	}
	return 0, false, false
}

func (st *attemptStreamState) pendingToolWait() pendingWaitInfo {
	var oldestAt time.Time
	var oldestName string
	found := false

	var schedFound bool
	var schedRecurring bool
	var schedDeadline time.Time
	var schedName string

	for id, span := range st.toolSpans {
		rec := st.toolUses[id]
		if wait, recurring, ok := parseScheduledWaitSpec(rec.name, rec.input); ok {
			if !schedFound {
				schedFound = true
				schedName = strings.TrimSpace(rec.name)
			}
			if recurring {
				schedRecurring = true
			} else if d := span.startedAt.Add(wait); d.After(schedDeadline) {
				schedDeadline = d
			}
			continue
		}
		if span.modelMoved {
			continue
		}
		if !found || span.startedAt.Before(oldestAt) {
			found, oldestAt, oldestName = true, span.startedAt, strings.TrimSpace(rec.name)
		}
	}
	if schedFound {
		return pendingWaitInfo{
			toolPending:        true,
			toolName:           schedName,
			scheduled:          true,
			scheduledRecurring: schedRecurring,
			scheduledDeadline:  schedDeadline,
		}
	}
	return pendingWaitInfo{toolPending: found, toolName: oldestName}
}

func (tr *turnRunner) checkStallTick(wd *turnStallWatchdog, st *attemptStreamState, attempt int) *turnStallInfo {
	now := wd.nowFn()
	wallDelta := now.Round(0).Sub(wd.lastCheckAt.Round(0))
	monoDelta := now.Sub(wd.lastCheckAt)
	wd.lastCheckAt = now
	wait := st.pendingToolWait()

	if th := wd.sleepThreshold(); th > 0 && (wallDelta >= th || monoDelta >= th) {
		wd.nextActiveCheckAt = now.Add(wd.cfg.activeSubtopicCheckInterval)
		wd.wakeDeadline, wd.lastActivityAt = now.Add(wd.cfg.wakeGrace), now
		applog.Warn("engine", "turn.wake_detected",
			"topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter,
			"wallDelta", wallDelta.Round(time.Second), "monoDelta", monoDelta.Round(time.Second),
			"grace", wd.cfg.wakeGrace, "toolPending", wait.toolPending)
		return nil
	}

	var stall *turnStallInfo
	if !wd.wakeDeadline.IsZero() {
		deadline := wd.wakeDeadline
		if wait.scheduled {
			if wait.scheduledRecurring {
				return nil
			}
			if schedGrace := wait.scheduledDeadline.Add(wd.cfg.wakeGrace); schedGrace.After(deadline) {
				deadline = schedGrace
			}
		}
		if !now.Before(deadline) {
			stall = &turnStallInfo{toolPending: wait.toolPending, toolName: wait.toolName, afterWake: true, silentFor: now.Sub(wd.lastActivityAt), threshold: wd.cfg.wakeGrace}
		}
	} else if wait.scheduled {
		if wait.scheduledRecurring {
			return nil
		}
		grace := wd.cfg.modelTimeout
		if grace <= 0 {
			grace = wd.cfg.toolTimeout
		}
		if grace > 0 {
			deadline := wait.scheduledDeadline.Add(grace)
			if actDeadline := wd.lastActivityAt.Add(grace); actDeadline.After(deadline) {
				deadline = actDeadline
			}
			if !now.Before(deadline) {
				threshold := deadline.Sub(wd.lastActivityAt)
				if threshold < grace {
					threshold = grace
				}
				stall = &turnStallInfo{toolPending: true, toolName: wait.toolName, silentFor: now.Sub(wd.lastActivityAt), threshold: threshold}
			}
		}
	} else {
		limit := wd.cfg.modelTimeout
		if wait.toolPending {
			limit = wd.cfg.toolTimeout
		}
		if silent := now.Sub(wd.lastActivityAt); limit > 0 && silent >= limit {
			stall = &turnStallInfo{toolPending: wait.toolPending, toolName: wait.toolName, silentFor: silent, threshold: limit}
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
			} else if ev.Kind == runtime.EventError && st.stalledErr == "" {
				if msg := strings.TrimSpace(ev.Err); msg != "" && msg != "已取消执行" {
					st.stalledErr = msg
				}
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
	if underlying := strings.TrimSpace(stall.underlyingErr); underlying != "" {
		cls := ClassifyRuntimeError(nil, underlying)
		tr.errText = underlying
		if (!stall.toolPending || cls.Kind == ErrorKindQuotaExhausted) && tr.tryQuotaFailover(cls) {
			return true
		}
		switch cls.Kind {
		case ErrorKindQuotaExhausted, ErrorKindAuth, ErrorKindInvalidModel, ErrorKindPermission:
			tr.errPhase = "执行出错"
			tr.finalCls = cls
			return false
		}
	}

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
		tr.notifyCoordinatorOnStallRetry(reason)
		if resumeMidTurn {
			tr.resumeWith(fmt.Sprintf("[系统自动恢复] 上一轮因%s被中止，请直接从中断处继续完成剩余工作，不要重复已完成的操作。", reason))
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
	switch {
	case stall.afterWake && stall.toolPending && name != "":
		return fmt.Sprintf("系统休眠唤醒后工具无响应（%s，唤醒 %s 无新事件）", name, dur)
	case stall.afterWake && stall.toolPending:
		return fmt.Sprintf("系统休眠唤醒后工具无响应（唤醒 %s 无新事件）", dur)
	case stall.afterWake:
		return fmt.Sprintf("系统休眠唤醒后模型无响应（唤醒 %s 无新事件）", dur)
	case stall.toolPending && name != "":
		return fmt.Sprintf("工具执行超时（%s，连续 %s 无新事件）", name, dur)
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

func (tr *turnRunner) checkActiveSubtopicTick(wd *turnStallWatchdog) {
	tp, now, interval := tr.tp, wd.lastCheckAt, wd.cfg.activeSubtopicCheckInterval
	if interval <= 0 || tr.channel != store.ChannelPublic || tp.ReturnTopicID == "" || tp.ReturnTopicID == tp.ID || now.Before(wd.nextActiveCheckAt) {
		return
	}
	wd.nextActiveCheckAt = now.Add(interval)
	mins := int(now.Sub(wd.turnStartedAt) / time.Minute)
	content := fmt.Sprintf(i18n.Pick(tr.turnLocale,
		"子话题「%s」（%s）由 @%s 连续活跃运行已满 %d 分钟，任务仍在正常执行未被中断。可按需用 peer peek %s 核查进度；若确认偏航或空转，可用 peer send %s --topic %s 实时纠偏，进展健康则无需打扰。",
		"Subtopic \"%s\" (%s) by @%s has been running actively for %d min (uninterrupted). Use peer peek %s to inspect; if drifting or looping, steer via peer send %s --topic %s; otherwise do not disturb."),
		tp.Title, tp.ID, tr.agent.ID, mins, tp.ID, tr.agent.ID, tp.ID)
	tr.notifyCoordinatorDM(content, "turn.active_notify_failed", true)
}

func (tr *turnRunner) notifyCoordinatorOnStallRetry(reason string) {
	content := fmt.Sprintf(i18n.Pick(tr.turnLocale,
		"@%s 因%s已自动续跑一次，任务未中止。请用 peer peek %s 核查，确认死循环后再用 peer send 纠偏。",
		"@%s automatically retried once (%s). Work continues. Check peer peek %s and use peer send only for a confirmed loop."), tr.agent.ID, reason, tr.tp.ID)
	tr.notifyCoordinatorDM(content, "turn.stall_notify_failed", false)
}

func (tr *turnRunner) notifyCoordinatorDM(content, logEvent string, parentOnly bool) {
	e, ctx, tp := tr.e, tr.ctx, tr.tp
	if tr.channel != store.ChannelPublic || ctx.Err() != nil || e.isDraining() || e.isStopping() {
		return
	}
	dst, err := e.store.GetTopic(ctx, firstNonEmpty(tp.ReturnTopicID, tp.ID))
	if !parentOnly && tp.ReturnTopicID != "" && tp.ReturnTopicID != tp.ID && (err != nil || dst.Archived || !dst.EndlessMode) {
		dst, err = e.store.GetTopic(ctx, tp.ID)
	}
	if err != nil || dst.Archived || !dst.EndlessMode {
		return
	}
	qs, qErr := e.store.GetTopicQueueState(ctx, dst.ID)
	if qErr != nil || qs.Paused {
		return
	}
	id, msg := dst.LeadAgentID, store.Message{TopicID: dst.ID, Channel: store.ChannelDM, SenderType: store.SenderSystem, SenderName: i18n.Pick(tr.turnLocale, "系统", "System"), Status: store.StatusComplete}
	if dst.ID != tp.ID {
		id = firstNonEmpty(tp.ReturnAgentID, id)
		msg.PeerTopicID, msg.PeerTopicTitle, msg.PeerDirection = tp.ID, tp.Title, store.PeerDirIn
	}
	if id == "" || (dst.ID == tp.ID && id == tr.agent.ID) {
		return
	}
	if a, err := e.getResolvedAgent(ctx, id); err != nil || !a.IsCallable() || a.QuotaExhausted {
		return
	}
	msg.RecipientAgentID, msg.Content = id, content
	epoch := e.topicStopEpochValue(dst.ID)
	msg, err = e.store.CreateMessage(ctx, msg)
	if err == nil {
		e.broker.Publish(dst.ID, SSEEvent{Type: "message_created", Data: msg})
		if !parentOnly || (!e.isAgentActive(dst.ID, id) && !queueHasTarget(qs.Items, id)) {
			_, err = e.dispatchPeerDMTask(queuedTask{topicID: dst.ID, agentID: id, trigger: msg, replyChannel: store.ChannelDM, requireStopEpoch: true, stopEpoch: epoch}, msg.Content, msg.ID)
		}
	}
	if err != nil {
		applog.Warn("engine", logEvent, "err", err)
	}
}

func queueHasTarget(items []store.QueueEntry, agentID string) bool {
	for _, item := range items {
		if slices.Contains(item.PendingTargets, agentID) {
			return true
		}
	}
	return false
}
