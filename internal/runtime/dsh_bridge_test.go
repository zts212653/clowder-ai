package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDSHBridgePaths(t *testing.T) {
	t.Parallel()
	if !AdapterSupportsSteer("deepseek") {
		t.Fatal("missing steer capability")
	}
	for path, want := range map[string]string{"C:\\Deep Seek\\a.mjs": "file:///C:/Deep%20Seek/a.mjs", "/tmp/a #.mjs": "file:///tmp/a%20%23.mjs"} {
		if got := dshFileURL(path); got != want {
			t.Errorf("%s != %s", got, want)
		}
	}
	for _, launcher := range []string{"resources/runtime/cli/bin/dsh.cmd", "Contents/Resources/runtime/cli/bin/dsh"} {
		root := t.TempDir()
		res := filepath.Join(root, strings.Split(launcher, "/runtime")[0])
		if err := os.MkdirAll(res, 0700); err != nil {
			t.Fatal(err)
		}
		asar := filepath.Join(res, "app.asar")
		if err := os.WriteFile(asar, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if got := dshScope(dshLaunchPlan{DisplayPath: filepath.Join(root, launcher), IsDesktop: true}); got != filepath.Join(asar, "dsh", "node_modules", "@deepseek-ai") {
			t.Fatal(got)
		}
	}
	root := t.TempDir()
	plan := dshLaunchPlan{Binary: filepath.Join(root, "dsh.cmd")}
	if dshScope(plan) != "" {
		t.Fatal("unexpected bridge")
	}
	scope := filepath.Join(root, "node_modules", "@deepseek-ai")
	lib := filepath.Join(scope, "dsh-acp", "lib")
	if err := os.MkdirAll(lib, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lib, "index.js"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if dshScope(plan) != scope {
		t.Fatal("CLI scope")
	}
	if dshScope(dshLaunchPlan{Binary: filepath.Join(root, "node_modules", ".bin", "dsh.cmd")}) != scope {
		t.Fatal("local npm shim")
	}
	plan.Args = []string{filepath.Join(scope, "dsh", "dist", "cli.js")}
	if dshScope(plan) != scope {
		t.Fatal("npx scope")
	}
}

func TestDSHBridgeHelper(t *testing.T) {
	t.Parallel()
	mode := os.Getenv("GO_TEST_DSH_BRIDGE")
	if mode == "" {
		return
	}
	defer os.Exit(0)
	patched := slices.Contains(os.Args, "--patch")
	if patched && mode == "startup" {
		return
	}
	dec, enc := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var m struct {
			ID     json.RawMessage
			Method string
			Params struct{ SessionID, DeliveryID, Text string }
		}
		if dec.Decode(&m) != nil {
			return
		}
		var result any
		switch m.Method {
		case "initialize":
			result = map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{}}
		case "_clowder/hello":
			result = map[string]any{"protocol": 1, "steer": patched && mode != "hello"}
		case "session/new":
			result = map[string]string{"sessionId": "sid"}
		case "session/prompt":
			f, err := os.OpenFile("prompt.log", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				return
			}
			f.WriteString("prompt\n")
			f.Close()
			if patched {
				continue
			}
			result = map[string]string{"stopReason": "end_turn"}
		case "_clowder/turn/steer":
			if !patched || m.Params.SessionID != "sid" || m.Params.DeliveryID == "" || m.Params.Text != "update" {
				return
			}
			result = map[string]any{"accepted": mode == "ok", "reason": mode}
		default:
			continue
		}
		enc.Encode(map[string]any{"jsonrpc": "2.0", "id": m.ID, "result": result})
	}
}

func TestDSHBridgeSteer(t *testing.T) {
	modes := []string{"ok", "no_active_turn", "turn_mismatch", "provider_rejected", "hello", "startup"}
	if runtime.GOOS == "windows" {
		modes = append(modes, "scope", "patch")
	}
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			for _, key := range []string{"LOCALAPPDATA", "XDG_CACHE_HOME", "HOME"} {
				t.Setenv(key, root)
			}
			if err := os.WriteFile(filepath.Join(root, "app.asar"), nil, 0600); err != nil {
				t.Fatal(err)
			}
			bin, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			plan := dshLaunchPlan{Binary: bin, DisplayPath: filepath.Join(root, "runtime", "cli", "bin", "dsh"), IsDesktop: true, Args: []string{"-test.run=^TestDSHBridgeHelper$", "--", "--profile", "acp"}}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			if mode == "scope" {
				plan.IsDesktop = false
			}
			if mode == "patch" {
				for _, k := range []string{"LOCALAPPDATA", "TMP", "TEMP"} {
					t.Setenv(k, filepath.Join(root, "app.asar"))
				}
			}
			h, err := runDSH(ctx, RunRequest{Cwd: root, Prompt: "initial", Env: map[string]string{"GO_TEST_DSH_BRIDGE": mode}}, &ACPRunner{Binary: bin, Args: plan.Args}, plan)
			if runtime.GOOS == "windows" && (mode == "hello" || mode == "startup" || mode == "scope" || mode == "patch") {
				if err == nil || h != nil {
					t.Fatalf("unexpected launch: %v", err)
				}
				if _, e := os.Stat(filepath.Join(root, "prompt.log")); !errors.Is(e, os.ErrNotExist) {
					t.Fatalf("prompt: %v", e)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			err = h.Steer(ctx, "update")
			switch mode {
			case "ok":
				if err != nil {
					t.Fatal(err)
				}
			case "hello", "startup":
				if !errors.Is(err, ErrSteerUnsupported) {
					t.Fatal(err)
				}
				for ev := range h.Events() {
					if ev.Err != "" {
						t.Fatal(ev.Err)
					}
				}
			case "provider_rejected":
				if err == nil || !strings.Contains(err.Error(), mode) {
					t.Fatal(err)
				}
			default:
				if !errors.Is(err, ErrSteerClosed) {
					t.Fatal(err)
				}
			}
			data, err := os.ReadFile(filepath.Join(root, "prompt.log"))
			if err != nil || string(data) != "prompt\n" {
				t.Fatalf("prompt log %q: %v", data, err)
			}
			cancel()
			for range h.Events() {
			}
		})
	}
}
