package scheduler

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// RunOutcome describes the result of executing a schedule trigger (including any pre-flight check).
type RunOutcome struct {
	Triggered   bool          `json:"triggered"`
	CheckResult *CheckResult  `json:"checkResult,omitempty"`
	Topic       store.Topic   `json:"-"`
	Message     store.Message `json:"-"`
}

const (
	defaultTickInterval = 15 * time.Second
	defaultMissedGrace  = 2 * time.Minute
)

// CheckCancelReason identifies why an in-flight schedule pre-flight check was canceled.
type CheckCancelReason string

const (
	CheckCancelDeleted  CheckCancelReason = "deleted"
	CheckCancelDisabled CheckCancelReason = "disabled"
)

type runningCheck struct {
	cancel context.CancelFunc
	reason CheckCancelReason
}

// Scheduler manages recurring cron schedules inside the active Clowder server process.
// Missed runs older than missedGrace (e.g. while laptop slept) are skipped and advanced
// to the next future cron slot.
type Scheduler struct {
	store       *store.Store
	engine      *engine.Engine
	tickEvery   time.Duration
	missedGrace time.Duration
	nowFn       func() time.Time

	mu            sync.Mutex
	started       bool
	stopCh        chan struct{}
	cancel        context.CancelFunc
	runningChecks map[string]*runningCheck
	wg            sync.WaitGroup
	fireWg        sync.WaitGroup
}

func New(st *store.Store, eng *engine.Engine) *Scheduler {
	s := &Scheduler{
		store:         st,
		engine:        eng,
		tickEvery:     defaultTickInterval,
		missedGrace:   defaultMissedGrace,
		nowFn:         time.Now,
		runningChecks: map[string]*runningCheck{},
	}
	if eng != nil {
		eng.AddTopicUpdatedHook(s.ObserveTopicUpdate)
	}
	return s
}

func (s *Scheduler) Start() {
	s.mu.Lock()
	if s.started {
		s.mu.Unlock()
		return
	}
	s.started = true
	s.stopCh = make(chan struct{})
	loopCtx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	stopCh := s.stopCh
	s.mu.Unlock()

	s.reconcileStaleRunning(loopCtx)

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.tick(loopCtx)
		ticker := time.NewTicker(s.tickEvery)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				s.tick(loopCtx)
			}
		}
	}()
}

func (s *Scheduler) Stop() {
	s.mu.Lock()
	if !s.started {
		s.mu.Unlock()
		return
	}
	s.started = false
	cancel := s.cancel
	s.cancel = nil
	close(s.stopCh)
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.wg.Wait()
}

func (s *Scheduler) now() time.Time {
	s.mu.Lock()
	fn := s.nowFn
	s.mu.Unlock()
	if fn == nil {
		return time.Now()
	}
	return fn()
}

func (s *Scheduler) setNowFn(fn func() time.Time) {
	s.mu.Lock()
	s.nowFn = fn
	s.mu.Unlock()
}

func (s *Scheduler) publishChanged() {
	if s.engine == nil {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "schedules_changed",
		Data: map[string]any{"updatedAt": s.now().UTC().Format(time.RFC3339Nano)},
	})
}

func (s *Scheduler) reconcileRunningList(ctx context.Context, list []store.Schedule) bool {
	changed := false
	seenTopics := map[string]bool{}
	for _, sc := range list {
		if sc.LastStatus != "running" {
			continue
		}
		if sc.LastTopicID != "" {
			if seenTopics[sc.LastTopicID] {
				continue
			}
			seenTopics[sc.LastTopicID] = true
			if n, err := s.store.SettleRunningScheduleByTopic(ctx, sc.LastTopicID); err == nil && n > 0 {
				changed = true
			}
			continue
		}
		if n, err := s.store.SettleUnboundRunningSchedule(ctx, sc.ID); err == nil && n > 0 {
			changed = true
		}
	}
	return changed
}

func (s *Scheduler) reconcileStaleRunning(ctx context.Context) {
	list, err := s.store.ListSchedules(ctx)
	if err != nil {
		return
	}
	if s.reconcileRunningList(ctx, list) {
		s.publishChanged()
	}
}

// ObserveTopicUpdate transitions any schedule waiting on tp.ID from running -> ok/error
// as soon as the topic settles. Because topic hooks run asynchronously and may arrive
// out of order, the check-and-update executes atomically inside SQLite against the
// latest persisted topic status.
func (s *Scheduler) ObserveTopicUpdate(tp store.Topic) {
	if tp.Status == store.TopicWorking || strings.TrimSpace(tp.ID) == "" {
		return
	}
	if n, err := s.store.SettleRunningScheduleByTopic(context.Background(), tp.ID); err == nil && n > 0 {
		s.publishChanged()
	}
}

func (s *Scheduler) tick(ctx context.Context) {
	list, err := s.store.ListSchedules(ctx)
	if err != nil {
		return
	}
	now := s.now().UTC()
	changed := s.reconcileRunningList(ctx, list)

	for _, sc := range list {
		if !sc.Enabled {
			continue
		}
		cron, pErr := ParseCron(sc.CronExpr)
		if pErr != nil {
			continue
		}
		_, loc, tzErr := ValidateTimezone(sc.Timezone)
		if tzErr != nil {
			applog.Warn("scheduler", "timezone.invalid_fallback", "id", applog.ShortID(sc.ID), "name", sc.Name, "timezone", sc.Timezone, "fallback", DefaultTimezone)
			loc = LoadTimezone("")
		}

		if sc.NextRunAt == nil || sc.NextRunAt.IsZero() {
			next := cron.Next(now, loc)
			if !next.IsZero() {
				sc.NextRunAt = &next
				if _, uErr := s.store.UpdateSchedule(ctx, sc); uErr == nil {
					changed = true
				}
			}
			continue
		}

		dueAt := sc.NextRunAt.UTC()
		if now.Before(dueAt) {
			continue
		}

		next := cron.Next(now, loc)
		if next.IsZero() {
			continue
		}
		claimed, cErr := s.store.ClaimScheduleTick(ctx, sc.ID, *sc.NextRunAt, next)
		if cErr != nil || !claimed {
			continue
		}
		changed = true

		// User policy: skip missed runs (e.g. machine slept past trigger window) and wait for next slot.
		if now.Sub(dueAt) > s.missedGrace {
			applog.Warn("scheduler", "run.skipped", "id", applog.ShortID(sc.ID), "name", sc.Name, "due", dueAt.Format(time.RFC3339))
			continue
		}

		s.fireWg.Add(1)
		go func(sched store.Schedule, triggerAt time.Time) {
			defer s.fireWg.Done()
			_, _ = s.fireSchedule(context.Background(), sched, false, false, triggerAt)
		}(sc, now)
	}

	if changed {
		s.publishChanged()
	}
}

func (s *Scheduler) waitPendingFires() {
	s.fireWg.Wait()
}

// RunNow triggers a schedule immediately without altering its recurring nextRunAt.
// If the schedule has a pre-flight check script, it evaluates the script first.
func (s *Scheduler) RunNow(ctx context.Context, id string) (store.Topic, store.Message, error) {
	outcome, err := s.RunNowWithOptions(ctx, id, false)
	return outcome.Topic, outcome.Message, err
}

// RunNowWithOptions triggers a schedule immediately. When skipCheck is true,
// any configured pre-flight check script is bypassed and agents are woken directly.
func (s *Scheduler) RunNowWithOptions(ctx context.Context, id string, skipCheck bool) (RunOutcome, error) {
	sc, err := s.store.GetSchedule(ctx, id)
	if err != nil {
		return RunOutcome{}, err
	}
	return s.fireSchedule(ctx, sc, true, skipCheck, s.now().UTC())
}

// CancelRunningCheck cancels an in-flight pre-flight check for schedule id and
// records the cancellation reason so fireSchedule can skip waking agents cleanly.
func (s *Scheduler) CancelRunningCheck(id string, reason CheckCancelReason) bool {
	s.mu.Lock()
	entry := s.runningChecks[id]
	var cancel context.CancelFunc
	if entry != nil {
		if entry.reason == "" || reason == CheckCancelDeleted {
			entry.reason = reason
		}
		cancel = entry.cancel
	}
	s.mu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func (s *Scheduler) beginCheck(parent context.Context, id string) (context.Context, *runningCheck, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.runningChecks == nil {
		s.runningChecks = map[string]*runningCheck{}
	}
	if s.runningChecks[id] != nil {
		return nil, nil, false
	}
	checkCtx, cancel := context.WithCancel(parent)
	entry := &runningCheck{cancel: cancel}
	s.runningChecks[id] = entry
	return checkCtx, entry, true
}

func (s *Scheduler) endCheck(id string, entry *runningCheck) CheckCancelReason {
	s.mu.Lock()
	var reason CheckCancelReason
	var cancel context.CancelFunc
	if entry != nil {
		reason = entry.reason
		cancel = entry.cancel
	}
	if s.runningChecks[id] == entry {
		delete(s.runningChecks, id)
	}
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return reason
}

func (s *Scheduler) checkScheduleAbortState(ctx context.Context, sc store.Schedule, manual bool, cancelReason CheckCancelReason) (abort bool, deleted bool, summary string, latest store.Schedule, err error) {
	latest, err = s.store.GetSchedule(ctx, sc.ID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) || cancelReason == CheckCancelDeleted {
			return true, true, "任务已删除，已取消", store.Schedule{}, nil
		}
		if cancelReason == CheckCancelDisabled {
			return true, false, "任务已暂停，已取消", store.Schedule{}, nil
		}
		return false, false, "", store.Schedule{}, err
	}
	if cancelReason == CheckCancelDeleted {
		return true, true, "任务已删除，已取消", latest, nil
	}
	if cancelReason == CheckCancelDisabled {
		return true, false, "任务已暂停，已取消", latest, nil
	}
	// Automatic ticks must never wake a disabled schedule. Manual RunNow on a
	// schedule that was already paused before triggering is still allowed, whereas
	// pausing an enabled schedule mid-flight must cancel and block the wake.
	if !latest.Enabled && (!manual || sc.Enabled) {
		return true, false, "任务已暂停，已取消", latest, nil
	}
	return false, false, "", latest, nil
}

func (s *Scheduler) finishCanceledCheck(ctx context.Context, sc store.Schedule, runAt time.Time, res CheckResult, deleted bool, summary string) RunOutcome {
	res.Status = CheckStatusSkipped
	res.Summary = summary
	if deleted {
		applog.Info("scheduler", "check.canceled_deleted", "id", applog.ShortID(sc.ID), "name", sc.Name, "durMs", res.DurationMS)
		return RunOutcome{Triggered: false, CheckResult: &res}
	}
	_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusSkipped, summary)
	s.publishChanged()
	applog.Info("scheduler", "check.canceled_disabled", "id", applog.ShortID(sc.ID), "name", sc.Name, "durMs", res.DurationMS)
	return RunOutcome{Triggered: false, CheckResult: &res}
}

func resolveScheduleFailureTopicID(sc store.Schedule) string {
	if sc.TopicMode != store.ScheduleTopicReuse {
		return ""
	}
	if id := strings.TrimSpace(sc.TopicID); id != "" {
		return id
	}
	return strings.TrimSpace(sc.LastTopicID)
}

func shouldNotifyScheduleFailure(prevStatus, prevSummary, nextSummary string) bool {
	if prevStatus != "error" {
		return true
	}
	return strings.TrimSpace(prevSummary) != strings.TrimSpace(nextSummary)
}

func checkFailureDetail(res CheckResult) string {
	if s := strings.TrimSpace(res.Stderr); s != "" {
		return s
	}
	return strings.TrimSpace(res.Stdout)
}
func readCheckStateSnapshot(statePath string) ([]byte, bool, error) {
	if err := os.MkdirAll(filepath.Dir(statePath), 0o755); err != nil {
		return nil, false, fmt.Errorf("create check state dir: %w", err)
	}
	data, err := os.ReadFile(statePath)
	if err == nil {
		return data, true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	return nil, false, fmt.Errorf("read check state: %w", err)
}
func restoreCheckState(scheduleID, statePath string, prev []byte, existed bool) {
	var err error
	if existed {
		err = procutil.WriteFileAtomic(statePath, prev, 0o644)
	} else {
		err = procutil.Remove(statePath)
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	}
	if err != nil {
		applog.Error("scheduler", "check.state_restore_failed", "id", applog.ShortID(scheduleID), "err", err)
	}
}

// checkBusySkipOutcome skips a recurring trigger while its previous wake is still active.
func (s *Scheduler) checkBusySkipOutcome(ctx context.Context, sc store.Schedule, manual bool, runAt time.Time) *RunOutcome {
	if manual || s.engine == nil {
		return nil
	}
	activeTopicID := strings.TrimSpace(sc.TopicID)
	if activeTopicID == "" {
		activeTopicID = strings.TrimSpace(sc.LastTopicID)
	}
	if activeTopicID == "" || len(s.engine.ActiveAgents(activeTopicID)) == 0 {
		return nil
	}
	const summary = "上一轮仍在执行，已跳过"
	res := CheckResult{Status: CheckStatusSkipped, Summary: summary}
	_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusSkipped, summary)
	s.publishChanged()
	applog.Info("scheduler", "check.skipped_busy", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(activeTopicID))
	return &RunOutcome{Triggered: false, CheckResult: &res}
}

// recordCheckOutcome persists the result and log/recovery; overlap skips never call it.
func (s *Scheduler) recordCheckOutcome(ctx context.Context, sc store.Schedule, runAt time.Time, res CheckResult) {
	prevStatus := sc.LastCheckStatus
	_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, res.Status, res.Summary)
	s.publishChanged()
	switch res.Status {
	case CheckStatusMatched:
		applog.Info("scheduler", "check.matched", "id", applog.ShortID(sc.ID), "name", sc.Name, "durMs", res.DurationMS, "outBytes", len(res.Stdout))
	case CheckStatusError:
		applog.Warn("scheduler", "check.error", "id", applog.ShortID(sc.ID), "name", sc.Name, "exit", res.ExitCode, "summary", res.Summary)
	default:
		applog.Info("scheduler", "check.skipped", "id", applog.ShortID(sc.ID), "name", sc.Name, "exit", res.ExitCode, "durMs", res.DurationMS)
		if prevStatus == CheckStatusError && s.engine != nil {
			s.engine.ClearScheduleFailureStatus(ctx, resolveScheduleFailureTopicID(sc), sc)
		}
	}
}

func (s *Scheduler) fireSchedule(ctx context.Context, sc store.Schedule, manual bool, skipCheck bool, triggerAt time.Time) (RunOutcome, error) {
	runAt := triggerAt.UTC()
	var checkOut string
	var checkResPtr *CheckResult
	prevRunStatus := sc.LastStatus
	prevRunError := sc.LastError

	validPaths, dirErr := ValidateProjectPaths(sc.ProjectPaths)
	if dirErr != nil {
		msg := dirErr.Error()
		applog.Warn("scheduler", "run.invalid_project_dir", "id", applog.ShortID(sc.ID), "name", sc.Name, "manual", manual, "err", dirErr)
		if strings.TrimSpace(sc.CheckCmd) != "" && !skipCheck {
			res := CheckResult{
				Status:   CheckStatusError,
				ExitCode: -1,
				Summary:  msg,
			}
			checkResPtr = &res
			_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, res.Status, res.Summary)
		}
		_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "error", msg, sc.LastTopicID, "")
		if s.engine != nil && shouldNotifyScheduleFailure(prevRunStatus, prevRunError, msg) {
			s.engine.NotifyScheduleFailure(ctx, resolveScheduleFailureTopicID(sc), sc, engine.ScheduleFailureStageDir, msg, "")
		}
		s.publishChanged()
		return RunOutcome{Triggered: false, CheckResult: checkResPtr}, dirErr
	}
	sc.ProjectPaths = validPaths

	var statePath string
	var prevState []byte
	var hadPrevState bool
	restoreState := func() {
		if statePath == "" {
			return
		}
		restoreCheckState(sc.ID, statePath, prevState, hadPrevState)
		statePath = ""
	}

	if strings.TrimSpace(sc.CheckCmd) != "" && !skipCheck {
		if skipped := s.checkBusySkipOutcome(ctx, sc, manual, runAt); skipped != nil {
			return *skipped, nil
		}
		checkCtx, entry, ok := s.beginCheck(ctx, sc.ID)
		if !ok {
			res := CheckResult{Status: CheckStatusSkipped, Summary: "上一次检查尚未结束，已跳过"}
			applog.Info("scheduler", "check.skipped_overlap", "id", applog.ShortID(sc.ID), "name", sc.Name)
			return RunOutcome{Triggered: false, CheckResult: &res}, nil
		}
		defer s.endCheck(sc.ID, entry)
		defer restoreState()

		if abort, deleted, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, ""); err != nil {
			return RunOutcome{Triggered: false}, err
		} else if abort {
			return s.finishCanceledCheck(ctx, sc, runAt, CheckResult{}, deleted, summary), nil
		} else if latest.ID != "" {
			sc = latest
		}

		var stateErr error
		if statePath, stateErr = s.scheduleStatePath(sc.ID); stateErr == nil {
			prevState, hadPrevState, stateErr = readCheckStateSnapshot(statePath)
			if stateErr != nil {
				statePath = ""
			}
		}
		if stateErr != nil {
			msg := "前置检查状态目录不可用：" + stateErr.Error()
			applog.Error("scheduler", "check.state_dir_failed", "id", applog.ShortID(sc.ID), "name", sc.Name, "err", stateErr)
			_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusError, msg)
			_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "error", msg, sc.LastTopicID, "")
			s.publishChanged()
			return RunOutcome{Triggered: false}, stateErr
		}

		res := runCheckWithEnv(checkCtx, sc, checkEnvOptions{statePath: statePath})
		s.mu.Lock()
		cancelReason := entry.reason
		s.mu.Unlock()
		if cancelReason != "" {
			deleted := cancelReason == CheckCancelDeleted
			summary := "任务已暂停，已取消"
			if deleted {
				summary = "任务已删除，已取消"
			}
			res.Status = CheckStatusSkipped
			res.Summary = summary
			restoreState()
			return s.finishCanceledCheck(ctx, sc, runAt, res, deleted, summary), nil
		}
		if abort, deleted, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, ""); err != nil {
			restoreState()
			return RunOutcome{Triggered: false, CheckResult: &res}, err
		} else if abort {
			res.Status = CheckStatusSkipped
			res.Summary = summary
			restoreState()
			return s.finishCanceledCheck(ctx, sc, runAt, res, deleted, summary), nil
		} else if latest.ID != "" {
			sc = latest
		}

		checkResPtr = &res
		prevRunStatus = sc.LastStatus
		prevRunError = sc.LastError
		s.recordCheckOutcome(ctx, sc, runAt, res)
		if res.Status != CheckStatusMatched {
			if res.Status == CheckStatusError {
				restoreState()
				if s.engine != nil {
					return s.triggerCheckRepair(ctx, sc, manual, triggerAt, runAt, res, prevRunStatus, prevRunError)
				}
			} else {
				statePath = ""
			}
			return RunOutcome{Triggered: false, CheckResult: checkResPtr}, nil
		}
		checkOut = res.Stdout
	} else {
		abort, deleted, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, "")
		if err != nil {
			return RunOutcome{Triggered: false}, err
		}
		if abort {
			return s.finishCanceledCheck(ctx, sc, runAt, CheckResult{}, deleted, summary), nil
		}
		if latest.ID != "" {
			sc = latest
			prevRunStatus = sc.LastStatus
			prevRunError = sc.LastError
		}
	}

	_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "running", "", "", "")
	s.publishChanged()

	tp, msg, err := s.engine.TriggerSchedule(ctx, sc, manual, triggerAt, checkOut)
	if err != nil {
		applog.Error("scheduler", "run.fail", "id", applog.ShortID(sc.ID), "name", sc.Name, "manual", manual, "err", err)
		lastTopicID := tp.ID
		if lastTopicID == "" {
			lastTopicID = sc.LastTopicID
		}
		_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "error", err.Error(), lastTopicID, "")
		if s.engine != nil && shouldNotifyScheduleFailure(prevRunStatus, prevRunError, err.Error()) {
			targetTopicID := strings.TrimSpace(tp.ID)
			if targetTopicID == "" {
				targetTopicID = resolveScheduleFailureTopicID(sc)
			}
			s.engine.NotifyScheduleFailure(ctx, targetTopicID, sc, engine.ScheduleFailureStageRun, err.Error(), "")
		}
		s.publishChanged()
		return RunOutcome{Triggered: false, CheckResult: checkResPtr, Topic: tp, Message: msg}, err
	}
	// Delivery succeeded: keep new cooldown state even if canceled/paused in flight.
	statePath = ""
	applog.Info("scheduler", "run.fired", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID), "manual", manual)

	boundTopicID := ""
	if sc.TopicMode == store.ScheduleTopicReuse {
		boundTopicID = tp.ID
	}
	// Persist the bound topic as "running" first so ObserveTopicUpdate cannot miss
	// a concurrent completion, then atomically settle once in case the turn already
	// finished before this write landed.
	_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "running", "", tp.ID, boundTopicID)
	_, _ = s.store.SettleRunningScheduleByTopic(ctx, tp.ID)
	s.publishChanged()
	return RunOutcome{Triggered: true, CheckResult: checkResPtr, Topic: tp, Message: msg}, nil
}
func (s *Scheduler) triggerCheckRepair(
	ctx context.Context,
	sc store.Schedule,
	manual bool,
	triggerAt time.Time,
	runAt time.Time,
	res CheckResult,
	prevRunStatus string,
	prevRunError string,
) (RunOutcome, error) {
	checkResPtr := &res
	_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "running", "", "", "")
	s.publishChanged()

	tp, msg, err := s.engine.TriggerScheduleCheckRepair(ctx, sc, manual, triggerAt, engine.ScheduleCheckFailure{
		ExitCode:   res.ExitCode,
		TimedOut:   res.TimedOut,
		TimeoutSec: NormalizeCheckTimeout(sc.CheckTimeoutSec),
		Summary:    res.Summary,
		Stdout:     res.Stdout,
		Stderr:     res.Stderr,
		WorkingDir: res.WorkingDir,
	})
	if err != nil {
		applog.Error("scheduler", "check.repair_fail", "id", applog.ShortID(sc.ID), "name", sc.Name, "manual", manual, "err", err)
		lastTopicID := tp.ID
		if lastTopicID == "" {
			lastTopicID = sc.LastTopicID
		}
		_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "error", err.Error(), lastTopicID, "")
		if shouldNotifyScheduleFailure(prevRunStatus, prevRunError, err.Error()) {
			targetTopicID := strings.TrimSpace(tp.ID)
			if targetTopicID == "" {
				targetTopicID = resolveScheduleFailureTopicID(sc)
			}
			fallbackSummary := fmt.Sprintf("%s（无法唤醒成员排查：%s）", res.Summary, err.Error())
			s.engine.NotifyScheduleFailure(ctx, targetTopicID, sc, engine.ScheduleFailureStageCheck, fallbackSummary, checkFailureDetail(res))
		}
		s.publishChanged()
		return RunOutcome{Triggered: false, CheckResult: checkResPtr, Topic: tp, Message: msg}, err
	}
	applog.Info("scheduler", "check.repair_fired", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID), "manual", manual)

	boundTopicID := ""
	if sc.TopicMode == store.ScheduleTopicReuse {
		boundTopicID = tp.ID
	}
	_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "running", "", tp.ID, boundTopicID)
	_, _ = s.store.SettleRunningScheduleByTopic(ctx, tp.ID)
	s.publishChanged()
	return RunOutcome{Triggered: true, CheckResult: checkResPtr, Topic: tp, Message: msg}, nil
}

// ComputeNextRun validates cronExpr and timezone and returns the next trigger timestamp after now.
func ComputeNextRun(cronExpr, timezone string, after time.Time) (time.Time, error) {
	cron, err := ParseCron(cronExpr)
	if err != nil {
		return time.Time{}, err
	}
	_, loc, err := ValidateTimezone(timezone)
	if err != nil {
		return time.Time{}, err
	}
	next := cron.Next(after, loc)
	if next.IsZero() {
		return time.Time{}, ErrNoNextRun
	}
	return next, nil
}

// ErrNoNextRun indicates that a valid expression has no match in the search window.
var ErrNoNextRun = errors.New("no matching schedule time within 5 years")
