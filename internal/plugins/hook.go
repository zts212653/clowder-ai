package plugins

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const defaultHookTimeout = 15 * time.Second

// HookRequest is written as JSON to the plugin hook process's stdin.
// Any language (Node.js, Python, Go, Rust, Shell, etc.) can implement this protocol.
type HookRequest struct {
	Action    string `json:"action"`
	PluginID  string `json:"pluginId"`
	PluginDir string `json:"pluginDir"`
	OS        string `json:"os"`
	Arch      string `json:"arch,omitempty"`
	BinPath   string `json:"binPath,omitempty"`
	ConfigDir string `json:"configDir,omitempty"`
	Payload   any    `json:"payload,omitempty"`

	proxyURL  string
	host      ServiceRuntimeEnv
	maxOutput int // 0 means unlimited.
}

// cappedOutput keeps limit bytes of hook output (0 means all). Past that it stops the hook, or drops the rest without stop.
type cappedOutput struct {
	buf   bytes.Buffer
	limit int
	stop  func()
	over  bool
}

func (c *cappedOutput) Write(p []byte) (int, error) {
	room := c.limit - c.buf.Len()
	if c.limit == 0 || len(p) <= room {
		return c.buf.Write(p)
	}
	c.over = true
	if c.stop == nil {
		c.buf.Write(p[:room])
		return len(p), nil
	}
	c.stop()
	return 0, errors.New("hook output limit reached")
}

// HookResponse is read as JSON from the plugin hook process's stdout.
type HookResponse struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

func (h *HookSpec) resolveCommand(pluginDir string) []string {
	if h == nil {
		return nil
	}
	return resolveSpecCommand(h.Command, h.CommandByOS, pluginDir)
}

func resolveSpecCommand(command []string, byOS map[string][]string, pluginDir string) []string {
	var cmd []string
	if len(byOS) > 0 {
		if osCmd := byOS[goruntime.GOOS]; len(osCmd) > 0 {
			cmd = osCmd
		} else if goruntime.GOOS != "windows" {
			if unixCmd := byOS["unix"]; len(unixCmd) > 0 {
				cmd = unixCmd
			}
		}
	}
	if len(cmd) == 0 {
		cmd = command
	}
	if len(cmd) == 0 {
		return nil
	}
	out := make([]string, len(cmd))
	copy(out, cmd)
	if pluginDir != "" && len(out) > 0 {
		first := strings.TrimSpace(out[0])
		if first != "" && !filepath.IsAbs(first) && !procutil.IsUNCOrDevicePath(first) {
			cand := filepath.Join(pluginDir, filepath.FromSlash(first))
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				out[0] = cand
			} else if resolved, ok := runtime.ResolveCLIBinary(first); ok && resolved != "" {
				out[0] = resolved
			}
		}
	}
	return out
}

func hookCommandEnv(base []string) []string {
	env := procutil.WithNonInteractiveGitEnv(base)
	hasMise := false
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "MISE_AUTO_INSTALL") && v != "" {
			hasMise = true
			break
		}
	}
	if !hasMise {
		env = procutil.SetEnv(env, "MISE_AUTO_INSTALL", "0")
	}
	return env
}

// invokeHook executes a language-agnostic plugin hook via stdin/stdout JSON.
func invokeHook(ctx context.Context, pluginDir, pluginID string, spec *HookSpec, req HookRequest) (json.RawMessage, error) {
	return invokeStreamingHook(ctx, 0, pluginDir, pluginID, spec, req, nil)
}

func invokeStreamingHook(
	ctx context.Context,
	timeout time.Duration,
	pluginDir, pluginID string,
	spec *HookSpec,
	req HookRequest,
	onStderrLine func(string),
) (json.RawMessage, error) {
	if spec == nil {
		return nil, errors.New("hook not configured")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cmdArgs := spec.resolveCommand(pluginDir)
	if len(cmdArgs) == 0 {
		return nil, errors.New("hook command is empty")
	}
	if timeout <= 0 {
		timeout = defaultHookTimeout
		if spec.TimeoutSeconds > 0 {
			timeout = time.Duration(spec.TimeoutSeconds) * time.Second
		}
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req.PluginID = pluginID
	req.PluginDir = pluginDir
	req.OS = goruntime.GOOS
	req.Arch = goruntime.GOARCH
	inputBytes, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	inputBytes = append(inputBytes, '\n')

	cmd := procutil.CommandContextTree(tctx, cmdArgs[0], cmdArgs[1:]...)
	cmd.Dir = pluginDir
	cmd.Env = req.host.apply(hookCommandEnv(os.Environ()))
	if req.proxyURL != "" {
		cmd.Env = netproxy.ApplyProxyEnv(cmd.Env, req.proxyURL)
	}
	switch req.Action {
	case "probe_models", "check_auth", "probe_quota", "fetch_usage", "check_latest", "feedback_status", "feedback_sync", "app_update_check", "discover_plugins", "resolve_plugin_ref":
		cmd.Env = procutil.WithNonInteractiveProbeEnv(cmd.Env)
	}
	cmd.Stdin = bytes.NewReader(inputBytes)
	output := cappedOutput{limit: req.maxOutput, stop: cancel}
	var errOutput cappedOutput
	stdout, stderr := &output.buf, &errOutput.buf
	cmd.Stdout = &output
	if req.maxOutput > 0 {
		errOutput.limit = 8 << 10
		cmd.WaitDelay = 2 * time.Second
	}

	var runErr error
	if onStderrLine != nil {
		stderrPipe, pipeErr := cmd.StderrPipe()
		if pipeErr != nil {
			return nil, fmt.Errorf("plugin hook %s(%s) stderr pipe: %w", pluginID, req.Action, pipeErr)
		}
		if startErr := cmd.Start(); startErr != nil {
			return nil, fmt.Errorf("plugin hook %s(%s) start failed: %w", pluginID, req.Action, startErr)
		}
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			sc := bufio.NewScanner(stderrPipe)
			sc.Buffer(make([]byte, 4096), 256*1024)
			for sc.Scan() {
				line := sc.Text()
				onStderrLine(line)
				if stderr.Len() < 8192 {
					stderr.WriteString(line)
					stderr.WriteByte('\n')
				}
			}
		}()
		wg.Wait()
		runErr = cmd.Wait()
	} else {
		cmd.Stderr = &errOutput
		runErr = cmd.Run()
		if errors.Is(runErr, exec.ErrWaitDelay) {
			runErr = nil // The hook has answered and exited. Only a background child still holds the pipes.
		}
	}

	if output.over {
		return nil, fmt.Errorf("plugin hook %s(%s) returned more than %d bytes", pluginID, req.Action, req.maxOutput)
	}
	if runErr != nil {
		errMsg := strings.TrimSpace(stderr.String())
		if errMsg == "" {
			errMsg = strings.TrimSpace(stdout.String())
		}
		if errMsg != "" {
			if len(errMsg) > 400 {
				errMsg = errMsg[:400]
			}
			return nil, fmt.Errorf("plugin hook %s(%s) failed: %v: %s", pluginID, req.Action, runErr, errMsg)
		}
		return nil, fmt.Errorf("plugin hook %s(%s) failed: %w", pluginID, req.Action, runErr)
	}

	rawOut := bytes.TrimSpace(stdout.Bytes())
	if len(rawOut) == 0 {
		return nil, fmt.Errorf("plugin hook %s(%s) returned empty output", pluginID, req.Action)
	}
	// Tolerate diagnostic lines before the final JSON object line.
	var resp HookResponse
	if err := json.Unmarshal(rawOut, &resp); err != nil {
		lines := bytes.Split(rawOut, []byte("\n"))
		parsed := false
		for i := len(lines) - 1; i >= 0; i-- {
			ln := bytes.TrimSpace(lines[i])
			if len(ln) == 0 || ln[0] != '{' {
				continue
			}
			if json.Unmarshal(ln, &resp) == nil {
				parsed = true
				break
			}
		}
		if !parsed {
			return nil, fmt.Errorf("plugin hook %s(%s) returned invalid JSON: %w", pluginID, req.Action, err)
		}
	}
	if !resp.OK {
		if strings.TrimSpace(resp.Error) != "" {
			return nil, errors.New(strings.TrimSpace(resp.Error))
		}
		return nil, fmt.Errorf("plugin hook %s(%s) returned ok=false", pluginID, req.Action)
	}
	return resp.Result, nil
}
