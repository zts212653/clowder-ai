package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupScheduleTestServer(t *testing.T) (*Server, *store.Store, *engine.Engine) {
	t.Helper()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "mock", Name: "mock", DisplayName: "MockCat", Adapter: "mock", Available: true,
	})
	return srv, st, eng
}

func TestSchedulesCRUDAndRunNow(t *testing.T) {
	t.Parallel()
	srv, st, eng := setupScheduleTestServer(t)
	h := srv.Handler()

	t.Run("impossible date", func(t *testing.T) {
		rec := postJSON(t, h, "/api/v1/schedules", `{"name":"bad","cronExpr":"0 0 31 2 *","prompt":"hi"}`, http.StatusBadRequest, nil)
		if body := rec.Body.String(); !strings.Contains(body, "未来 5 年内没有可触发的时间") || strings.Contains(body, "context deadline exceeded") {
			t.Fatalf("got %d: %s", rec.Code, body)
		}
	})

	// Invalid cron rejected
	postJSON(t, h, "/api/v1/schedules", `{"name":"bad","cronExpr":"99 * * * *","prompt":"hi"}`, http.StatusBadRequest, nil)

	// Create valid schedule
	var created, patched store.Schedule
	postJSON(t, h, "/api/v1/schedules", `{"name":"每日测试","cronExpr":"0 3 * * *","timezone":"Asia/Shanghai","prompt":"跑一遍测试","agentIds":["mock"],"topicMode":"reuse","freshSession":true,"silent":true}`, http.StatusCreated, &created)
	if created.ID == "" || created.NextRunAt == nil || !created.Enabled || !created.Silent {
		t.Fatalf("unexpected created schedule: %+v", created)
	}

	// List schedules
	var listPayload struct {
		Schedules []store.Schedule `json:"schedules"`
	}
	getJSON(t, h, "/api/v1/schedules", &listPayload)
	if len(listPayload.Schedules) != 1 || listPayload.Schedules[0].ID != created.ID {
		t.Fatalf("unexpected list: %+v", listPayload.Schedules)
	}

	// Patch schedule (pause + toggle silent off)
	patchJSON(t, h, "/api/v1/schedules/"+created.ID, `{"enabled":false,"silent":false}`, &patched)
	if patched.Enabled || patched.NextRunAt != nil || patched.Silent {
		t.Fatalf("expected paused non-silent schedule with nil NextRunAt, got %+v", patched)
	}

	// Run now
	var runPayload struct {
		TopicID   string `json:"topicId"`
		MessageID string `json:"messageId"`
	}
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/run", nil, http.StatusOK, &runPayload)
	if runPayload.TopicID == "" || runPayload.MessageID == "" {
		t.Fatalf("unexpected RunNow response %+v", runPayload)
	}
	eng.Wait()

	// Runs history
	var runsPayload struct {
		Runs []store.ScheduleRunSummary `json:"runs"`
	}
	getJSON(t, h, "/api/v1/schedules/"+created.ID+"/runs", &runsPayload)
	if len(runsPayload.Runs) != 1 || runsPayload.Runs[0].TopicID != runPayload.TopicID {
		t.Fatalf("unexpected runs: %+v", runsPayload.Runs)
	}

	ctx, id, topic := context.Background(), created.ID, runPayload.TopicID
	url := "/api/v1/schedules/" + id
	if _, err := st.UpdateTopicStatus(ctx, topic, store.TopicError, "定时任务「"+created.Name+"」异常：check", ""); err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateScheduleCheckState(ctx, id, time.Now(), "error", "check"); err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateScheduleRunState(ctx, id, nil, "error", "failed", topic, topic); err != nil {
		t.Fatal(err)
	}
	stale, err := st.GetSchedule(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	events, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()
	const dismiss = `{"clearError":true,"enabled":true}`
	patched = store.Schedule{}
	patchJSON(t, h, url, dismiss, &patched)
	if patched.Enabled || patched.LastStatus != "" || patched.LastCheckStatus != "" || patched.LastError != "" || patched.LastCheckSummary != "" ||
		patched.TopicID != topic || patched.LastTopicID != topic || !patched.LastRunAt.Equal(*stale.LastRunAt) || !patched.LastCheckAt.Equal(*stale.LastCheckAt) {
		t.Fatalf("unexpected dismissal: %+v", patched)
	}
	if tp, err := st.GetTopic(ctx, topic); err != nil || tp.Status != store.TopicIdle {
		t.Fatalf("topic not cleared: %+v %v", tp, err)
	}
	for {
		select {
		case ev := <-events:
			if ev.Type != "schedules_changed" {
				continue
			}
		default:
			t.Fatal("missing schedules_changed")
		}
		break
	}
	if got, err := st.UpdateSchedule(ctx, stale); err != nil || got.LastStatus != "" || got.LastCheckStatus != "" {
		t.Fatalf("stale save restored errors: %+v %v", got, err)
	}
	// Model a run that is bound to its topic and still working. Topic-updated
	// hooks run in their own goroutines (eng.Wait does not cover them), so a late
	// hook from the RunNow turn or the dismissal above would settle running -> ok
	// if the topic were left idle here.
	if _, err := st.UpdateTopicStatus(ctx, topic, store.TopicWorking, "", ""); err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateScheduleRunState(ctx, id, nil, "running", "", topic, topic); err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateScheduleCheckState(ctx, id, time.Now(), "error", "check"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateSchedule(ctx, stale); err != nil {
		t.Fatal(err)
	}
	// Replay such a late hook through the real callback; it must leave the run untouched.
	srv.scheduler.ObserveTopicUpdate(store.Topic{ID: topic, Status: store.TopicIdle})
	patched = store.Schedule{}
	patchJSON(t, h, url, dismiss, &patched)
	if patched.LastStatus != "running" || patched.LastCheckStatus != "error" {
		t.Fatalf("lost running state: %+v", patched)
	}
	if err := st.UpdateScheduleRunState(ctx, id, nil, "ok", "", topic, topic); err != nil {
		t.Fatal(err)
	}
	patched = store.Schedule{}
	patchJSON(t, h, url, dismiss, &patched)
	if patched.LastStatus != "ok" || patched.LastCheckStatus != "" || patched.LastCheckSummary != "" {
		t.Fatalf("unexpected check dismissal: %+v", patched)
	}
	if _, err := st.UpdateTopicStatus(ctx, topic, store.TopicIdle, "", ""); err != nil {
		t.Fatal(err)
	}
	getJSON(t, h, url+"/runs", &runsPayload)
	if len(runsPayload.Runs) != 1 || runsPayload.Runs[0].TopicID != topic {
		t.Fatalf("history changed: %+v", runsPayload.Runs)
	}

	// Delete
	delReq(t, h, "/api/v1/schedules/"+created.ID, http.StatusOK)
}

func TestScheduleCheckAPIAndTestEndpoint(t *testing.T) {
	t.Parallel()
	srv, st, eng := setupScheduleTestServer(t)
	h := srv.Handler()

	skipCmd := "exit 1"
	matchCmd := "printf 'found issue\\n'"
	if goruntime.GOOS == "windows" {
		matchCmd = "Write-Output 'found issue'"
	}

	// 1. Draft test-check without saving schedule
	var draftRes, testRes scheduler.CheckResult
	postJSON(t, h, "/api/v1/schedules/test-check", `{"checkCmd":"`+matchCmd+`","checkTimeoutSec":10}`, http.StatusOK, &draftRes)
	if draftRes.Status != scheduler.CheckStatusMatched || draftRes.Stdout != "found issue" {
		t.Fatalf("unexpected draft test-check: %+v", draftRes)
	}

	// 2. Create schedule with checkCmd=exit 1
	var created, cleared store.Schedule
	postJSON(t, h, "/api/v1/schedules", `{"name":"巡检","cronExpr":"*/5 * * * *","prompt":"处理告警","checkCmd":"`+skipCmd+`","checkTimeoutSec":15,"agentIds":["mock"]}`, http.StatusCreated, &created)
	if created.CheckCmd != skipCmd || created.CheckTimeoutSec != 15 {
		t.Fatalf("unexpected created conditional schedule: %+v", created)
	}

	// 3. Test saved schedule check (refreshes persisted LastCheckStatus)
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/test-check", nil, http.StatusOK, &testRes)
	if testRes.Status != scheduler.CheckStatusSkipped || testRes.ExitCode != 1 {
		t.Fatalf("unexpected saved test-check: %+v", testRes)
	}
	if afterSavedTest, err := st.GetSchedule(context.Background(), created.ID); err != nil || afterSavedTest.LastCheckStatus != scheduler.CheckStatusSkipped {
		t.Fatalf("expected saved test-check to persist lastCheckStatus=skipped, got %+v (err=%v)", afterSavedTest, err)
	}

	// 4. Run now respects check -> triggered=false
	var runPayload struct {
		Triggered   bool                   `json:"triggered"`
		TopicID     string                 `json:"topicId"`
		CheckResult *scheduler.CheckResult `json:"checkResult"`
	}
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/run", nil, http.StatusOK, &runPayload)
	if runPayload.Triggered || runPayload.TopicID != "" {
		t.Fatalf("expected skipped run without topic, got %+v", runPayload)
	}

	// 5. Run now with skipCheck=true forces wake
	var forcePayload struct {
		Triggered bool   `json:"triggered"`
		TopicID   string `json:"topicId"`
	}
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/run", `{"skipCheck":true}`, http.StatusOK, &forcePayload)
	if !forcePayload.Triggered || forcePayload.TopicID == "" {
		t.Fatalf("expected forced run to trigger, got %+v", forcePayload)
	}
	eng.Wait()

	// 6. Clearing checkCmd resets lastCheckStatus
	patchJSON(t, h, "/api/v1/schedules/"+created.ID, `{"checkCmd":""}`, &cleared)
	if cleared.CheckCmd != "" || cleared.LastCheckStatus != "" || cleared.LastCheckSummary != "" {
		t.Fatalf("expected cleared checkCmd and status, got %+v", cleared)
	}
}

func TestScheduleTimezoneAndReuseTopicValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng := setupScheduleTestServer(t)
	h := srv.Handler()

	// 1. POST rejects invalid timezones (enabled=true and enabled=false)
	for _, tc := range []struct{ name, body string }{
		{"Mars/Phobos", `{"name":"tz-bad","cronExpr":"0 3 * * *","timezone":"Mars/Phobos","prompt":"p","agentIds":["mock"]}`},
		{"UTC+8", `{"name":"tz-offset","cronExpr":"0 3 * * *","timezone":"UTC+8","prompt":"p","agentIds":["mock"]}`},
		{"Local", `{"name":"tz-local","cronExpr":"0 3 * * *","timezone":"Local","prompt":"p","agentIds":["mock"]}`},
		{"disabled-invalid", `{"name":"tz-bad-off","cronExpr":"0 3 * * *","timezone":"Mars/Phobos","prompt":"p","enabled":false,"agentIds":["mock"]}`},
	} {
		rec := postJSON(t, h, "/api/v1/schedules", tc.body, http.StatusBadRequest, nil)
		if !strings.Contains(rec.Body.String(), "时区") {
			t.Fatalf("%s: expected timezone error message, got %s", tc.name, rec.Body.String())
		}
	}

	// 2. POST accepts valid IANA timezones (UTC, empty -> Asia/Shanghai)
	var schedUTC, schedDefault, autoSched store.Schedule
	postJSON(t, h, "/api/v1/schedules", `{"name":"tz-utc","cronExpr":"0 3 * * *","timezone":"UTC","prompt":"p","agentIds":["mock"]}`, http.StatusCreated, &schedUTC)
	if schedUTC.Timezone != "UTC" || schedUTC.NextRunAt == nil || schedUTC.NextRunAt.UTC().Hour() != 3 {
		t.Fatalf("unexpected UTC schedule: %+v", schedUTC)
	}
	postJSON(t, h, "/api/v1/schedules", `{"name":"tz-default","cronExpr":"0 3 * * *","timezone":"","prompt":"p","agentIds":["mock"]}`, http.StatusCreated, &schedDefault)
	if schedDefault.Timezone != "Asia/Shanghai" || schedDefault.NextRunAt == nil || schedDefault.NextRunAt.UTC().Hour() != 19 {
		t.Fatalf("unexpected default timezone schedule: %+v", schedDefault)
	}

	// 3. PATCH rejects invalid timezones (enabled=true, enabled=false, and already disabled)
	for _, body := range []string{`{"timezone":"Mars/Phobos"}`, `{"timezone":"UTC+8","enabled":false}`, `{"timezone":"Local","enabled":false}`} {
		doJSON(t, h, http.MethodPatch, "/api/v1/schedules/"+schedUTC.ID, body, http.StatusBadRequest, nil)
	}
	patchJSON(t, h, "/api/v1/schedules/"+schedUTC.ID, `{"enabled":false}`, nil)
	doJSON(t, h, http.MethodPatch, "/api/v1/schedules/"+schedUTC.ID, `{"timezone":"Mars/Phobos"}`, http.StatusBadRequest, nil)

	// 4-5. POST & PATCH with topicMode=reuse and non-existent topicId -> 400
	recMissing := postJSON(t, h, "/api/v1/schedules", `{"name":"reuse-missing","cronExpr":"0 3 * * *","prompt":"p","agentIds":["mock"],"topicMode":"reuse","topicId":"does-not-exist"}`, http.StatusBadRequest, nil)
	if !strings.Contains(recMissing.Body.String(), "does-not-exist") {
		t.Fatalf("expected 400 citing missing topicId, got %s", recMissing.Body.String())
	}
	doJSON(t, h, http.MethodPatch, "/api/v1/schedules/"+schedUTC.ID, `{"topicMode":"reuse","topicId":"does-not-exist"}`, http.StatusBadRequest, nil)

	// 6. POST with topicMode=reuse and empty topicId -> 201 and RunNow auto-creates & binds topic
	postJSON(t, h, "/api/v1/schedules", `{"name":"reuse-auto","cronExpr":"0 3 * * *","prompt":"p","agentIds":["mock"],"topicMode":"reuse","topicId":""}`, http.StatusCreated, &autoSched)
	if autoSched.TopicID != "" {
		t.Fatalf("expected empty topicId, got %+v", autoSched)
	}
	var runAutoPayload struct {
		TopicID string `json:"topicId"`
	}
	postJSON(t, h, "/api/v1/schedules/"+autoSched.ID+"/run", nil, http.StatusOK, &runAutoPayload)
	if runAutoPayload.TopicID == "" {
		t.Fatalf("expected auto-created topic on RunNow, got %+v", runAutoPayload)
	}
	eng.Wait()

	// 7. Deleting bound topic makes subsequent RunNow fail with 400 and create no new topic; clearing topicId succeeds.
	if err := st.DeleteTopic(ctx, runAutoPayload.TopicID); err != nil {
		t.Fatal(err)
	}
	topicsBefore, _ := st.ListTopics(ctx)
	postJSON(t, h, "/api/v1/schedules/"+autoSched.ID+"/run", nil, http.StatusBadRequest, nil)
	if topicsAfter, _ := st.ListTopics(ctx); len(topicsAfter) != len(topicsBefore) {
		t.Fatalf("expected no new topic created after deleted reuse topic failure (before=%d after=%d)", len(topicsBefore), len(topicsAfter))
	}
	if gotAuto, err := st.GetSchedule(ctx, autoSched.ID); err != nil || gotAuto.LastStatus != "error" || !strings.Contains(gotAuto.LastError, "不存在") {
		t.Fatalf("expected lastStatus=error with guidance, got %+v (err=%v)", gotAuto, err)
	}
	patchJSON(t, h, "/api/v1/schedules/"+autoSched.ID, `{"topicId":""}`, nil)
}

func TestScheduleProjectPathsValidationAndMissingDirRun(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	ctx := context.Background()
	srv, st, _ := setupScheduleTestServer(t)
	h := srv.Handler()

	validDir := filepath.Join(home, "proj-valid")
	ephemeralDir := filepath.Join(t.TempDir(), "proj-ephemeral")
	missingDir := filepath.Join(t.TempDir(), "no-such-dir-xyz")
	regularFile := filepath.Join(t.TempDir(), "plain.txt")
	for _, d := range []string{validDir, ephemeralDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(regularFile, []byte("not a dir"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. POST /api/v1/schedules rejects non-existent dir, file, and mixed [valid, missing].
	for _, tc := range []struct {
		name  string
		paths []string
		want  string
	}{
		{"missing", []string{missingDir}, "不存在"},
		{"file", []string{regularFile}, "不是文件夹"},
		{"mixed", []string{validDir, missingDir}, "不存在"},
	} {
		rec := postJSON(t, h, "/api/v1/schedules", map[string]any{
			"name": "bad-" + tc.name, "cronExpr": "0 9 * * *", "prompt": "do it", "agentIds": []string{"mock"}, "projectPaths": tc.paths,
		}, http.StatusBadRequest, nil)
		if !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("%s: expected 400 containing %q, got %s", tc.name, tc.want, rec.Body.String())
		}
	}

	// 2. POST /api/v1/schedules/test-check rejects non-existent projectPaths with 400.
	recTC := postJSON(t, h, "/api/v1/schedules/test-check", map[string]any{"checkCmd": "exit 0", "projectPaths": []string{missingDir}}, http.StatusBadRequest, nil)
	if !strings.Contains(recTC.Body.String(), "不存在") {
		t.Fatalf("draft test-check missing dir: got %s", recTC.Body.String())
	}

	// 3. POST /api/v1/schedules accepts ~ expansion, trims blanks, and deduplicates.
	okCmd := "pwd"
	if goruntime.GOOS == "windows" {
		okCmd = "(Get-Location).Path"
	}
	var created store.Schedule
	postJSON(t, h, "/api/v1/schedules", map[string]any{
		"name": "ephemeral-sched", "cronExpr": "0 9 * * *", "prompt": "do it", "checkCmd": okCmd,
		"agentIds": []string{"mock"}, "topicMode": "new",
		"projectPaths": []string{"  ", "~/proj-valid", validDir + string(filepath.Separator), ephemeralDir},
	}, http.StatusCreated, &created)
	wantValidDir, wantEphemeralDir := procutil.CanonicalPath(validDir), procutil.CanonicalPath(ephemeralDir)
	if len(created.ProjectPaths) != 2 || created.ProjectPaths[0] != wantValidDir || created.ProjectPaths[1] != wantEphemeralDir {
		t.Fatalf("expected cleaned deduplicated projectPaths [%q %q], got %+v", wantValidDir, wantEphemeralDir, created.ProjectPaths)
	}

	// 4. PATCH /api/v1/schedules/{id} rejects non-existent projectPaths with 400.
	recP := doJSON(t, h, http.MethodPatch, "/api/v1/schedules/"+created.ID, map[string]any{"projectPaths": []string{missingDir}}, http.StatusBadRequest, nil)
	if !strings.Contains(recP.Body.String(), "不存在") {
		t.Fatalf("PATCH missing dir: got %s", recP.Body.String())
	}

	// 5. Delete ephemeralDir AFTER creation -> test-check, run, and skipCheck=true must all intercept.
	if err := os.RemoveAll(ephemeralDir); err != nil {
		t.Fatal(err)
	}
	var savedTestRes scheduler.CheckResult
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/test-check", map[string]any{}, http.StatusOK, &savedTestRes)
	if savedTestRes.Status != scheduler.CheckStatusError || savedTestRes.WorkingDir != "" || !strings.Contains(savedTestRes.Summary, wantEphemeralDir) {
		t.Fatalf("expected saved test-check error without workingDir, got %+v", savedTestRes)
	}

	var runErrBody struct {
		Error string `json:"error"`
	}
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/run", map[string]any{}, http.StatusBadRequest, &runErrBody)
	if !strings.Contains(runErrBody.Error, wantEphemeralDir) {
		t.Fatalf("expected 400 citing %q, got %q", wantEphemeralDir, runErrBody.Error)
	}
	postJSON(t, h, "/api/v1/schedules/"+created.ID+"/run", map[string]any{"skipCheck": true}, http.StatusBadRequest, nil)
	if topics, _ := st.ListTopics(ctx); len(topics) != 0 {
		t.Fatalf("expected 0 topics created after missing dir run, got %d", len(topics))
	}
	if afterRun, err := st.GetSchedule(ctx, created.ID); err != nil || afterRun.LastStatus != "error" || !strings.Contains(afterRun.LastError, wantEphemeralDir) || afterRun.LastCheckStatus != scheduler.CheckStatusError {
		t.Fatalf("expected persisted error state on schedule, got %+v (err=%v)", afterRun, err)
	}

	// 5c. Pausing allowed, re-enabling rejected, clearing paths succeeds.
	patchJSON(t, h, "/api/v1/schedules/"+created.ID, map[string]any{"enabled": false}, nil)
	doJSON(t, h, http.MethodPatch, "/api/v1/schedules/"+created.ID, map[string]any{"enabled": true}, http.StatusBadRequest, nil)
	patchJSON(t, h, "/api/v1/schedules/"+created.ID, map[string]any{"projectPaths": []string{}, "enabled": true}, nil)
}

func serverShellMarkerSleepHit(marker string) string {
	if goruntime.GOOS == "windows" {
		escaped := strings.ReplaceAll(marker, "'", "''")
		return "Set-Content -Path '" + escaped + "' -Value '1'; Start-Sleep -Seconds 10; Write-Output 'hit'; exit 0"
	}
	escaped := strings.ReplaceAll(marker, "'", "'\\''")
	return "touch '" + escaped + "'; sleep 10; printf 'hit\\n'; exit 0"
}

func serverWaitForFile(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	for d := time.Now().Add(timeout); time.Now().Before(d); time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(path); err == nil {
			return
		}
	}
	t.Fatalf("timed out waiting for marker file %s", path)
}

func TestScheduleDeleteAndPauseCancelInFlightCheck(t *testing.T) {
	t.Parallel()
	setup := func(t *testing.T) (*store.Store, *engine.Engine, *httptest.Server) {
		t.Helper()
		srv, st, eng := setupScheduleTestServer(t)
		ts := httptest.NewServer(srv.Handler())
		t.Cleanup(ts.Close)
		return st, eng, ts
	}

	type runResponse struct {
		Schedule    *store.Schedule        `json:"schedule"`
		Triggered   bool                   `json:"triggered"`
		CheckResult *scheduler.CheckResult `json:"checkResult"`
		TopicID     string                 `json:"topicId"`
		MessageID   string                 `json:"messageId"`
	}
	type asyncRunRes struct {
		status int
		body   runResponse
		err    error
	}
	startAsyncRun := func(ts *httptest.Server, id string) <-chan asyncRunRes {
		ch := make(chan asyncRunRes, 1)
		go func() {
			resp, err := http.Post(ts.URL+"/api/v1/schedules/"+id+"/run", "application/json", nil)
			if err != nil {
				ch <- asyncRunRes{err: err}
				return
			}
			defer resp.Body.Close()
			var payload runResponse
			ch <- asyncRunRes{status: resp.StatusCode, body: payload, err: json.NewDecoder(resp.Body).Decode(&payload)}
		}()
		return ch
	}
	createCheckSched := func(t *testing.T, ts *httptest.Server, name, cmd, wd string, timeout int, enabled bool) store.Schedule {
		t.Helper()
		var created store.Schedule
		postJSON(t, ts.Config.Handler, "/api/v1/schedules", map[string]any{
			"name": name, "cronExpr": "0 * * * *", "prompt": "must not wake",
			"checkCmd": cmd, "checkTimeoutSec": timeout, "agentIds": []string{"mock"},
			"projectPaths": []string{wd}, "topicMode": "new", "enabled": enabled,
		}, http.StatusCreated, &created)
		return created
	}

	t.Run("DELETE mid-check cancels script and creates no topic", func(t *testing.T) {
		t.Parallel()
		st, eng, ts := setup(t)
		wd := t.TempDir()
		marker := filepath.Join(wd, "delete-race.marker")
		created := createCheckSched(t, ts, "delete-race", serverShellMarkerSleepHit(marker), wd, 20, true)

		runCh := startAsyncRun(ts, created.ID)
		serverWaitForFile(t, marker, 15*time.Second)
		start := time.Now()
		delReq(t, ts.Config.Handler, "/api/v1/schedules/"+created.ID, http.StatusOK)

		res := <-runCh
		eng.Wait()
		if res.err != nil {
			t.Fatalf("run request error: %v", res.err)
		}
		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("expected DELETE to cancel check promptly, took %v", elapsed)
		}
		if res.status != http.StatusOK || res.body.Triggered || res.body.TopicID != "" || res.body.MessageID != "" || res.body.Schedule != nil {
			t.Fatalf("expected canceled non-triggered run response with nil schedule, got status=%d body=%+v", res.status, res.body)
		}
		if res.body.CheckResult == nil || res.body.CheckResult.Status != scheduler.CheckStatusSkipped || !strings.Contains(res.body.CheckResult.Summary, "已删除") {
			t.Fatalf("expected skipped deleted checkResult, got %+v", res.body.CheckResult)
		}
		if topics, _ := st.ListTopics(context.Background()); len(topics) != 0 {
			t.Fatalf("expected 0 topics after mid-check delete, got %+v", topics)
		}
		if scheds, _ := st.ListSchedules(context.Background()); len(scheds) != 0 {
			t.Fatalf("expected 0 schedules after delete, got %+v", scheds)
		}
	})

	t.Run("PATCH enabled=false mid-check cancels script and marks skipped", func(t *testing.T) {
		t.Parallel()
		st, eng, ts := setup(t)
		wd := t.TempDir()
		marker := filepath.Join(wd, "disable-race.marker")
		created := createCheckSched(t, ts, "disable-race", serverShellMarkerSleepHit(marker), wd, 20, true)

		runCh := startAsyncRun(ts, created.ID)
		serverWaitForFile(t, marker, 15*time.Second)
		start := time.Now()
		patchJSON(t, ts.Config.Handler, "/api/v1/schedules/"+created.ID, `{"enabled":false}`, nil)

		res := <-runCh
		eng.Wait()
		if res.err != nil {
			t.Fatalf("run request error: %v", res.err)
		}
		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("expected PATCH enabled=false to cancel check promptly, took %v", elapsed)
		}
		if res.status != http.StatusOK || res.body.Triggered || res.body.TopicID != "" || res.body.MessageID != "" {
			t.Fatalf("expected canceled non-triggered run response, got status=%d body=%+v", res.status, res.body)
		}
		if res.body.CheckResult == nil || res.body.CheckResult.Status != scheduler.CheckStatusSkipped || !strings.Contains(res.body.CheckResult.Summary, "已暂停") {
			t.Fatalf("expected skipped disabled checkResult, got %+v", res.body.CheckResult)
		}
		if got, err := st.GetSchedule(context.Background(), created.ID); err != nil || got.Enabled || got.LastCheckStatus != scheduler.CheckStatusSkipped || !strings.Contains(got.LastCheckSummary, "已暂停") || got.LastStatus == "ok" || got.LastTopicID != "" {
			t.Fatalf("unexpected persisted schedule after mid-check pause: %+v (err=%v)", got, err)
		}
		if topics, _ := st.ListTopics(context.Background()); len(topics) != 0 {
			t.Fatalf("expected 0 topics after mid-check pause, got %+v", topics)
		}
	})

	t.Run("approval schedule.delete and schedule.update(enabled=false) cancel mid-check", func(t *testing.T) {
		t.Parallel()
		st, eng, ts := setup(t)
		ctx := context.Background()
		hostTopic, err := st.CreateTopic(ctx, store.Topic{Title: "审批宿主话题"}, nil)
		if err != nil {
			t.Fatal(err)
		}

		runApprovalCancel := func(name, actionType string, extraPayload map[string]any) store.Schedule {
			wd := t.TempDir()
			marker := filepath.Join(wd, name+".marker")
			sc, err := st.CreateSchedule(ctx, store.Schedule{
				Name: name, CronExpr: "0 * * * *", Timezone: "UTC", Prompt: "must not wake",
				CheckCmd: serverShellMarkerSleepHit(marker), CheckTimeoutSec: 20,
				AgentIDs: []string{"mock"}, ProjectPaths: []string{wd}, TopicMode: store.ScheduleTopicNew, Enabled: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			payload := map[string]any{"scheduleId": sc.ID}
			for k, v := range extraPayload {
				payload[k] = v
			}
			var prop store.Approval
			postJSON(t, ts.Config.Handler, "/api/v1/approvals", map[string]any{
				"topicId": hostTopic.ID, "fromAgentId": "mock", "kind": "action", "actionType": actionType, "payload": payload,
			}, http.StatusCreated, &prop)

			runCh := startAsyncRun(ts, sc.ID)
			serverWaitForFile(t, marker, 15*time.Second)
			start := time.Now()
			postJSON(t, ts.Config.Handler, "/api/v1/approvals/"+prop.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, nil)

			res := <-runCh
			eng.Wait()
			if res.err != nil {
				t.Fatalf("%s run err: %v", name, res.err)
			}
			if elapsed := time.Since(start); elapsed > 6*time.Second {
				t.Fatalf("%s expected approval to cancel check promptly, took %v", name, elapsed)
			}
			if res.body.Triggered || res.body.TopicID != "" || res.body.CheckResult == nil || res.body.CheckResult.Status != scheduler.CheckStatusSkipped {
				t.Fatalf("%s expected canceled run, got %+v", name, res.body)
			}
			return sc
		}

		runApprovalCancel("approval-del-race", "schedule.delete", nil)
		scUpd := runApprovalCancel("approval-upd-race", "schedule.update", map[string]any{"enabled": false})
		if gotUpd, err := st.GetSchedule(ctx, scUpd.ID); err != nil || gotUpd.Enabled || gotUpd.LastCheckStatus != scheduler.CheckStatusSkipped || gotUpd.LastStatus == "ok" {
			t.Fatalf("unexpected schedule state after approval pause: %+v (err=%v)", gotUpd, err)
		}
		if topics, err := st.ListTopics(ctx); err != nil || len(topics) != 1 || topics[0].ID != hostTopic.ID {
			t.Fatalf("expected only host topic to exist, got %+v (err=%v)", topics, err)
		}
	})

	t.Run("paused schedule manual RunNow still works and survives non-pause PATCH, but DELETE cancels it", func(t *testing.T) {
		st, eng, ts := setup(t)
		wd := t.TempDir()
		marker := filepath.Join(wd, "paused-rename.marker")
		shortCmd := "touch '" + strings.ReplaceAll(marker, "'", "'\\''") + "'; sleep 1; printf 'manual-ok\\n'; exit 0"
		if goruntime.GOOS == "windows" {
			shortCmd = "Set-Content -Path '" + strings.ReplaceAll(marker, "'", "''") + "' -Value '1'; Start-Sleep -Seconds 1; Write-Output 'manual-ok'; exit 0"
		}
		created := createCheckSched(t, ts, "paused-manual", shortCmd, wd, 10, false)

		runCh := startAsyncRun(ts, created.ID)
		serverWaitForFile(t, marker, 15*time.Second)
		patchJSON(t, ts.Config.Handler, "/api/v1/schedules/"+created.ID, `{"name":"paused-manual-renamed"}`, nil)
		res := <-runCh
		eng.Wait()
		if res.err != nil {
			t.Fatalf("run error: %v", res.err)
		}
		if res.status != http.StatusOK || !res.body.Triggered || res.body.TopicID == "" || res.body.MessageID == "" {
			t.Fatalf("expected manual RunNow on already-paused schedule to trigger, got status=%d body=%+v", res.status, res.body)
		}

		markerDel := filepath.Join(wd, "paused-del.marker")
		createdDel := createCheckSched(t, ts, "paused-delete-race", serverShellMarkerSleepHit(markerDel), wd, 20, false)
		runDelCh := startAsyncRun(ts, createdDel.ID)
		serverWaitForFile(t, markerDel, 15*time.Second)
		start := time.Now()
		delReq(t, ts.Config.Handler, "/api/v1/schedules/"+createdDel.ID, http.StatusOK)
		delRes := <-runDelCh
		eng.Wait()
		if delRes.err != nil {
			t.Fatalf("paused delete run err: %v", delRes.err)
		}
		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("expected DELETE on paused manual run to cancel promptly, took %v", elapsed)
		}
		if delRes.body.Triggered || delRes.body.TopicID != "" || delRes.body.Schedule != nil || delRes.body.CheckResult == nil || delRes.body.CheckResult.Status != scheduler.CheckStatusSkipped {
			t.Fatalf("expected canceled non-triggered outcome for deleted paused schedule, got %+v", delRes.body)
		}
		if topics, _ := st.ListTopics(context.Background()); len(topics) != 1 || topics[0].ID != res.body.TopicID {
			t.Fatalf("expected only the first manual run topic to exist, got %+v", topics)
		}
	})
}

func TestSchedulePreviewEndpoint(t *testing.T) {
	t.Parallel()
	srv, _, _ := setupScheduleTestServer(t)
	h := srv.Handler()

	t.Run("valid 3 runs with offset and DST convergence", func(t *testing.T) {
		var sh struct {
			Timezone string   `json:"timezone"`
			NextRuns []string `json:"nextRuns"`
		}
		postJSON(t, h, "/api/v1/schedules/preview", `{"cronExpr":"0 9 * * 1-5","timezone":"Asia/Shanghai"}`, http.StatusOK, &sh)
		if sh.Timezone != "Asia/Shanghai" || len(sh.NextRuns) != 3 {
			t.Fatalf("unexpected response: %+v", sh)
		}
		var prev time.Time
		for i, s := range sh.NextRuns {
			if !strings.HasSuffix(s, "+08:00") {
				t.Fatalf("run[%d] expected +08:00 offset, got %q", i, s)
			}
			parsed, err := time.Parse(time.RFC3339, s)
			if err != nil || (!prev.IsZero() && !parsed.After(prev)) {
				t.Fatalf("run[%d] invalid or non-increasing %q (prev=%v err=%v)", i, s, prev, err)
			}
			prev = parsed
		}

		var ny struct {
			Timezone string   `json:"timezone"`
			NextRuns []string `json:"nextRuns"`
		}
		postJSON(t, h, "/api/v1/schedules/preview", `{"cronExpr":"0 3 * * *","timezone":"America/New_York"}`, http.StatusOK, &ny)
		if ny.Timezone != "America/New_York" || len(ny.NextRuns) != 3 {
			t.Fatalf("unexpected NY response: %+v", ny)
		}
	})

	for _, tc := range []struct {
		name, body, wantCode string
	}{
		{"empty_timezone", `{"cronExpr":"0 3 * * *","timezone":"   "}`, `"code":"timezone_empty"`},
		{"invalid_timezone", `{"cronExpr":"0 3 * * *","timezone":"Mars/Phobos"}`, `"code":"timezone_invalid"`},
		{"invalid_cron", `{"cronExpr":"99 * * * *","timezone":"UTC"}`, `"code":"cron_invalid"`},
		{"impossible_date", `{"cronExpr":"0 0 31 2 *","timezone":"UTC"}`, `"code":"no_next_run"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(t, h, "/api/v1/schedules/preview", tc.body, http.StatusBadRequest, nil)
			if !strings.Contains(rec.Body.String(), tc.wantCode) {
				t.Fatalf("expected 400 %s, got %s", tc.wantCode, rec.Body.String())
			}
		})
	}
}

// TestServerTestScheduleCheckIsReadOnlyTrial proves the HTTP test-check endpoint
// calls the read-only trial path (CLOWDER_SCHEDULE_DRY_RUN=1, saved schedule receives
// store-derived CLOWDER_CHECK_STATE, and no state file is written).
// serial: spawns PowerShell check script with wall-clock timeout on Windows
func TestServerTestScheduleCheckIsReadOnlyTrial(t *testing.T) {
	srv, st, _, dbPath := newTestServer(t, store.Agent{
		ID: "mock", Name: "mock", DisplayName: "MockCat", Adapter: "mock", Available: true,
	})
	h := srv.Handler()
	ctx := context.Background()

	wd := t.TempDir()
	dryMarker := filepath.Join(wd, "dry.txt")
	script := "if [ -n \"$CLOWDER_SCHEDULE_DRY_RUN\" ]; then printf 'dry-set' > '" + dryMarker + "'; else printf 'dry-unset' > '" + dryMarker + "'; fi; " +
		"printf 'state=[%s]\\n' \"$CLOWDER_CHECK_STATE\"; exit 0"
	if goruntime.GOOS == "windows" {
		script = "if ($env:CLOWDER_SCHEDULE_DRY_RUN) { Set-Content -Path '" + dryMarker + "' -Value 'dry-set' } else { Set-Content -Path '" + dryMarker + "' -Value 'dry-unset' }; " +
			"Write-Output ('state=[' + $env:CLOWDER_CHECK_STATE + ']'); exit 0"
	}

	assertMarkers := func(label string) {
		t.Helper()
		if got, _ := os.ReadFile(dryMarker); strings.TrimSpace(string(got)) != "dry-set" {
			t.Fatalf("%s must pass CLOWDER_SCHEDULE_DRY_RUN=1, got %q", label, string(got))
		}
	}

	var draftRes struct {
		Status string `json:"status"`
		Stdout string `json:"stdout"`
	}
	postJSON(t, h, "/api/v1/schedules/test-check", map[string]any{
		"name": "trial-http-draft", "checkCmd": script, "checkTimeoutSec": 10, "projectPaths": []string{wd},
	}, http.StatusOK, &draftRes)
	if draftRes.Status != "matched" || !strings.Contains(draftRes.Stdout, "state=[]") {
		t.Fatalf("unexpected draft trial result: %+v", draftRes)
	}
	assertMarkers("draft test-check")

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "trial-http-saved", CronExpr: "0 10 * * *", Timezone: "UTC", Prompt: "p",
		CheckCmd: script, CheckTimeoutSec: 10, ProjectPaths: []string{wd}, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	expectedState := scheduler.ScheduleCheckStatePath(dbPath, sc.ID)
	if expectedState == "" {
		t.Fatalf("expected store-derived state path for file-backed db")
	}

	var savedRes struct {
		Status string `json:"status"`
		Stdout string `json:"stdout"`
	}
	postJSON(t, h, "/api/v1/schedules/"+sc.ID+"/test-check", `{}`, http.StatusOK, &savedRes)
	if savedRes.Status != "matched" || !strings.Contains(savedRes.Stdout, "state=["+expectedState+"]") {
		t.Fatalf("unexpected saved trial result (want state %q): %+v", expectedState, savedRes)
	}
	assertMarkers("saved test-check")
	if _, err := os.Stat(expectedState); err == nil {
		t.Fatalf("trial test-check must not create state file %s", expectedState)
	}
	if entries, _ := os.ReadDir(filepath.Dir(expectedState)); len(entries) != 0 {
		t.Fatalf("trial test-check must not write state files, got %v", entries)
	}
}

func TestScheduleUpdatePromptPreview(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	prefix := strings.Repeat("每天先核对巡检结果。", 20)
	sc, err := st.CreateSchedule(context.Background(), store.Schedule{
		Name: "巡检", CronExpr: "0 9 * * *", Timezone: "UTC", Prompt: prefix + "仅汇报失败",
		AgentIDs: []string{"mock-cat"}, TopicMode: store.ScheduleTopicNew,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ tail, change string }{
		{"仅汇报成功", "修改"}, {"仅汇报失败并附日志", "新增"}, {"仅汇报", "删除"},
	} {
		var prop store.Approval
		postJSON(t, ts.Config.Handler, "/api/v1/approvals", map[string]any{
			"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "schedule.update",
			"payload": map[string]any{"scheduleId": sc.ID, "prompt": prefix + tc.tail},
		}, http.StatusCreated, &prop)
		found := false
		for _, row := range prop.Preview {
			before, after, ok := strings.Cut(row.Value, "→")
			if ok && strings.Contains(row.Label, tc.change) && strings.Contains(before, "仅汇报失败") && strings.Contains(after, tc.tail) {
				found = true
			}
		}
		if !found || !strings.Contains(prop.PayloadJSON, prefix+tc.tail) {
			t.Fatalf("%s: missing prompt or change: %+v", tc.change, prop.Preview)
		}
	}
}
