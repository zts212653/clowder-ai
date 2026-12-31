package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
)

func TestServerCLIUpdateEndpointsAndWorkingGuard(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)
	h := srv.Handler()

	srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{ID: "qa-missing", Label: "QA Missing CLI", Binary: "qa-missing-bin", InstallHint: "qa-missing-bin"},
			{ID: "qa-working", Label: "QA Working CLI", Binary: "qa-working-bin", InstallHint: "qa-working-bin"},
		},
		WorkingTopicsFn: srv.workingTopicsByAdapter,
		OnChange:        srv.publishCLIUpdateState,
	})
	srv.updateState.cliWorkingTopicsOverride = func(context.Context) map[string][]cliupdate.WorkingTopicRef {
		return map[string][]cliupdate.WorkingTopicRef{
			"qa-working": {{TopicID: "tp_work", Title: "正在跑的实验", AgentID: "qa-working", AgentName: "砚砚"}},
		}
	}

	// 1. Default auto-check enabled.
	var snap cliUpdateSnapshotResponse
	getJSON(t, h, "/api/v1/cli-updates", &snap)
	if !snap.AutoCheck || len(snap.CLIs) != 2 {
		t.Fatalf("expected autoCheck=true and 2 CLIs, got %+v", snap)
	}

	// 2. Toggle auto-check off and verify persistence.
	doJSON(t, h, http.MethodPut, "/api/v1/cli-updates/auto-check", `{"enabled":false}`, http.StatusOK, nil)
	if enabled, err := srv.cliUpdateAutoCheckEnabled(context.Background()); err != nil || enabled {
		t.Fatalf("expected autoCheck=false after PUT, got %v err=%v", enabled, err)
	}

	// 3. Upgrade working CLI without force -> 409 Conflict with workingTopics.
	var conflict struct {
		Code          string                      `json:"code"`
		WorkingTopics []cliupdate.WorkingTopicRef `json:"workingTopics"`
	}
	postJSON(t, h, "/api/v1/cli-updates/qa-working/upgrade", `{}`, http.StatusConflict, &conflict)
	if conflict.Code != "working_topics" || len(conflict.WorkingTopics) != 1 || conflict.WorkingTopics[0].TopicID != "tp_work" {
		t.Fatalf("unexpected conflict payload: %+v", conflict)
	}

	// 4-7. Forced upgrade, upgrade-all, unknown install, manual-only install.
	postJSON(t, h, "/api/v1/cli-updates/qa-working/upgrade", `{"force":true}`, http.StatusAccepted, nil)
	postJSON(t, h, "/api/v1/cli-updates/upgrade-all", `{}`, http.StatusAccepted, nil)
	postJSON(t, h, "/api/v1/cli-updates/nonexistent/install", `{}`, http.StatusNotFound, nil)
	postJSON(t, h, "/api/v1/cli-updates/qa-missing/install", `{}`, http.StatusBadRequest, nil)
}

func TestServerInstallOneCLIAccepted(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)
	srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{{
			ID: "qa-native-cli", Label: "QA Native CLI", Binary: "qa-native-cli-missing-bin",
			InstallHint: "qa-native-cli-missing-bin", NativeSource: "example.com",
			NativeInstall: func(context.Context, *http.Client, func(string, int)) error { return nil },
		}},
		OnChange: srv.publishCLIUpdateState,
	})
	postJSON(t, srv.Handler(), "/api/v1/cli-updates/qa-native-cli/install", `{}`, http.StatusAccepted, nil)
}

func TestServerCancelCLIUpdateRouteContract(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)
	h := srv.Handler()
	started := make(chan struct{}, 1)
	const activeID = "qa-cancel-cli"
	srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{
				ID: activeID, Label: "QA Cancel CLI", Binary: "qa-cancel-cli-missing-bin",
				InstallHint: "qa-cancel-cli-missing-bin", NativeSource: "example.com",
				NativeInstall: func(ctx context.Context, _ *http.Client, report func(string, int)) error {
					report("下载中…", 10)
					select {
					case started <- struct{}{}:
					default:
					}
					<-ctx.Done()
					return ctx.Err()
				},
			},
			{ID: "qa-idle", Label: "QA Idle CLI", Binary: "qa-idle-missing-bin", InstallHint: "qa-idle-missing-bin"},
		},
		OnChange: srv.publishCLIUpdateState,
	})
	t.Cleanup(func() { _, _ = srv.updateState.cliMgr.Cancel(context.Background(), activeID) })

	postJSON(t, h, "/api/v1/cli-updates/nonexistent/cancel", nil, http.StatusNotFound, nil)
	postJSON(t, h, "/api/v1/cli-updates/%20/cancel", nil, http.StatusBadRequest, nil)

	var idleResp cliUpdateSnapshotResponse
	postJSON(t, h, "/api/v1/cli-updates/qa-idle/cancel", nil, http.StatusOK, &idleResp)
	if !idleResp.AutoCheck || idleResp.Checking || len(idleResp.CLIs) != 2 {
		t.Fatalf("expected complete snapshot response, got %+v", idleResp)
	}

	postJSON(t, h, "/api/v1/cli-updates/"+activeID+"/install", `{}`, http.StatusAccepted, nil)
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("install did not start")
	}

	cancelDone := make(chan *httptest.ResponseRecorder, 1)
	go func() { cancelDone <- doReq(t, h, http.MethodPost, "/api/v1/cli-updates/"+activeID+"/cancel", nil) }()
	var cancelRec *httptest.ResponseRecorder
	select {
	case cancelRec = <-cancelDone:
	case <-time.After(3 * time.Second):
		t.Fatal("cancel route did not return within 3s")
	}
	if cancelRec.Code != http.StatusOK {
		t.Fatalf("active cancel status=%d body=%s", cancelRec.Code, cancelRec.Body.String())
	}
	var activeResp cliUpdateSnapshotResponse
	mustDecodeJSON(t, cancelRec.Body.Bytes(), &activeResp)
	if activeResp.Revision <= idleResp.Revision || !activeResp.AutoCheck || len(activeResp.CLIs) != 2 {
		t.Fatalf("unexpected active cancel snapshot: %+v (prev rev=%d)", activeResp, idleResp.Revision)
	}
	var active cliupdate.CLIStatus
	for _, c := range activeResp.CLIs {
		if c.ID == activeID {
			active = c
		}
	}
	if active.State != "idle" || active.Step != "" || active.Progress != 0 || active.Error != "" || active.ErrorOutput != "" {
		t.Fatalf("unexpected canceled CLI status: %+v", active)
	}
}

func TestCLIUpdateLoopStopCancelsInFlightCheck(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)
	started := make(chan struct{}, 1)
	srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{{
			ID: "slow-test", Label: "Slow Test", Binary: "slow-test", InstallHint: "test", SkipVersionProbe: true,
			ResolveBinary: func() (string, bool) { return "/usr/local/bin/slow-test", true },
			SelfCmd:       func(_, _ string) []string { return []string{"true"} },
			LatestFunc: func(ctx context.Context, _ *http.Client) (string, error) {
				select {
				case started <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return "", ctx.Err()
			},
		}},
	})
	loop := newCLIUpdateLoop(srv)
	loop.initDelay, loop.tickEvery = 5*time.Millisecond, time.Hour
	loop.Start()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("cliUpdateLoop did not start initial network check")
	}
	stopDone := make(chan struct{})
	go func() { loop.Stop(); close(stopDone) }()
	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("cliUpdateLoop.Stop blocked instead of cancelling in-flight check")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// writeNPMPrefixStub places an npm next to a fake global prefix so the npm
// install plan resolves without depending on an npm on the host PATH. The stub
// is never executed by these tests.
func writeNPMPrefixStub(t *testing.T, prefix string) {
	t.Helper()
	stub := filepath.Join(prefix, "bin", "npm")
	if goruntime.GOOS == "windows" {
		stub = filepath.Join(prefix, "lib", "npm.cmd")
	}
	if err := os.MkdirAll(filepath.Dir(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stub, []byte("not executed by tests\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestServerCLIUpdateDismissWatermarkPersistenceAndPruning(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)
	h := srv.Handler()

	tmp := t.TempDir()
	claudeDir := filepath.Join(tmp, "lib", "node_modules", "@test", "claude")
	codexDir := filepath.Join(tmp, "lib", "node_modules", "@test", "codex")
	claudeBin, codexBin := filepath.Join(claudeDir, "bin.js"), filepath.Join(codexDir, "bin.js")
	writePkgVer := func(dir, binPath, ver string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binPath, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"version":"`+ver+`"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writePkgVer(claudeDir, claudeBin, "2.1.341")
	writePkgVer(codexDir, codexBin, "0.49.0")
	writeNPMPrefixStub(t, tmp)
	claudeLatest, codexLatest := "2.1.348", "0.50.0"

	mockHTTP := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			ver := ""
			switch {
			case strings.Contains(r.URL.Path, "claude"):
				ver = claudeLatest
			case strings.Contains(r.URL.Path, "codex"):
				ver = codexLatest
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"version":"` + ver + `"}`)),
			}, nil
		}),
	}
	makeMgr := func() *cliupdate.Manager {
		return cliupdate.NewManager(cliupdate.Options{
			HTTPClient: mockHTTP,
			Specs: []cliupdate.Spec{
				{ID: "claude", Label: "Claude Code", Binary: "claude", NPM: []string{"@test/claude"}, InstallHint: "claude", ResolveBinary: func() (string, bool) { return claudeBin, true }},
				{ID: "codex", Label: "Codex", Binary: "codex", NPM: []string{"@test/codex"}, InstallHint: "codex", ResolveBinary: func() (string, bool) { return codexBin, true }},
			},
			OnChange: srv.publishCLIUpdateState,
		})
	}
	srv.updateState.cliMgr = makeMgr()
	srv.updateState.cliMgr.CheckAll(context.Background(), true)

	// 1. Invalid JSON -> 400.
	postJSON(t, h, "/api/v1/cli-updates/dismiss", `{bad`, http.StatusBadRequest, nil)

	// 2. Dismiss claude 2.1.348 + unknown CLI (ignored).
	var resp cliUpdateSnapshotResponse
	postJSON(t, h, "/api/v1/cli-updates/dismiss", `{"versions":{"claude":"2.1.348","unknown-cli":"9.9.9"}}`, http.StatusOK, &resp)
	if len(resp.DismissedVersions) != 1 || resp.DismissedVersions["claude"] != "2.1.348" {
		t.Fatalf("unexpected dismissedVersions=%+v", resp.DismissedVersions)
	}

	// 3. Older version does not regress watermark.
	resp = cliUpdateSnapshotResponse{}
	postJSON(t, h, "/api/v1/cli-updates/dismiss", `{"versions":{"claude":"2.1.347"}}`, http.StatusOK, &resp)
	if resp.DismissedVersions["claude"] != "2.1.348" {
		t.Fatalf("watermark regressed to %q, want 2.1.348", resp.DismissedVersions["claude"])
	}

	// 4. Newer version overwrites single slot in-place.
	claudeLatest = "2.1.349"
	srv.updateState.cliMgr.CheckAll(context.Background(), true)
	postJSON(t, h, "/api/v1/cli-updates/dismiss", `{"versions":{"claude":"2.1.349"}}`, http.StatusOK, nil)
	if rawSetting, err := srv.store.GetSetting(context.Background(), cliUpdateDismissedKey); err != nil || strings.Contains(rawSetting, "2.1.348") || !strings.Contains(rawSetting, "2.1.349") {
		t.Fatalf("expected single overwritten watermark in setting, got %q (err=%v)", rawSetting, err)
	}

	// 5. Watermark survives server restart (before and after check).
	restarted := New(srv.store, nil, nil)
	restarted.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		HTTPClient: mockHTTP,
		Specs: []cliupdate.Spec{
			{ID: "claude", Label: "Claude Code", Binary: "claude", InstallHint: "claude", ResolveBinary: func() (string, bool) { return "", false }},
			{ID: "codex", Label: "Codex", Binary: "codex", InstallHint: "codex", ResolveBinary: func() (string, bool) { return "", false }},
		},
	})
	resp = cliUpdateSnapshotResponse{}
	getJSON(t, restarted.Handler(), "/api/v1/cli-updates", &resp)
	if resp.DismissedVersions["claude"] != "2.1.349" {
		t.Fatalf("watermark lost across restart: %+v", resp.DismissedVersions)
	}
	restarted.updateState.cliMgr = makeMgr()
	restarted.updateState.cliMgr.CheckAll(context.Background(), true)
	resp = cliUpdateSnapshotResponse{}
	getJSON(t, restarted.Handler(), "/api/v1/cli-updates", &resp)
	if resp.DismissedVersions["claude"] != "2.1.349" {
		t.Fatalf("watermark lost after restarted check: %+v", resp.DismissedVersions)
	}

	// 6. Empty payload dismisses all currently updatable CLIs.
	resp = cliUpdateSnapshotResponse{}
	postJSON(t, h, "/api/v1/cli-updates/dismiss", `{}`, http.StatusOK, &resp)
	if resp.DismissedVersions["claude"] != "2.1.349" || resp.DismissedVersions["codex"] != "0.50.0" {
		t.Fatalf("expected both claude and codex dismissed, got %+v", resp.DismissedVersions)
	}

	// 7. Once installed versions catch up, stale watermarks are pruned.
	writePkgVer(claudeDir, claudeBin, "2.1.349")
	writePkgVer(codexDir, codexBin, "0.50.0")
	srv.updateState.cliMgr = makeMgr()
	srv.updateState.cliMgr.CheckAll(context.Background(), true)
	resp = cliUpdateSnapshotResponse{}
	getJSON(t, h, "/api/v1/cli-updates", &resp)
	if len(resp.DismissedVersions) != 0 {
		t.Fatalf("expected all watermarks pruned after upgrade, got %+v", resp.DismissedVersions)
	}
	if rawSetting, err := srv.store.GetSetting(context.Background(), cliUpdateDismissedKey); err != nil || rawSetting != "" {
		t.Fatalf("expected empty persisted setting after full prune, got %q (err=%v)", rawSetting, err)
	}
}

func TestServerCLIUpdateAutoCheckDisabledSkipsRemoteOnStartup(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)

	tmp := t.TempDir()
	claudeDir := filepath.Join(tmp, "lib", "node_modules", "@test", "claude")
	claudeBin := filepath.Join(claudeDir, "bin.js")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claudeBin, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "package.json"), []byte(`{"version":"2.1.341"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	writeNPMPrefixStub(t, tmp)

	var remoteHits atomic.Int32
	mockHTTP := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			remoteHits.Add(1)
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"version":"2.1.348"}`)),
			}, nil
		}),
	}
	newMgr := func(target *Server) *cliupdate.Manager {
		return cliupdate.NewManager(cliupdate.Options{
			HTTPClient: mockHTTP,
			Specs: []cliupdate.Spec{
				{ID: "claude", Label: "Claude Code", Binary: "claude", NPM: []string{"@test/claude"}, InstallHint: "claude", ResolveBinary: func() (string, bool) { return claudeBin, true }},
				{ID: "missing-cli", Label: "Missing CLI", Binary: "missing-cli", InstallHint: "missing-cli", ResolveBinary: func() (string, bool) { return "", false }},
			},
			OnChange: target.publishCLIUpdateState,
		})
	}
	waitLocalScan := func(s *Server) {
		for d := time.Now().Add(3 * time.Second); !s.updateState.cliMgr.HasLocalScan() && time.Now().Before(d); {
			time.Sleep(10 * time.Millisecond)
		}
		if !s.updateState.cliMgr.HasLocalScan() {
			t.Fatal("restarted server did not complete local CLI scan")
		}
	}

	// 1. Disable auto-check and persist.
	doJSON(t, srv.Handler(), http.MethodPut, "/api/v1/cli-updates/auto-check", `{"enabled":false}`, http.StatusOK, nil)

	// 2. Restarted server scans locally without remote HTTP calls.
	restarted := New(srv.store, nil, nil)
	t.Cleanup(func() { _ = restarted.Close() })
	restarted.updateState.cliMgr = newMgr(restarted)
	getJSON(t, restarted.Handler(), "/api/v1/cli-updates", nil)
	waitLocalScan(restarted)

	var snap cliUpdateSnapshotResponse
	getJSON(t, restarted.Handler(), "/api/v1/cli-updates", &snap)
	if snap.AutoCheck || snap.CheckedAt != "" || snap.UpdatableCount != 0 || remoteHits.Load() != 0 {
		t.Fatalf("unexpected autoCheck=false snapshot: hits=%d snap=%+v", remoteHits.Load(), snap)
	}
	if len(snap.CLIs) != 2 || !snap.CLIs[0].Installed || snap.CLIs[0].Version != "2.1.341" || snap.CLIs[0].Latest != "" || snap.CLIs[0].UpdateAvailable || snap.CLIs[1].Installed {
		t.Fatalf("unexpected local CLI list when autoCheck=false: %+v", snap.CLIs)
	}

	// 3. Explicit manual check queries remote versions normally.
	snap = cliUpdateSnapshotResponse{}
	postJSON(t, restarted.Handler(), "/api/v1/cli-updates/check?force=1", nil, http.StatusOK, &snap)
	if remoteHits.Load() == 0 || snap.AutoCheck || snap.UpdatableCount != 1 || snap.CLIs[0].Latest != "2.1.348" || !snap.CLIs[0].UpdateAvailable {
		t.Fatalf("unexpected manual check snapshot: hits=%d snap=%+v", remoteHits.Load(), snap)
	}

	// 4. Re-enabling autoCheck on a locally-scanned restarted server triggers background remote check.
	remoteHits.Store(0)
	restarted2 := New(srv.store, nil, nil)
	t.Cleanup(func() { _ = restarted2.Close() })
	restarted2.updateState.cliMgr = newMgr(restarted2)
	getJSON(t, restarted2.Handler(), "/api/v1/cli-updates", nil)
	waitLocalScan(restarted2)
	if remoteHits.Load() != 0 {
		t.Fatalf("expected 0 remote hits before re-enabling autoCheck, got %d", remoteHits.Load())
	}
	doJSON(t, restarted2.Handler(), http.MethodPut, "/api/v1/cli-updates/auto-check", `{"enabled":true}`, http.StatusOK, nil)
	for d := time.Now().Add(3 * time.Second); restarted2.updateState.cliMgr.Snapshot(context.Background()).CheckedAt == "" && time.Now().Before(d); {
		time.Sleep(10 * time.Millisecond)
	}
	if finalSnap := restarted2.updateState.cliMgr.Snapshot(context.Background()); remoteHits.Load() == 0 || finalSnap.UpdatableCount != 1 {
		t.Fatalf("expected re-enabling autoCheck to run remote check, remoteHits=%d snap=%+v", remoteHits.Load(), finalSnap)
	}
}

func TestServerUpgradeOneCLIUnknownReturns404(t *testing.T) {
	t.Parallel()
	srv := newUpdateTestServer(t)
	srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		Specs:           []cliupdate.Spec{{ID: "qa-known", Label: "QA Known CLI", Binary: "qa-known-missing-bin", InstallHint: "qa-known"}},
		WorkingTopicsFn: srv.workingTopicsByAdapter,
		OnChange:        srv.publishCLIUpdateState,
	})
	srv.updateState.cliWorkingTopicsOverride = func(context.Context) map[string][]cliupdate.WorkingTopicRef {
		return map[string][]cliupdate.WorkingTopicRef{"ghost": {{TopicID: "tp_ghost", Title: "幽灵话题"}}}
	}
	beforeRev := srv.updateState.cliMgr.Snapshot(context.Background()).Revision

	for _, tc := range []struct {
		name, path, body string
		want             int
	}{
		{"blank id", "/api/v1/cli-updates/%20/upgrade", `{}`, http.StatusBadRequest},
		{"unknown empty body", "/api/v1/cli-updates/ghost/upgrade", "", http.StatusNotFound},
		{"unknown without force", "/api/v1/cli-updates/ghost/upgrade", `{}`, http.StatusNotFound},
		{"unknown with force", "/api/v1/cli-updates/ghost/upgrade", `{"force":true}`, http.StatusNotFound},
	} {
		rec := postJSON(t, srv.Handler(), tc.path, tc.body, tc.want, nil)
		if tc.want == http.StatusNotFound {
			var errResp struct {
				Error string `json:"error"`
			}
			mustDecodeJSON(t, rec.Body.Bytes(), &errResp)
			if errResp.Error != "未知 CLI ghost" {
				t.Fatalf("%s: error=%q want %q", tc.name, errResp.Error, "未知 CLI ghost")
			}
		}
	}
	if after := srv.updateState.cliMgr.Snapshot(context.Background()); after.Revision != beforeRev || len(after.CLIs) != 1 || after.CLIs[0].State != "idle" {
		t.Fatalf("unknown upgrade mutated manager state: beforeRev=%d after=%+v", beforeRev, after)
	}
}

func TestServerUpgradeOneCLIAsyncErrorsExposedViaStatusAndSSE(t *testing.T) {
	t.Parallel()

	waitSSEError := func(t *testing.T, events <-chan engine.SSEEvent, id string) cliupdate.CLIStatus {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case ev := <-events:
				if ev.Type != "cli_update_state" {
					continue
				}
				if resp, ok := ev.Data.(cliUpdateSnapshotResponse); ok {
					for _, c := range resp.CLIs {
						if c.ID == id && c.State == "error" && strings.TrimSpace(c.Error) != "" {
							return c
						}
					}
				}
			case <-deadline:
				t.Fatalf("timed out waiting for SSE cli_update_state error for %s", id)
			}
		}
	}

	t.Run("missing binary failure surfaced via status and SSE", func(t *testing.T) {
		t.Parallel()
		srv := newUpdateTestServer(t)
		srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
			Specs:           []cliupdate.Spec{{ID: "qa-missing", Label: "QA Missing CLI", Binary: "qa-missing-bin", InstallHint: "qa-missing", ResolveBinary: func() (string, bool) { return "", false }}},
			WorkingTopicsFn: srv.workingTopicsByAdapter,
			OnChange:        srv.publishCLIUpdateState,
		})
		events, unsub := srv.engine.Broker().Subscribe(engine.GlobalTopicKey)
		defer unsub()

		postJSON(t, srv.Handler(), "/api/v1/cli-updates/qa-missing/upgrade", `{}`, http.StatusAccepted, nil)
		if sseStatus := waitSSEError(t, events, "qa-missing"); !strings.Contains(sseStatus.Error, "QA Missing CLI") {
			t.Fatalf("unexpected SSE error message: %+v", sseStatus)
		}
		var snap cliUpdateSnapshotResponse
		getJSON(t, srv.Handler(), "/api/v1/cli-updates", &snap)
		if len(snap.CLIs) != 1 || snap.CLIs[0].State != "error" || !strings.Contains(snap.CLIs[0].Error, "QA Missing CLI") {
			t.Fatalf("GET snapshot missing async error: %+v", snap.CLIs)
		}
	})

	t.Run("concurrent WorkingTopicsError race surfaced via status and SSE", func(t *testing.T) {
		t.Parallel()
		srv := newUpdateTestServer(t)
		var workingCalls atomic.Int32
		srv.updateState.cliWorkingTopicsOverride = func(context.Context) map[string][]cliupdate.WorkingTopicRef {
			if workingCalls.Add(1) == 1 {
				return nil
			}
			return map[string][]cliupdate.WorkingTopicRef{"qa-race": {{TopicID: "tp_race", Title: "竞态实验", AgentID: "qa-race", AgentName: "斑斑"}}}
		}
		srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
			Specs:           []cliupdate.Spec{{ID: "qa-race", Label: "QA Race CLI", Binary: "qa-race-bin", InstallHint: "qa-race", ResolveBinary: func() (string, bool) { return "", false }}},
			WorkingTopicsFn: srv.workingTopicsByAdapter,
			OnChange:        srv.publishCLIUpdateState,
		})
		events, unsub := srv.engine.Broker().Subscribe(engine.GlobalTopicKey)
		defer unsub()

		postJSON(t, srv.Handler(), "/api/v1/cli-updates/qa-race/upgrade", `{"force":false}`, http.StatusAccepted, nil)
		if sseStatus := waitSSEError(t, events, "qa-race"); !strings.Contains(sseStatus.Error, "竞态实验") {
			t.Fatalf("expected WorkingTopicsError message in SSE, got %+v", sseStatus)
		}
		var snap cliUpdateSnapshotResponse
		getJSON(t, srv.Handler(), "/api/v1/cli-updates", &snap)
		if len(snap.CLIs) != 1 || snap.CLIs[0].State != "error" || !strings.Contains(snap.CLIs[0].Error, "竞态实验") {
			t.Fatalf("GET snapshot missing raced WorkingTopicsError: %+v", snap.CLIs)
		}
	})
}
