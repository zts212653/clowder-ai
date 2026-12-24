package cliupdate

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func waitFor[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
		var zero T
		return zero
	}
}

func cliStatus(t *testing.T, snap Snapshot, id string) CLIStatus {
	t.Helper()
	for _, st := range snap.CLIs {
		if st.ID == id {
			return st
		}
	}
	t.Fatalf("CLI %q not found in snapshot", id)
	return CLIStatus{}
}

func requireIdle(t *testing.T, st CLIStatus) {
	t.Helper()
	if st.State != "idle" || st.Step != "" || st.Progress != 0 || st.Error != "" || st.ErrorOutput != "" {
		t.Fatalf("expected settled idle status, got %+v", st)
	}
}

func cancelSnapshot(mgr *Manager, id string) <-chan Snapshot {
	ch := make(chan Snapshot, 1)
	go func() {
		snap, _ := mgr.Cancel(context.Background(), id)
		ch <- snap
	}()
	return ch
}

func TestManagerCancelDuringNativeDownloadReleasesLockAndRetries(t *testing.T) {
	t.Parallel()
	started := make(chan struct{}, 1)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/block":
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case started <- struct{}{}:
			default:
			}
			<-r.Context().Done()
		case "/ok":
			_, _ = w.Write([]byte("ok-binary"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ts.Close)

	tmpBin := filepath.Join(t.TempDir(), "native-bin")
	var installed atomic.Bool
	var attempts atomic.Int32
	spec := Spec{
		ID: "native-demo", Label: "Native Demo", Binary: "native-demo-missing-bin", InstallHint: "native-demo",
		NativeInstall: func(ctx context.Context, client *http.Client, report func(string, int)) error {
			if attempts.Add(1) == 1 {
				report("下载中…", 10)
				return downloadFileWithSHA256(ctx, client, ts.URL+"/block", tmpBin, 0, "", nil)
			}
			if err := downloadFileWithSHA256(ctx, client, ts.URL+"/ok", tmpBin, 0, "", nil); err != nil {
				return err
			}
			installed.Store(true)
			return nil
		},
	}
	mgr := NewManager(Options{Specs: []Spec{spec}, HTTPClient: ts.Client()})
	mgr.hydratePathFn = func(bool) {}
	mgr.resolveBinFn = func(Spec) (string, bool) {
		if installed.Load() {
			return tmpBin, true
		}
		return "", false
	}
	mgr.detectPlanFn = func(_ context.Context, _ Spec, bin, _ string) (string, *InstallPlan) { return bin, nil }
	mgr.probeVersionFn = func(context.Context, string, []string) (string, int, error) { return "1.0.0", 0, nil }
	t.Cleanup(func() { _, _ = mgr.Cancel(context.Background(), "native-demo") })

	done := make(chan error, 1)
	go func() {
		_, err := mgr.InstallOne(context.Background(), "native-demo")
		done <- err
	}()
	waitFor(t, started, "native download")
	snap := waitFor(t, cancelSnapshot(mgr, "native-demo"), "download cancel")
	requireIdle(t, cliStatus(t, snap, "native-demo"))
	if err := waitFor(t, done, "canceled install"); err != nil {
		t.Fatalf("canceled install: %v", err)
	}

	st, err := mgr.InstallOne(context.Background(), "native-demo")
	if err != nil || !st.Installed {
		t.Fatalf("install retry status=%+v err=%v", st, err)
	}
	requireIdle(t, st)
	if _, err := os.Stat(tmpBin); err != nil {
		t.Fatalf("expected downloaded binary on disk: %v", err)
	}
}

func TestManagerCancelDuringInstallPlanResolution(t *testing.T) {
	t.Parallel()
	planStarted := make(chan struct{}, 1)
	mgr := NewManager(Options{Specs: []Spec{{
		ID: "demo", Label: "Demo", Binary: "demo-missing-bin", NPM: []string{"demo-pkg"}, InstallHint: "demo",
	}}})
	// Enable npm script probing only for the install call; NewManager uses real host tools.
	mgr.specs[0].Scripts = true
	mgr.specByID["demo"] = mgr.specs[0]
	mgr.installEnvFn = func() installEnv {
		return installEnv{
			goos:   "darwin",
			goarch: "arm64",
			lookTool: func(name string) (string, bool) {
				if name == "npm" {
					return "/fake/bin/npm", true
				}
				return "", false
			},
			npmAllowScr: func(ctx context.Context, _, _ string) bool {
				select {
				case planStarted <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return false
			},
		}
	}
	var ran atomic.Bool
	mgr.runCmdFn = func(context.Context, []string, []string) ([]byte, error) {
		ran.Store(true)
		return nil, nil
	}

	done := make(chan error, 1)
	go func() {
		_, err := mgr.InstallOne(context.Background(), "demo")
		done <- err
	}()
	waitFor(t, planStarted, "install plan resolution")
	snap := waitFor(t, cancelSnapshot(mgr, "demo"), "plan cancel")
	requireIdle(t, cliStatus(t, snap, "demo"))
	if err := waitFor(t, done, "canceled install plan"); err != nil {
		t.Fatalf("canceled install plan: %v", err)
	}
	if ran.Load() {
		t.Fatal("install command should not run after cancel during plan resolution")
	}
}

func TestManagerCancelWhileWaitingForSharedLock(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	binA, binB := filepath.Join(dir, "alpha-bin"), filepath.Join(dir, "beta-bin")
	verA, verB := filepath.Join(dir, "alpha.version"), filepath.Join(dir, "beta.version")
	mustWriteFile(t, binA, "bin")
	mustWriteFile(t, binB, "bin")
	mustWriteFile(t, verA, "1.0.0")
	mustWriteFile(t, verB, "1.0.0")
	sharedPrefix := filepath.ToSlash(filepath.Join(dir, "shared-prefix"))

	var alphaOkay, betaActive, betaPlanned atomic.Bool
	alphaStarted, betaWaiting := make(chan struct{}, 1), make(chan struct{}, 1)
	alphaDone, betaDone := make(chan error, 1), make(chan error, 1)
	mgr := NewManager(Options{
		Specs: []Spec{
			{ID: "alpha", Label: "Alpha", Binary: "alpha-missing-bin", NPM: []string{"alpha-pkg"}, InstallHint: "alpha"},
			{ID: "beta", Label: "Beta", Binary: "beta-missing-bin", NPM: []string{"beta-pkg"}, InstallHint: "beta"},
		},
		OnChange: func(snap Snapshot) {
			for _, c := range snap.CLIs {
				if c.ID == "beta" && c.State == "updating" && betaPlanned.Load() {
					select {
					case betaWaiting <- struct{}{}:
					default:
					}
				}
			}
		},
	})
	mgr.hydratePathFn = func(bool) {}
	mgr.resolveBinFn = func(sp Spec) (string, bool) {
		if sp.ID == "alpha" {
			return binA, true
		}
		return binB, true
	}
	mgr.probeVersionFn = func(_ context.Context, bin string, _ []string) (string, int, error) {
		path := verB
		if strings.Contains(bin, "alpha") {
			path = verA
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return "", 1, err
		}
		return "demo " + strings.TrimSpace(string(raw)), 0, nil
	}
	mgr.latestFn = func(context.Context, Spec, *InstallPlan) (string, error) { return "2.0.0", nil }
	mgr.detectPlanFn = func(_ context.Context, sp Spec, bin, _ string) (string, *InstallPlan) {
		if sp.ID == "beta" && betaActive.Load() {
			betaPlanned.Store(true)
		}
		cmd := []string{sp.ID + "-upgrade"}
		if sp.ID == "alpha" && alphaOkay.Load() {
			cmd = []string{"alpha-upgrade-ok"}
		}
		return bin, &InstallPlan{Via: "npm", ViaLabel: "npm", Pkg: sp.ID + "-pkg", Prefix: sharedPrefix, Cmd: cmd}
	}
	mgr.runCmdFn = func(ctx context.Context, cmd []string, _ []string) ([]byte, error) {
		switch cmd[0] {
		case "alpha-upgrade":
			select {
			case alphaStarted <- struct{}{}:
			default:
			}
			<-ctx.Done()
			return nil, ctx.Err()
		case "alpha-upgrade-ok":
			return nil, os.WriteFile(verA, []byte("2.0.0"), 0o644)
		case "beta-upgrade":
			return nil, os.WriteFile(verB, []byte("2.0.0"), 0o644)
		default:
			return nil, errors.New("unexpected command " + cmd[0])
		}
	}
	t.Cleanup(func() {
		_, _ = mgr.Cancel(context.Background(), "alpha")
		_, _ = mgr.Cancel(context.Background(), "beta")
	})
	if snap := mgr.CheckAll(context.Background(), true); snap.UpdatableCount != 2 {
		t.Fatalf("expected 2 updatable CLIs, got %+v", snap)
	}

	go func() {
		_, err := mgr.UpdateOne(context.Background(), "alpha", true)
		alphaDone <- err
	}()
	waitFor(t, alphaStarted, "alpha upgrade")
	betaActive.Store(true)
	go func() {
		_, err := mgr.UpdateOne(context.Background(), "beta", true)
		betaDone <- err
	}()
	waitFor(t, betaWaiting, "beta lock wait")

	snap := waitFor(t, cancelSnapshot(mgr, "beta"), "beta cancel")
	requireIdle(t, cliStatus(t, snap, "beta"))
	if got := cliStatus(t, snap, "alpha"); got.State != "updating" {
		t.Fatalf("alpha should still be running, got %+v", got)
	}
	if err := waitFor(t, betaDone, "canceled beta"); err != nil {
		t.Fatalf("canceled beta: %v", err)
	}
	if raw, _ := os.ReadFile(verB); strings.TrimSpace(string(raw)) != "1.0.0" {
		t.Fatalf("beta command should not have run, version=%q", raw)
	}

	timeoutCtx, timeoutCancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer timeoutCancel()
	if st, err := mgr.UpdateOne(timeoutCtx, "beta", true); err == nil || st.State != "error" || st.Error == "" {
		t.Fatalf("expected timeout error status, got status=%+v err=%v", st, err)
	}

	alphaOkay.Store(true)
	snap = waitFor(t, cancelSnapshot(mgr, "alpha"), "alpha cancel")
	requireIdle(t, cliStatus(t, snap, "alpha"))
	if err := waitFor(t, alphaDone, "canceled alpha"); err != nil {
		t.Fatalf("canceled alpha: %v", err)
	}
	st, err := mgr.UpdateOne(context.Background(), "alpha", true)
	if err != nil || st.State != "idle" || st.Version != "2.0.0" || st.UpdateAvailable || st.Error != "" {
		t.Fatalf("unexpected alpha retry status=%+v err=%v", st, err)
	}
}

func TestManagerCancelUpgradeKeepsVersionOrLandedChange(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	bin, verFile := filepath.Join(dir, "demo-missing-bin"), filepath.Join(dir, "version.txt")
	mustWriteFile(t, bin, "bin")
	mustWriteFile(t, verFile, "1.0.0")
	started := make(chan struct{}, 1)
	var writeBeforeBlock atomic.Bool

	mgr := NewManager(Options{Specs: []Spec{{
		ID: "demo", Label: "Demo", Binary: "demo-missing-bin", NPM: []string{"demo-pkg"}, InstallHint: "demo",
	}}})
	mgr.hydratePathFn = func(bool) {}
	mgr.resolveBinFn = func(Spec) (string, bool) { return bin, true }
	mgr.probeVersionFn = func(context.Context, string, []string) (string, int, error) {
		raw, err := os.ReadFile(verFile)
		if err != nil {
			return "", 1, err
		}
		return "demo " + strings.TrimSpace(string(raw)), 0, nil
	}
	mgr.latestFn = func(context.Context, Spec, *InstallPlan) (string, error) { return "2.0.0", nil }
	mgr.detectPlanFn = func(_ context.Context, _ Spec, bin, _ string) (string, *InstallPlan) {
		return bin, &InstallPlan{Via: "npm", ViaLabel: "npm", Pkg: "demo-pkg", Prefix: filepath.ToSlash(filepath.Join(dir, "prefix")), Cmd: []string{"upgrade-demo"}}
	}
	mgr.runCmdFn = func(ctx context.Context, _ []string, _ []string) ([]byte, error) {
		if writeBeforeBlock.Load() {
			if err := os.WriteFile(verFile, []byte("2.0.0"), 0o644); err != nil {
				return nil, err
			}
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}
	t.Cleanup(func() { _, _ = mgr.Cancel(context.Background(), "demo") })
	if snap := mgr.CheckAll(context.Background(), true); snap.UpdatableCount != 1 {
		t.Fatalf("expected update to be available, got %+v", snap)
	}

	cancelAndCheck := func(wantVersion string, wantAvailable bool) {
		t.Helper()
		done := make(chan error, 1)
		go func() {
			_, err := mgr.UpdateOne(context.Background(), "demo", true)
			done <- err
		}()
		waitFor(t, started, "upgrade command")
		snap := waitFor(t, cancelSnapshot(mgr, "demo"), "upgrade cancel")
		got := cliStatus(t, snap, "demo")
		requireIdle(t, got)
		if got.Version != wantVersion || got.UpdateAvailable != wantAvailable {
			t.Fatalf("canceled upgrade status=%+v, want version=%s available=%v", got, wantVersion, wantAvailable)
		}
		if err := waitFor(t, done, "canceled upgrade"); err != nil {
			t.Fatalf("canceled upgrade: %v", err)
		}
	}

	writeBeforeBlock.Store(false)
	cancelAndCheck("1.0.0", true)

	mustWriteFile(t, verFile, "1.0.0")
	if snap := mgr.CheckAll(context.Background(), true); snap.UpdatableCount != 1 {
		t.Fatalf("expected update to remain available, got %+v", snap)
	}
	writeBeforeBlock.Store(true)
	cancelAndCheck("2.0.0", false)
}

func TestManagerCancelUpgradeDuringVerifyingAndNPMOptionalDepMend(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	bin := filepath.Join(dir, "demo-missing-bin")
	mustWriteFile(t, bin, "bin")

	var broken atomic.Bool
	var phase atomic.Int32
	probeBlocked := make(chan struct{}, 1)
	releaseProbe := make(chan struct{})
	release := func() {
		select {
		case <-releaseProbe:
		default:
			close(releaseProbe)
		}
	}
	t.Cleanup(release)
	mendStarted := make(chan struct{}, 1)

	mgr := NewManager(Options{Specs: []Spec{{
		ID: "demo", Label: "Demo", Binary: "demo-missing-bin", NPM: []string{"demo-pkg"}, InstallHint: "demo",
	}}})
	mgr.hydratePathFn = func(bool) {}
	mgr.resolveBinFn = func(Spec) (string, bool) { return bin, true }
	mgr.probeVersionFn = func(context.Context, string, []string) (string, int, error) {
		if phase.Load() == 1 {
			phase.Store(2)
			select {
			case probeBlocked <- struct{}{}:
			default:
			}
			<-releaseProbe
			return "demo 2.0.0", 0, nil
		}
		if broken.Load() {
			return "demo native binary not installed", 1, errors.New("exit status 1")
		}
		return "demo 1.0.0", 0, nil
	}
	mgr.latestFn = func(context.Context, Spec, *InstallPlan) (string, error) { return "2.0.0", nil }
	mgr.detectPlanFn = func(_ context.Context, _ Spec, bin, _ string) (string, *InstallPlan) {
		return bin, &InstallPlan{Via: "npm", ViaLabel: "npm", Pkg: "demo-pkg", Prefix: filepath.ToSlash(filepath.Join(dir, "prefix")), Cmd: []string{"upgrade-demo"}}
	}
	mgr.runCmdFn = func(ctx context.Context, cmd []string, _ []string) ([]byte, error) {
		if strings.Contains(strings.Join(cmd, " "), "--include=optional") {
			select {
			case mendStarted <- struct{}{}:
			default:
			}
			<-ctx.Done()
			return nil, ctx.Err()
		}
		phase.Store(1)
		broken.Store(true)
		return nil, nil
	}
	if snap := mgr.CheckAll(context.Background(), true); snap.UpdatableCount != 1 {
		t.Fatalf("expected update to be available, got %+v", snap)
	}

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan error, 1)
	go func() {
		_, err := mgr.UpdateOne(ctx, "demo", true)
		done <- err
	}()
	waitFor(t, probeBlocked, "verifying version probe")

	// Cancel during verifying must return the current snapshot without waiting for the probe.
	snap := waitFor(t, cancelSnapshot(mgr, "demo"), "verifying cancel")
	if got := cliStatus(t, snap, "demo"); got.State != "verifying" {
		t.Fatalf("expected verifying snapshot, got %+v", got)
	}

	release()
	waitFor(t, mendStarted, "npm optional-dep mend")
	if got := mgr.getItem("demo"); got.State != "updating" {
		t.Fatalf("mend command should reopen updating state, got %+v", got)
	}

	snap = waitFor(t, cancelSnapshot(mgr, "demo"), "mend cancel")
	got := cliStatus(t, snap, "demo")
	requireIdle(t, got)
	if got.Version != "2.0.0" || got.UpdateAvailable {
		t.Fatalf("canceled mend should keep landed upgrade, got %+v", got)
	}
	if err := waitFor(t, done, "canceled mend upgrade"); err != nil {
		t.Fatalf("canceled mend upgrade: %v", err)
	}
}

func TestManagerCancelReturnsWhenCallerDisconnects(t *testing.T) {
	t.Parallel()
	mgr := NewManager(Options{Specs: []Spec{{ID: "demo", Binary: "demo-missing-bin"}}})
	started, release := make(chan struct{}), make(chan struct{})
	mgr.resolveBinFn = func(Spec) (string, bool) {
		close(started)
		<-release // Hold the operation open even after its cancellation.
		return "", false
	}
	done := make(chan error, 1)
	go func() {
		_, err := mgr.UpdateOne(context.Background(), "demo", true)
		done <- err
	}()
	t.Cleanup(func() {
		close(release)
		if err := waitFor(t, done, "canceled upgrade"); err != nil {
			t.Errorf("upgrade: %v", err)
		}
	})
	waitFor(t, started, "binary detection")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	returned := make(chan bool, 1)
	go func() {
		_, known := mgr.Cancel(ctx, "demo")
		returned <- known
	}()
	if !waitFor(t, returned, "disconnected caller") {
		t.Fatal("expected a known CLI")
	}
}

func TestManagerUpgradeCanceledBeforeBinaryDetection(t *testing.T) {
	t.Parallel()
	mgr := NewManager(Options{Specs: []Spec{{
		ID: "demo", Label: "Demo", Binary: "demo-missing-bin", InstallHint: "demo",
	}}})
	mgr.resolveBinFn = func(Spec) (string, bool) { return "", false }
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	st, err := mgr.UpdateOne(ctx, "demo", true)
	if err != nil {
		t.Fatalf("canceled upgrade should not fail, err=%v", err)
	}
	requireIdle(t, st)
}
