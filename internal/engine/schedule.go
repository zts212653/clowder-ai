package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var schedulePathStat = os.Stat

// ValidateScheduleProjectPaths cleans, expands ~, deduplicates (case-insensitively on Windows),
// and verifies that every non-empty configured project path exists and is a directory.
// UNC, device namespace, and remote file:// paths are rejected before any filesystem stat.
// Empty/whitespace-only entries are ignored; an empty list returns (nil, nil).
func ValidateScheduleProjectPaths(paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(paths))
	seen := make(map[string]struct{}, len(paths))
	for _, raw := range paths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		res, err := procutil.ValidateLocalDir(trimmed, procutil.LocalDirOptions{
			ExpandHome: true,
			Stat:       schedulePathStat,
		})
		if err != nil {
			expanded := procutil.ExpandHomePath(trimmed)
			if expanded == "" {
				expanded = trimmed
			}
			switch {
			case errors.Is(err, procutil.ErrPathUNCOrDevice):
				return nil, fmt.Errorf("不支持 UNC、设备或远端 file:// 工作目录路径：%s", trimmed)
			case errors.Is(err, procutil.ErrPathNotAbs):
				if expanded == "." || trimmed == "." {
					return nil, fmt.Errorf("配置的工作目录无效：%s", trimmed)
				}
				return nil, fmt.Errorf("配置的工作目录必须是绝对路径：%s", trimmed)
			case errors.Is(err, procutil.ErrPathIsRoot):
				return nil, fmt.Errorf("不能将文件系统根目录或盘符根配置为工作目录：%s", expanded)
			case errors.Is(err, procutil.ErrPathNotDir):
				return nil, fmt.Errorf("配置的工作目录不是文件夹：%s", expanded)
			case errors.Is(err, os.ErrNotExist):
				return nil, fmt.Errorf("配置的工作目录不存在：%s", expanded)
			default:
				return nil, fmt.Errorf("无法访问工作目录 %s：%v", expanded, err)
			}
		}
		if _, dup := seen[res.Key]; dup {
			continue
		}
		seen[res.Key] = struct{}{}
		out = append(out, res.Path)
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// ScheduleCheckFailure carries diagnostic details when a schedule's pre-flight
// check script fails so the assigned agent(s) can inspect and repair it directly.
type ScheduleCheckFailure struct {
	ExitCode   int
	TimedOut   bool
	TimeoutSec int
	Summary    string
	Stdout     string
	Stderr     string
	WorkingDir string
}

// TriggerSchedule posts a first-party scheduled trigger message into the bound
// (or newly created) topic and wakes or steers the configured agents.
// If checkOutput is non-empty, {{check_output}} placeholders in sched.Prompt are
// replaced inline; otherwise checkOutput is attached in ScheduleMeta.CheckOutput
// so agents receive it automatically without cluttering the topic bubble.
func (e *Engine) TriggerSchedule(ctx context.Context, sched store.Schedule, manual bool, triggerAt time.Time, checkOutput string) (store.Topic, store.Message, error) {
	prompt := strings.TrimSpace(sched.Prompt)
	if prompt == "" {
		return store.Topic{}, store.Message{}, errors.New("schedule prompt is required")
	}
	trimmedCheckOut := strings.TrimSpace(checkOutput)
	attachedCheckOut := trimmedCheckOut
	if strings.Contains(prompt, "{{check_output}}") {
		prompt = strings.ReplaceAll(prompt, "{{check_output}}", trimmedCheckOut)
		attachedCheckOut = ""
	}
	return e.triggerScheduleInternal(ctx, sched, manual, triggerAt, prompt, attachedCheckOut, false)
}

// TriggerScheduleCheckRepair posts a scheduled diagnostic trigger into the schedule's
// topic and wakes or steers the configured agents to inspect and fix a failing check script.
func (e *Engine) TriggerScheduleCheckRepair(ctx context.Context, sched store.Schedule, manual bool, triggerAt time.Time, failure ScheduleCheckFailure) (store.Topic, store.Message, error) {
	loc := e.resolvedLocale(ctx)
	name := strings.TrimSpace(sched.Name)
	if name == "" {
		name = i18n.Pick(loc, "定时任务", "Scheduled Task")
	}
	prompt := buildScheduleCheckRepairPrompt(loc, sched, name, failure)
	attachedCheckOut := formatScheduleCheckFailureOutput(failure)
	return e.triggerScheduleInternal(ctx, sched, manual, triggerAt, prompt, attachedCheckOut, true)
}

func (e *Engine) triggerScheduleInternal(
	ctx context.Context,
	sched store.Schedule,
	manual bool,
	triggerAt time.Time,
	prompt string,
	attachedCheckOut string,
	isRepair bool,
) (store.Topic, store.Message, error) {
	loc := e.resolvedLocale(ctx)
	name := strings.TrimSpace(sched.Name)
	if name == "" {
		name = i18n.Pick(loc, "定时任务", "Scheduled Task")
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return store.Topic{}, store.Message{}, err
	}

	targetIDs := resolveNamedTargets(sched.AgentIDs, agents)
	// Automatic runs skip members already known to be out of quota (same policy as other auto-routing
	// entry points); a manual "run now" keeps explicit-@ semantics so humans can probe early recovery.
	var quotaNote string
	if !manual {
		healthy, exhausted := splitExhausted(targetIDs, agents)
		if len(exhausted) > 0 && len(healthy) == 0 {
			return store.Topic{}, store.Message{}, errors.New(i18n.Pick(loc,
				"定时任务的目标成员当前额度均已耗尽，本次未唤醒："+strings.Join(exhaustedAgentLabels(exhausted, loc), "；"),
				"all scheduled target members are out of quota; skipped this run: "+strings.Join(exhaustedAgentLabels(exhausted, loc), "; "),
			))
		}
		targetIDs, quotaNote = healthy, quotaSkipWakeNote(exhausted, loc)
	}
	tp, err := e.resolveScheduleTopic(ctx, sched, name, triggerAt, targetIDs)
	if err != nil {
		return store.Topic{}, store.Message{}, err
	}

	if len(targetIDs) == 0 {
		history, _ := e.store.ListRoutingHistory(ctx, tp.ID)
		dec := ResolveExplicitOrFallbackRouting(prompt, tp, agents, history, true)
		targetIDs = dec.TargetAgentIDs
	}
	if len(targetIDs) == 0 {
		return tp, store.Message{}, errors.New("没有可用的执行成员")
	}

	tp = e.prepareScheduleTopicBeforeTrigger(ctx, sched, tp, targetIDs)

	schedMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderSchedule,
		SenderName: name,
		Content:    prompt,
		ScheduleMeta: &store.ScheduleMeta{
			ScheduleID:   sched.ID,
			ScheduleName: name,
			CronExpr:     sched.CronExpr,
			Manual:       manual,
			CheckOutput:  attachedCheckOut,
		},
		Status: store.StatusComplete,
	})
	if err != nil {
		return tp, store.Message{}, err
	}

	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		tp = fresh
	}
	e.publishTopicUpdated(tp)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: schedMsg})

	schedMsg, err = e.deliverScheduleMessage(ctx, tp, schedMsg, name, prompt, attachedCheckOut, targetIDs, agents, manual, isRepair, quotaNote, loc)
	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		tp = fresh
	}
	return tp, schedMsg, err
}

func buildScheduleCheckRepairPrompt(loc i18n.Locale, sched store.Schedule, name string, failure ScheduleCheckFailure) string {
	var b strings.Builder
	if loc == i18n.LocaleEn {
		fmt.Fprintf(&b, "The pre-flight check script for schedule %q (`%s`) failed. The scheduled task itself was not executed; please diagnose and fix the script.\n\n", name, sched.ID)
	} else {
		fmt.Fprintf(&b, "定时任务「%s」（ID: `%s`）的前置条件脚本执行失败，本次未执行原定任务，请排查并修复脚本问题。\n\n", name, sched.ID)
	}

	if failure.TimedOut {
		if failure.TimeoutSec > 0 {
			fmt.Fprintf(&b, "- %s: %d (%s)\n", i18n.Pick(loc, "退出码", "Exit code"), failure.ExitCode, i18n.Pick(loc, fmt.Sprintf("执行超时 %ds", failure.TimeoutSec), fmt.Sprintf("timed out after %ds", failure.TimeoutSec)))
		} else {
			fmt.Fprintf(&b, "- %s: %d (%s)\n", i18n.Pick(loc, "退出码", "Exit code"), failure.ExitCode, i18n.Pick(loc, "执行超时", "timed out"))
		}
	} else {
		fmt.Fprintf(&b, "- %s: %d\n", i18n.Pick(loc, "退出码", "Exit code"), failure.ExitCode)
	}
	if s := strings.TrimSpace(failure.Summary); s != "" {
		fmt.Fprintf(&b, "- %s: %s\n", i18n.Pick(loc, "错误摘要", "Summary"), s)
	}
	if wd := strings.TrimSpace(failure.WorkingDir); wd != "" {
		fmt.Fprintf(&b, "- %s: `%s`\n", i18n.Pick(loc, "工作目录", "Working dir"), wd)
	}
	if cmd := strings.TrimSpace(sched.CheckCmd); cmd != "" {
		fence := "```"
		if strings.Contains(cmd, "```") {
			fence = "````"
		}
		fmt.Fprintf(&b, "\n%s:\n%s\n%s\n%s\n", i18n.Pick(loc, "当前前置脚本", "Pre-flight check script"), fence, cmd, fence)
	}
	if loc == i18n.LocaleEn {
		fmt.Fprintf(&b, "\nPlease handle as follows:\n1. If the check runs a local script file, inspect and fix it directly, then verify with `clowder schedule test %s`.\n2. If the schedule's inline check command or timeout needs updating, submit a proposal via `clowder schedule propose --update %s --check \"...\"`.\n3. Only notify the human (`clowder ping`) if human action is genuinely required (e.g., expired credentials, missing permissions, or pausing the schedule).", sched.ID, sched.ID)
	} else {
		fmt.Fprintf(&b, "\n处理要求：\n1. 若调用了本地脚本文件，请直接排查修复，并用 `clowder schedule test %s` 验证通过；\n2. 若需修改定时任务配置中的内联脚本或超时时间，请用 `clowder schedule propose --update %s --check \"...\"` 提交更新；\n3. 仅当属于需要人类介入的外部原因（如登录过期、缺权限或需确认暂停任务）时，再向人类说明或 `clowder ping`。", sched.ID, sched.ID)
	}
	return b.String()
}

func formatScheduleCheckFailureOutput(failure ScheduleCheckFailure) string {
	stderr := strings.TrimSpace(failure.Stderr)
	stdout := strings.TrimSpace(failure.Stdout)
	switch {
	case stderr != "" && stdout != "":
		return "[stderr]\n" + stderr + "\n\n[stdout]\n" + stdout
	case stderr != "":
		return stderr
	default:
		return stdout
	}
}

func (e *Engine) resolveScheduleTopic(
	ctx context.Context,
	sched store.Schedule,
	name string,
	triggerAt time.Time,
	targetIDs []string,
) (store.Topic, error) {
	validPaths, err := ValidateScheduleProjectPaths(sched.ProjectPaths)
	if err != nil {
		return store.Topic{}, err
	}

	if sched.TopicMode == store.ScheduleTopicReuse && strings.TrimSpace(sched.TopicID) != "" {
		topicID := strings.TrimSpace(sched.TopicID)
		existing, gErr := e.store.GetTopic(ctx, topicID)
		if gErr == nil {
			if existing.Archived {
				return store.Topic{}, fmt.Errorf("复用话题 %q 已归档，请先恢复或重新选择复用话题", topicID)
			}
			tp := existing
			if tp.ScheduleID == "" {
				tp.ScheduleID = sched.ID
				if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
					tp = updated
					e.publishTopicUpdated(tp)
				}
			}
			return tp, nil
		}
		if errors.Is(gErr, store.ErrNotFound) {
			return store.Topic{}, fmt.Errorf("复用话题 %q 不存在或已被删除，请重新选择复用话题或清空后自动创建", topicID)
		}
		return store.Topic{}, gErr
	}

	var projectIDs []string
	for _, p := range validPaths {
		proj, pErr := e.store.EnsureProject(ctx, "", p)
		if pErr != nil {
			return store.Topic{}, fmt.Errorf("绑定工作目录失败 %s：%w", p, pErr)
		}
		projectIDs = append(projectIDs, proj.ID)
	}

	title := name
	if sched.TopicMode == store.ScheduleTopicNew {
		title = fmt.Sprintf("%s · %s", name, triggerAt.Local().Format("01-02"))
	}
	return e.store.CreateTopic(ctx, store.Topic{
		Title:             title,
		TitleSource:       store.TitleSourceManual,
		ScheduleID:        sched.ID,
		Status:            store.TopicIdle,
		PreferredAgentIDs: targetIDs,
	}, projectIDs)
}

func (e *Engine) prepareScheduleTopicBeforeTrigger(ctx context.Context, sched store.Schedule, tp store.Topic, targetIDs []string) store.Topic {
	if len(e.ActiveAgents(tp.ID)) != 0 {
		return tp
	}
	// Reset CLI session bindings when reusing a fixed topic with freshSession enabled
	// so each scheduled cycle starts with a clean CLI context window.
	if sched.TopicMode == store.ScheduleTopicReuse && sched.FreshSession {
		for _, aid := range targetIDs {
			_ = e.store.ClearAgentSession(ctx, tp.ID, aid)
		}
	}
	return tp
}

func (e *Engine) deliverScheduleMessage(
	ctx context.Context,
	tp store.Topic,
	schedMsg store.Message,
	name, prompt, attachedCheckOut string,
	targetIDs []string,
	agents []store.Agent,
	manual bool,
	isRepair bool,
	quotaNote string,
	loc i18n.Locale,
) (store.Message, error) {
	agentNames := make(map[string]string, len(agents))
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	schedPrefix := i18n.Pick(loc, "定时任务", "Scheduled Task")
	steerPayload := fmt.Sprintf("[%s · %s]\n%s", schedPrefix, name, prompt)
	if attachedCheckOut != "" {
		steerPayload += fmt.Sprintf("\n\n[%s]\n%s", i18n.Pick(loc, "前置检查输出", "Pre-check Output"), attachedCheckOut)
	}
	var steeredIDs, queuedIDs []string
	for _, id := range targetIDs {
		if e.isAgentActive(tp.ID, id) {
			if ok, _ := e.trySteerPublicActive(tp.ID, id, steerPayload, schedMsg.ID, true); ok {
				steeredIDs = append(steeredIDs, id)
				continue
			}
		}
		queuedIDs = append(queuedIDs, id)
	}

	routingMode := ModeIdeate
	if len(targetIDs) == 1 {
		routingMode = ModeExecute
	}
	names := make([]string, 0, len(targetIDs))
	for _, id := range targetIDs {
		if n, ok := agentNames[id]; ok && n != "" {
			names = append(names, n)
		} else {
			names = append(names, id)
		}
	}
	var routingNote string
	switch {
	case isRepair && len(steeredIDs) > 0 && len(queuedIDs) == 0:
		routingNote = fmt.Sprintf("前置脚本异常，已实时注入给 %s 排查修复", strings.Join(names, "、"))
	case isRepair && manual:
		routingNote = fmt.Sprintf("手动触发：前置脚本异常，已唤醒 %s 排查修复", strings.Join(names, "、"))
	case isRepair:
		routingNote = fmt.Sprintf("前置脚本异常，已唤醒 %s 排查修复", strings.Join(names, "、"))
	case len(steeredIDs) > 0 && len(queuedIDs) == 0:
		routingNote = fmt.Sprintf("定时实时注入给 %s", strings.Join(names, "、"))
	case manual:
		routingNote = fmt.Sprintf("手动触发 %s", strings.Join(names, "、"))
	default:
		routingNote = fmt.Sprintf("定时唤醒 %s", strings.Join(names, "、"))
	}
	routingNote = joinNotes(routingNote, quotaNote)
	schedMsg.RoutingNote = routingNote
	_ = e.store.UpdateMessage(context.Background(), schedMsg)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: schedMsg})

	if len(queuedIDs) == 0 {
		return schedMsg, nil
	}
	return schedMsg, e.dispatchScheduleQueuedTargets(ctx, tp.ID, schedMsg, name, prompt, routingMode, routingNote, queuedIDs)
}

func (e *Engine) dispatchScheduleQueuedTargets(
	ctx context.Context,
	topicID string,
	schedMsg store.Message,
	name, prompt string,
	routingMode RoutingMode,
	routingNote string,
	queuedIDs []string,
) error {
	var idleIDs, busyIDs []string
	paused, qErr := e.store.IsTopicQueuePaused(ctx, topicID)
	if qErr != nil {
		return fmt.Errorf("read topic queue state: %w", qErr)
	}
	for _, id := range queuedIDs {
		if paused || e.isAgentActive(topicID, id) {
			busyIDs = append(busyIDs, id)
		} else {
			idleIDs = append(idleIDs, id)
		}
	}
	// Persist busy targets first; a partial failure returns the raw error without
	// retrying the whole batch, so delivery order and already-received work stay intact.
	var enqErr error
	if len(busyIDs) > 0 {
		if _, err := e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         topicID,
			SourceType:      store.QueueSourceSchedule,
			SourceMessageID: schedMsg.ID,
			SenderName:      "定时任务 · " + name,
			Content:         fmt.Sprintf("[%s] %s", name, prompt),
			PendingTargets:  busyIDs,
			Mode:            string(routingMode),
			RoutingNote:     routingNote,
			Priority:        0,
		}); err != nil {
			enqErr = fmt.Errorf("enqueue scheduled targets: %w", err)
		}
	}
	if len(idleIDs) > 0 {
		if err := e.dispatchTargets(topicID, idleIDs, routingMode, schedMsg, false, "", routingNote, 0, ""); err != nil && enqErr == nil {
			enqErr = err
		}
	}
	return enqErr
}

// ScheduleFailureStage categorizes where a scheduled run failed before or during trigger.
type ScheduleFailureStage string

const (
	ScheduleFailureStageCheck ScheduleFailureStage = "check"
	ScheduleFailureStageDir   ScheduleFailureStage = "dir"
	ScheduleFailureStageRun   ScheduleFailureStage = "run"
)

const maxScheduleFailureDetailRunes = 600

// NotifyScheduleFailure posts a visible system error notice into a bound reuse topic
// and transitions an idle topic to TopicError (surfacing in Inbox) without clobbering
// active work or pending needs_reply attention. Archived or missing topics are skipped.
func (e *Engine) NotifyScheduleFailure(
	ctx context.Context,
	topicID string,
	sched store.Schedule,
	stage ScheduleFailureStage,
	summary string,
	detail string,
) (store.Message, bool) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return store.Message{}, false
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived {
		return store.Message{}, false
	}

	loc := e.resolvedLocale(ctx)
	name := strings.TrimSpace(sched.Name)
	if name == "" {
		name = i18n.Pick(loc, "定时任务", "Scheduled Task")
	}
	summary = strings.TrimSpace(summary)
	if summary == "" {
		summary = i18n.Pick(loc, "执行失败", "Execution failed")
	}

	stageHeadline := scheduleFailureHeadline(loc, name, stage)
	var b strings.Builder
	b.WriteString("**")
	b.WriteString(stageHeadline)
	b.WriteString("**\n\n")
	b.WriteString(summary)

	trimmedDetail := strings.TrimSpace(detail)
	if trimmedDetail != "" && trimmedDetail != summary {
		clipped := clipRunesWithEllipsis(trimmedDetail, maxScheduleFailureDetailRunes)
		fence := "```"
		if strings.Contains(clipped, "```") {
			fence = "````"
		}
		b.WriteString("\n\n")
		b.WriteString(fence)
		b.WriteString("text\n")
		b.WriteString(clipped)
		b.WriteString("\n")
		b.WriteString(fence)
	}
	b.WriteString("\n\n")
	b.WriteString(i18n.Pick(
		loc,
		"本次未唤醒成员；相同错误不再重复提醒，请前往「定时任务」排查或暂停。",
		"No members were woken. Identical errors will not repeat; inspect or pause this schedule in Schedules.",
	))

	senderName := i18n.Pick(loc, "定时任务 · ", "Schedule · ") + name
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderSystem,
		SenderName: senderName,
		Content:    b.String(),
		ErrorText:  summary,
		Status:     store.StatusError,
	})
	if err != nil {
		return store.Message{}, false
	}
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: msg})

	if len(e.ActiveAgents(tp.ID)) == 0 && (tp.Status == store.TopicIdle || tp.Status == store.TopicError) {
		note := formatScheduleFailureTopicNote(loc, name, summary)
		if updated, uErr := e.store.UpdateTopicStatus(ctx, tp.ID, store.TopicError, note, ""); uErr == nil {
			e.publishTopicUpdated(updated)
			return msg, true
		}
	}
	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		e.publishTopicUpdated(fresh)
	}
	return msg, true
}

// ClearScheduleFailureStatus resets a bound topic from TopicError back to TopicIdle
// when the same schedule recovers, leaving unrelated errors untouched.
func (e *Engine) ClearScheduleFailureStatus(ctx context.Context, topicID string, sched store.Schedule) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil || tp.Archived || tp.Status != store.TopicError || len(e.ActiveAgents(tp.ID)) > 0 {
		return
	}
	name := strings.TrimSpace(sched.Name)
	if !isScheduleFailureTopicNote(tp.StatusNote, name) {
		return
	}
	if updated, uErr := e.store.UpdateTopicStatus(ctx, tp.ID, store.TopicIdle, "", ""); uErr == nil {
		e.publishTopicUpdated(updated)
	}
}

func scheduleFailureHeadline(loc i18n.Locale, name string, stage ScheduleFailureStage) string {
	switch stage {
	case ScheduleFailureStageCheck:
		return i18n.Pick(
			loc,
			fmt.Sprintf("定时任务「%s」前置条件脚本执行失败", name),
			fmt.Sprintf("Schedule %q pre-flight check failed", name),
		)
	case ScheduleFailureStageDir:
		return i18n.Pick(
			loc,
			fmt.Sprintf("定时任务「%s」工作目录校验失败", name),
			fmt.Sprintf("Schedule %q working directory invalid", name),
		)
	default:
		return i18n.Pick(
			loc,
			fmt.Sprintf("定时任务「%s」触发失败", name),
			fmt.Sprintf("Schedule %q failed to trigger", name),
		)
	}
}

func formatScheduleFailureTopicNote(loc i18n.Locale, name, summary string) string {
	prefix := i18n.Pick(
		loc,
		fmt.Sprintf("定时任务「%s」异常：", name),
		fmt.Sprintf("Schedule %q error: ", name),
	)
	return clipRunesWithEllipsis(prefix+summary, 180)
}

func isScheduleFailureTopicNote(note, schedName string) bool {
	note = strings.TrimSpace(note)
	if note == "" {
		return false
	}
	if schedName == "" {
		return strings.HasPrefix(note, "定时任务「") || strings.HasPrefix(note, "Schedule \"")
	}
	return strings.HasPrefix(note, fmt.Sprintf("定时任务「%s」异常：", schedName)) ||
		strings.HasPrefix(note, fmt.Sprintf("Schedule %q error: ", schedName))
}

func clipRunesWithEllipsis(text string, maxRunes int) string {
	runes := []rune(text)
	if len(runes) <= maxRunes {
		return text
	}
	return string(runes[:maxRunes]) + "…"
}
