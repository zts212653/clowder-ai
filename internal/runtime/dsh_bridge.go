package runtime

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

//go:embed dsh-turn-bridge.mjs
var dshBridge []byte

func dshScope(plan dshLaunchPlan) string {
	if plan.IsDesktop {
		asar := filepath.Join(filepath.Dir(plan.DisplayPath), "..", "..", "..", "app.asar")
		if st, err := os.Stat(asar); err == nil && !st.IsDir() {
			return filepath.Join(asar, "dsh", "node_modules", "@deepseek-ai")
		}
	}
	entry := plan.Binary
	if len(plan.Args) > 0 && filepath.IsAbs(plan.Args[0]) {
		entry = plan.Args[0]
	}
	if resolved, err := procutil.EvalPath(entry); err == nil {
		entry = resolved
	}
	dir := filepath.Dir(entry)
	for _, scope := range []string{filepath.Join(dir, "..", ".."), filepath.Join(dir, "node_modules", "@deepseek-ai"), filepath.Join(dir, "..", "@deepseek-ai"), filepath.Join(dir, "..", "lib", "node_modules", "@deepseek-ai")} {
		if filepath.Base(scope) != "@deepseek-ai" {
			continue
		}
		if st, err := os.Stat(filepath.Join(scope, "dsh-acp", "lib", "index.js")); err == nil && !st.IsDir() {
			return scope
		}
	}
	return ""
}

func dshFileURL(path string) string {
	p := strings.ReplaceAll(path, "\\", "/")
	if len(p) > 1 && p[1] == ':' {
		p = "/" + p
	}
	return (&url.URL{Scheme: "file", Path: p}).String()
}

func writeDSHPatch(dir, scope string, overlay []any) (string, error) {
	dir = filepath.Join(dir, fmt.Sprintf("%x", sha256.Sum256(dshBridge)))
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	module := filepath.Join(dir, "dsh-turn-bridge.mjs")
	if err := cacheDSHFile(module, dshBridge); err != nil {
		return "", err
	}
	entries := []any{
		map[string]any{"id": "acp", "disabled": true},
		map[string]any{"insert": []any{map[string]any{"id": "clowder-dsh-turn", "name": dshFileURL(module), "inject": []string{"acpAppStartup", "permissionPresets", "sandboxPolicy"}, "config": map[string]string{"nativeScope": scope}}}},
	}
	if len(overlay) > 0 {
		entries = append(entries, map[string]any{"insert": overlay})
	}
	return cacheDSHPatch(dir, entries)
}
func cacheDSHPatch(dir string, entries []any) (string, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	patch, err := json.Marshal(entries)
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, fmt.Sprintf("%x.patch.json", sha256.Sum256(patch)))
	return path, cacheDSHFile(path, patch)
}

func bridgeHello(ctx context.Context, c *jsonrpcConn) error {
	raw, err := c.Call(ctx, "_clowder/hello", map[string]any{})
	if err != nil {
		return err
	}
	var hello struct {
		Protocol int
		Steer    bool
	}
	if err = json.Unmarshal(raw, &hello); err != nil {
		return err
	}
	if hello.Protocol != 1 || !hello.Steer {
		return ErrSteerUnsupported
	}
	return nil
}

func (h *acpRunHandle) steerBridge(ctx context.Context, text string) error {
	raw, err := h.conn.Call(ctx, "_clowder/turn/steer", map[string]any{"sessionId": h.sessionID, "deliveryId": fmt.Sprintf("steer-%d-%d", time.Now().UnixNano(), h.delivery.Add(1)), "text": text})
	if err != nil {
		return err
	}
	var result struct {
		Accepted bool
		Reason   string
	}
	if err = json.Unmarshal(raw, &result); err != nil {
		return err
	}
	if result.Accepted {
		return nil
	}
	if result.Reason == "no_active_turn" || result.Reason == "turn_mismatch" {
		return ErrSteerClosed
	}
	return fmt.Errorf("bridge steer rejected: %s", result.Reason)
}

func cacheDSHFile(path string, data []byte) error {
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, data) {
		return nil
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".bridge-*")
	if err != nil {
		return err
	}
	defer procutil.Remove(f.Name())
	_, err = f.Write(data)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := procutil.RenameWithRetry(f.Name(), path); err != nil {
		if old, readErr := os.ReadFile(path); readErr == nil && bytes.Equal(old, data) {
			return nil
		}
		return err
	}
	return nil
}

func runDSH(ctx context.Context, req RunRequest, base *ACPRunner, plan dshLaunchPlan) (RunHandle, error) {
	fallback := func(cause error) (RunHandle, error) {
		if runtime.GOOS == "windows" {
			return nil, fmt.Errorf("DSH permission bridge unavailable: %w", cause)
		}
		applog.Warn("runtime", "dsh.bridge_failed", "err", cause)
		h, err := base.Run(ctx, req)
		if err != nil {
			return nil, errors.Join(cause, err)
		}
		return h, nil
	}
	scope := dshScope(plan)
	if scope == "" {
		return fallback(errors.New("DSH ACP package not found"))
	}
	root, err := os.UserCacheDir()
	var patch string
	if err == nil {
		patch, err = writeDSHPatch(filepath.Join(root, "clowder", "dsh-bridge"), scope, plan.overlay)
	}
	if err != nil {
		dir, tempErr := os.MkdirTemp("", "clowder-dsh-*")
		if tempErr == nil {
			defer procutil.RemoveAll(dir)
			patch, err = writeDSHPatch(dir, scope, plan.overlay)
		} else {
			err = errors.Join(err, tempErr)
		}
	}
	if err != nil {
		return fallback(err)
	}
	patched := *base
	patched.ResolveLaunch = func() (string, []string, map[string]string, error) {
		args := plan.Args
		if len(plan.overlay) > 0 {
			args = args[:len(args)-2]
		}
		return plan.Binary, append(append([]string(nil), args...), "--patch", patch), plan.Env, nil
	}
	patched.ProbeBridgeSteer = true
	// Never replay a session or prompt after initialization.
	patched.onStartupFailure = fallback
	return patched.Run(ctx, req)
}
