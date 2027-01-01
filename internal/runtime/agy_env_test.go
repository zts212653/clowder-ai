package runtime

import (
	"context"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAgyUpdateEnv(t *testing.T) {
	const want = "AGY_CLI_DISABLE_AUTO_UPDATE=true"
	t.Setenv("GODEBUG", "")
	t.Setenv(AgyDisableAutoUpdateEnv, "1")
	t.Setenv("AGY_TEST_KEEP", "yes")
	got := WithAgyAutoUpdateDisabled(nil)
	if !slices.Contains(got, want) || !slices.Contains(got, "AGY_TEST_KEEP=yes") {
		t.Fatal("missing inherited environment or override")
	}
	keep := []string{"PATH=x", "HOME=h", "USERPROFILE=p", "HTTPS_PROXY=x", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1"}
	env := append(slices.Clone(keep), want, "agy_cli_disable_auto_update=1", "AGY_CLI_DISABLE_AUTO_UPDATE=false", "Agy_CLI_DISABLE_AUTO_UPDATE=")
	before := slices.Clone(env)
	if !slices.Equal(WithAgyAutoUpdateDisabled(env), append(append(keep, want), "GODEBUG=tlsmlkem=0")) || !slices.Equal(before, env) {
		t.Fatal("incorrect merge or mutated input")
	}
	for _, tt := range []struct{ input, want string }{
		{"GODEBUG=foo=1", "GODEBUG=foo=1,tlsmlkem=0"},
		{"GODEBUG=foo=1,tlsmlkem=1", "GODEBUG=foo=1,tlsmlkem=1"},
		{"godebug=foo=1", "GODEBUG=foo=1,tlsmlkem=0"},
	} {
		got := WithAgyAutoUpdateDisabled([]string{tt.input})
		if !slices.Contains(got, tt.want) || len(got) != 2 {
			t.Fatalf("WithAgyAutoUpdateDisabled(%q) = %#v, want %q", tt.input, got, tt.want)
		}
	}
	for _, bin := range []string{"agy", "/usr/bin/AGY.EXE", "C:\\bin\\agy.Cmd", "agy.bat"} {
		if !slices.Equal(WithAgyAutoUpdateDisabledIfAgy(bin, []string{}), []string{want, "GODEBUG=tlsmlkem=0"}) {
			t.Error(bin)
		}
	}
	for _, bin := range []string{"claude", "codex", "myagy"} {
		if WithAgyAutoUpdateDisabledIfAgy(bin, nil) != nil || !slices.Equal(WithAgyAutoUpdateDisabledIfAgy(bin, env), before) {
			t.Error(bin)
		}
	}
}

func TestMergeAgyGoDebug(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name, input, want string
	}{
		{"empty", "", "tlsmlkem=0"},
		{"append", "foo=1", "foo=1,tlsmlkem=0"},
		{"keep", "foo=1,tlsmlkem=1", "foo=1,tlsmlkem=1"},
		{"drop empty", "foo=1,,", "foo=1,tlsmlkem=0"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := mergeAgyGoDebug(tt.input); got != tt.want {
				t.Fatalf("mergeAgyGoDebug(%q) = %q, want %q", tt.input, got, tt.want)
			}
		})
	}
}

func TestAgyChildEnvironment(t *testing.T) {
	dir := t.TempDir()
	var exe, agy string
	if goruntime.GOOS == "windows" {
		var err error
		exe, err = os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		agy = filepath.Join(dir, "agy.exe")
		if err := os.Link(exe, agy); err != nil {
			data, readErr := os.ReadFile(exe)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if writeErr := os.WriteFile(agy, data, 0700); writeErr != nil {
				t.Fatal(writeErr)
			}
		}
	} else {
		// Lightweight POSIX shell recorder avoids launching the ~50MB -race test binary 11 times.
		script := "#!/bin/sh\n" +
			"prefix=\"\"\n" +
			"if [ \"${BROWSER+x}\" = \"x\" ] && [ -z \"$BROWSER\" ] && [ \"$CI\" = \"1\" ] && [ \"$NO_BROWSER\" = \"1\" ]; then\n" +
			"  prefix=\"silent \"\n" +
			"fi\n" +
			"suffix=\"\"\n" +
			"if [ \"$PARITY_GODEBUG\" = \"1\" ]; then suffix=\" GODEBUG=$GODEBUG\"; fi\n" +
			"printf '%s%s %s%s%s\\n' \"$prefix\" \"$" + AgyDisableAutoUpdateEnv + "\" \"$*\" \"$" + AntigravityGeminiDirEnv + "\" \"$suffix\" >> \"$PARITY_FILE\"\n"
		exe = filepath.Join(dir, "helper")
		agy = filepath.Join(dir, "agy.exe")
		if err := os.WriteFile(exe, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(agy, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	file := filepath.Join(dir, "record")
	t.Setenv("GO_PARITY_HELPER", "agy-env")
	t.Setenv("PARITY_FILE", file)
	t.Setenv("GODEBUG", "")
	t.Setenv(AgyDisableAutoUpdateEnv, "1")
	t.Setenv(AntigravityGeminiDirEnv, "")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	check := func(want string) {
		t.Helper()
		raw, err := os.ReadFile(file)
		if err != nil || strings.TrimSpace(string(raw)) != want {
			t.Fatalf("got %q, want %q (%v)", raw, want, err)
		}
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("BROWSER", "parent")
	t.Setenv("CODEX_HOME", dir)
	t.Setenv("OPENAI_API_KEY", "")
	checkCodexAuth(ctx, exe)
	check("silent 1 login status")
	probeACPModels(ctx, exe, []string{"acp"}, map[string]string{"Browser": "plugin", "NO_BROWSER": "0", "CI": "0"})
	check("silent 1 acp")
	checkAntigravityAuth(ctx, agy)
	check("silent true login --status")
	probeBinaryVersion(ctx, agy)
	check("silent true --version")
	probeAntigravityModels(ctx, agy)
	check("silent true acp\nsilent true models")
	for bin, want := range map[string]string{agy: "true", exe: "1"} {
		p, err := startManagedProcessWithStderr(ctx, bin, []string{"managed"}, dir, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err = p.waitAndFinish(); err != nil {
			t.Fatal(err)
		}
		check(want + " managed")
	}
	for _, bound := range []bool{false, true} {
		req := RunRequest{Cwd: dir, Prompt: "test"}
		want := "true acp --dangerously-skip-permissions"
		if bound {
			req.Env = map[string]string{AntigravityGeminiDirEnv: dir, "agy_cli_disable_auto_update": "false", "GODEBUG": "tlsmlkem=1"}
			want += " --gemini-dir " + dir + " --app-data-dir antigravity-cli"
		}
		t.Setenv("PARITY_GODEBUG", "1")
		h, _ := (&AntigravityRunner{Binary: exe}).Run(ctx, req)
		if h != nil {
			for range h.Events() {
			}
		}
		if bound {
			check(want + " GODEBUG=tlsmlkem=1")
		} else {
			check(want + " GODEBUG=tlsmlkem=0")
		}
		t.Setenv("PARITY_GODEBUG", "")
		if bound && req.Env[AntigravityGeminiDirEnv] != dir {
			t.Fatal("caller environment mutated")
		}
		mgr := NewLoginManager(nil)
		mgr.resolveSpecForTest = func(id string) (AdapterSpec, string, bool) {
			return AdapterSpec{ID: id, Auth: &AuthSpec{Methods: []AuthMethodSpec{{ID: "oauth", Args: []string{"login"}}}}}, exe, true
		}
		var opts LoginStartOptions
		if bound {
			opts.Prepare = func() (map[string]string, []string, error) {
				return map[string]string{"HOME": dir, AgyDisableAutoUpdateEnv: "false"}, nil, nil
			}
		}
		snap, err := mgr.StartWithOptions("antigravity", "", opts)
		if err != nil {
			t.Fatal(err)
		}
		mgr.mu.Lock()
		done := mgr.flows[snap.FlowID].done
		mgr.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		check("true login")
	}
}

func TestExplicitLoginKeepsBrowserShim(t *testing.T) {
	t.Setenv("BROWSER", "parent")
	t.Setenv("NO_BROWSER", "0")
	dir := t.TempDir()
	shim := filepath.Join(dir, "clowder-browser-shim")
	env := buildLoginEnvWithOptions(dir, shim, nil, nil)
	if !slices.Contains(env, "BROWSER="+shim) || slices.Contains(env, "BROWSER=") || slices.Contains(env, "NO_BROWSER=1") {
		t.Fatal("explicit login lost browser shim")
	}
}
