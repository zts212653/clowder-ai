package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestHelperPluginHookFail runs as a cross-platform failing lifecycle hook helper.
func TestHelperPluginHookFail(t *testing.T) {
	if _, err := os.Stat("fail_update_hook.flag"); err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
	if raw, err := os.ReadFile("hook_barrier.txt"); err == nil {
		parts := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(parts) == 2 {
			_ = os.WriteFile(strings.TrimSpace(parts[0]), []byte("started"), 0o600)
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(strings.TrimSpace(parts[1])); err == nil {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
		}
	}
	fmt.Println(`{"ok":false,"error":"simulated update hook failure"}`)
	os.Exit(0)
}

// TestHelperPluginServiceProcess runs as a cross-platform managed child process for service tests.
func TestHelperPluginServiceProcess(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_GRANDCHILD") == "1" {
		// Hold open (or detached stdio) and ignore SIGTERM until force-killed.
		sigCh := make(chan os.Signal, 2)
		signal.Notify(sigCh, syscall.SIGTERM)
		hb := os.Getenv("CLOWDER_TEST_GRANDCHILD_HEARTBEAT")
		for range 300 {
			if hb != "" {
				_ = os.WriteFile(hb, []byte(fmt.Sprintf("%d:%d", os.Getpid(), time.Now().UnixNano())), 0o600)
			}
			time.Sleep(50 * time.Millisecond)
		}
		os.Exit(0)
	}
	if os.Getenv("CLOWDER_TEST_PLUGIN_SERVICE") != "1" {
		return
	}
	marker := os.Getenv("CLOWDER_TEST_MARKER_FILE")
	payload := fmt.Sprintf("pid=%d\napi=%s\nsettings=%s\nstate=%s\n", os.Getpid(), os.Getenv("CLOWDER_API_URL"), os.Getenv("CLOWDER_PLUGIN_SETTINGS_FILE"), os.Getenv("CLOWDER_PLUGIN_STATE_DIR"))
	if marker != "" {
		_ = os.WriteFile(marker, []byte(payload), 0o600)
	}
	if verLog := os.Getenv("CLOWDER_TEST_VERSION_LOG"); verLog != "" {
		diskVer := ""
		if raw, err := os.ReadFile(filepath.Join(os.Getenv("CLOWDER_PLUGIN_DIR"), "version.txt")); err == nil {
			diskVer = strings.TrimSpace(string(raw))
		}
		if f, err := os.OpenFile(verLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
			_, _ = fmt.Fprintf(f, "disk=%s env=%s\n", diskVer, os.Getenv("CLOWDER_PLUGIN_VERSION"))
			_ = f.Close()
		}
	}
	if os.Getenv("CLOWDER_TEST_SPAWN_GRANDCHILD") == "1" {
		gc := exec.Command(os.Args[0], "-test.run=^TestHelperPluginServiceProcess$")
		gc.Env = append(os.Environ(), "CLOWDER_TEST_GRANDCHILD=1", "CLOWDER_TEST_PLUGIN_SERVICE=0")
		if os.Getenv("CLOWDER_TEST_DETACH_GRANDCHILD") != "1" {
			gc.Stdout = os.Stdout
			gc.Stderr = os.Stderr
		}
		if err := gc.Start(); err == nil && marker != "" {
			_ = os.WriteFile(marker+".grandchild", []byte(strconv.Itoa(gc.Process.Pid)), 0o600)
		}
	}
	fmt.Println(`{"clowderServiceStatus":{"state":"running","message":"connected 1/1"}}`)

	if os.Getenv("CLOWDER_TEST_SELF_EXIT") == "1" {
		time.Sleep(120 * time.Millisecond)
		os.Exit(1)
	}

	if os.Getenv("CLOWDER_TEST_IGNORE_STDIN") == "1" {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		select {
		case <-sigCh:
			if marker != "" {
				_ = os.WriteFile(marker+".sigterm", []byte("sigterm"), 0o600)
			}
			os.Exit(0)
		case <-time.After(30 * time.Second):
			os.Exit(1)
		}
	}

	_, _ = io.Copy(io.Discard, os.Stdin)
	if ms, err := strconv.Atoi(os.Getenv("CLOWDER_TEST_SLOW_STOP_MS")); err == nil && ms > 0 {
		time.Sleep(time.Duration(ms) * time.Millisecond)
	}
	if marker != "" {
		_ = os.WriteFile(marker+".stopped", []byte("graceful"), 0o600)
	}
	os.Exit(0)
}

func waitForCondition(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s", timeout)
}

func writeTestServicePlugin(t *testing.T, dir, id, version string, stopSec int, extraEnv map[string]string, withSettings bool) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"CLOWDER_TEST_PLUGIN_SERVICE": "1"}
	for k, v := range extraEnv {
		env[k] = v
	}
	manifest := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            id,
		Version:       version,
		Name:          "Test Service " + id,
		Kind:          "extension",
		Service: &ServiceSpec{
			Command:            []string{os.Args[0], "-test.run=^TestHelperPluginServiceProcess$"},
			Env:                env,
			StopTimeoutSeconds: stopSec,
		},
	}
	if withSettings {
		manifest.Settings = []SettingFieldSpec{{Key: "owner", Label: "Owner", Type: "text", Required: true}}
	}
	raw, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestPluginServiceLifecycleAndGracefulShutdown(t *testing.T) {
	t.Parallel()
	pluginsDir := t.TempDir()
	markerFile := filepath.Join(t.TempDir(), "svc.marker")
	writeTestServicePlugin(t, filepath.Join(pluginsDir, "channel-bridge"), "channel-bridge", "1.0.0", 5, map[string]string{
		"CLOWDER_TEST_MARKER_FILE": markerFile,
	}, true)

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()
	t.Cleanup(mgr.StopServices)

	mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030", DataPath: filepath.Join(pluginsDir, "clowder.db")})

	list, _ := mgr.ListSnapshot()
	if len(list) != 1 || !list[0].HasService || list[0].Service == nil || list[0].Service.State != "stopped" {
		t.Fatalf("expected stopped pending service, got %+v", list)
	}

	if _, _, err := mgr.SaveSettings(context.Background(), "channel-bridge", SaveSettingsRequest{
		Values: map[string]any{"owner": "alice"},
	}); err != nil {
		t.Fatalf("SaveSettings failed: %v", err)
	}

	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.Message == "connected 1/1"
	})
	markerData, err := os.ReadFile(markerFile)
	if err != nil || !strings.Contains(string(markerData), "api=http://127.0.0.1:3030") {
		t.Fatalf("unexpected marker file: err=%v data=%q", err, string(markerData))
	}
	firstPID := 0
	if cur, _ := mgr.ListSnapshot(); len(cur) == 1 && cur[0].Service != nil {
		firstPID = cur[0].Service.PID
	}

	if _, _, err := mgr.SaveSettings(context.Background(), "channel-bridge", SaveSettingsRequest{
		Values: map[string]any{"owner": "alice-updated"},
	}); err != nil {
		t.Fatalf("second SaveSettings failed: %v", err)
	}
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID != 0 && cur[0].Service.PID != firstPID
	})

	stopStart := time.Now()
	mgr.StopServices()
	if elapsed := time.Since(stopStart); elapsed > 2*time.Second {
		t.Fatalf("expected fast graceful stop via stdin EOF, took %s", elapsed)
	}
	if b, err := os.ReadFile(markerFile + ".stopped"); err != nil || string(b) != "graceful" {
		t.Fatalf("expected graceful stop marker, err=%v data=%q", err, string(b))
	}
}

func TestPluginServiceConcurrentReconcileNoLeakOrResurrection(t *testing.T) {
	t.Parallel()
	pluginsDir := t.TempDir()
	markerFile := filepath.Join(t.TempDir(), "slow.marker")
	writeTestServicePlugin(t, filepath.Join(pluginsDir, "slow-svc"), "slow-svc", "1.0.0", 5, map[string]string{
		"CLOWDER_TEST_MARKER_FILE":  markerFile,
		"CLOWDER_TEST_SLOW_STOP_MS": "250",
	}, true)

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()
	t.Cleanup(mgr.StopServices)

	if _, _, err := mgr.SaveSettings(context.Background(), "slow-svc", SaveSettingsRequest{
		Values: map[string]any{"owner": "v1"},
	}); err != nil {
		t.Fatalf("SaveSettings v1: %v", err)
	}
	mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID > 0
	})

	// Race SaveSettings + RestartService + SetEnabled(false) while slow stop is blocking.
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		_, _, _ = mgr.SaveSettings(context.Background(), "slow-svc", SaveSettingsRequest{Values: map[string]any{"owner": "v2"}})
	}()
	go func() {
		defer wg.Done()
		time.Sleep(30 * time.Millisecond)
		_ = mgr.RestartService("slow-svc")
	}()
	go func() {
		defer wg.Done()
		time.Sleep(60 * time.Millisecond)
		_, _ = mgr.SetEnabled("slow-svc", false)
	}()
	wg.Wait()

	// Ensure final disabled state holds: zero running managed services and never resurrected.
	if _, err := mgr.SetEnabled("slow-svc", false); err != nil {
		t.Fatalf("final SetEnabled(false): %v", err)
	}
	mgr.services.mu.Lock()
	liveCount := len(mgr.services.running)
	mgr.services.mu.Unlock()
	if liveCount != 0 {
		t.Fatalf("expected 0 live managed services after disable, got %d", liveCount)
	}
	cur, _ := mgr.ListSnapshot()
	if len(cur) != 1 || cur[0].Service == nil || cur[0].Service.State != "stopped" {
		t.Fatalf("expected stopped status after disable, got %+v", cur)
	}

	// Re-enable, start, then race SaveSettings against StopServices -> StopServices must leave 0 live processes.
	if _, err := mgr.SetEnabled("slow-svc", true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	waitForCondition(t, 5*time.Second, func() bool {
		c, _ := mgr.ListSnapshot()
		return len(c) == 1 && c[0].Service != nil && c[0].Service.State == "running" && c[0].Service.PID > 0
	})
	var wg2 sync.WaitGroup
	wg2.Add(2)
	go func() {
		defer wg2.Done()
		_, _, _ = mgr.SaveSettings(context.Background(), "slow-svc", SaveSettingsRequest{Values: map[string]any{"owner": "v3"}})
	}()
	go func() {
		defer wg2.Done()
		time.Sleep(40 * time.Millisecond)
		mgr.StopServices()
	}()
	wg2.Wait()
	mgr.services.mu.Lock()
	liveAfterStop := len(mgr.services.running)
	activeAfterStop := mgr.services.active
	mgr.services.mu.Unlock()
	if liveAfterStop != 0 || activeAfterStop {
		t.Fatalf("expected 0 live services and active=false after StopServices, got live=%d active=%v", liveAfterStop, activeAfterStop)
	}
}

func TestPluginServiceInPlaceContentUpdateAndBundledUpgrade(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	pluginsDir := t.TempDir()
	srcDir := filepath.Join(t.TempDir(), "bridge-src")
	markerFile := filepath.Join(t.TempDir(), "upd.marker")
	writeTestServicePlugin(t, srcDir, "local-bridge", "1.0.0", 5, map[string]string{
		"CLOWDER_TEST_MARKER_FILE": markerFile,
	}, false)
	if err := os.WriteFile(filepath.Join(srcDir, "payload.txt"), []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	t.Cleanup(mgr.StopServices)

	if _, err := mgr.Install(ctx, InstallRequest{Source: srcDir}); err != nil {
		t.Fatalf("Install: %v", err)
	}
	mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID > 0
	})
	firstPID := mgr.List()[0].Service.PID
	firstFP := mgr.collectDesiredServices()["local-bridge"].Fingerprint

	// 1. Same-version content update while service is running (critical on Windows where cmd.Dir is locked).
	if err := os.WriteFile(filepath.Join(srcDir, "payload.txt"), []byte("v2-content-change"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, updRes, err := mgr.Update(ctx, "local-bridge")
	if err != nil {
		t.Fatalf("Update while running failed: %v", err)
	}
	if updRes.Status != "updated" || updRes.ChangeType != "content" {
		t.Fatalf("expected content update, got %+v", updRes)
	}
	secondFP := mgr.collectDesiredServices()["local-bridge"].Fingerprint
	if secondFP == firstFP {
		t.Fatalf("expected service fingerprint to change on same-version content update")
	}
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID > 0 && cur[0].Service.PID != firstPID
	})
	secondPID := mgr.List()[0].Service.PID

	// 2. Reinstall overwrite while service is running.
	if err := os.WriteFile(filepath.Join(srcDir, "payload.txt"), []byte("v3-reinstall"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Install(ctx, InstallRequest{Source: srcDir}); err != nil {
		t.Fatalf("reinstall while running failed: %v", err)
	}
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID > 0 && cur[0].Service.PID != secondPID
	})
	thirdPID := mgr.List()[0].Service.PID

	// 3. Bundled semver upgrade during Reload while service is running.
	bundledRoot := t.TempDir()
	writeTestServicePlugin(t, filepath.Join(bundledRoot, "local-bridge"), "local-bridge", "1.1.0", 5, map[string]string{
		"CLOWDER_TEST_MARKER_FILE": markerFile,
	}, false)
	mgr.SetBundledDirs(bundledRoot)
	mgr.Reload()
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Version == "1.1.0" && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID > 0 && cur[0].Service.PID != thirdPID
	})
}

func TestPluginServiceFastSIGTERMAndGrandchildPipeCleanup(t *testing.T) {
	t.Parallel()
	t.Run("unix_sigterm_fast_stop", func(t *testing.T) {
		if goruntime.GOOS == "windows" {
			t.Skip("Unix SIGTERM test")
		}
		pluginsDir := t.TempDir()
		markerFile := filepath.Join(t.TempDir(), "sigterm.marker")
		writeTestServicePlugin(t, filepath.Join(pluginsDir, "sigterm-svc"), "sigterm-svc", "1.0.0", 10, map[string]string{
			"CLOWDER_TEST_MARKER_FILE":  markerFile,
			"CLOWDER_TEST_IGNORE_STDIN": "1",
		}, false)

		mgr := NewManager(pluginsDir, nil)
		mgr.SetBundledDirs()
		mgr.Reload()
		t.Cleanup(mgr.StopServices)

		mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
		waitForCondition(t, 5*time.Second, func() bool {
			cur, _ := mgr.ListSnapshot()
			return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running"
		})

		start := time.Now()
		mgr.StopServices()
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("expected SIGTERM fast stop (<2s instead of 10s stopTimeout), took %s", elapsed)
		}
		if b, err := os.ReadFile(markerFile + ".sigterm"); err != nil || string(b) != "sigterm" {
			t.Fatalf("expected SIGTERM marker, err=%v data=%q", err, string(b))
		}
	})

	t.Run("grandchild_holding_pipes_never_deadlocks", func(t *testing.T) {
		pluginsDir := t.TempDir()
		markerFile := filepath.Join(t.TempDir(), "gc.marker")
		hbFile := filepath.Join(t.TempDir(), "gc.heartbeat")
		writeTestServicePlugin(t, filepath.Join(pluginsDir, "gc-svc"), "gc-svc", "1.0.0", 5, map[string]string{
			"CLOWDER_TEST_MARKER_FILE":          markerFile,
			"CLOWDER_TEST_SPAWN_GRANDCHILD":     "1",
			"CLOWDER_TEST_GRANDCHILD_HEARTBEAT": hbFile,
		}, false)

		mgr := NewManager(pluginsDir, nil)
		mgr.SetBundledDirs()
		mgr.Reload()
		t.Cleanup(mgr.StopServices)

		mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
		waitForCondition(t, 5*time.Second, func() bool {
			_, err := os.Stat(hbFile)
			return err == nil
		})

		start := time.Now()
		mgr.StopServices()
		if elapsed := time.Since(start); elapsed > 3*time.Second {
			t.Fatalf("StopServices deadlocked or took too long with grandchild holding pipes: %s", elapsed)
		}
		// Verify grandchild is actually dead (heartbeat stops updating).
		snap1, _ := os.ReadFile(hbFile)
		time.Sleep(180 * time.Millisecond)
		snap2, _ := os.ReadFile(hbFile)
		if string(snap1) != string(snap2) {
			t.Fatalf("expected grandchild to be terminated after StopServices, heartbeat kept advancing: %q -> %q", string(snap1), string(snap2))
		}
	})

	t.Run("detached_stdio_grandchild_killed_on_stop_and_self_exit", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			selfExit bool
		}{
			{"host_stop", false},
			{"self_exit", true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				pluginsDir := t.TempDir()
				markerFile := filepath.Join(t.TempDir(), "gc-detach.marker")
				hbFile := filepath.Join(t.TempDir(), "gc-detach.hb")
				env := map[string]string{
					"CLOWDER_TEST_MARKER_FILE":          markerFile,
					"CLOWDER_TEST_SPAWN_GRANDCHILD":     "1",
					"CLOWDER_TEST_DETACH_GRANDCHILD":    "1",
					"CLOWDER_TEST_GRANDCHILD_HEARTBEAT": hbFile,
				}
				if tc.selfExit {
					env["CLOWDER_TEST_SELF_EXIT"] = "1"
				}
				writeTestServicePlugin(t, filepath.Join(pluginsDir, "gc-detach"), "gc-detach", "1.0.0", 5, env, false)

				mgr := NewManager(pluginsDir, nil)
				mgr.SetBundledDirs()
				mgr.Reload()
				t.Cleanup(mgr.StopServices)

				mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
				waitForCondition(t, 5*time.Second, func() bool {
					_, err := os.Stat(hbFile)
					return err == nil
				})
				if tc.selfExit {
					waitForCondition(t, 5*time.Second, func() bool {
						cur, _ := mgr.ListSnapshot()
						return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "backoff"
					})
				} else {
					mgr.StopServices()
				}
				snap1, _ := os.ReadFile(hbFile)
				time.Sleep(180 * time.Millisecond)
				snap2, _ := os.ReadFile(hbFile)
				if string(snap1) != string(snap2) {
					t.Fatalf("%s: detached grandchild survived: %q -> %q", tc.name, string(snap1), string(snap2))
				}
			})
		}
	})

	t.Run("stdin_eof_flush_completes_before_sigterm", func(t *testing.T) {
		pluginsDir := t.TempDir()
		markerFile := filepath.Join(t.TempDir(), "flush.marker")
		writeTestServicePlugin(t, filepath.Join(pluginsDir, "flush-svc"), "flush-svc", "1.0.0", 2, map[string]string{
			"CLOWDER_TEST_MARKER_FILE":  markerFile,
			"CLOWDER_TEST_SLOW_STOP_MS": "350",
		}, false)

		mgr := NewManager(pluginsDir, nil)
		mgr.SetBundledDirs()
		mgr.Reload()
		t.Cleanup(mgr.StopServices)

		mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
		waitForCondition(t, 5*time.Second, func() bool {
			cur, _ := mgr.ListSnapshot()
			return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running"
		})
		mgr.StopServices()
		if b, err := os.ReadFile(markerFile + ".stopped"); err != nil || string(b) != "graceful" {
			t.Fatalf("expected 350ms stdin-EOF flush to finish inside 2s stopTimeout, err=%v data=%q", err, string(b))
		}
	})
}

func writeVersionedHookPlugin(t *testing.T, dir, id, ver, verLog string, failUpdateHook bool) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"CLOWDER_TEST_PLUGIN_SERVICE": "1"}
	if verLog != "" {
		env["CLOWDER_TEST_VERSION_LOG"] = verLog
	}
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            id,
		Version:       ver,
		Name:          id,
		Kind:          "extension",
		Service: &ServiceSpec{
			Command:            []string{os.Args[0], "-test.run=^TestHelperPluginServiceProcess$"},
			Env:                env,
			StopTimeoutSeconds: 5,
		},
	}
	if failUpdateHook {
		mf.Hook = &HookSpec{
			Command:        []string{os.Args[0], "-test.run=^TestHelperPluginHookFail$"},
			TimeoutSeconds: 10,
			Actions:        []string{"update"},
		}
		if err := os.WriteFile(filepath.Join(dir, "fail_update_hook.flag"), []byte("1"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "version.txt"), []byte(ver), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestPluginServiceFailedUpdateHookRollsBackAndNeverRunsFailedVersion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	pluginsDir := t.TempDir()
	badSrc := filepath.Join(t.TempDir(), "bad-src")
	goodSrc := filepath.Join(t.TempDir(), "good-src")
	badLog := filepath.Join(t.TempDir(), "bad-ver.log")
	goodLog := filepath.Join(t.TempDir(), "good-ver.log")

	writeVersionedHookPlugin(t, badSrc, "bad-bridge", "1.0.0", badLog, false)
	writeVersionedHookPlugin(t, goodSrc, "good-bridge", "1.0.0", goodLog, false)

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	t.Cleanup(mgr.StopServices)

	if _, err := mgr.Install(ctx, InstallRequest{Source: badSrc}); err != nil {
		t.Fatalf("install bad v1: %v", err)
	}
	if _, err := mgr.Install(ctx, InstallRequest{Source: goodSrc}); err != nil {
		t.Fatalf("install good v1: %v", err)
	}
	mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
	waitForCondition(t, 5*time.Second, func() bool {
		b1, _ := os.ReadFile(badLog)
		b2, _ := os.ReadFile(goodLog)
		return strings.Contains(string(b1), "disk=1.0.0 env=1.0.0") && strings.Contains(string(b2), "disk=1.0.0 env=1.0.0")
	})

	// Upgrade source to v2.0.0 with a failing update hook.
	writeVersionedHookPlugin(t, badSrc, "bad-bridge", "2.0.0", badLog, true)

	// 1. Single Update: must fail, roll back to v1, and never run disk=2.0.0.
	if _, _, err := mgr.Update(ctx, "bad-bridge"); err == nil {
		t.Fatal("expected Update to fail when update hook returns ok=false")
	}
	waitForCondition(t, 5*time.Second, func() bool {
		for _, p := range mgr.List() {
			if p.ID == "bad-bridge" && p.Version == "1.0.0" && p.Service != nil && p.Service.State == "running" {
				return true
			}
		}
		return false
	})

	// 2. Overwrite Install: must fail, roll back to v1, and never run disk=2.0.0.
	if _, err := mgr.Install(ctx, InstallRequest{Source: badSrc}); err == nil {
		t.Fatal("expected overwrite Install to fail when update hook returns ok=false")
	}
	waitForCondition(t, 5*time.Second, func() bool {
		for _, p := range mgr.List() {
			if p.ID == "bad-bridge" && p.Version == "1.0.0" && p.Service != nil && p.Service.State == "running" {
				return true
			}
		}
		return false
	})

	// 3. Batch UpdateAll: good-bridge updates to v2.0.0 cleanly while failed bad-bridge rolls back and never runs disk=2.0.0.
	writeVersionedHookPlugin(t, goodSrc, "good-bridge", "2.0.0", goodLog, false)
	updated, errs, _ := mgr.UpdateAll(ctx)
	if len(updated) != 1 || updated[0].ID != "good-bridge" || len(errs) != 1 {
		t.Fatalf("expected 1 updated (good-bridge) and 1 error (bad-bridge), got updated=%+v errs=%v", updated, errs)
	}
	waitForCondition(t, 5*time.Second, func() bool {
		b, _ := os.ReadFile(goodLog)
		return strings.Contains(string(b), "disk=2.0.0 env=2.0.0")
	})

	badRuns, _ := os.ReadFile(badLog)
	if strings.Contains(string(badRuns), "disk=2.0.0") {
		t.Fatalf("failed v2.0.0 plugin code was executed despite update hook failure:\n%s", string(badRuns))
	}
	diskVer, err := os.ReadFile(filepath.Join(pluginsDir, "bad-bridge", "version.txt"))
	if err != nil || strings.TrimSpace(string(diskVer)) != "1.0.0" {
		t.Fatalf("expected bad-bridge rolled back to 1.0.0 on disk, got %q err=%v", string(diskVer), err)
	}
}

func TestPluginServiceRollbackPreservesConcurrentLifecycleOps(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	for _, op := range []string{"install", "update"} {
		t.Run("concurrent_disable_during_"+op+"_rollback", func(t *testing.T) {
			t.Parallel()
			pluginsDir := t.TempDir()
			srcDir := filepath.Join(t.TempDir(), "src")
			writeVersionedHookPlugin(t, srcDir, "bad-bridge", "1.0.0", "", false)

			mgr := NewManager(pluginsDir, nil)
			mgr.SetBundledDirs()
			t.Cleanup(mgr.StopServices)

			if _, err := mgr.Install(ctx, InstallRequest{Source: srcDir}); err != nil {
				t.Fatalf("install v1: %v", err)
			}
			mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030"})
			waitForCondition(t, 5*time.Second, func() bool {
				for _, p := range mgr.List() {
					if p.ID == "bad-bridge" && p.Enabled && p.Service != nil && p.Service.State == "running" {
						return true
					}
				}
				return false
			})

			writeVersionedHookPlugin(t, srcDir, "bad-bridge", "2.0.0", "", true)
			barrierDir := t.TempDir()
			startedFile := filepath.Join(barrierDir, "hook.started")
			releaseFile := filepath.Join(barrierDir, "hook.release")
			if err := os.WriteFile(filepath.Join(srcDir, "hook_barrier.txt"), []byte(startedFile+"\n"+releaseFile), 0o600); err != nil {
				t.Fatal(err)
			}

			errCh := make(chan error, 1)
			go func() {
				if op == "install" {
					_, err := mgr.Install(ctx, InstallRequest{Source: srcDir})
					errCh <- err
					return
				}
				_, _, err := mgr.Update(ctx, "bad-bridge")
				errCh <- err
			}()

			waitForCondition(t, 5*time.Second, func() bool {
				_, err := os.Stat(startedFile)
				return err == nil
			})
			if _, err := mgr.SetEnabled("bad-bridge", false); err != nil {
				t.Fatalf("concurrent SetEnabled(false) failed: %v", err)
			}
			if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := <-errCh; err == nil {
				t.Fatalf("expected %s to fail when hook fails", op)
			}

			var got PluginInfo
			for _, p := range mgr.List() {
				if p.ID == "bad-bridge" {
					got = p
					break
				}
			}
			if got.Enabled || got.Version != "1.0.0" {
				t.Fatalf("%s rollback clobbered state: enabled=%v version=%q", op, got.Enabled, got.Version)
			}
			if got.Service == nil || got.Service.State != "stopped" || got.Service.PID != 0 {
				t.Fatalf("%s rollback resurrected disabled service: %+v", op, got.Service)
			}
		})
	}

	t.Run("rollback_skips_removed_plugin", func(t *testing.T) {
		t.Parallel()
		pluginsDir := t.TempDir()
		mgr := NewManager(pluginsDir, nil)
		mgr.SetBundledDirs()
		backupDir := filepath.Join(pluginsDir, ".backup-removed-test")
		if err := os.MkdirAll(backupDir, 0o755); err != nil {
			t.Fatal(err)
		}
		mgr.rollbackFailedPluginUpdate("removed-plugin", backupDir, true, RegistryEntry{ID: "removed-plugin", Enabled: true})
		if _, err := os.Stat(filepath.Join(pluginsDir, "removed-plugin")); !os.IsNotExist(err) {
			t.Fatalf("rollback resurrected removed plugin dir: err=%v", err)
		}
		if _, err := os.Stat(backupDir); !os.IsNotExist(err) {
			t.Fatalf("rollback leaked backupDir: err=%v", err)
		}
	})
}
