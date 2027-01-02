package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// --- Built-in Side-Effect Action Handlers: Recurring Schedules ---

type scheduleCreatePayload struct {
	Name            string                  `json:"name"`
	CronExpr        string                  `json:"cronExpr"`
	Timezone        string                  `json:"timezone,omitempty"`
	Prompt          string                  `json:"prompt"`
	CheckCmd        string                  `json:"checkCmd,omitempty"`
	CheckTimeoutSec *int                    `json:"checkTimeoutSec,omitempty"`
	AgentIDs        []string                `json:"agentIds,omitempty"`
	ProjectIDs      []string                `json:"projectIds,omitempty"`
	ProjectPaths    []string                `json:"projectPaths,omitempty"`
	TopicMode       store.ScheduleTopicMode `json:"topicMode,omitempty"`
	TopicID         string                  `json:"topicId,omitempty"`
	FreshSession    *bool                   `json:"freshSession,omitempty"`
	Silent          *bool                   `json:"silent,omitempty"`
	Enabled         *bool                   `json:"enabled,omitempty"`
}

type scheduleCreateApprovalHandler struct {
	server *Server
}

func (h *scheduleCreateApprovalHandler) ActionType() string  { return "schedule.create" }
func (h *scheduleCreateApprovalHandler) ActionLabel() string { return "定时任务" }
func (h *scheduleCreateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *scheduleCreateApprovalHandler) Validate(ctx context.Context, topic store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	p, err := normalizeScheduleCreatePayload(topic, raw)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	if p.TopicID, err = h.server.resolveOptionalTopicIDErr(ctx, p.TopicID); err != nil {
		return engine.ApprovalValidation{}, err
	}
	if err := h.server.validateScheduleReuseTopic(ctx, p.TopicMode, p.TopicID); err != nil {
		return engine.ApprovalValidation{}, err
	}
	validatedAgents, err := h.server.validateScheduleAgentIDs(ctx, p.AgentIDs)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	p.AgentIDs = validatedAgents
	boundProjectIDs, err := h.server.resolveRegisteredProjectIDsForPaths(ctx, topic, p.ProjectPaths)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	p.ProjectIDs = boundProjectIDs
	norm, _ := json.Marshal(p)
	topicDesc := describeScheduleCreateTopic(topic, p)
	preview := buildScheduleCreatePreview(p, topicDesc)
	return engine.ApprovalValidation{
		Title:             fmt.Sprintf("新建定时任务「%s」", p.Name),
		Summary:           fmt.Sprintf("周期 %s（%s），%s", p.CronExpr, p.Timezone, topicDesc),
		Preview:           preview,
		NormalizedPayload: norm,
	}, nil
}

func normalizeScheduleCreatePayload(topic store.Topic, raw json.RawMessage) (scheduleCreatePayload, error) {
	var p scheduleCreatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return scheduleCreatePayload{}, fmt.Errorf("定时任务提案参数格式无效: %w", err)
	}
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" {
		return scheduleCreatePayload{}, errors.New("定时任务名称不能为空")
	}
	if err := store.CheckMaxRunes("name", p.Name, store.MaxTitleRunes); err != nil {
		return scheduleCreatePayload{}, err
	}
	p.CronExpr = strings.TrimSpace(p.CronExpr)
	if p.CronExpr == "" {
		return scheduleCreatePayload{}, errors.New("Cron 表达式不能为空")
	}
	tz, _, err := scheduler.ValidateTimezone(p.Timezone)
	if err != nil {
		return scheduleCreatePayload{}, err
	}
	p.Timezone = tz
	if _, err := scheduler.ComputeNextRun(p.CronExpr, p.Timezone, time.Now().UTC()); err != nil {
		return scheduleCreatePayload{}, fmt.Errorf("Cron 表达式无效: %w", err)
	}
	p.Prompt = strings.TrimSpace(p.Prompt)
	if p.Prompt == "" {
		return scheduleCreatePayload{}, errors.New("定时任务执行指令不能为空")
	}
	if err := store.CheckMaxBytes("prompt", p.Prompt, store.MaxSchedulePromptBytes); err != nil {
		return scheduleCreatePayload{}, err
	}
	p.CheckCmd = strings.TrimSpace(p.CheckCmd)
	if err := store.CheckMaxBytes("checkCmd", p.CheckCmd, store.MaxCheckCmdBytes); err != nil {
		return scheduleCreatePayload{}, err
	}
	checkTimeout := scheduler.DefaultCheckTimeoutSec
	if p.CheckTimeoutSec != nil {
		checkTimeout = scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
	}
	p.CheckTimeoutSec = &checkTimeout
	topicMode, err := parseScheduleTopicMode(p.TopicMode)
	if err != nil {
		return scheduleCreatePayload{}, err
	}
	p.TopicMode = topicMode
	p.TopicID = strings.TrimSpace(p.TopicID)
	if p.TopicMode == store.ScheduleTopicReuse && p.TopicID == "" && topic.ID != "" {
		p.TopicID = topic.ID
	}
	if len(p.ProjectPaths) == 0 && len(topic.Projects) > 0 {
		for _, pr := range topic.Projects {
			if strings.TrimSpace(pr.Path) != "" {
				p.ProjectPaths = append(p.ProjectPaths, pr.Path)
			}
		}
	}
	cleanPaths, err := scheduler.ValidateProjectPaths(p.ProjectPaths)
	if err != nil {
		return scheduleCreatePayload{}, err
	}
	p.ProjectPaths = cleanPaths
	enabled := p.Enabled == nil || *p.Enabled
	p.Enabled = &enabled
	fresh := p.FreshSession == nil || *p.FreshSession
	p.FreshSession = &fresh
	silent := p.Silent != nil && *p.Silent
	p.Silent = &silent
	return p, nil
}

func appendScheduleProjectPathsPreview(preview []store.ApprovalPreviewRow, label string, paths []string) []store.ApprovalPreviewRow {
	if len(paths) == 0 {
		return preview
	}
	var chunk []string
	chunkRunes := 0
	flush := func() {
		if len(chunk) == 0 {
			return
		}
		preview = append(preview, store.ApprovalPreviewRow{
			Label: label,
			Value: strings.Join(chunk, "\n"),
			Mono:  true,
		})
		chunk = nil
		chunkRunes = 0
	}
	for _, p := range paths {
		pRunes := len([]rune(p))
		addRunes := pRunes
		if len(chunk) > 0 {
			addRunes++ // newline separator
		}
		if len(chunk) > 0 && chunkRunes+addRunes > store.MaxSummaryRunes {
			flush()
		}
		if len(chunk) == 0 && pRunes > store.MaxSummaryRunes {
			clipped, _ := store.ClipRunes(p, store.MaxSummaryRunes)
			preview = append(preview, store.ApprovalPreviewRow{
				Label: label,
				Value: clipped,
				Mono:  true,
			})
			continue
		}
		chunk = append(chunk, p)
		chunkRunes += addRunes
	}
	flush()
	return preview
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

func describeScheduleCreateTopic(topic store.Topic, p scheduleCreatePayload) string {
	if p.TopicMode != store.ScheduleTopicReuse {
		return "每次触发新建话题"
	}
	if p.TopicID == topic.ID && strings.TrimSpace(topic.Title) != "" {
		return "复用当前话题 · " + topic.Title
	}
	if p.TopicID != "" {
		return "复用话题 · " + p.TopicID
	}
	return "复用固定话题"
}

func buildScheduleCreatePreview(p scheduleCreatePayload, topicDesc string) []store.ApprovalPreviewRow {
	promptClip := p.Prompt
	if len([]rune(promptClip)) > 120 {
		promptClip = string([]rune(promptClip)[:120]) + "…"
	}
	effect := "批准后写入本地调度器并立即启用"
	if p.Enabled != nil && !*p.Enabled {
		effect = "批准后写入本地调度器（默认暂停）"
	}
	preview := []store.ApprovalPreviewRow{
		{Label: "触发周期", Value: fmt.Sprintf("%s (%s)", p.CronExpr, p.Timezone), Mono: true},
		{Label: "承载话题", Value: topicDesc},
	}
	if len(p.ProjectPaths) > 0 {
		preview = appendScheduleProjectPathsPreview(preview, "工作目录", p.ProjectPaths)
	}
	if p.CheckCmd != "" {
		preview = append(preview, store.ApprovalPreviewRow{Label: "前置脚本", Value: p.CheckCmd, Mono: true})
		checkTimeout := scheduler.DefaultCheckTimeoutSec
		if p.CheckTimeoutSec != nil {
			checkTimeout = *p.CheckTimeoutSec
		}
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "脚本门禁",
			Value: fmt.Sprintf("超时 %ds · 退出码 0 唤醒并附输出 / 1 跳过 / 其他报错", checkTimeout),
		})
	}
	if p.Silent != nil && *p.Silent {
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "完工提醒",
			Value: "静默完工（出错或 @你 仍提醒）",
		})
	}
	return append(preview,
		store.ApprovalPreviewRow{Label: "执行指令", Value: promptClip},
		store.ApprovalPreviewRow{Label: "副作用范围", Value: effect},
	)
}

func (h *scheduleCreateApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p scheduleCreatePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", fmt.Errorf("解析提案参数失败: %w", err)
	}
	tz, _, err := scheduler.ValidateTimezone(p.Timezone)
	if err != nil {
		return nil, "", err
	}
	p.Timezone = tz
	topicMode, err := parseScheduleTopicMode(p.TopicMode)
	if err != nil {
		return nil, "", err
	}
	p.TopicMode = topicMode
	p.TopicID = strings.TrimSpace(p.TopicID)
	if err := h.server.validateScheduleReuseTopic(ctx, p.TopicMode, p.TopicID); err != nil {
		return nil, "", err
	}
	if err := h.server.validateBoundProjectsStillExist(ctx, p.ProjectIDs); err != nil {
		return nil, "", err
	}
	cleanPaths, err := scheduler.ValidateProjectPaths(p.ProjectPaths)
	if err != nil {
		return nil, "", err
	}
	p.ProjectPaths = cleanPaths
	enabled := p.Enabled == nil || *p.Enabled
	fresh := p.FreshSession == nil || *p.FreshSession
	silent := p.Silent != nil && *p.Silent
	var nextPtr *time.Time
	next, err := scheduler.ComputeNextRun(p.CronExpr, p.Timezone, time.Now().UTC())
	if err != nil {
		return nil, "", err
	}
	if enabled {
		nextPtr = &next
	}
	checkTimeout := scheduler.DefaultCheckTimeoutSec
	if p.CheckTimeoutSec != nil {
		checkTimeout = scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
	}
	agentIDs, err := h.server.resolveScheduleAgentIDsForExecute(ctx, p.AgentIDs)
	if err != nil {
		return nil, "", err
	}
	created, err := h.server.store.CreateSchedule(ctx, store.Schedule{
		Name:            p.Name,
		CronExpr:        p.CronExpr,
		Timezone:        p.Timezone,
		Prompt:          p.Prompt,
		CheckCmd:        strings.TrimSpace(p.CheckCmd),
		CheckTimeoutSec: checkTimeout,
		AgentIDs:        agentIDs,
		ProjectPaths:    p.ProjectPaths,
		TopicMode:       p.TopicMode,
		TopicID:         p.TopicID,
		FreshSession:    fresh,
		Silent:          silent,
		Enabled:         enabled,
		NextRunAt:       nextPtr,
	})
	if err != nil {
		return nil, "", err
	}
	h.server.publishSchedulesChanged()
	summary := fmt.Sprintf("已创建定时任务「%s」（ID: %s）", created.Name, created.ID)
	if created.NextRunAt != nil {
		summary += fmt.Sprintf("，下次触发：%s", created.NextRunAt.Local().Format("01-02 15:04"))
	}
	return created, summary, nil
}

func (s *Server) resolveRegisteredProjectIDsForPaths(ctx context.Context, topic store.Topic, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return nil, err
	}
	pathToID := make(map[string]string, len(projects)+len(topic.Projects))
	for _, p := range projects {
		if key := procutil.CanonicalPathKey(p.Path); key != "" {
			pathToID[key] = p.ID
		}
	}
	for _, p := range topic.Projects {
		if key := procutil.CanonicalPathKey(p.Path); key != "" {
			if _, exists := pathToID[key]; !exists {
				pathToID[key] = p.ID
			}
		}
	}
	seen := make(map[string]bool)
	var ids []string
	for _, raw := range paths {
		key := procutil.CanonicalPathKey(raw)
		if key == "" {
			continue
		}
		if pid, ok := pathToID[key]; ok && pid != "" && !seen[pid] {
			seen[pid] = true
			ids = append(ids, pid)
		}
	}
	return ids, nil
}

func (s *Server) validateBoundProjectsStillExist(ctx context.Context, projectIDs []string) error {
	if len(projectIDs) == 0 {
		return nil
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return err
	}
	existing := make(map[string]bool, len(projects))
	for _, p := range projects {
		existing[p.ID] = true
	}
	for _, pid := range projectIDs {
		pid = strings.TrimSpace(pid)
		if pid == "" {
			continue
		}
		if !existing[pid] {
			return fmt.Errorf("关联的项目 %q 已删除，无法创建定时任务", pid)
		}
	}
	return nil
}

type scheduleUpdatePayload struct {
	ScheduleID      string                   `json:"scheduleId"`
	Name            *string                  `json:"name,omitempty"`
	CronExpr        *string                  `json:"cronExpr,omitempty"`
	Timezone        *string                  `json:"timezone,omitempty"`
	Prompt          *string                  `json:"prompt,omitempty"`
	CheckCmd        *string                  `json:"checkCmd,omitempty"`
	CheckTimeoutSec *int                     `json:"checkTimeoutSec,omitempty"`
	ProjectPaths    *[]string                `json:"projectPaths,omitempty"`
	Enabled         *bool                    `json:"enabled,omitempty"`
	TopicMode       *store.ScheduleTopicMode `json:"topicMode,omitempty"`
	TopicID         *string                  `json:"topicId,omitempty"`
	FreshSession    *bool                    `json:"freshSession,omitempty"`
	Silent          *bool                    `json:"silent,omitempty"`
}

type scheduleUpdateApprovalHandler struct {
	server *Server
}

func (h *scheduleUpdateApprovalHandler) ActionType() string  { return "schedule.update" }
func (h *scheduleUpdateApprovalHandler) ActionLabel() string { return "定时任务" }
func (h *scheduleUpdateApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *scheduleUpdateApprovalHandler) applyUpdate(ctx context.Context, cur store.Schedule, p *scheduleUpdatePayload) (store.Schedule, error) {
	if p.Name != nil && strings.TrimSpace(*p.Name) != "" {
		cur.Name = strings.TrimSpace(*p.Name)
		if err := store.CheckMaxRunes("name", cur.Name, store.MaxTitleRunes); err != nil {
			return store.Schedule{}, err
		}
	}
	if p.CronExpr != nil && strings.TrimSpace(*p.CronExpr) != "" {
		cur.CronExpr = strings.TrimSpace(*p.CronExpr)
	}
	if p.Enabled != nil {
		cur.Enabled = *p.Enabled
	}
	if p.Timezone != nil {
		tz, _, tzErr := scheduler.ValidateTimezone(*p.Timezone)
		if tzErr != nil {
			return store.Schedule{}, tzErr
		}
		p.Timezone = &tz
		cur.Timezone = tz
	} else if cur.Enabled {
		tz, _, tzErr := scheduler.ValidateTimezone(cur.Timezone)
		if tzErr != nil {
			return store.Schedule{}, tzErr
		}
		cur.Timezone = tz
	}
	if p.Prompt != nil && strings.TrimSpace(*p.Prompt) != "" {
		cur.Prompt = strings.TrimSpace(*p.Prompt)
		if err := store.CheckMaxBytes("prompt", cur.Prompt, store.MaxSchedulePromptBytes); err != nil {
			return store.Schedule{}, err
		}
	}
	if p.CheckCmd != nil {
		cur.CheckCmd = strings.TrimSpace(*p.CheckCmd)
		if err := store.CheckMaxBytes("checkCmd", cur.CheckCmd, store.MaxCheckCmdBytes); err != nil {
			return store.Schedule{}, err
		}
		if cur.CheckCmd == "" {
			cur.LastCheckStatus = ""
			cur.LastCheckSummary = ""
		}
	}
	if p.CheckTimeoutSec != nil {
		normTimeout := scheduler.NormalizeCheckTimeout(*p.CheckTimeoutSec)
		p.CheckTimeoutSec = &normTimeout
		cur.CheckTimeoutSec = normTimeout
	}
	if p.ProjectPaths != nil {
		cleanPaths, pathErr := scheduler.ValidateProjectPaths(*p.ProjectPaths)
		if pathErr != nil {
			return store.Schedule{}, pathErr
		}
		if cleanPaths == nil {
			cleanPaths = []string{}
		}
		p.ProjectPaths = &cleanPaths
		cur.ProjectPaths = cleanPaths
	} else if p.Enabled != nil && *p.Enabled && len(cur.ProjectPaths) > 0 {
		cleanPaths, pathErr := scheduler.ValidateProjectPaths(cur.ProjectPaths)
		if pathErr != nil {
			return store.Schedule{}, pathErr
		}
		cur.ProjectPaths = cleanPaths
	}
	if p.TopicMode != nil {
		nextMode, mErr := parseScheduleTopicMode(*p.TopicMode)
		if mErr != nil {
			return store.Schedule{}, mErr
		}
		p.TopicMode = &nextMode
		cur.TopicMode = nextMode
	}
	if p.TopicID != nil {
		trimmed := strings.TrimSpace(*p.TopicID)
		p.TopicID = &trimmed
		cur.TopicID = trimmed
	}
	if cur.TopicMode == store.ScheduleTopicNew {
		cur.TopicID = ""
		if p.TopicID != nil {
			empty := ""
			p.TopicID = &empty
		}
	}
	if p.TopicID != nil || p.TopicMode != nil || (p.Enabled != nil && *p.Enabled) {
		if err := h.server.validateScheduleReuseTopic(ctx, cur.TopicMode, cur.TopicID); err != nil {
			return store.Schedule{}, err
		}
	}
	if p.FreshSession != nil {
		cur.FreshSession = *p.FreshSession
	}
	if p.Silent != nil {
		cur.Silent = *p.Silent
	}
	if cur.Enabled {
		next, err := scheduler.ComputeNextRun(cur.CronExpr, cur.Timezone, time.Now().UTC())
		if err != nil {
			return store.Schedule{}, fmt.Errorf("Cron 表达式无效: %w", err)
		}
		cur.NextRunAt = &next
	} else {
		if _, err := scheduler.ParseCron(cur.CronExpr); err != nil {
			return store.Schedule{}, fmt.Errorf("Cron 表达式无效: %w", err)
		}
		cur.NextRunAt = nil
	}
	return cur, nil
}

func (h *scheduleUpdateApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p scheduleUpdatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("更新定时任务参数无效: %w", err)
	}
	p.ScheduleID = strings.TrimSpace(p.ScheduleID)
	if p.ScheduleID == "" {
		return engine.ApprovalValidation{}, errors.New("必须提供 scheduleId")
	}
	cur, err := h.server.store.GetSchedule(ctx, p.ScheduleID)
	if err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("未找到定时任务 %q: %w", p.ScheduleID, err)
	}
	if p.TopicID != nil {
		resolved, rErr := h.server.resolveOptionalTopicIDErr(ctx, *p.TopicID)
		if rErr != nil {
			return engine.ApprovalValidation{}, rErr
		}
		p.TopicID = &resolved
	}
	next, err := h.applyUpdate(ctx, cur, &p)
	if err != nil {
		return engine.ApprovalValidation{}, err
	}
	preview := buildScheduleUpdatePreview(ctx, h.server, cur, next)
	norm, _ := json.Marshal(p)
	return engine.ApprovalValidation{
		Title:             fmt.Sprintf("修改定时任务「%s」", cur.Name),
		Summary:           fmt.Sprintf("更新定时任务 %s 的配置参数", cur.ID),
		Preview:           preview,
		NormalizedPayload: norm,
	}, nil
}

func normalizeScheduleTopicTarget(mode store.ScheduleTopicMode, topicID string) (store.ScheduleTopicMode, string) {
	if mode == store.ScheduleTopicNew {
		return store.ScheduleTopicNew, ""
	}
	return store.ScheduleTopicReuse, strings.TrimSpace(topicID)
}

func (s *Server) describeScheduleTopic(ctx context.Context, mode store.ScheduleTopicMode, topicID string) string {
	mode, topicID = normalizeScheduleTopicTarget(mode, topicID)
	if mode == store.ScheduleTopicNew {
		return "每次触发新建话题"
	}
	if topicID == "" {
		return "复用固定话题（首次触发自动新建）"
	}
	if s != nil && s.store != nil {
		if tp, err := s.store.GetTopic(ctx, topicID); err == nil {
			if title := strings.TrimSpace(tp.Title); title != "" {
				return fmt.Sprintf("复用话题 · %s (%s)", title, topicID)
			}
		}
	}
	return fmt.Sprintf("复用话题 · %s", topicID)
}

func describeScheduleFreshSession(fresh bool) string {
	if fresh {
		return "每轮全新会话"
	}
	return "延续会话上下文"
}

func describeScheduleSilent(silent bool) string {
	if silent {
		return "静默完工"
	}
	return "默认提醒"
}

func buildScheduleUpdatePreview(ctx context.Context, s *Server, cur, next store.Schedule) []store.ApprovalPreviewRow {
	preview := []store.ApprovalPreviewRow{
		{Label: "目标任务", Value: fmt.Sprintf("%s (%s)", cur.Name, cur.ID)},
	}
	if next.Name != cur.Name {
		preview = append(preview, store.ApprovalPreviewRow{Label: "名称变更", Value: fmt.Sprintf("%s → %s", cur.Name, next.Name)})
	}
	if next.CronExpr != cur.CronExpr || next.Timezone != cur.Timezone {
		val := fmt.Sprintf("%s → %s (%s)", cur.CronExpr, next.CronExpr, next.Timezone)
		if next.Timezone != cur.Timezone {
			val = fmt.Sprintf("%s (%s) → %s (%s)", cur.CronExpr, cur.Timezone, next.CronExpr, next.Timezone)
		}
		preview = append(preview, store.ApprovalPreviewRow{Label: "周期变更", Value: val, Mono: true})
	}
	if next.Enabled != cur.Enabled {
		if next.Enabled {
			preview = append(preview, store.ApprovalPreviewRow{Label: "启停状态", Value: "暂停 → 启用"})
		} else {
			preview = append(preview, store.ApprovalPreviewRow{Label: "启停状态", Value: "启用 → 暂停"})
		}
	}
	curMode, curTopicID := normalizeScheduleTopicTarget(cur.TopicMode, cur.TopicID)
	nextMode, nextTopicID := normalizeScheduleTopicTarget(next.TopicMode, next.TopicID)
	if curMode != nextMode || curTopicID != nextTopicID {
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "承载话题",
			Value: fmt.Sprintf("%s → %s", s.describeScheduleTopic(ctx, curMode, curTopicID), s.describeScheduleTopic(ctx, nextMode, nextTopicID)),
		})
	}
	if next.FreshSession != cur.FreshSession {
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "会话策略",
			Value: fmt.Sprintf("%s → %s", describeScheduleFreshSession(cur.FreshSession), describeScheduleFreshSession(next.FreshSession)),
		})
	}
	if next.Silent != cur.Silent {
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "完工提醒",
			Value: fmt.Sprintf("%s → %s", describeScheduleSilent(cur.Silent), describeScheduleSilent(next.Silent)),
		})
	}
	if next.Prompt != cur.Prompt {
		old, updated := []rune(cur.Prompt), []rune(next.Prompt)
		i := 0
		for i < min(len(old), len(updated)) && old[i] == updated[i] {
			i++
		}
		a, b := len(old), len(updated)
		for a > i && b > i && old[a-1] == updated[b-1] {
			a--
			b--
		}
		change := "修改"
		if a == i {
			change = "新增"
		} else if b == i {
			change = "删除"
		}
		snippet := func(text []rune) string {
			start, end := max(0, i-16), min(len(text), i+64)
			v := string(text[start:end])
			if start > 0 {
				v = "…" + v
			}
			if end < len(text) {
				v += "…"
			}
			return v
		}
		preview = append(preview, store.ApprovalPreviewRow{Label: "指令" + change, Value: fmt.Sprintf("%q → %q", snippet(old), snippet(updated)), Mono: true})
	}
	if !sameStringSlice(cur.ProjectPaths, next.ProjectPaths) {
		if len(next.ProjectPaths) == 0 {
			preview = append(preview, store.ApprovalPreviewRow{Label: "工作目录", Value: "清空工作目录（恢复默认主目录）"})
		} else {
			preview = appendScheduleProjectPathsPreview(preview, "工作目录", next.ProjectPaths)
		}
	} else if next.CheckCmd != cur.CheckCmd && next.CheckCmd != "" && len(next.ProjectPaths) > 0 {
		preview = appendScheduleProjectPathsPreview(preview, "工作目录", next.ProjectPaths)
	}
	if next.CheckCmd != cur.CheckCmd {
		if next.CheckCmd == "" {
			preview = append(preview, store.ApprovalPreviewRow{Label: "前置脚本", Value: "移除前置条件（恢复直接唤醒）"})
		} else {
			preview = append(preview, store.ApprovalPreviewRow{Label: "前置脚本", Value: next.CheckCmd, Mono: true})
		}
	}
	if next.CheckTimeoutSec != cur.CheckTimeoutSec {
		preview = append(preview, store.ApprovalPreviewRow{
			Label: "脚本超时",
			Value: fmt.Sprintf("%ds → %ds", cur.CheckTimeoutSec, next.CheckTimeoutSec),
		})
	}
	return preview
}

func (h *scheduleUpdateApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p scheduleUpdatePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	cur, err := h.server.store.GetSchedule(ctx, p.ScheduleID)
	if err != nil {
		return nil, "", err
	}
	wasEnabled := cur.Enabled
	next, err := h.applyUpdate(ctx, cur, &p)
	if err != nil {
		return nil, "", err
	}
	updated, err := h.server.store.UpdateSchedule(ctx, next)
	if err != nil {
		return nil, "", err
	}
	if h.server.scheduler != nil && !updated.Enabled && (wasEnabled || (p.Enabled != nil && !*p.Enabled)) {
		h.server.scheduler.CancelRunningCheck(updated.ID, scheduler.CheckCancelDisabled)
	}
	h.server.publishSchedulesChanged()
	return updated, fmt.Sprintf("已更新定时任务「%s」", updated.Name), nil
}

type scheduleDeletePayload struct {
	ScheduleID string `json:"scheduleId"`
}

type scheduleDeleteApprovalHandler struct {
	server *Server
}

func (h *scheduleDeleteApprovalHandler) ActionType() string  { return "schedule.delete" }
func (h *scheduleDeleteApprovalHandler) ActionLabel() string { return "定时任务" }
func (h *scheduleDeleteApprovalHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeOnReject
}

func (h *scheduleDeleteApprovalHandler) Validate(ctx context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	var p scheduleDeletePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("删除定时任务参数无效: %w", err)
	}
	p.ScheduleID = strings.TrimSpace(p.ScheduleID)
	if p.ScheduleID == "" {
		return engine.ApprovalValidation{}, errors.New("必须提供 scheduleId")
	}
	cur, err := h.server.store.GetSchedule(ctx, p.ScheduleID)
	if err != nil {
		return engine.ApprovalValidation{}, fmt.Errorf("未找到定时任务 %q: %w", p.ScheduleID, err)
	}
	norm, _ := json.Marshal(p)
	return engine.ApprovalValidation{
		Title:   fmt.Sprintf("删除定时任务「%s」", cur.Name),
		Summary: fmt.Sprintf("永久移除定时任务（%s · %s）", cur.CronExpr, cur.ID),
		Preview: []store.ApprovalPreviewRow{
			{Label: "目标任务", Value: cur.Name},
			{Label: "原周期", Value: cur.CronExpr, Mono: true},
			{Label: "副作用范围", Value: "批准后立即删除该定时任务，不再自动触发"},
		},
		NormalizedPayload: norm,
	}, nil
}

func (h *scheduleDeleteApprovalHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p scheduleDeletePayload
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	if err := h.server.store.DeleteSchedule(ctx, p.ScheduleID); err != nil {
		return nil, "", err
	}
	if h.server.scheduler != nil {
		h.server.scheduler.CancelRunningCheck(p.ScheduleID, scheduler.CheckCancelDeleted)
	}
	h.server.publishSchedulesChanged()
	return map[string]any{"deleted": true, "scheduleId": p.ScheduleID}, fmt.Sprintf("已删除定时任务 %s", p.ScheduleID), nil
}
