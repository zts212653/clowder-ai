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
	t.Parallel()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"ok", "no_active_turn", "turn_mismatch", "provider_rejected", "hello", "startup"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			plan := dshLaunchPlan{Binary: bin, DisplayPath: filepath.Join(root, "runtime", "cli", "bin", "dsh"), IsDesktop: true, Args: []string{"-test.run=^TestDSHBridgeHelper$", "--", "--profile", "acp"}, cacheDir: root}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			h, err := runDSH(ctx, RunRequest{Cwd: root, Prompt: "initial", Env: map[string]string{"GO_TEST_DSH_BRIDGE": mode}}, &ACPRunner{Binary: bin, Args: plan.Args}, plan)
			if runtime.GOOS == "windows" && (mode == "hello" || mode == "startup") {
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
			if data, err := os.ReadFile(filepath.Join(root, "prompt.log")); err != nil || string(data) != "prompt\n" {
				t.Fatalf("prompt log %q: %v", data, err)
			}
			cancel()
			for range h.Events() {
			}
		})
	}
}

func TestDSHBridgeSteerPatchErrorWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("windows-only bridge patch failure check")
	}
	root := t.TempDir()
	blocker := filepath.Join(root, "not-a-dir")
	if err := os.WriteFile(blocker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"LOCALAPPDATA", "TMP", "TEMP"} {
		t.Setenv(k, blocker)
	}
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	plan := dshLaunchPlan{Binary: bin, DisplayPath: filepath.Join(root, "runtime", "cli", "bin", "dsh"), IsDesktop: true, Args: []string{"-test.run=^TestDSHBridgeHelper$", "--", "--profile", "acp"}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if h, err := runDSH(ctx, RunRequest{Cwd: root, Prompt: "initial", Env: map[string]string{"GO_TEST_DSH_BRIDGE": "patch"}}, &ACPRunner{Binary: bin, Args: plan.Args}, plan); err == nil || h != nil {
		t.Fatalf("unexpected launch: %v", err)
	}
	if _, e := os.Stat(filepath.Join(root, "prompt.log")); !errors.Is(e, os.ErrNotExist) {
		t.Fatalf("prompt: %v", e)
	}
}
