package scheduler

import (
	"context"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func shellEchoExit(msg string, code int) string {
	if goruntime.GOOS == "windows" {
		if msg == "" {
			return "exit " + itoa(code)
		}
		return "Write-Output '" + msg + "'; exit " + itoa(code)
	}
	if msg == "" {
		return "exit " + itoa(code)
	}
	return "printf '%s\\n' '" + msg + "'; exit " + itoa(code)
}

func shellStderrExit(msg string, code int) string {
	if goruntime.GOOS == "windows" {
		return "[Console]::Error.WriteLine('" + msg + "'); exit " + itoa(code)
	}
	return "printf '%s\\n' '" + msg + "' >&2; exit " + itoa(code)
}

func shellSleepSec(sec int) string {
	if goruntime.GOOS == "windows" {
		return "Start-Sleep -Seconds " + itoa(sec)
	}
	return "sleep " + itoa(sec)
}

func shellMarkerSleepHit(marker string, sec int) string {
	if goruntime.GOOS == "windows" {
		escaped := strings.ReplaceAll(marker, "'", "''")
		return "Set-Content -Path '" + escaped + "' -Value '1'; Start-Sleep -Seconds " + itoa(sec) + "; Write-Output 'hit'; exit 0"
	}
	escaped := strings.ReplaceAll(marker, "'", "'\\''")
	return "touch '" + escaped + "'; sleep " + itoa(sec) + "; printf 'hit\\n'; exit 0"
}

func waitForFile(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for marker file %s", path)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func TestRunCheckExitCodeContract(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	wd := t.TempDir()

	// 1. exit 0 -> matched with stdout
	res := RunCheck(ctx, store.Schedule{
		Name:            "match-test",
		CheckCmd:        shellEchoExit("ALERT: build failed", 0),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusMatched || res.ExitCode != 0 || res.Stdout != "ALERT: build failed" {
		t.Fatalf("expected matched exit 0, got %+v", res)
	}
	wantWD := procutil.CanonicalPath(wd)
	if res.WorkingDir != wantWD {
		t.Fatalf("expected workingDir %q, got %q", wantWD, res.WorkingDir)
	}

	// 2. exit 1 -> skipped
	res = RunCheck(ctx, store.Schedule{
		Name:            "skip-test",
		CheckCmd:        shellEchoExit("nothing new", 1),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusSkipped || res.ExitCode != 1 {
		t.Fatalf("expected skipped exit 1, got %+v", res)
	}

	// 3. exit 2 -> error with stderr
	res = RunCheck(ctx, store.Schedule{
		Name:            "err-test",
		CheckCmd:        shellStderrExit("syntax oops", 2),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusError || res.ExitCode != 2 || !strings.Contains(res.Summary, "syntax oops") {
		t.Fatalf("expected error exit 2 with stderr summary, got %+v", res)
	}

	// 4. timeout -> error + timedOut
	res = RunCheck(ctx, store.Schedule{
		Name:            "timeout-test",
		CheckCmd:        shellSleepSec(5),
		CheckTimeoutSec: 1,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusError || !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected timeout error, got %+v", res)
	}

	// 5. large stdout gets cleanly truncated without blocking
	bigCmd := "head -c 24000 /dev/zero | tr '\\0' 'x'"
	if goruntime.GOOS == "windows" {
		bigCmd = "Write-Output ('x' * 24000)"
	}
	res = RunCheck(ctx, store.Schedule{
		Name:            "truncate-test",
		CheckCmd:        bigCmd,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusMatched || !res.Truncated || !strings.Contains(res.Stdout, "已截断") {
		t.Fatalf("expected truncated matched output, got status=%s truncated=%v len=%d", res.Status, res.Truncated, len(res.Stdout))
	}
}

func TestSchedulerConditionalTriggerAndOutputInjection(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	// A. Condition exit 1 -> silent skip, no topic or message created, LastRunAt stays nil.
	skipSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-skip",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "排查告警",
		CheckCmd:        shellEchoExit("all clear", 1),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outSkip, err := sched.RunNowWithOptions(ctx, skipSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if outSkip.Triggered || outSkip.CheckResult == nil || outSkip.CheckResult.Status != CheckStatusSkipped {
		t.Fatalf("expected skipped outcome, got %+v", outSkip)
	}
	gotSkip, _ := st.GetSchedule(ctx, skipSched.ID)
	if gotSkip.LastRunAt != nil || gotSkip.TopicID != "" || gotSkip.LastCheckStatus != CheckStatusSkipped {
		t.Fatalf("skipped check must not wake or create topic: %+v", gotSkip)
	}

	// Force run bypasses check and wakes agent.
	outForce, err := sched.RunNowWithOptions(ctx, skipSched.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outForce.Triggered || outForce.Topic.ID == "" {
		t.Fatalf("expected force run to trigger topic, got %+v", outForce)
	}

	// B. Condition exit 2 -> check error, wakes agent to diagnose and repair script (not original prompt).
	errSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-err",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "排查告警",
		CheckCmd:        shellStderrExit("bad command", 2),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outErr, err := sched.RunNowWithOptions(ctx, errSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outErr.Triggered || outErr.CheckResult == nil || outErr.CheckResult.Status != CheckStatusError {
		t.Fatalf("expected check error to trigger repair wake, got %+v", outErr)
	}
	if outErr.Topic.ID == "" || outErr.Message.SenderType != store.SenderSchedule {
		t.Fatalf("expected schedule repair message in topic, got %+v", outErr)
	}
	if strings.Contains(outErr.Message.Content, "排查告警") || !strings.Contains(outErr.Message.Content, "前置条件脚本执行失败") {
		t.Fatalf("expected repair prompt instead of original prompt, got %q", outErr.Message.Content)
	}
	if outErr.Message.ScheduleMeta == nil || !strings.Contains(outErr.Message.ScheduleMeta.CheckOutput, "bad command") {
		t.Fatalf("expected stderr attached in ScheduleMeta.CheckOutput, got %+v", outErr.Message.ScheduleMeta)
	}
	gotErr, _ := st.GetSchedule(ctx, errSched.ID)
	if gotErr.LastRunAt == nil || gotErr.LastCheckStatus != CheckStatusError || gotErr.TopicID != outErr.Topic.ID {
		t.Fatalf("expected repair wake to record run and bind topic while keeping check error status: %+v", gotErr)
	}

	// C. Condition exit 0 (no placeholder) -> wakes agent, attaches CheckOutput to ScheduleMeta.
	matchSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-match-attach",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "请分析异常原因",
		CheckCmd:        shellEchoExit("disk usage 95%", 0),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outMatch, err := sched.RunNowWithOptions(ctx, matchSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outMatch.Triggered || outMatch.Message.Content != "请分析异常原因" {
		t.Fatalf("unexpected match message content: %+v", outMatch.Message)
	}
	if outMatch.Message.ScheduleMeta == nil || outMatch.Message.ScheduleMeta.CheckOutput != "disk usage 95%" {
		t.Fatalf("expected ScheduleMeta.CheckOutput attached, got %+v", outMatch.Message.ScheduleMeta)
	}

	// D. Condition exit 0 with {{check_output}} placeholder -> inline replacement, no duplicate meta output.
	tplSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-match-inline",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "发现待审 PR：\n{{check_output}}\n请立刻审校。",
		CheckCmd:        shellEchoExit("PR #42 fix auth", 0),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outTpl, err := sched.RunNowWithOptions(ctx, tplSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outTpl.Triggered || outTpl.Message.Content != "发现待审 PR：\nPR #42 fix auth\n请立刻审校。" {
		t.Fatalf("unexpected inline rendered prompt: %q", outTpl.Message.Content)
	}
	if outTpl.Message.ScheduleMeta != nil && outTpl.Message.ScheduleMeta.CheckOutput != "" {
		t.Fatalf("expected empty meta CheckOutput when inline placeholder used, got %q", outTpl.Message.ScheduleMeta.CheckOutput)
	}

	// E. Tick with due conditional schedule (exit 1) advances nextRunAt without creating messages.
	now := time.Date(2026, 12, 19, 11, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })
	due := now.Add(-10 * time.Second)
	tickSkip, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "tick-cond-skip",
		CronExpr:        "0 * * * *",
		Timezone:        "UTC",
		Prompt:          "不应触发",
		CheckCmd:        shellEchoExit("", 1),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
		NextRunAt:       &due,
	})
	if err != nil {
		t.Fatal(err)
	}
	sched.tick(ctx)
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		cur, _ := st.GetSchedule(ctx, tickSkip.ID)
		if cur.LastCheckStatus == CheckStatusSkipped {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	cur, _ := st.GetSchedule(ctx, tickSkip.ID)
	if cur.LastCheckStatus != CheckStatusSkipped || cur.LastRunAt != nil || cur.TopicID != "" {
		t.Fatalf("expected tick conditional skip with no wake, got %+v", cur)
	}
}

func TestValidateProjectPaths(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	subDir := filepath.Join(home, "repo-a")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	otherDir := t.TempDir()
	filePath := filepath.Join(otherDir, "not-a-dir.txt")
	if err := os.WriteFile(filePath, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	missingDir := filepath.Join(otherDir, "no-such-dir-xyz")

	// Empty or whitespace-only -> nil, nil
	if got, err := ValidateProjectPaths(nil); err != nil || got != nil {
		t.Fatalf("empty paths: got (%v, %v), want (nil, nil)", got, err)
	}
	if got, err := ValidateProjectPaths([]string{"", "   "}); err != nil || got != nil {
		t.Fatalf("blank paths: got (%v, %v), want (nil, nil)", got, err)
	}

	// Expands ~, cleans, and deduplicates preserving order
	got, err := ValidateProjectPaths([]string{"  ", "~/repo-a", subDir + string(filepath.Separator), otherDir})
	if err != nil {
		t.Fatalf("expected valid paths, got err: %v", err)
	}
	wantSubDir := procutil.CanonicalPath(subDir)
	wantOtherDir := procutil.CanonicalPath(otherDir)
	if len(got) != 2 || got[0] != wantSubDir || got[1] != wantOtherDir {
		t.Fatalf("unexpected normalized paths: %v (want [%q %q])", got, wantSubDir, wantOtherDir)
	}

	// Missing directory -> error citing path
	if _, err := ValidateProjectPaths([]string{missingDir}); err == nil || !strings.Contains(err.Error(), "不存在") || !strings.Contains(err.Error(), missingDir) {
		t.Fatalf("expected missing dir error, got: %v", err)
	}

	// Mixed valid + missing -> error citing missing dir
	if _, err := ValidateProjectPaths([]string{subDir, missingDir}); err == nil || !strings.Contains(err.Error(), "不存在") || !strings.Contains(err.Error(), missingDir) {
		t.Fatalf("expected error on mixed valid+missing paths, got: %v", err)
	}

	// Regular file -> not a directory error
	if _, err := ValidateProjectPaths([]string{filePath}); err == nil || !strings.Contains(err.Error(), "不是文件夹") {
		t.Fatalf("expected not-a-dir error, got: %v", err)
	}

	// Bare relative dot -> invalid path error
	if _, err := ValidateProjectPaths([]string{"."}); err == nil || !strings.Contains(err.Error(), "无效") {
		t.Fatalf("expected invalid dot path error, got: %v", err)
	}
}

func TestRunCheckMissingProjectDirDoesNotFallbackToHome(t *testing.T) {
	ctx := context.Background()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	missingDir := filepath.Join(t.TempDir(), "no-such-dir-xyz")
	markerFile := filepath.Join(home, "should-not-exist.marker")
	touchCmd := "printf ran > '" + markerFile + "'; pwd"
	if goruntime.GOOS == "windows" {
		touchCmd = "Set-Content -Path '" + markerFile + "' -Value 'ran'; (Get-Location).Path"
	}

	// 1. Explicit non-existent projectPath must NOT fall back to home or run the script.
	res := RunCheck(ctx, store.Schedule{
		Name:            "missing-dir-check",
		CheckCmd:        touchCmd,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{missingDir},
	})
	if res.Status != CheckStatusError || res.ExitCode != -1 || res.WorkingDir != "" {
		t.Fatalf("expected error without workingDir, got %+v", res)
	}
	if !strings.Contains(res.Summary, "不存在") || !strings.Contains(res.Summary, missingDir) {
		t.Fatalf("expected summary citing missing dir %q, got %q", missingDir, res.Summary)
	}
	if _, err := os.Stat(markerFile); !os.IsNotExist(err) {
		t.Fatalf("check script must not execute when configured directory is missing (marker err=%v)", err)
	}

	// 2. Regular file as projectPath also fails without running script.
	regularFile := filepath.Join(t.TempDir(), "file.txt")
	if err := os.WriteFile(regularFile, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	resFile := RunCheck(ctx, store.Schedule{
		Name:            "file-dir-check",
		CheckCmd:        touchCmd,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{regularFile},
	})
	if resFile.Status != CheckStatusError || !strings.Contains(resFile.Summary, "不是文件夹") {
		t.Fatalf("expected not-a-dir check error, got %+v", resFile)
	}
	if _, err := os.Stat(markerFile); !os.IsNotExist(err) {
		t.Fatalf("check script must not execute when projectPath is a file")
	}

	// 3. Empty / whitespace-only projectPaths preserves default home-dir fallback.
	pwdCmd := "pwd"
	if goruntime.GOOS == "windows" {
		pwdCmd = "(Get-Location).Path"
	}
	resDefault := RunCheck(ctx, store.Schedule{
		Name:            "default-home-check",
		CheckCmd:        pwdCmd,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{"", "   "},
	})
	if resDefault.Status != CheckStatusMatched || resDefault.WorkingDir != home {
		t.Fatalf("expected default home dir %q when projectPaths empty, got %+v", home, resDefault)
	}
}

func TestRunCheckCancelDistinguishedFromTimeoutAndError(t *testing.T) {
	t.Parallel()
	wd := t.TempDir()
	marker := filepath.Join(wd, "started")
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	resCh := make(chan CheckResult, 1)
	go func() {
		resCh <- RunCheck(runCtx, store.Schedule{
			Name:            "cancel-test",
			CheckCmd:        shellMarkerSleepHit(marker, 10),
			CheckTimeoutSec: 20,
			ProjectPaths:    []string{wd},
		})
	}()

	waitForFile(t, marker, 15*time.Second)
	start := time.Now()
	cancel()

	select {
	case res := <-resCh:
		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("expected canceled check to terminate promptly, took %v", elapsed)
		}
		if res.Status != CheckStatusSkipped || res.TimedOut || res.ExitCode != -1 || !strings.Contains(res.Summary, "已取消") {
			t.Fatalf("expected skipped canceled check result, got %+v", res)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("timed out waiting for canceled RunCheck to return")
	}
}

func TestSchedulerCancelDuringCheckBlocksWakeForTickAndManual(t *testing.T) {
	t.Parallel()
	t.Run("tick delete mid-check cancels process and creates no topic", func(t *testing.T) {
		st, eng, sched := setupSchedulerTest(t)
		ctx := context.Background()
		wd := t.TempDir()
		marker := filepath.Join(wd, "tick-delete.marker")

		now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
		sched.setNowFn(func() time.Time { return now })
		due := now.Add(-10 * time.Second)
		sc, err := st.CreateSchedule(ctx, store.Schedule{
			Name:            "tick-delete-race",
			CronExpr:        "0 * * * *",
			Timezone:        "UTC",
			Prompt:          "should not wake",
			CheckCmd:        shellMarkerSleepHit(marker, 10),
			CheckTimeoutSec: 20,
			AgentIDs:        []string{"mock"},
			ProjectPaths:    []string{wd},
			TopicMode:       store.ScheduleTopicNew,
			Enabled:         true,
			NextRunAt:       &due,
		})
		if err != nil {
			t.Fatal(err)
		}

		sched.tick(ctx)
		waitForFile(t, marker, 15*time.Second)
		start := time.Now()

		if err := st.DeleteSchedule(ctx, sc.ID); err != nil {
			t.Fatal(err)
		}
		if !sched.CancelRunningCheck(sc.ID, CheckCancelDeleted) {
			t.Fatal("expected active running check to be canceled")
		}
		sched.waitPendingFires()
		eng.Wait()

		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("expected tick delete cancel to terminate promptly, took %v", elapsed)
		}
		topics, err := st.ListTopics(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(topics) != 0 {
			t.Fatalf("expected 0 topics after deleting schedule mid-check, got %+v", topics)
		}
		if _, err := st.GetSchedule(ctx, sc.ID); err != store.ErrNotFound {
			t.Fatalf("expected deleted schedule to remain absent, got err=%v", err)
		}
	})

	t.Run("tick disable mid-check cancels process and records skipped", func(t *testing.T) {
		st, eng, sched := setupSchedulerTest(t)
		ctx := context.Background()
		wd := t.TempDir()
		marker := filepath.Join(wd, "tick-disable.marker")

		now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
		sched.setNowFn(func() time.Time { return now })
		due := now.Add(-10 * time.Second)
		sc, err := st.CreateSchedule(ctx, store.Schedule{
			Name:            "tick-disable-race",
			CronExpr:        "0 * * * *",
			Timezone:        "UTC",
			Prompt:          "should not wake",
			CheckCmd:        shellMarkerSleepHit(marker, 10),
			CheckTimeoutSec: 20,
			AgentIDs:        []string{"mock"},
			ProjectPaths:    []string{wd},
			TopicMode:       store.ScheduleTopicNew,
			Enabled:         true,
			NextRunAt:       &due,
		})
		if err != nil {
			t.Fatal(err)
		}

		sched.tick(ctx)
		waitForFile(t, marker, 15*time.Second)
		start := time.Now()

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
			t.Fatal("expected active running check to be canceled")
		}
		sched.waitPendingFires()
		eng.Wait()

		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("expected tick disable cancel to terminate promptly, took %v", elapsed)
		}
		topics, err := st.ListTopics(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(topics) != 0 {
			t.Fatalf("expected 0 topics after pausing schedule mid-check, got %+v", topics)
		}
		got, err := st.GetSchedule(ctx, sc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.Enabled || got.LastCheckStatus != CheckStatusSkipped || !strings.Contains(got.LastCheckSummary, "已暂停") || got.LastStatus != "" || got.LastTopicID != "" {
			t.Fatalf("unexpected schedule state after mid-check pause: %+v", got)
		}
	})

	t.Run("paused schedule manual RunNow still executes normally", func(t *testing.T) {
		st, eng, sched := setupSchedulerTest(t)
		ctx := context.Background()
		wd := t.TempDir()

		sc, err := st.CreateSchedule(ctx, store.Schedule{
			Name:            "paused-manual-ok",
			CronExpr:        "0 * * * *",
			Timezone:        "UTC",
			Prompt:          "manual run on paused schedule",
			CheckCmd:        shellEchoExit("manual-hit", 0),
			CheckTimeoutSec: 10,
			AgentIDs:        []string{"mock"},
			ProjectPaths:    []string{wd},
			TopicMode:       store.ScheduleTopicNew,
			Enabled:         false,
		})
		if err != nil {
			t.Fatal(err)
		}

		out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		if !out.Triggered || out.Topic.ID == "" || out.Message.ID == "" {
			t.Fatalf("expected manual RunNow on already-paused schedule to wake, got %+v", out)
		}
	})

	t.Run("no checkCmd still guards against deleted or disabled before wake", func(t *testing.T) {
		st, eng, sched := setupSchedulerTest(t)
		ctx := context.Background()

		sc, err := st.CreateSchedule(ctx, store.Schedule{
			Name:      "no-check-deleted",
			CronExpr:  "0 * * * *",
			Timezone:  "UTC",
			Prompt:    "should not fire after delete",
			AgentIDs:  []string{"mock"},
			TopicMode: store.ScheduleTopicNew,
			Enabled:   true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := st.DeleteSchedule(ctx, sc.ID); err != nil {
			t.Fatal(err)
		}
		out, err := sched.fireSchedule(ctx, sc, false, false, time.Now().UTC())
		if err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		if out.Triggered || out.CheckResult == nil || out.CheckResult.Status != CheckStatusSkipped || !strings.Contains(out.CheckResult.Summary, "已删除") {
			t.Fatalf("expected deleted schedule without checkCmd to skip wake, got %+v", out)
		}
		if topics, _ := st.ListTopics(ctx); len(topics) != 0 {
			t.Fatalf("expected 0 topics created, got %d", len(topics))
		}

		scPaused, err := st.CreateSchedule(ctx, store.Schedule{
			Name:      "no-check-paused",
			CronExpr:  "0 * * * *",
			Timezone:  "UTC",
			Prompt:    "should not fire on auto tick when paused",
			AgentIDs:  []string{"mock"},
			TopicMode: store.ScheduleTopicNew,
			Enabled:   true,
		})
		if err != nil {
			t.Fatal(err)
		}
		disabled := scPaused
		disabled.Enabled = false
		if _, err := st.UpdateSchedule(ctx, disabled); err != nil {
			t.Fatal(err)
		}
		outPaused, err := sched.fireSchedule(ctx, scPaused, false, true, time.Now().UTC())
		if err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		if outPaused.Triggered || outPaused.CheckResult == nil || outPaused.CheckResult.Status != CheckStatusSkipped || !strings.Contains(outPaused.CheckResult.Summary, "已暂停") {
			t.Fatalf("expected paused schedule to skip wake, got %+v", outPaused)
		}
		if topics, _ := st.ListTopics(ctx); len(topics) != 0 {
			t.Fatalf("expected 0 topics created for paused schedule, got %d", len(topics))
		}
	})
}

func TestRunCheckBrokenScriptClassifiedAsError(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	wd := t.TempDir()

	// 1. Missing command must be CheckStatusError on both Windows (PowerShell exit 1) and Unix (exit 127).
	resMissing := RunCheck(ctx, store.Schedule{
		Name:            "missing-cmd",
		CheckCmd:        "clowder_nonexistent_cmd_xyz_98765",
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if resMissing.Status != CheckStatusError {
		t.Fatalf("expected missing command to be CheckStatusError, got %+v", resMissing)
	}

	// 2. Broken syntax must be CheckStatusError and strip PowerShell location framing in summary.
	brokenSyntax := "if [ ; then"
	if goruntime.GOOS == "windows" {
		brokenSyntax = "if (1 -eq 1 { Write-Output hi }"
	}
	resSyntax := RunCheck(ctx, store.Schedule{
		Name:            "syntax-err",
		CheckCmd:        brokenSyntax,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if resSyntax.Status != CheckStatusError {
		t.Fatalf("expected syntax error to be CheckStatusError, got %+v", resSyntax)
	}
	if goruntime.GOOS == "windows" && strings.Contains(strings.ToLower(resSyntax.Summary), "at line:") {
		t.Fatalf("expected summary to skip PowerShell location line, got %q", resSyntax.Summary)
	}

	// 3. Explicit exit 1 with plain stderr message stays skipped (no false positive).
	resPlainSkip := RunCheck(ctx, store.Schedule{
		Name:            "plain-skip",
		CheckCmd:        shellStderrExit("still waiting for build", 1),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if resPlainSkip.Status != CheckStatusSkipped || resPlainSkip.ExitCode != 1 {
		t.Fatalf("expected intentional exit 1 to stay skipped, got %+v", resPlainSkip)
	}

	// 4. Cross-platform unit coverage of exit-1 classification helper.
	if !isShellExecutionFailureOnExitOne("", "Error: Cannot find module '/tmp/missing.js'\n") {
		t.Fatalf("expected missing node module on exit 1 to classify as execution failure")
	}
	if !isShellExecutionFailureOnExitOne("", "At line:1 char:5\n+ foo\n+ ~~~\nUnexpected token\n    + CategoryInfo          : ParserError\n    + FullyQualifiedErrorId : UnexpectedToken") {
		t.Fatalf("expected PowerShell ErrorRecord on exit 1 to classify as execution failure")
	}
	if isShellExecutionFailureOnExitOne("no updates", "warning: deprecated flag") {
		t.Fatalf("expected benign warning with stdout on exit 1 to remain skipped")
	}
	gotLine := firstMeaningfulCheckErrorLine("At line:1 char:109\n+ ... if [ -f foo\n+        ~\nMissing '(' after 'if' in if statement.\n", 120)
	if gotLine != "Missing '(' after 'if' in if statement." {
		t.Fatalf("unexpected meaningful error line: %q", gotLine)
	}
}

func TestScheduleCheckFailureWakesAgentEveryTimeAndFallsBackWhenNoAgent(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "子话题定时巡检", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "broken-precheck",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "正常巡检业务",
		CheckCmd:        "clowder_nonexistent_cmd_xyz_98765",
		CheckTimeoutSec: 20,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		TopicID:         tp.ID,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. First failure: wakes the agent in the bound topic to repair the script (no TopicError Inbox interruption).
	out1, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !out1.Triggered || out1.CheckResult == nil || out1.CheckResult.Status != CheckStatusError {
		t.Fatalf("expected check error to wake agent on first run, got %+v", out1)
	}
	if !strings.Contains(out1.Message.Content, sc.ID) || !strings.Contains(out1.Message.Content, "clowder_nonexistent_cmd_xyz_98765") {
		t.Fatalf("expected repair message to contain schedule ID and checkCmd, got %q", out1.Message.Content)
	}
	if !strings.Contains(out1.Message.Content, "clowder schedule test "+sc.ID) {
		t.Fatalf("expected repair message to guide verification with clowder schedule test, got %q", out1.Message.Content)
	}
	if out1.Message.ScheduleMeta == nil || strings.TrimSpace(out1.Message.ScheduleMeta.CheckOutput) == "" {
		t.Fatalf("expected diagnostic output in ScheduleMeta.CheckOutput, got %+v", out1.Message.ScheduleMeta)
	}
	tp1, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tp1.Status != store.TopicIdle {
		t.Fatalf("expected topic to settle back to TopicIdle after agent repair turn, got %s (%q)", tp1.Status, tp1.StatusNote)
	}

	// 2. Repeating identical failure STILL wakes the agent again (no first-failure-only suppression).
	out2, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !out2.Triggered || out2.CheckResult == nil || out2.CheckResult.Status != CheckStatusError {
		t.Fatalf("expected repeated check failure to also wake agent, got %+v", out2)
	}
	if out2.Message.ID == out1.Message.ID {
		t.Fatalf("expected a new repair message on repeated failure")
	}
	msgsAfter2, _ := st.ListMessages(ctx, tp.ID, 0)
	schedMsgCount := 0
	agentReplyCount := 0
	for _, m := range msgsAfter2 {
		if m.SenderType == store.SenderSchedule {
			schedMsgCount++
		}
		if m.SenderType == store.SenderAgent {
			agentReplyCount++
		}
	}
	if schedMsgCount != 2 || agentReplyCount != 2 {
		t.Fatalf("expected 2 repair triggers and 2 agent replies, got sched=%d agent=%d", schedMsgCount, agentReplyCount)
	}

	// 3. ScheduleTopicNew mode also wakes the agent in a new topic to repair the script.
	topicsBefore, _ := st.ListTopics(ctx)
	newModeSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "new-mode-err",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "排查异常",
		CheckCmd:        shellStderrExit("oops", 2),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outNew, err := sched.RunNowWithOptions(ctx, newModeSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outNew.Triggered || outNew.Topic.ID == "" {
		t.Fatalf("expected ScheduleTopicNew check error to wake agent in new topic, got %+v", outNew)
	}
	topicsAfter, _ := st.ListTopics(ctx)
	if len(topicsAfter) != len(topicsBefore)+1 {
		t.Fatalf("expected ScheduleTopicNew repair wake to create 1 topic, before=%d after=%d", len(topicsBefore), len(topicsAfter))
	}

	// 4. Fallback when NO agent is available: surfaces system error notice to human with dedup and recovery.
	if err := st.DeleteAgent(ctx, "mock"); err != nil {
		t.Fatal(err)
	}
	tpFallback, err := st.CreateTopic(ctx, store.Topic{Title: "无成员兜底话题", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	fallbackSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "no-agent-fallback",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "巡检",
		CheckCmd:        shellStderrExit("script broke", 2),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		TopicID:         tpFallback.ID,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outFb1, err := sched.RunNowWithOptions(ctx, fallbackSched.ID, false)
	if err == nil || outFb1.Triggered {
		t.Fatalf("expected fallback error when no agent available, got out=%+v err=%v", outFb1, err)
	}
	msgsFb1, _ := st.ListMessages(ctx, tpFallback.ID, 0)
	if len(msgsFb1) != 1 || msgsFb1[0].SenderType != store.SenderSystem || msgsFb1[0].Status != store.StatusError {
		t.Fatalf("expected 1 fallback system error message, got %+v", msgsFb1)
	}
	tpFb1, _ := st.GetTopic(ctx, tpFallback.ID)
	if tpFb1.Status != store.TopicError {
		t.Fatalf("expected fallback topic TopicError, got %s", tpFb1.Status)
	}

	// Identical fallback error is deduplicated.
	_, _ = sched.RunNowWithOptions(ctx, fallbackSched.ID, false)
	msgsFb2, _ := st.ListMessages(ctx, tpFallback.ID, 0)
	if len(msgsFb2) != 1 {
		t.Fatalf("expected identical fallback error to be deduplicated, got %d", len(msgsFb2))
	}

	// Recovery clears fallback TopicError back to TopicIdle.
	latestFb, _ := st.GetSchedule(ctx, fallbackSched.ID)
	latestFb.CheckCmd = shellEchoExit("all clear", 1)
	if _, err := st.UpdateSchedule(ctx, latestFb); err != nil {
		t.Fatal(err)
	}
	outRec, err := sched.RunNowWithOptions(ctx, fallbackSched.ID, false)
	if err != nil || outRec.CheckResult == nil || outRec.CheckResult.Status != CheckStatusSkipped {
		t.Fatalf("expected healthy skipped check on recovery, got out=%+v err=%v", outRec, err)
	}
	tpFbAfter, _ := st.GetTopic(ctx, tpFallback.ID)
	if tpFbAfter.Status != store.TopicIdle {
		t.Fatalf("expected fallback topic to clear back to TopicIdle on recovery, got %s (%q)", tpFbAfter.Status, tpFbAfter.StatusNote)
	}

	// Fallback notification does not clobber pending TopicNeedsReply.
	if _, err := st.UpdateTopicStatus(ctx, tpFallback.ID, store.TopicNeedsReply, "等你拍板", "等你拍板"); err != nil {
		t.Fatal(err)
	}
	latestFb, _ = st.GetSchedule(ctx, fallbackSched.ID)
	latestFb.CheckCmd = shellStderrExit("failed while waiting", 2)
	if _, err := st.UpdateSchedule(ctx, latestFb); err != nil {
		t.Fatal(err)
	}
	_, _ = sched.RunNowWithOptions(ctx, fallbackSched.ID, false)
	tpNeedsReply, _ := st.GetTopic(ctx, tpFallback.ID)
	if tpNeedsReply.Status != store.TopicNeedsReply {
		t.Fatalf("expected TopicNeedsReply to remain intact on fallback error, got %s", tpNeedsReply.Status)
	}
}
