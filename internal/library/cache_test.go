package library

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTargetCacheTTLSingleflightAndInvalidation(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, "library")
	mgr := NewManager(dir, Options{HomeDir: home, DisablePATH: true})

	var nowMu sync.Mutex
	curTime := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	mgr.targetCache.nowFn = func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}

	var calls atomic.Int32
	gate := make(chan struct{})
	started := make(chan struct{}, 1)
	mgr.targetCache.detectFn = func(homeDir string, usePATH bool) []*Target {
		n := calls.Add(1)
		if n == 1 {
			started <- struct{}{}
			<-gate
		}
		return DetectTargets(homeDir, usePATH)
	}

	// 16 concurrent cold View() calls should coalesce into a single DetectTargets call.
	const workers = 16
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, err := mgr.View()
			if err != nil {
				errs <- err
				return
			}
			if len(v.Targets) == 0 || v.Targets[0].ID != "claude" {
				errs <- fmt.Errorf("unexpected targets: %+v", v.Targets)
			}
		}()
	}
	<-started
	time.Sleep(15 * time.Millisecond)
	close(gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected singleflight to invoke detectFn once for 16 concurrent views, got %d", got)
	}

	// Subsequent View() and regular mutation within TTL reuse cached targets.
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{Name: "srv1", Command: "echo"}); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected View and UpsertMCP within TTL to reuse target cache, got %d calls", got)
	}

	// Explicit invalidation forces next read to re-probe.
	mgr.InvalidateTargetCache()
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected InvalidateTargetCache to trigger re-probe, got %d calls", got)
	}

	// Sync() always forces a fresh target probe.
	if _, err := mgr.Sync(); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 3 {
		t.Fatalf("expected Sync() to force target re-probe, got %d calls", got)
	}

	// RegisterPluginTargets invalidates cached targets automatically.
	prevPlugins := snapshotPluginTargets()
	t.Cleanup(func() { RegisterPluginTargets(prevPlugins) })
	RegisterPluginTargets([]PluginTargetSpec{{ID: "cacheplug", ConfigDirUnix: "~/.cacheplug"}})
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 4 {
		t.Fatalf("expected RegisterPluginTargets to invalidate target cache, got %d calls", got)
	}

	// Advancing clock past TTL expires cached targets.
	nowMu.Lock()
	curTime = curTime.Add(defaultTargetCacheTTL + time.Second)
	nowMu.Unlock()
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 5 {
		t.Fatalf("expected TTL expiration to trigger re-probe, got %d calls", got)
	}
}

func TestTargetCacheInvalidatesOnEnvChangeAndSupportsDisabledMode(t *testing.T) {
	home := t.TempDir()
	mgr := NewManager(filepath.Join(home, "library"), Options{HomeDir: home})

	var calls atomic.Int32
	mgr.targetCache.detectFn = func(homeDir string, usePATH bool) []*Target {
		calls.Add(1)
		return nil
	}

	t.Setenv("CODEX_HOME", filepath.Join(home, "codex-a"))
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected cached target probe with unchanged env, got %d", got)
	}

	t.Setenv("CODEX_HOME", filepath.Join(home, "codex-b"))
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected env change to invalidate target cache, got %d", got)
	}

	// Disabled target cache (<0) always probes live.
	disabled := NewManager(filepath.Join(home, "library-disabled"), Options{
		HomeDir:        home,
		DisablePATH:    true,
		TargetCacheTTL: -1,
	})
	var disabledCalls atomic.Int32
	disabled.targetCache.detectFn = func(homeDir string, usePATH bool) []*Target {
		disabledCalls.Add(1)
		return nil
	}
	for i := 0; i < 3; i++ {
		if _, err := disabled.View(); err != nil {
			t.Fatal(err)
		}
	}
	if got := disabledCalls.Load(); got != 3 {
		t.Fatalf("expected disabled target cache to probe every call, got %d", got)
	}
}

func TestLibraryMetaCacheExternalEditAndImmediateWriteVisibility(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, "library")
	mgr := NewManager(dir, Options{HomeDir: home, DisablePATH: true})

	// 1. Write via Manager must be immediately visible in View().
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:    "alpha",
		Command: "cmd-a",
		Env:     map[string]string{"KEY": "v1"},
		Agents:  []string{"claude"},
	}); err != nil {
		t.Fatal(err)
	}
	v, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(v.MCP) != 1 || v.MCP[0].Name != "alpha" || v.MCP[0].Command != "cmd-a" {
		t.Fatalf("expected immediate write visibility, got %+v", v.MCP)
	}

	// Mutating returned View slices/maps must not corrupt cached snapshot.
	v.MCP[0].Env["KEY"] = "mutated"
	v.MCP[0].Agents[0] = "mutated"
	v2, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if v2.MCP[0].Env["KEY"] != redactedPlaceholder || v2.MCP[0].Agents[0] != "claude" {
		t.Fatalf("cache was polluted by caller mutating View: %+v", v2.MCP[0])
	}

	// 2. External same-length edit to library.json right after save/read must be observed immediately.
	metaPath := filepath.Join(dir, "library.json")
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	edited := strings.Replace(string(raw), `"cmd-a"`, `"cmd-b"`, 1)
	if len(edited) != len(raw) {
		t.Fatalf("test setup expected equal-length replacement")
	}
	if err := os.WriteFile(metaPath, []byte(edited), 0o644); err != nil {
		t.Fatal(err)
	}
	v3, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(v3.MCP) != 1 || v3.MCP[0].Command != "cmd-b" {
		t.Fatalf("external equal-length edit to library.json returned stale data: %+v", v3.MCP)
	}

	// 3. External edit to library.json after cache settles past racyCleanWindow.
	oldStamp := time.Now().Add(-time.Hour)
	if err := os.Chtimes(metaPath, oldStamp, oldStamp); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.View(); err != nil {
		t.Fatal(err)
	}
	var parsed Library
	if err := json.Unmarshal([]byte(edited), &parsed); err != nil {
		t.Fatal(err)
	}
	parsed.MCP = append(parsed.MCP, MCPServer{Name: "beta", Transport: "stdio", Command: "cmd-beta", Agents: []string{"claude"}})
	nextBytes, err := json.MarshalIndent(&parsed, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(metaPath, nextBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	v4, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(v4.MCP) != 2 || v4.MCP[1].Name != "beta" {
		t.Fatalf("external edit after stable cache returned stale data: %+v", v4.MCP)
	}

	// 4. External edits to instructions.md, SKILL.md, and ~/.claude.json must be visible immediately.
	instrPath := filepath.Join(dir, "instructions.md")
	if err := os.WriteFile(instrPath, []byte("hello v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	vInstr1, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if vInstr1.InstrSets[0].Text != "hello v1" {
		t.Fatalf("expected hello v1, got %q", vInstr1.InstrSets[0].Text)
	}
	if err := os.WriteFile(instrPath, []byte("hello v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	vInstr2, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if vInstr2.InstrSets[0].Text != "hello v2" {
		t.Fatalf("external edit to instructions.md returned stale text: %q", vInstr2.InstrSets[0].Text)
	}

	skillSrc := filepath.Join(home, "src-skill")
	if err := os.MkdirAll(skillSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillSrc, "SKILL.md"), []byte("---\nname: demo-sk\ndescription: desc-1\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.ImportSkills(context.Background(), skillSrc, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	if vSk, err := mgr.View(); err != nil || len(vSk.Skills) != 1 || vSk.Skills[0].Description != "desc-1" {
		t.Fatalf("expected desc-1, got %+v err=%v", vSk.Skills, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "skills", "demo-sk", "SKILL.md"), []byte("---\nname: demo-sk\ndescription: desc-2\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if vSk2, err := mgr.View(); err != nil || len(vSk2.Skills) != 1 || vSk2.Skills[0].Description != "desc-2" {
		t.Fatalf("external edit to SKILL.md returned stale description: %+v err=%v", vSk2.Skills, err)
	}

	claudeMCP := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudeMCP, []byte(`{"mcpServers":{"ext1":{"command":"e1"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if vM1, err := mgr.View(); err != nil || !slices.ContainsFunc(vM1.DiscoveredMCP, func(d DiscoveredMCP) bool { return d.Name == "ext1" }) {
		t.Fatalf("expected discovered ext1, got %+v err=%v", vM1.DiscoveredMCP, err)
	}
	if err := os.WriteFile(claudeMCP, []byte(`{"mcpServers":{"ext2":{"command":"e2"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if vM2, err := mgr.View(); err != nil || !slices.ContainsFunc(vM2.DiscoveredMCP, func(d DiscoveredMCP) bool { return d.Name == "ext2" }) || slices.ContainsFunc(vM2.DiscoveredMCP, func(d DiscoveredMCP) bool { return d.Name == "ext1" }) {
		t.Fatalf("external edit to ~/.claude.json returned stale discovered MCP: %+v err=%v", vM2.DiscoveredMCP, err)
	}
}

func TestViewConcurrentReadersAndWritersRaceFree(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(`{"mcpServers":{"ext":{"command":"ext-cmd"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, "library")
	mgr := NewManager(dir, Options{HomeDir: home, DisablePATH: true})
	mgr.SetRouterHooks(nil, func() map[string]MCPRouterServerInfo {
		return map[string]MCPRouterServerInfo{"base": {ToolCount: 3, Status: "ready"}}
	})
	if _, err := mgr.UpsertMCP(MCPServer{Name: "base", Command: "base-cmd", AllAgents: true}); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 64)

	// 16 concurrent View() readers
	for r := 0; r < 16; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				v, err := mgr.View()
				if err != nil {
					errCh <- fmt.Errorf("View: %w", err)
					return
				}
				if v.Dir != dir {
					errCh <- fmt.Errorf("unexpected dir: %q", v.Dir)
					return
				}
				// Mutate returned view to prove isolation from shared caches.
				v.Problems = append(v.Problems, Problem{Item: "scratch"})
				if len(v.MCP) > 0 {
					v.MCP[0].Name = "mutated"
				}
			}
		}()
	}

	// 4 concurrent RouterSnapshot + FallbackInstructions readers
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, err := mgr.RouterSnapshot(); err != nil {
					errCh <- fmt.Errorf("RouterSnapshot: %w", err)
					return
				}
				_ = mgr.FallbackInstructionsForRuntime("claude")
			}
		}()
	}

	// 2 concurrent writers + target invalidation
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 6; i++ {
			txt := fmt.Sprintf("concurrent instructions v%d", i)
			if _, err := mgr.UpdateInstructionSet(DefaultSetID, UpdateInstrSetInput{Text: &txt}); err != nil {
				errCh <- fmt.Errorf("UpdateInstructionSet: %w", err)
				return
			}
			if i%2 == 0 {
				mgr.InvalidateTargetCache()
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 6; i++ {
			if _, err := mgr.ToggleMCP("base", i%2 == 0); err != nil {
				errCh <- fmt.Errorf("ToggleMCP: %w", err)
				return
			}
		}
	}()

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// Final consistent read after writers finish.
	finalTxt := "final instructions"
	if _, err := mgr.UpdateInstructionSet(DefaultSetID, UpdateInstrSetInput{Text: &finalTxt}); err != nil {
		t.Fatal(err)
	}
	v, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if v.InstrSets[0].Text != finalTxt {
		t.Fatalf("expected final text %q, got %q", finalTxt, v.InstrSets[0].Text)
	}
}

func TestViewDoesNotSerializeUnderSlowTargetProbe(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(filepath.Join(home, "library"), Options{HomeDir: home, DisablePATH: true})

	const probeDelay = 80 * time.Millisecond
	var probeCalls atomic.Int32
	mgr.targetCache.detectFn = func(homeDir string, usePATH bool) []*Target {
		probeCalls.Add(1)
		time.Sleep(probeDelay)
		return DetectTargets(homeDir, usePATH)
	}

	// Cold 16-way burst: must coalesce into 1 probe instead of 16 * 80ms = 1.28s.
	const workers = 16
	start := time.Now()
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := mgr.View(); err != nil {
				t.Errorf("cold View: %v", err)
			}
		}()
	}
	wg.Wait()
	coldWall := time.Since(start)
	if got := probeCalls.Load(); got != 1 {
		t.Fatalf("expected 1 probe call during 16-way cold burst, got %d", got)
	}
	if coldWall >= probeDelay*4 {
		t.Fatalf("cold 16-way burst appears serialized: wall=%v (probeDelay=%v)", coldWall, probeDelay)
	}

	// Warm 16-way x 8 requests (128 calls): zero additional probes and fast completion.
	start = time.Now()
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 8; j++ {
				if _, err := mgr.View(); err != nil {
					t.Errorf("warm View: %v", err)
				}
			}
		}()
	}
	wg.Wait()
	warmWall := time.Since(start)
	if got := probeCalls.Load(); got != 1 {
		t.Fatalf("expected warm burst to reuse cached targets (1 total call), got %d", got)
	}
	if warmWall >= probeDelay*10 {
		t.Fatalf("warm 128-request burst too slow: wall=%v", warmWall)
	}
}
