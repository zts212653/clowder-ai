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

// shellDumpEnvScript writes the injected protocol env values to path as
// dry=...|state=...|pending=... so tests can parse the real paths.
func shellDumpEnvScript(path string) string {
	if goruntime.GOOS == "windows" {
		return "Set-Content -Path '" + path + "' -Value ('dry=' + $env:CLOWDER_SCHEDULE_DRY_RUN + '|state=' + $env:CLOWDER_CHECK_STATE + '|pending=' + $env:CLOWDER_CHECK_PENDING)"
	}
	return "printf 'dry=%s|state=%s|pending=%s' \"$CLOWDER_SCHEDULE_DRY_RUN\" \"$CLOWDER_CHECK_STATE\" \"$CLOWDER_CHECK_PENDING\" > '" + path + "'"
}

// shellWriteEnvFile returns a snippet that writes content to the file named by
// the given environment variable.
func shellWriteEnvFile(envName, content string) string {
	if goruntime.GOOS == "windows" {
		return "Set-Content -Path $env:" + envName + " -Value '" + content + "'"
	}
	return "printf '%s' '" + content + "' > \"$" + envName + "\""
}

// shellCreatePendingAndMarker writes content to $CLOWDER_CHECK_PENDING, verifies
// the real file exists with that exact content, and only then writes marker. Any
// failure exits non-zero, so a marker can never appear without the pending file.
func shellCreatePendingAndMarker(content, marker string) string {
	if goruntime.GOOS == "windows" {
		c := strings.ReplaceAll(content, "'", "''")
		return "$pendingPath = $env:CLOWDER_CHECK_PENDING; $pendingOK = $false; " +
			"if ($pendingPath) { try { " +
			"Set-Content -Path $pendingPath -Value '" + c + "' -ErrorAction Stop; " +
			"$readBack = Get-Content -Raw -LiteralPath $pendingPath -ErrorAction Stop; " +
			"$pendingOK = ($null -ne $readBack) -and (Test-Path -LiteralPath $pendingPath) -and ($readBack.Trim() -eq '" + c + "') " +
			"} catch { $pendingOK = $false } }; " +
			"if (-not $pendingOK) { exit 3 }; " +
			"Set-Content -Path '" + marker + "' -Value 'created'"
	}
	c := strings.ReplaceAll(content, "'", "'\\''")
	return "pendingPath=\"$CLOWDER_CHECK_PENDING\"; if [ -z \"$pendingPath\" ]; then exit 3; fi; " +
		"printf '%s' '" + c + "' > \"$pendingPath\" || exit 3; " +
		"if [ ! -f \"$pendingPath\" ] || [ \"$(cat \"$pendingPath\")\" != '" + c + "' ]; then exit 3; fi; " +
		"printf 'created' > '" + marker + "'"
}

// shellMarkAndSleep writes marker and sleeps without exiting, so the test can
// cancel/disable the schedule mid-check.
func shellMarkAndSleep(marker string, sec int) string {
	if goruntime.GOOS == "windows" {
		return "Set-Content -Path '" + marker + "' -Value '1'; Start-Sleep -Seconds " + itoa(sec)
	}
	return "touch '" + marker + "'; sleep " + itoa(sec)
}

// shellDumpTrialEnv prints state=... to stdout and records dry/pending flags.
func shellDumpTrialEnv(dryMarker, pendingMarker string) string {
	if goruntime.GOOS == "windows" {
		return "Write-Output ('state=' + $env:CLOWDER_CHECK_STATE); " +
			"if ($env:CLOWDER_SCHEDULE_DRY_RUN) { Set-Content -Path '" + dryMarker + "' -Value 'set' } else { Set-Content -Path '" + dryMarker + "' -Value 'unset' }; " +
			"if ($env:CLOWDER_CHECK_PENDING) { Set-Content -Path '" + pendingMarker + "' -Value 'set' } else { Set-Content -Path '" + pendingMarker + "' -Value 'unset' }; exit 0"
	}
	return "printf 'state=%s\\n' \"$CLOWDER_CHECK_STATE\"; " +
		"if [ -n \"$CLOWDER_SCHEDULE_DRY_RUN\" ]; then printf 'set' > '" + dryMarker + "'; else printf 'unset' > '" + dryMarker + "'; fi; " +
		"if [ -n \"$CLOWDER_CHECK_PENDING\" ]; then printf 'set' > '" + pendingMarker + "'; else printf 'unset' > '" + pendingMarker + "'; fi; exit 0"
}

func readTextFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return strings.TrimSpace(string(raw))
}

func parseEnvDump(t *testing.T, path string) (dry, state, pending string) {
	t.Helper()
	raw := readTextFile(t, path)
	parts := strings.Split(raw, "|")
	if len(parts) != 3 {
		t.Fatalf("unexpected env dump %q", raw)
	}
	dry, ok := strings.CutPrefix(parts[0], "dry=")
	if !ok {
		t.Fatalf("unexpected dry field in %q", raw)
	}
	state, ok = strings.CutPrefix(parts[1], "state=")
	if !ok {
		t.Fatalf("unexpected state field in %q", raw)
	}
	pending, ok = strings.CutPrefix(parts[2], "pending=")
	if !ok {
		t.Fatalf("unexpected pending field in %q", raw)
	}
	return dry, state, pending
}

func assertPathNotExist(t *testing.T, path, what string) {
	t.Helper()
	if path == "" {
		t.Fatalf("%s: empty path", what)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s: expected missing path %s, stat err=%v", what, path, err)
	}
}

func assertCheckStateLocation(t *testing.T, statePath, expectedDir string) {
	t.Helper()
	if statePath == "" {
		t.Fatalf("state path must not be empty")
	}
	if filepath.Dir(statePath) != filepath.Join(expectedDir, checkStateDirName) {
		t.Fatalf("state path %s must live directly under <dataDir>/%s, dir=%s", statePath, checkStateDirName, filepath.Dir(statePath))
	}
}

// TestScheduleCheckStatePathDerivesFromStoreDir proves trial and formal checks share
// one store-derived state path under exactly one schedule-checks directory.
func TestScheduleCheckStatePathDerivesFromStoreDir(t *testing.T) {
	t.Parallel()
	dbDir := t.TempDir()
	dbPath := filepath.Join(dbDir, "clowder.db")
	statePath := ScheduleCheckStatePath(dbPath, "sched-1")
	if statePath != scheduleCheckStatePath(dbDir, "sched-1") {
		t.Fatalf("ScheduleCheckStatePath must match the per-schedule hash under dataDir: %s", statePath)
	}
	assertCheckStateLocation(t, statePath, dbDir)
	if got := ScheduleCheckStatePath(":memory:", "sched-1"); got != "" {
		t.Fatalf("in-memory store must have no state path, got %q", got)
	}
	if got := ScheduleCheckStatePath(dbPath, "  "); got != "" {
		t.Fatalf("empty schedule id must yield no state path, got %q", got)
	}
}

// TestRunCheckTrialEnvIsReadOnly proves the read-only trial path sets
// CLOWDER_SCHEDULE_DRY_RUN=1 and the explicit read-only state path, never provides
// CLOWDER_CHECK_PENDING, and creates no files.
func TestRunCheckTrialEnvIsReadOnly(t *testing.T) {
	ctx := context.Background()
	wd := t.TempDir()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "clowder.db")
	statePath := ScheduleCheckStatePath(dbPath, "sched-trial-1")

	dryMarker := filepath.Join(wd, "dry-seen")
	pendingMarker := filepath.Join(wd, "pending-seen")
	res := RunCheckWithState(ctx, store.Schedule{
		ID:              "sched-trial-1",
		Name:            "trial-readonly",
		CheckCmd:        shellDumpTrialEnv(dryMarker, pendingMarker),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	}, statePath)
	if res.Status != CheckStatusMatched {
		t.Fatalf("expected matched, got %+v", res)
	}
	if readTextFile(t, dryMarker) != "set" {
		t.Fatalf("trial run must set CLOWDER_SCHEDULE_DRY_RUN")
	}
	if readTextFile(t, pendingMarker) != "unset" {
		t.Fatalf("trial run must never provide CLOWDER_CHECK_PENDING")
	}
	if !strings.Contains(res.Stdout, "state="+statePath) {
		t.Fatalf("trial run must receive state path %q, got %q", statePath, res.Stdout)
	}
	assertCheckStateLocation(t, statePath, dataDir)
	assertPathNotExist(t, statePath, "trial state file")
}

// TestRunCheckTrialIgnoresHostProtocolEnv proves a host process that already has
// CLOWDER_CHECK_PENDING/CLOWDER_CHECK_STATE/CLOWDER_SCHEDULE_DRY_RUN set cannot leak
// its pending path or state path into a trial run.
func TestRunCheckTrialIgnoresHostProtocolEnv(t *testing.T) {
	ctx := context.Background()
	wd := t.TempDir()
	hostDir := t.TempDir()
	hostPending := filepath.Join(hostDir, "host-pending.json")
	t.Setenv("CLOWDER_CHECK_PENDING", hostPending)
	t.Setenv("CLOWDER_CHECK_STATE", filepath.Join(hostDir, "host-state.json"))
	t.Setenv("CLOWDER_SCHEDULE_DRY_RUN", "")

	statePath := ScheduleCheckStatePath(filepath.Join(t.TempDir(), "clowder.db"), "sched-host")
	envDump := filepath.Join(wd, "dump.txt")
	res := RunCheckWithState(ctx, store.Schedule{
		ID:              "sched-host",
		Name:            "trial-host-env",
		CheckCmd:        shellDumpEnvScript(envDump),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	}, statePath)
	if res.Status != CheckStatusMatched {
		t.Fatalf("expected matched, got %+v", res)
	}
	dry, state, pending := parseEnvDump(t, envDump)
	if dry != "1" {
		t.Fatalf("trial run must set CLOWDER_SCHEDULE_DRY_RUN=1, got %q", dry)
	}
	if state != statePath {
		t.Fatalf("trial run must use passed state path %q, got %q", statePath, state)
	}
	if pending != "" {
		t.Fatalf("host CLOWDER_CHECK_PENDING leaked into trial run: %q", pending)
	}
	assertPathNotExist(t, hostPending, "host pending file")
}

// TestFireScheduleFormalCheckEnvAndAtomicCommit proves a formal run receives the
// store-derived state path and a unique pending path in the same directory without
// the dry-run signal, and promotes the pending file atomically only after delivery.
func TestFireScheduleFormalCheckEnvAndAtomicCommit(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")

	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-v1", createdMarker)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "formal-env",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "do the thing",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !out.Triggered {
		t.Fatalf("expected formal run to trigger, got %+v", out)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	dry, statePath, pendingPath := parseEnvDump(t, envDump)
	if dry != "" {
		t.Fatalf("formal run must not set CLOWDER_SCHEDULE_DRY_RUN, got %q", dry)
	}
	expectedState := ScheduleCheckStatePath(st.Path(), sc.ID)
	if statePath != expectedState {
		t.Fatalf("formal run must receive store-derived state path %q, got %q", expectedState, statePath)
	}
	assertCheckStateLocation(t, statePath, filepath.Dir(st.Path()))
	if pendingPath == "" || strings.Contains(pendingPath, "*") || pendingPath == statePath {
		t.Fatalf("formal run must receive a concrete unique pending path, got %q", pendingPath)
	}
	if filepath.Dir(pendingPath) != filepath.Dir(statePath) {
		t.Fatalf("pending and state must share a directory: %s vs %s", pendingPath, statePath)
	}
	if got := readTextFile(t, statePath); got != "cooldown-v1" {
		t.Fatalf("unexpected promoted state content %q", got)
	}
	assertPathNotExist(t, pendingPath, "promoted pending file")
}

// TestFireScheduleFormalCheckIgnoresHostProtocolEnv proves a host process with
// CLOWDER_SCHEDULE_DRY_RUN=1 (and stale protocol vars) cannot contaminate a formal
// check run: the host values are stripped before mode-specific injection.
func TestFireScheduleFormalCheckIgnoresHostProtocolEnv(t *testing.T) {
	t.Setenv("CLOWDER_SCHEDULE_DRY_RUN", "1")
	hostDir := t.TempDir()
	hostPending := filepath.Join(hostDir, "host-pending.json")
	hostState := filepath.Join(hostDir, "host-state.json")
	t.Setenv("CLOWDER_CHECK_PENDING", hostPending)
	t.Setenv("CLOWDER_CHECK_STATE", hostState)

	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")

	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-host", createdMarker)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "formal-host-env",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "do the thing",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !out.Triggered {
		t.Fatalf("expected formal run to trigger, got %+v", out)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	dry, statePath, pendingPath := parseEnvDump(t, envDump)
	if dry != "" {
		t.Fatalf("formal run must strip host CLOWDER_SCHEDULE_DRY_RUN, got %q", dry)
	}
	if statePath != ScheduleCheckStatePath(st.Path(), sc.ID) || statePath == hostState {
		t.Fatalf("formal run must use store-derived state path, got %q", statePath)
	}
	if pendingPath == "" || pendingPath == hostPending {
		t.Fatalf("formal run must use its own pending path, got %q", pendingPath)
	}
	if got := readTextFile(t, statePath); got != "cooldown-host" {
		t.Fatalf("unexpected promoted state content %q", got)
	}
	assertPathNotExist(t, pendingPath, "promoted pending file")
	assertPathNotExist(t, hostPending, "host pending file")
}

// TestFireScheduleDeliveryFailureKeepsZeroWriteCooldown proves a failed delivery
// (missing reused topic) never commits the pending cooldown and removes the pending file.
func TestFireScheduleDeliveryFailureKeepsZeroWriteCooldown(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-should-not-commit", createdMarker)

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "delivery-fail",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "will fail",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"ghost-agent"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicReuse,
		TopicID:         "missing-reuse-topic",
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err == nil {
		t.Fatalf("expected delivery failure, got outcome %+v", out)
	}
	eng.Wait()
	if out.Triggered {
		t.Fatalf("failed delivery must not report Triggered=true")
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file before delivery")
	}
	_, statePath, pendingPath := parseEnvDump(t, envDump)
	if statePath != ScheduleCheckStatePath(st.Path(), sc.ID) {
		t.Fatalf("unexpected state path %q", statePath)
	}
	assertPathNotExist(t, statePath, "failed delivery cooldown state")
	assertPathNotExist(t, pendingPath, "failed delivery pending file")
	got, _ := st.GetSchedule(ctx, sc.ID)
	if got.LastStatus != "error" {
		t.Fatalf("expected schedule lastStatus=error, got %q", got.LastStatus)
	}
}

// TestFireScheduleCheckErrorTriggersRepairAndDoesNotCommitCooldown proves a broken
// check still self-heals by waking the configured agent (baseline e7bf006e behavior),
// while the pending cooldown is removed and never committed on a check error.
func TestFireScheduleCheckErrorTriggersRepairAndDoesNotCommitCooldown(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-error", createdMarker) + "; exit 2"

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "check-error-repair",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "normal patrol",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !out.Triggered || out.CheckResult == nil || out.CheckResult.Status != CheckStatusError {
		t.Fatalf("expected check error to trigger repair wake, got %+v", out)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	_, statePath, pendingPath := parseEnvDump(t, envDump)
	assertPathNotExist(t, statePath, "check error cooldown state")
	assertPathNotExist(t, pendingPath, "check error pending file")
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after check error repair wake")
	}
}

// TestFireScheduleConcurrentManualTriggerSerialized proves the runningChecks lock spans
// check + delivery + pending commit, and that an overlap skip does not overwrite the
// schedule's recorded check history.
func TestFireScheduleConcurrentManualTriggerSerialized(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	started := filepath.Join(wd, "started.json")
	release := filepath.Join(wd, "release.json")

	var script string
	if goruntime.GOOS == "windows" {
		script = "Set-Content -Path '" + started + "' -Value '1'; while (-not (Test-Path '" + release + "')) { Start-Sleep -Milliseconds 20 }; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "c1") + "; Write-Output 'hit'"
	} else {
		script = "printf '1' > '" + started + "'; while [ ! -f '" + release + "' ]; do sleep 0.02; done; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "c1") + "; printf 'hit\\n'"
	}

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "serialized-manual",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "once only",
		CheckCmd:        script,
		CheckTimeoutSec: 20,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateScheduleCheckState(ctx, sc.ID, time.Now().UTC(), CheckStatusError, "prior failure"); err != nil {
		t.Fatal(err)
	}

	type triggerResult struct {
		out RunOutcome
		err error
	}
	firstCh := make(chan triggerResult, 1)
	go func() {
		out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
		firstCh <- triggerResult{out: out, err: err}
	}()
	waitForFile(t, started, 15*time.Second)

	secondOut, secondErr := sched.RunNowWithOptions(ctx, sc.ID, false)
	if secondErr != nil {
		t.Fatalf("second trigger should be skipped without error, got %v", secondErr)
	}
	if secondOut.Triggered || secondOut.CheckResult == nil || secondOut.CheckResult.Status != CheckStatusSkipped || !strings.Contains(secondOut.CheckResult.Summary, "尚未结束") {
		t.Fatalf("second concurrent trigger must be skipped as overlap, got %+v", secondOut)
	}
	afterOverlap, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterOverlap.LastCheckStatus != CheckStatusError || afterOverlap.LastCheckSummary != "prior failure" {
		t.Fatalf("overlap skip must not overwrite check history, got status=%q summary=%q", afterOverlap.LastCheckStatus, afterOverlap.LastCheckSummary)
	}

	if err := os.WriteFile(release, []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	first := <-firstCh
	if first.err != nil {
		t.Fatalf("first trigger failed: %v", first.err)
	}
	if !first.out.Triggered {
		t.Fatalf("expected first trigger to deliver, got %+v", first.out)
	}
	eng.Wait()

	msgs, err := st.ListMessages(ctx, first.out.Topic.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	schedMsgs := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderSchedule {
			schedMsgs++
		}
	}
	if schedMsgs != 1 {
		t.Fatalf("expected exactly 1 delivered schedule message, got %d", schedMsgs)
	}
}

// TestFireScheduleCancelDuringDeliveryStillCountsAsDelivered proves a delete that
// lands while TriggerSchedule is in flight does not turn a delivered message into
// Triggered=false: delivery succeeded, pending is committed, lock released.
func TestFireScheduleCancelDuringDeliveryStillCountsAsDelivered(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-canceled", createdMarker)

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cancel-during-delivery",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "delivery already started",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	canceled := make(chan struct{}, 1)
	eng.Broker().SetTap(func(id string, ev engine.SSEEvent) {
		if ev.Type != "message_created" {
			return
		}
		if msg, ok := ev.Data.(store.Message); !ok || msg.SenderType != store.SenderSchedule {
			return
		}
		_ = st.DeleteSchedule(context.Background(), sc.ID)
		sched.CancelRunningCheck(sc.ID, CheckCancelDeleted)
		select {
		case canceled <- struct{}{}:
		default:
		}
	})

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	select {
	case <-canceled:
	default:
		t.Fatalf("test tap never observed the trigger message; cannot prove cancel path")
	}
	eng.Wait()
	if !out.Triggered || out.Topic.ID == "" || out.Message.ID == "" {
		t.Fatalf("delivery that already started must report Triggered=true, got %+v", out)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	_, statePath, pendingPath := parseEnvDump(t, envDump)
	if got := readTextFile(t, statePath); got != "cooldown-canceled" {
		t.Fatalf("unexpected promoted cooldown content %q", got)
	}
	assertPathNotExist(t, pendingPath, "pending file after delivery cancel")
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after delivery")
	}
}

// TestFireSchedulePauseDuringDeliverySettlesNotStuckRunning proves pausing a schedule
// while TriggerSchedule is in flight still records the delivered run and settles out
// of lastStatus=running once the topic completes.
func TestFireSchedulePauseDuringDeliverySettlesNotStuckRunning(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-paused", createdMarker)

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "pause-during-delivery",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "delivered then paused",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	paused := make(chan struct{}, 1)
	eng.Broker().SetTap(func(id string, ev engine.SSEEvent) {
		if ev.Type != "message_created" {
			return
		}
		if msg, ok := ev.Data.(store.Message); !ok || msg.SenderType != store.SenderSchedule {
			return
		}
		latest, gErr := st.GetSchedule(context.Background(), sc.ID)
		if gErr == nil {
			latest.Enabled = false
			latest.NextRunAt = nil
			_, _ = st.UpdateSchedule(context.Background(), latest)
		}
		sched.CancelRunningCheck(sc.ID, CheckCancelDisabled)
		select {
		case paused <- struct{}{}:
		default:
		}
	})

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	select {
	case <-paused:
	default:
		t.Fatalf("test tap never observed the trigger message; cannot prove pause path")
	}
	eng.Wait()
	if !out.Triggered || out.Topic.ID == "" || out.Message.ID == "" {
		t.Fatalf("delivered run paused mid-flight must remain Triggered=true, got %+v", out)
	}
	deadline := time.Now().Add(3 * time.Second)
	var got store.Schedule
	for {
		got, err = st.GetSchedule(ctx, sc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.LastStatus != "running" || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got.LastStatus == "running" {
		t.Fatalf("paused-during-delivery run must settle out of running, got %+v", got)
	}
	if got.LastTopicID != out.Topic.ID {
		t.Fatalf("delivered run must persist lastTopicId=%s, got %q", out.Topic.ID, got.LastTopicID)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	_, statePath, pendingPath := parseEnvDump(t, envDump)
	if gotState := readTextFile(t, statePath); gotState != "cooldown-paused" {
		t.Fatalf("unexpected promoted cooldown content %q", gotState)
	}
	assertPathNotExist(t, pendingPath, "pending file after paused delivery")
}

// TestFireSchedulePromoteFailureKeepsTriggered proves a failed atomic promote still
// reports Triggered=true and keeps the delivered message, cleans the pending file,
// and releases the lock without re-delivering.
func TestFireSchedulePromoteFailureKeepsTriggered(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-v1", createdMarker)

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "promote-fail",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "deliver once even if promote fails",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Make the state target a directory so the same-directory atomic replace fails
	// after delivery.
	statePath := ScheduleCheckStatePath(st.Path(), sc.ID)
	if err := os.MkdirAll(statePath, 0o755); err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("promote failure must not turn delivery into an error, got %v", err)
	}
	eng.Wait()
	if !out.Triggered || out.Topic.ID == "" || out.Message.ID == "" {
		t.Fatalf("promote failure must keep Triggered=true and delivered message, got %+v", out)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	_, dumpState, pendingPath := parseEnvDump(t, envDump)
	if dumpState != statePath {
		t.Fatalf("expected state path %q, got %q", statePath, dumpState)
	}
	assertPathNotExist(t, pendingPath, "pending file after failed promote")
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after promote failure")
	}
	msgs, listErr := st.ListMessages(ctx, out.Topic.ID, 0)
	if listErr != nil {
		t.Fatal(listErr)
	}
	if len(msgs) == 0 {
		t.Fatalf("expected delivered message to remain in topic")
	}
}

// TestPrepareCheckEnvUniquePerRun proves two runs allocate distinct pending paths
// directly under the single schedule-checks directory shared with the state file.
func TestPrepareCheckEnvUniquePerRun(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	state1, pending1, err := sched.prepareCheckEnv("same-schedule")
	if err != nil {
		t.Fatal(err)
	}
	state2, pending2, err := sched.prepareCheckEnv("same-schedule")
	if err != nil {
		t.Fatal(err)
	}
	if state1 != state2 {
		t.Fatalf("state path should be deterministic per schedule: %s vs %s", state1, state2)
	}
	if pending1 == pending2 {
		t.Fatalf("pending path must be unique per run: %s", pending1)
	}
	assertCheckStateLocation(t, state1, filepath.Dir(st.Path()))
	if filepath.Dir(pending1) != filepath.Dir(state1) || filepath.Dir(pending2) != filepath.Dir(state2) {
		t.Fatalf("pending files must live next to the state file")
	}
}

// TestFireScheduleTimeoutDuringCheckReleasesLockAndPending proves a check timeout
// wakes the repair agent (baseline self-heal), cleans this run's pending file, never
// commits the cooldown, and releases the lock.
func TestFireScheduleTimeoutDuringCheckReleasesLockAndPending(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-timeout", createdMarker) + "; " + shellSleepSec(20) + "; exit 0"

	timeoutSec := 4
	if goruntime.GOOS == "windows" {
		timeoutSec = 10
	}
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "timeout-check",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "timeout should wake repair",
		CheckCmd:        script,
		CheckTimeoutSec: timeoutSec,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("timeout should be recorded as check error without run error, got %v", err)
	}
	eng.Wait()
	if out.CheckResult == nil || !out.CheckResult.TimedOut || out.CheckResult.Status != CheckStatusError {
		t.Fatalf("expected timed-out error check result, got %+v", out)
	}
	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file before timing out")
	}
	_, statePath, pendingPath := parseEnvDump(t, envDump)
	assertPathNotExist(t, statePath, "timeout cooldown state")
	assertPathNotExist(t, pendingPath, "timeout pending file")
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after check timeout")
	}
}

// TestFireScheduleDisableDuringCheckReleasesLockAndPending proves disabling the
// schedule mid-check cancels it, removes the exact pending file, and releases the lock.
func TestFireScheduleDisableDuringCheckReleasesLockAndPending(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	marker := filepath.Join(wd, "disable.marker")
	envDump := filepath.Join(wd, "env.txt")
	createdMarker := filepath.Join(wd, "created.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellCreatePendingAndMarker("cooldown-disabled", createdMarker) + "; " + shellMarkAndSleep(marker, 20)

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "disable-check",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "should not wake",
		CheckCmd:        script,
		CheckTimeoutSec: 25,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = sched.RunNowWithOptions(ctx, sc.ID, false)
	}()
	waitForFile(t, marker, 15*time.Second)

	latest, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	latest.Enabled = false
	latest.NextRunAt = nil
	if _, err := st.UpdateSchedule(ctx, latest); err != nil {
		t.Fatal(err)
	}
	if !sched.CancelRunningCheck(sc.ID, CheckCancelDisabled) {
		t.Fatalf("expected active check to be canceled")
	}
	<-done
	eng.Wait()

	if readTextFile(t, createdMarker) != "created" {
		t.Fatalf("check script must have created the pending file")
	}
	_, statePath, pendingPath := parseEnvDump(t, envDump)
	assertPathNotExist(t, statePath, "disabled check cooldown state")
	assertPathNotExist(t, pendingPath, "disabled check pending file")
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after disable cancel")
	}
}
