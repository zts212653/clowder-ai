package scheduler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	checkStateDirName = "schedule-checks"
	checkStateSuffix  = ".state.json"
)

// ScheduleCheckStatePath returns the host-owned check-state file path for
// scheduleID derived from the SQLite database path. It returns "" for a missing
// schedule ID or a non-file database (":memory:").
func ScheduleCheckStatePath(dbPath, scheduleID string) string {
	dbPath = strings.TrimSpace(dbPath)
	scheduleID = strings.TrimSpace(scheduleID)
	if dbPath == "" || dbPath == ":memory:" || scheduleID == "" {
		return ""
	}
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return scheduleCheckStatePath(filepath.Dir(abs), scheduleID)
}

// scheduleCheckStatePath returns the deterministic state file path for one schedule
// inside dir. The schedule ID is hashed into the file name so arbitrary IDs can
// never escape the directory.
func scheduleCheckStatePath(dir, scheduleID string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(scheduleID)))
	return filepath.Join(dir, checkStateDirName, hex.EncodeToString(sum[:16])+checkStateSuffix)
}

func shortScheduleID(scheduleID string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(scheduleID)))
	return hex.EncodeToString(sum[:6])
}

// scheduleStatePath resolves the host-owned state path from the scheduler's store
// so trial and formal checks always share the same real data directory.
func (s *Scheduler) scheduleStatePath(scheduleID string) (string, error) {
	if strings.TrimSpace(scheduleID) == "" {
		return "", fmt.Errorf("schedule id is required for check state isolation")
	}
	if s.store == nil {
		return "", fmt.Errorf("scheduler store is not configured")
	}
	statePath := ScheduleCheckStatePath(s.store.Path(), scheduleID)
	if statePath == "" {
		return "", fmt.Errorf("schedule check state requires a file-backed database")
	}
	return statePath, nil
}

// prepareCheckEnv allocates the read-only state path and the per-run pending path
// for a formal check. The pending file is a unique path in the same directory as
// the state file; the check script creates it directly. Unique run IDs keep
// concurrent schedules (and the read-only trial path) from ever sharing a file.
func (s *Scheduler) prepareCheckEnv(scheduleID string) (statePath, pendingPath string, err error) {
	statePath, err = s.scheduleStatePath(scheduleID)
	if err != nil {
		return "", "", err
	}
	stateDir := filepath.Dir(statePath)
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return "", "", fmt.Errorf("create check state dir: %w", err)
	}
	runID := strings.ReplaceAll(uuid.NewString(), "-", "")
	pendingPath = filepath.Join(stateDir, fmt.Sprintf("pending-%s-%s.json", shortScheduleID(scheduleID), runID))
	return statePath, pendingPath, nil
}

// formalCheckRun owns the coalescing lock, the host-isolated state/pending paths,
// and the pending cleanup for one conditional fireSchedule invocation. The lock
// spans check -> delivery -> pending commit so a second manual/tick trigger cannot
// race into duplicate delivery.
type formalCheckRun struct {
	s           *Scheduler
	scheduleID  string
	entry       *runningCheck
	statePath   string
	pendingPath string
}

func (r *formalCheckRun) begin(parent context.Context, scheduleID string) (context.Context, bool) {
	if r == nil {
		return parent, false
	}
	r.scheduleID = scheduleID
	checkCtx, entry, ok := r.s.beginCheck(parent, scheduleID)
	if !ok {
		return nil, false
	}
	r.entry = entry
	return checkCtx, true
}

func (r *formalCheckRun) reason() CheckCancelReason {
	if r == nil || r.entry == nil {
		return ""
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	return r.entry.reason
}

func (r *formalCheckRun) stage(statePath, pendingPath string) {
	if r == nil {
		return
	}
	r.statePath, r.pendingPath = statePath, pendingPath
}

// release removes only this run's exact pending path first, then releases the
// schedule's runningChecks entry. Cleaning before unlocking ensures the next run's
// pending file can never be removed by this run's cleanup.
func (r *formalCheckRun) release() {
	if r == nil || r.entry == nil {
		return
	}
	r.removePending()
	r.s.endCheck(r.scheduleID, r.entry)
	r.entry = nil
}

func (r *formalCheckRun) removePending() {
	if r == nil || r.pendingPath == "" {
		return
	}
	path := r.pendingPath
	r.pendingPath = ""
	if err := procutil.Remove(path); err != nil && !os.IsNotExist(err) {
		applog.Warn("scheduler", "check.pending_cleanup_failed", "id", applog.ShortID(r.scheduleID), "file", filepath.Base(path), "err", err)
	}
}

// hostEnvPairs returns the variable names among names that the host process
// already defines, so a caller can warn that injected protocol values override them.
func hostEnvPairs(names ...string) []string {
	var set []string
	for _, name := range names {
		if _, ok := os.LookupEnv(name); ok {
			set = append(set, name)
		}
	}
	return set
}

// commitFormalCheckCooldown promotes the run's pending cooldown state to the
// schedule's state file after delivery succeeded. It returns true when promoted;
// failures are logged and never re-deliver the already-published message.
func commitFormalCheckCooldown(sc store.Schedule, tp store.Topic, statePath, pendingPath string) bool {
	if _, statErr := os.Stat(pendingPath); statErr != nil {
		applog.Warn("scheduler", "check.pending_missing", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID))
		return false
	}
	if promoteErr := procutil.RenameWithRetry(pendingPath, statePath); promoteErr != nil {
		applog.Error("scheduler", "check.pending_promote_failed", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID), "err", promoteErr)
		return false
	}
	applog.Info("scheduler", "check.pending_promoted", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID))
	return true
}

// formalCheckOutcome describes one formal pre-flight check attempt. Proceed means
// the check matched and the run may deliver; Canceled means a delete/disable landed
// before delivery; Overlap means another attempt still holds this schedule.
type formalCheckOutcome struct {
	res           CheckResult
	latest        store.Schedule
	proceed       bool
	overlap       bool
	canceled      bool
	deleted       bool
	cancelSummary string
}

// runFormalCheck executes the host-observed formal pre-flight check for a schedule.
// It keeps the schedule's runningChecks entry held through the following delivery
// so a concurrent manual trigger is rejected as overlap instead of double-delivering.
func (s *Scheduler) runFormalCheck(ctx context.Context, sc store.Schedule, manual bool, runAt time.Time, run *formalCheckRun) (formalCheckOutcome, error) {
	formalCheckCtx, ok := run.begin(ctx, sc.ID)
	if !ok {
		res := CheckResult{Status: CheckStatusSkipped, Summary: "上一次检查尚未结束，已跳过"}
		applog.Info("scheduler", "check.skipped_overlap", "id", applog.ShortID(sc.ID), "name", sc.Name)
		return formalCheckOutcome{res: res, latest: sc, overlap: true}, nil
	}

	// Re-check store after registering in runningChecks so a delete/pause that
	// landed right before begin avoids spawning the check subprocess at all.
	if abort, deleted, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, ""); err != nil {
		run.release()
		return formalCheckOutcome{latest: sc}, err
	} else if abort {
		run.release()
		res := CheckResult{Status: CheckStatusSkipped, Summary: summary}
		return formalCheckOutcome{res: res, latest: sc, canceled: true, deleted: deleted, cancelSummary: summary}, nil
	} else if latest.ID != "" {
		sc = latest
	}

	statePath, pendingPath, prepErr := s.prepareCheckEnv(sc.ID)
	if prepErr != nil {
		run.release()
		msg := "前置检查状态目录不可用：" + prepErr.Error()
		applog.Error("scheduler", "check.state_dir_failed", "id", applog.ShortID(sc.ID), "name", sc.Name, "err", prepErr)
		_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusError, msg)
		_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "error", msg, sc.LastTopicID, "")
		s.publishChanged()
		return formalCheckOutcome{latest: sc}, prepErr
	}
	run.stage(statePath, pendingPath)
	if pairs := hostEnvPairs(envCheckState, envCheckPending, envScheduleDry); len(pairs) > 0 {
		applog.Warn("scheduler", "check.env_conflict", "id", applog.ShortID(sc.ID), "name", sc.Name, "vars", strings.Join(pairs, ","))
	}

	// Formal runs get the host-isolated read-only state and a unique pending path;
	// they never receive the dry-run signal. The trial/test path uses RunCheck.
	res := runCheckWithEnv(formalCheckCtx, sc, checkEnvOptions{statePath: statePath, pendingPath: pendingPath})
	if cancelReason := run.reason(); cancelReason != "" {
		deleted := cancelReason == CheckCancelDeleted
		summary := "任务已暂停，已取消"
		if deleted {
			summary = "任务已删除，已取消"
		}
		run.release()
		res.Status = CheckStatusSkipped
		res.Summary = summary
		return formalCheckOutcome{res: res, latest: sc, canceled: true, deleted: deleted, cancelSummary: summary}, nil
	}

	abort, deleted, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, "")
	if err != nil {
		run.release()
		return formalCheckOutcome{res: res, latest: sc}, err
	}
	if abort {
		run.release()
		res.Status = CheckStatusSkipped
		res.Summary = summary
		return formalCheckOutcome{res: res, latest: sc, canceled: true, deleted: deleted, cancelSummary: summary}, nil
	}
	if latest.ID != "" {
		sc = latest
	}
	return formalCheckOutcome{res: res, latest: sc, proceed: res.Status == CheckStatusMatched}, nil
}

// checkBusySkipOutcome skips a recurring conditional trigger while the previous
// wake is still actively running in its topic. Manual triggers are never limited
// by this guard.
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

// recordCheckOutcome persists the check result and emits the matching log/recovery.
// It is never called for an overlap skip, so a concurrent attempt leaves historical
// check state untouched.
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
