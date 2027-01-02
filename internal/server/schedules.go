package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type scheduleInput struct {
	ClearError      *bool                    `json:"clearError"`
	Name            *string                  `json:"name"`
	CronExpr        *string                  `json:"cronExpr"`
	Timezone        *string                  `json:"timezone"`
	Prompt          *string                  `json:"prompt"`
	CheckCmd        *string                  `json:"checkCmd"`
	CheckTimeoutSec *int                     `json:"checkTimeoutSec"`
	AgentIDs        *[]string                `json:"agentIds"`
	ProjectPaths    *[]string                `json:"projectPaths"`
	TopicMode       *store.ScheduleTopicMode `json:"topicMode"`
	TopicID         *string                  `json:"topicId"`
	FreshSession    *bool                    `json:"freshSession"`
	Silent          *bool                    `json:"silent"`
	Enabled         *bool                    `json:"enabled"`
}

func (s *Server) publishSchedulesChanged() {
	if s.engine == nil {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "schedules_changed",
		Data: map[string]any{"updatedAt": time.Now().UTC().Format(time.RFC3339Nano)},
	})
}

func (s *Server) validateRemoteScheduleInput(ctx context.Context, in scheduleInput, existingCheckCmd string) error {
	if !relay.IsRestrictedRemoteTunnel(ctx) {
		return nil
	}
	if in.CheckCmd != nil && strings.TrimSpace(*in.CheckCmd) != strings.TrimSpace(existingCheckCmd) {
		return errRemoteScheduleCheckCmdForbidden
	}
	if in.ProjectPaths != nil && len(*in.ProjectPaths) > 0 {
		projects, err := s.store.ListProjects(ctx)
		if err != nil {
			return err
		}
		for _, raw := range *in.ProjectPaths {
			p := strings.TrimSpace(raw)
			if p == "" {
				continue
			}
			matched := false
			for _, known := range projects {
				if procutil.SamePath(known.Path, p) {
					matched = true
					break
				}
			}
			if !matched {
				return errRemoteProjectPathForbidden
			}
		}
	}
	return nil
}

var errRemoteScheduleCheckCmdForbidden = errors.New("远程连接仅支持查看既有条件脚本，新建或修改条件脚本请在电脑端操作")

func (s *Server) handleListSchedules(w http.ResponseWriter, r *http.Request) {
	list, err := s.store.ListSchedules(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	paseo, _ := scheduler.ScanPaseoSchedules(r.Context(), s.store, "")
	if paseo == nil {
		paseo = []scheduler.PaseoSchedulePreview{}
	}
	clipSchedulesForRead(list)
	writeJSON(w, http.StatusOK, map[string]any{
		"schedules":      list,
		"paseoAvailable": paseo,
	})
}

type scheduleValidationError struct {
	msg string
}

func (e scheduleValidationError) Error() string { return e.msg }

func parseScheduleTopicMode(raw store.ScheduleTopicMode) (store.ScheduleTopicMode, error) {
	switch store.ScheduleTopicMode(strings.ToLower(strings.TrimSpace(string(raw)))) {
	case "", store.ScheduleTopicReuse:
		return store.ScheduleTopicReuse, nil
	case store.ScheduleTopicNew:
		return store.ScheduleTopicNew, nil
	default:
		return "", fmt.Errorf("无效的话题模式 %q（仅支持 reuse 或 new）", string(raw))
	}
}

func (s *Server) validateScheduleReuseTopic(ctx context.Context, mode store.ScheduleTopicMode, topicID string) error {
	if mode != store.ScheduleTopicReuse {
		return nil
	}
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return nil
	}
	tp, err := s.store.GetTopic(ctx, topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return scheduleValidationError{
				msg: fmt.Sprintf("复用话题 %q 不存在，请重新选择话题或留空以自动创建", topicID),
			}
		}
		return err
	}
	if tp.Archived {
		return scheduleValidationError{
			msg: fmt.Sprintf("复用话题 %q 已归档，请先恢复或选择其他话题", topicID),
		}
	}
	return nil
}

func normalizeScheduleAgentIDs(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		aid := strings.TrimSpace(item)
		if aid == "" || seen[aid] {
			continue
		}
		seen[aid] = true
		out = append(out, aid)
	}
	return out
}

func (s *Server) validateScheduleAgentIDs(ctx context.Context, raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	cleaned := normalizeScheduleAgentIDs(raw)
	if len(cleaned) == 0 {
		return nil, scheduleValidationError{msg: "指定的执行成员 ID 不能为空"}
	}
	agents, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	known := make(map[string]bool, len(agents))
	for _, ag := range agents {
		known[ag.ID] = true
	}
	var missing []string
	for _, aid := range cleaned {
		if !known[aid] {
			missing = append(missing, aid)
		}
	}
	if len(missing) > 0 {
		return nil, scheduleValidationError{
			msg: fmt.Sprintf("指定的执行成员不存在: %s", strings.Join(missing, ", ")),
		}
	}
	return cleaned, nil
}

func (s *Server) resolveScheduleAgentIDsForExecute(ctx context.Context, raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	cleaned := normalizeScheduleAgentIDs(raw)
	if len(cleaned) == 0 {
		return nil, errors.New("定时任务指定的目标成员无效，无法创建定时任务")
	}
	agents, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	known := make(map[string]bool, len(agents))
	for _, ag := range agents {
		known[ag.ID] = true
	}
	filtered := make([]string, 0, len(cleaned))
	for _, aid := range cleaned {
		if known[aid] {
			filtered = append(filtered, aid)
		}
	}
	if len(filtered) == 0 {
		return nil, errors.New("定时任务指定的目标成员均已不存在，无法创建定时任务")
	}
	return filtered, nil
}

func writeScheduleValidationErr(w http.ResponseWriter, err error) {
	var vErr scheduleValidationError
	if errors.As(err, &vErr) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeErr(w, http.StatusInternalServerError, err)
}

func (s *Server) handleCreateSchedule(w http.ResponseWriter, r *http.Request) {
	var in scheduleInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.validateRemoteScheduleInput(r.Context(), in, ""); err != nil {
		if errors.Is(err, errRemoteScheduleCheckCmdForbidden) || errors.Is(err, errRemoteProjectPathForbidden) {
			writePermissionDenied(w, err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	name := ""
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	if name == "" {
		writeErr(w, http.StatusBadRequest, errors.New("任务名称不能为空"))
		return
	}
	if err := store.CheckMaxRunes("name", name, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	cronExpr := ""
	if in.CronExpr != nil {
		cronExpr = strings.TrimSpace(*in.CronExpr)
	}
	tzRaw := ""
	if in.Timezone != nil {
		tzRaw = *in.Timezone
	}
	tz, _, err := scheduler.ValidateTimezone(tzRaw)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	prompt := ""
	if in.Prompt != nil {
		prompt = strings.TrimSpace(*in.Prompt)
	}
	if prompt == "" {
		writeErr(w, http.StatusBadRequest, errors.New("执行指令不能为空"))
		return
	}
	if err := store.CheckMaxBytes("prompt", prompt, store.MaxSchedulePromptBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	freshSession := true
	if in.FreshSession != nil {
		freshSession = *in.FreshSession
	}
	silent := false
	if in.Silent != nil {
		silent = *in.Silent
	}
	topicMode := store.ScheduleTopicReuse
	if in.TopicMode != nil {
		parsedMode, mErr := parseScheduleTopicMode(*in.TopicMode)
		if mErr != nil {
			writeErr(w, http.StatusBadRequest, mErr)
			return
		}
		topicMode = parsedMode
	}
	topicID := ""
	if in.TopicID != nil {
		var ok bool
		topicID, ok = s.resolveOptionalTopicID(r.Context(), w, *in.TopicID)
		if !ok {
			return
		}
	}
	if topicMode == store.ScheduleTopicNew {
		topicID = ""
	}
	if err := s.validateScheduleReuseTopic(r.Context(), topicMode, topicID); err != nil {
		writeScheduleValidationErr(w, err)
		return
	}
	var agentIDs, projectPaths []string
	if in.AgentIDs != nil {
		validated, err := s.validateScheduleAgentIDs(r.Context(), *in.AgentIDs)
		if err != nil {
			writeScheduleValidationErr(w, err)
			return
		}
		agentIDs = validated
	}
	if in.ProjectPaths != nil {
		cleaned, err := scheduler.ValidateProjectPaths(*in.ProjectPaths)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		projectPaths = cleaned
	}

	var nextPtr *time.Time
	next, err := scheduler.ComputeNextRun(cronExpr, tz, time.Now().UTC())
	if err != nil {
		writeErr(w, http.StatusBadRequest, formatScheduleCronErr(err))
		return
	}
	if enabled {
		nextPtr = &next
	}

	checkCmd := ""
	if in.CheckCmd != nil {
		checkCmd = strings.TrimSpace(*in.CheckCmd)
	}
	if err := store.CheckMaxBytes("checkCmd", checkCmd, store.MaxCheckCmdBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	checkTimeoutSec := scheduler.DefaultCheckTimeoutSec
	if in.CheckTimeoutSec != nil {
		checkTimeoutSec = scheduler.NormalizeCheckTimeout(*in.CheckTimeoutSec)
	}

	created, err := s.store.CreateSchedule(r.Context(), store.Schedule{
		Name:            name,
		CronExpr:        cronExpr,
		Timezone:        tz,
		Prompt:          prompt,
		CheckCmd:        checkCmd,
		CheckTimeoutSec: checkTimeoutSec,
		AgentIDs:        agentIDs,
		ProjectPaths:    projectPaths,
		TopicMode:       topicMode,
		TopicID:         topicID,
		FreshSession:    freshSession,
		Silent:          silent,
		Enabled:         enabled,
		NextRunAt:       nextPtr,
	})
	if err != nil {
		writeStoreErr(w, err)
		return
	}
	s.publishSchedulesChanged()
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateSchedule(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	cur, err := s.store.GetSchedule(r.Context(), id)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "定时任务不存在")
		return
	}

	wasEnabled := cur.Enabled
	var in scheduleInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if in.ClearError != nil && *in.ClearError {
		if cur.LastStatus != "running" && (cur.LastStatus == "error" || cur.LastCheckStatus == scheduler.CheckStatusError) {
			updated, err := s.store.ClearScheduleError(r.Context(), id)
			if err != nil {
				writeStoreErr(w, err)
				return
			}
			if updated.LastStatus != "running" {
				s.clearScheduleFailure(r.Context(), cur)
				s.publishSchedulesChanged()
			}
			cur = updated
		}
		writeJSON(w, http.StatusOK, cur)
		return
	}
	if err := s.validateRemoteScheduleInput(r.Context(), in, cur.CheckCmd); err != nil {
		if errors.Is(err, errRemoteScheduleCheckCmdForbidden) || errors.Is(err, errRemoteProjectPathForbidden) {
			writePermissionDenied(w, err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	recomputeNext, err := applySchedulePatch(&cur, in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if cur.TopicID != "" {
		resolved, ok := s.resolveOptionalTopicID(r.Context(), w, cur.TopicID)
		if !ok {
			return
		}
		cur.TopicID = resolved
	}
	if in.AgentIDs != nil {
		validated, err := s.validateScheduleAgentIDs(r.Context(), *in.AgentIDs)
		if err != nil {
			writeScheduleValidationErr(w, err)
			return
		}
		cur.AgentIDs = validated
	}
	if in.TopicID != nil || in.TopicMode != nil || (in.Enabled != nil && *in.Enabled) {
		if err := s.validateScheduleReuseTopic(r.Context(), cur.TopicMode, cur.TopicID); err != nil {
			writeScheduleValidationErr(w, err)
			return
		}
	}
	if in.ProjectPaths == nil && in.Enabled != nil && *in.Enabled && len(cur.ProjectPaths) > 0 {
		cleaned, err := scheduler.ValidateProjectPaths(cur.ProjectPaths)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		cur.ProjectPaths = cleaned
	}
	if err := recomputeScheduleNextRun(&cur, recomputeNext); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	updated, err := s.store.UpdateSchedule(r.Context(), cur)
	if err != nil {
		writeStoreErr(w, err)
		return
	}
	if s.scheduler != nil && !updated.Enabled && (wasEnabled || (in.Enabled != nil && !*in.Enabled)) {
		s.scheduler.CancelRunningCheck(updated.ID, scheduler.CheckCancelDisabled)
	}
	s.publishSchedulesChanged()
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) clearScheduleFailure(ctx context.Context, sched store.Schedule) {
	if s.engine != nil && sched.TopicMode == store.ScheduleTopicReuse {
		topicID := sched.TopicID
		if topicID == "" {
			topicID = sched.LastTopicID
		}
		s.engine.ClearScheduleFailureStatus(ctx, topicID, sched)
	}
}

func applySchedulePatch(cur *store.Schedule, in scheduleInput) (bool, error) {
	recomputeNext := false
	if in.Name != nil {
		cur.Name = strings.TrimSpace(*in.Name)
		if cur.Name == "" {
			return false, errors.New("任务名称不能为空")
		}
		if err := store.CheckMaxRunes("name", cur.Name, store.MaxTitleRunes); err != nil {
			return false, err
		}
	}
	if in.CronExpr != nil {
		nextExpr := strings.TrimSpace(*in.CronExpr)
		if nextExpr != cur.CronExpr {
			recomputeNext = true
		}
		cur.CronExpr = nextExpr
	}
	if in.Timezone != nil {
		nextTZ, _, err := scheduler.ValidateTimezone(*in.Timezone)
		if err != nil {
			return false, err
		}
		if nextTZ != cur.Timezone {
			recomputeNext = true
		}
		cur.Timezone = nextTZ
	}
	if in.Prompt != nil {
		cur.Prompt = strings.TrimSpace(*in.Prompt)
		if cur.Prompt == "" {
			return false, errors.New("执行指令不能为空")
		}
		if err := store.CheckMaxBytes("prompt", cur.Prompt, store.MaxSchedulePromptBytes); err != nil {
			return false, err
		}
	}
	if in.CheckCmd != nil {
		nextCheck := strings.TrimSpace(*in.CheckCmd)
		if err := store.CheckMaxBytes("checkCmd", nextCheck, store.MaxCheckCmdBytes); err != nil {
			return false, err
		}
		cur.CheckCmd = nextCheck
	}
	if in.CheckTimeoutSec != nil {
		cur.CheckTimeoutSec = scheduler.NormalizeCheckTimeout(*in.CheckTimeoutSec)
	}
	if in.ProjectPaths != nil {
		cleaned, err := scheduler.ValidateProjectPaths(*in.ProjectPaths)
		if err != nil {
			return false, err
		}
		cur.ProjectPaths = cleaned
	}
	if in.TopicMode != nil {
		parsedMode, mErr := parseScheduleTopicMode(*in.TopicMode)
		if mErr != nil {
			return false, mErr
		}
		cur.TopicMode = parsedMode
	}
	if in.TopicID != nil {
		cur.TopicID = strings.TrimSpace(*in.TopicID)
	}
	if cur.TopicMode == store.ScheduleTopicNew {
		cur.TopicID = ""
	}
	if in.FreshSession != nil {
		cur.FreshSession = *in.FreshSession
	}
	if in.Silent != nil {
		cur.Silent = *in.Silent
	}
	if in.Enabled != nil {
		if *in.Enabled && !cur.Enabled {
			recomputeNext = true
		}
		cur.Enabled = *in.Enabled
		if !cur.Enabled {
			cur.NextRunAt = nil
		}
	}
	return recomputeNext, nil
}

func formatScheduleCronErr(err error) error {
	if errors.Is(err, scheduler.ErrNoNextRun) {
		return errors.New("未来 5 年内没有可触发的时间，请检查日期组合")
	}
	return fmt.Errorf("Cron 表达式无效: %w", err)
}

func recomputeScheduleNextRun(cur *store.Schedule, recomputeNext bool) error {
	if cur.Enabled && (recomputeNext || cur.NextRunAt == nil) {
		tz, _, tzErr := scheduler.ValidateTimezone(cur.Timezone)
		if tzErr != nil {
			return tzErr
		}
		cur.Timezone = tz
		next, cErr := scheduler.ComputeNextRun(cur.CronExpr, cur.Timezone, time.Now().UTC())
		if cErr != nil {
			return formatScheduleCronErr(cErr)
		}
		cur.NextRunAt = &next
		return nil
	}
	if !cur.Enabled {
		if _, cErr := scheduler.ParseCron(cur.CronExpr); cErr != nil {
			return formatScheduleCronErr(cErr)
		}
	}
	return nil
}

func (s *Server) handleDeleteSchedule(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.store.DeleteSchedule(r.Context(), id); err != nil {
		writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "定时任务不存在")
		return
	}
	if s.scheduler != nil {
		s.scheduler.CancelRunningCheck(id, scheduler.CheckCancelDeleted)
	}
	s.publishSchedulesChanged()
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleRunScheduleNow(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if s.scheduler == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("scheduler unavailable"))
		return
	}
	var body struct {
		SkipCheck bool `json:"skipCheck"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	outcome, err := s.scheduler.RunNowWithOptions(context.Background(), id, body.SkipCheck)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusBadRequest, err, "定时任务不存在")
		return
	}
	var schedPtr *store.Schedule
	if sched, gErr := s.store.GetSchedule(r.Context(), id); gErr == nil {
		schedPtr = &sched
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schedule":    schedPtr,
		"triggered":   outcome.Triggered,
		"checkResult": outcome.CheckResult,
		"topicId":     outcome.Topic.ID,
		"messageId":   outcome.Message.ID,
	})
}

func (s *Server) handleTestScheduleCheck(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var target store.Schedule
	if id != "" {
		existing, err := s.store.GetSchedule(r.Context(), id)
		if err != nil {
			writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "定时任务不存在")
			return
		}
		target = existing
	}

	var body struct {
		CheckCmd        *string   `json:"checkCmd"`
		CheckTimeoutSec *int      `json:"checkTimeoutSec"`
		ProjectPaths    *[]string `json:"projectPaths"`
		Name            *string   `json:"name"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	hasOverride := body.CheckCmd != nil || body.CheckTimeoutSec != nil || body.ProjectPaths != nil
	if body.CheckCmd != nil {
		target.CheckCmd = strings.TrimSpace(*body.CheckCmd)
	}
	if body.CheckTimeoutSec != nil {
		target.CheckTimeoutSec = scheduler.NormalizeCheckTimeout(*body.CheckTimeoutSec)
	}
	if body.ProjectPaths != nil {
		cleaned, err := scheduler.ValidateProjectPaths(*body.ProjectPaths)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		target.ProjectPaths = cleaned
	}
	if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
		target.Name = strings.TrimSpace(*body.Name)
	}
	if strings.TrimSpace(target.CheckCmd) == "" {
		writeErr(w, http.StatusBadRequest, errors.New("请先填写前置条件脚本"))
		return
	}

	prevCheckStatus := target.LastCheckStatus
	// Trial runs stay read-only but share the saved schedule's host-owned state
	// path derived from the store, so the script sees the real cooldown location.
	statePath := scheduler.ScheduleCheckStatePath(s.store.Path(), target.ID)
	res := scheduler.RunCheckWithState(r.Context(), target, statePath)
	if id != "" && !hasOverride {
		_ = s.store.UpdateScheduleCheckState(r.Context(), id, time.Now().UTC(), res.Status, res.Summary)
		if res.Status != scheduler.CheckStatusError && prevCheckStatus == scheduler.CheckStatusError {
			s.clearScheduleFailure(r.Context(), target)
		}
		s.publishSchedulesChanged()
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handlePreviewSchedule(w http.ResponseWriter, r *http.Request) {
	var in struct {
		CronExpr string `json:"cronExpr"`
		Timezone string `json:"timezone"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	tzRaw := strings.TrimSpace(in.Timezone)
	if tzRaw == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": "时区不能为空",
			"code":  "timezone_empty",
		})
		return
	}
	tz, loc, err := scheduler.ValidateTimezone(tzRaw)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": err.Error(),
			"code":  "timezone_invalid",
		})
		return
	}
	cron, err := scheduler.ParseCron(in.CronExpr)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": formatScheduleCronErr(err).Error(),
			"code":  "cron_invalid",
		})
		return
	}
	cursor := time.Now().In(loc)
	nextRuns := make([]string, 0, 3)
	for range 3 {
		next := cron.Next(cursor, loc)
		if next.IsZero() {
			break
		}
		nextRuns = append(nextRuns, next.In(loc).Format(time.RFC3339))
		cursor = next
	}
	if len(nextRuns) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": formatScheduleCronErr(scheduler.ErrNoNextRun).Error(),
			"code":  "no_next_run",
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"timezone": tz,
		"nextRuns": nextRuns,
	})
}

func (s *Server) handleListScheduleRuns(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.store.GetSchedule(r.Context(), id); err != nil {
		writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "定时任务不存在")
		return
	}
	runs, err := s.store.ListScheduleRuns(r.Context(), id, 15)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": runs})
}

func (s *Server) handleImportPaseoSchedules(w http.ResponseWriter, r *http.Request) {
	imported, skipped, err := scheduler.ImportPaseoSchedules(r.Context(), s.store, "")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if len(imported) > 0 {
		s.publishSchedulesChanged()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"imported": imported,
		"skipped":  skipped,
	})
}
