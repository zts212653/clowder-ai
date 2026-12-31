package scheduler

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func checkEnvScript(wantDry, wantState, writeContent string) string {
	writeWin, writeUnix := "", ""
	if writeContent != "" {
		writeWin = "try { Set-Content -LiteralPath $env:CLOWDER_CHECK_STATE -Value '" + writeContent + "' -ErrorAction Stop; if ((Get-Content -Raw -LiteralPath $env:CLOWDER_CHECK_STATE -ErrorAction Stop).Trim() -ne '" + writeContent + "') { exit 13 } } catch { exit 13 }; "
		writeUnix = "printf '%s' '" + writeContent + "' > \"$CLOWDER_CHECK_STATE\" && [ \"$(cat \"$CLOWDER_CHECK_STATE\")\" = '" + writeContent + "' ] || exit 13; "
	}
	if goruntime.GOOS == "windows" {
		return "if (([string]$env:CLOWDER_SCHEDULE_DRY_RUN) -ne '" + wantDry + "') { exit 11 }; if (([string]$env:CLOWDER_CHECK_STATE) -ne '" + wantState + "') { exit 12 }; " + writeWin + "Write-Output 'ok'"
	}
	return "if [ \"$CLOWDER_SCHEDULE_DRY_RUN\" != '" + wantDry + "' ]; then exit 11; fi; if [ \"$CLOWDER_CHECK_STATE\" != '" + wantState + "' ]; then exit 12; fi; " + writeUnix + "printf 'ok\\n'"
}
func mustOK(t *testing.T, err error) {
	if err != nil {
		t.Fatal(err)
	}
}
func wantState(t *testing.T, path, want string) {
	if raw, err := os.ReadFile(path); err != nil || strings.TrimSpace(string(raw)) != want {
		t.Fatalf("state=%q err=%v want %q", raw, err, want)
	}
}
func seedState(t *testing.T, path, content string) {
	mustOK(t, os.MkdirAll(filepath.Dir(path), 0o755))
	mustOK(t, os.WriteFile(path, []byte(content), 0o644))
}
func newStateSchedule(t *testing.T, st *store.Store, id, cmd string, mode store.ScheduleTopicMode, topicID string) store.Schedule {
	sc, err := st.CreateSchedule(context.Background(), store.Schedule{
		ID: id, Name: id, CronExpr: "0 10 * * *", Timezone: "UTC", Prompt: "p", CheckCmd: cmd, CheckTimeoutSec: 25,
		AgentIDs: []string{"mock"}, TopicMode: mode, TopicID: topicID, Enabled: true})
	mustOK(t, err)
	return sc
}
func TestCheckStatePathAndEnvIsolation(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	statePath := ScheduleCheckStatePath(dbPath, "sched-1")
	if statePath != ScheduleCheckStatePath(dbPath, "sched-1") || ScheduleCheckStatePath(":memory:", "sched-1") != "" || filepath.Base(filepath.Dir(statePath)) != checkStateDirName || !strings.HasSuffix(statePath, checkStateSuffix) {
		t.Fatalf("unexpected derived state path %q", statePath)
	}
	t.Setenv("CLOWDER_SCHEDULE_DRY_RUN", "0")
	t.Setenv("CLOWDER_CHECK_STATE", "host-contaminated-state")
	trialState := ScheduleCheckStatePath(filepath.Join(t.TempDir(), "clowder.db"), "trial")
	res := RunCheckWithState(ctx, store.Schedule{ID: "trial", Name: "trial", CheckCmd: checkEnvScript("1", trialState, ""), CheckTimeoutSec: 10, ProjectPaths: []string{t.TempDir()}}, trialState)
	if res.Status != CheckStatusMatched {
		t.Fatalf("trial env isolation failed: %+v", res)
	}
	if _, err := os.Stat(trialState); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("trial must not write state: %v", err)
	}
	st, eng, sched := setupSchedulerTest(t)
	formalState := ScheduleCheckStatePath(st.Path(), "formal-env")
	sc := newStateSchedule(t, st, "formal-env", checkEnvScript("", formalState, "new-state"), store.ScheduleTopicNew, "")
	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	mustOK(t, err)
	eng.Wait()
	if !out.Triggered {
		t.Fatalf("expected formal trigger, got %+v", out)
	}
	wantState(t, formalState, "new-state")
}
func TestFormalCheckRestoresStateOnFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, tc := range []struct{ name, kind string }{
		{"check error restores old", "check"},
		{"delivery failure removes new", "delivery"},
		{"cancel before delivery restores old", "cancel"},
		{"exit 1 skip leaves state untouched", "skip"},
	} {
		st, eng, sched := setupSchedulerTest(t)
		id := "state-" + tc.name
		state := ScheduleCheckStatePath(st.Path(), id)
		if tc.kind != "delivery" {
			seedState(t, state, "old-state")
		}
		if tc.kind == "skip" {
			oldTime := time.Now().Add(-time.Hour).Truncate(time.Second)
			mustOK(t, os.Chtimes(state, oldTime, oldTime))
			sc := newStateSchedule(t, st, id, "exit 1", store.ScheduleTopicNew, "")
			out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
			if err != nil || out.Triggered || out.CheckResult == nil || out.CheckResult.Status != CheckStatusSkipped {
				t.Fatalf("expected skipped check, got out=%+v err=%v", out, err)
			}
			wantState(t, state, "old-state")
			if info, err := os.Stat(state); err != nil || !info.ModTime().Equal(oldTime) {
				t.Fatalf("skip must not rewrite state, err=%v mtime=%v want=%v", err, info, oldTime)
			}
			continue
		}
		cmd := checkEnvScript("", state, "new-state")
		mode, topicID := store.ScheduleTopicNew, ""
		marker := filepath.Join(t.TempDir(), "started")
		switch tc.kind {
		case "check":
			cmd += "; exit 2"
		case "delivery":
			mode, topicID = store.ScheduleTopicReuse, "missing-topic"
		case "cancel":
			cmd += "; " + shellMarkerSleepHit(marker, 20)
		}
		sc := newStateSchedule(t, st, id, cmd, mode, topicID)
		if tc.kind == "cancel" {
			done := make(chan struct{})
			go func() {
				defer close(done)
				_, _ = sched.RunNowWithOptions(ctx, sc.ID, false)
			}()
			waitForFile(t, marker, 10*time.Second)
			wantState(t, state, "new-state")
			latest, err := st.GetSchedule(ctx, sc.ID)
			mustOK(t, err)
			latest.Enabled = false
			_, err = st.UpdateSchedule(ctx, latest)
			mustOK(t, err)
			if !sched.CancelRunningCheck(sc.ID, CheckCancelDisabled) {
				t.Fatalf("expected active check to cancel")
			}
			<-done
		} else {
			out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
			if tc.kind == "check" {
				if err != nil || out.CheckResult == nil || out.CheckResult.Status != CheckStatusError || out.CheckResult.ExitCode != 2 {
					t.Fatalf("expected exit 2 check error, got out=%+v err=%v", out, err)
				}
				eng.Wait()
			} else if err == nil || out.CheckResult == nil || out.CheckResult.Status != CheckStatusMatched {
				t.Fatalf("expected matched check then delivery failure, got out=%+v err=%v", out, err)
			}
		}
		if tc.kind != "delivery" {
			wantState(t, state, "old-state")
		} else if _, err := os.Stat(state); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("new state must be removed, err=%v", err)
		}
	}
}
func TestOverlapSkipDoesNotOverwriteHistory(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	state := ScheduleCheckStatePath(st.Path(), "overlap")
	marker := filepath.Join(t.TempDir(), "started")
	sc := newStateSchedule(t, st, "overlap", checkEnvScript("", state, "")+"; "+shellMarkerSleepHit(marker, 2), store.ScheduleTopicNew, "")
	mustOK(t, st.UpdateScheduleCheckState(ctx, sc.ID, time.Now().UTC(), CheckStatusError, "prior failure"))
	done := make(chan store.Topic, 1)
	go func() {
		out, _ := sched.RunNowWithOptions(ctx, sc.ID, false)
		done <- out.Topic
	}()
	waitForFile(t, marker, 10*time.Second)
	second, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	mustOK(t, err)
	if second.Triggered || second.CheckResult == nil || second.CheckResult.Status != CheckStatusSkipped {
		t.Fatalf("expected overlap skip: %+v", second)
	}
	hist, err := st.GetSchedule(ctx, sc.ID)
	mustOK(t, err)
	if hist.LastCheckStatus != CheckStatusError || hist.LastCheckSummary != "prior failure" {
		t.Fatalf("history overwritten: %q/%q", hist.LastCheckStatus, hist.LastCheckSummary)
	}
	firstTopic := <-done
	eng.Wait()
	msgs, err := st.ListMessages(ctx, firstTopic.ID, 0)
	mustOK(t, err)
	if len(msgs) != 2 {
		t.Fatalf("expected schedule msg + one agent reply, got %d", len(msgs))
	}
}
func TestDeliveryPauseAndCancelKeepNewState(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		del  bool
	}{{"pause", false}, {"cancel", true}} {
		st, eng, sched := setupSchedulerTest(t)
		ctx := context.Background()
		id := "delivery-" + tc.name
		state := ScheduleCheckStatePath(st.Path(), id)
		sc := newStateSchedule(t, st, id, checkEnvScript("", state, "new-state"), store.ScheduleTopicNew, "")
		evCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
		defer unsub()
		eng.Broker().SetTap(func(_ string, ev engine.SSEEvent) {
			msg, ok := ev.Data.(store.Message)
			if ev.Type != "message_created" || !ok || msg.SenderType != store.SenderSchedule {
				return
			}
			if tc.del {
				_ = st.DeleteSchedule(ctx, sc.ID)
				sched.CancelRunningCheck(sc.ID, CheckCancelDeleted)
			} else {
				latest, err := st.GetSchedule(ctx, sc.ID)
				mustOK(t, err)
				latest.Enabled = false
				_, err = st.UpdateSchedule(ctx, latest)
				mustOK(t, err)
				sched.CancelRunningCheck(sc.ID, CheckCancelDisabled)
			}
		})
		out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
		mustOK(t, err)
		eng.Wait()
		if !out.Triggered || out.Topic.ID == "" || out.Message.ID == "" {
			t.Fatalf("delivered run must stay Triggered: %+v", out)
		}
		wantState(t, state, "new-state")
		if !tc.del {
			got := waitForScheduleStatus(t, ctx, st, evCh, sc.ID, "ok", 3*time.Second)
			if got.Enabled || got.LastStatus == "running" || got.LastTopicID != out.Topic.ID {
				t.Fatalf("paused run must settle: %+v", got)
			}
		} else if _, err := st.GetSchedule(ctx, sc.ID); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("cancel during delivery must delete schedule, err=%v", err)
		}
	}
}
