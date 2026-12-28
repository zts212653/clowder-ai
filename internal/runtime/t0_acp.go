package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// CopilotRunner runs GitHub Copilot CLI via native ACP (`copilot --acp --allow-all`).
// Copilot CLI advertises `_meta.steering.supported=true` and handles mid-turn steering via `_session/steering`.
type CopilotRunner struct{ Binary string }

func (r *CopilotRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "copilot"
	}
	return (&ACPRunner{Binary: bin, Args: []string{"--acp", "--allow-all"}}).Run(ctx, req)
}

// CursorRunner runs Cursor Agent CLI via native ACP (`cursor-agent acp`).
type CursorRunner struct{ Binary string }

func (r *CursorRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		if resolved, ok := resolveCursorBinaryPath(); ok {
			bin = resolved
		} else {
			bin = "cursor-agent"
		}
	}
	return (&ACPRunner{Binary: bin, Args: []string{"acp"}}).Run(ctx, req)
}

// QwenRunner runs Qwen Code CLI via native ACP (`qwen --acp --yolo`).
type QwenRunner struct{ Binary string }

func (r *QwenRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "qwen"
	}
	return (&ACPRunner{Binary: bin, Args: []string{"--acp", "--yolo"}}).Run(ctx, req)
}

// CodeBuddyRunner runs Tencent CodeBuddy Code CLI via native ACP (`codebuddy --acp --permission-mode bypassPermissions`).
type CodeBuddyRunner struct{ Binary string }

func (r *CodeBuddyRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "codebuddy"
	}
	return (&ACPRunner{Binary: bin, Args: []string{"--acp", "--permission-mode", "bypassPermissions"}}).Run(ctx, req)
}

// TraeRunner runs ByteDance TRAE CLI via native ACP (`traecli acp serve --yolo`).
// TRAE CLI advertises `_meta.steering.supported=true` and handles mid-turn steering via `_session/steering`.
type TraeRunner struct{ Binary string }

func (r *TraeRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		if resolved, ok := resolveTraeBinaryPath(); ok {
			bin = resolved
		} else {
			bin = "traecli"
		}
	}
	return (&ACPRunner{Binary: bin, Args: []string{"acp", "serve", "--yolo"}}).Run(ctx, req)
}

// resolveTraeBinaryPath resolves the official native TRAE CLI binary (`traecli` / `traex` / `trae-cli`).
// Checking `traecli` and `traex` ahead of `trae-cli` avoids false matches against the legacy
// Python `bytedance/trae-agent` package when the official native TRAE CLI is installed.
func resolveTraeBinaryPath() (string, bool) {
	for _, name := range []string{"traecli", "traex", "trae-cli"} {
		if p, ok := ResolveCLIBinary(name); ok && p != "" {
			return p, true
		}
	}
	return "", false
}

// resolveCursorBinaryPath resolves `cursor-agent` first and only accepts an `agent`
// executable if its resolved path explicitly belongs to Cursor (avoiding collisions
// with unrelated binaries such as Grok's `~/.local/bin/agent` alias).
func resolveCursorBinaryPath() (string, bool) {
	if p, ok := ResolveCLIBinary("cursor-agent"); ok && p != "" {
		return p, true
	}
	if p, ok := ResolveCLIBinary("agent"); ok && p != "" {
		resolved := p
		if real, err := procutil.EvalPath(p); err == nil && real != "" {
			resolved = real
		}
		lower := strings.ToLower(filepath.ToSlash(resolved))
		if strings.Contains(lower, "cursor") {
			return p, true
		}
	}
	return "", false
}

func probeCopilotModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	return ProbeACPModels(ctx, binPath, []string{"--acp", "--allow-all"}, 15*time.Second)
}

func probeCursorModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	return ProbeACPModels(ctx, binPath, []string{"acp"}, 15*time.Second)
}

func probeQwenModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	return ProbeACPModels(ctx, binPath, []string{"--acp", "--yolo"}, 15*time.Second)
}

func probeCodeBuddyModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	return ProbeACPModels(ctx, binPath, []string{"--acp", "--permission-mode", "bypassPermissions"}, 15*time.Second)
}

func probeTraeModels(ctx context.Context, binPath string) (probedModelsResult, bool) {
	return ProbeACPModels(ctx, binPath, []string{"acp", "serve", "--yolo"}, 15*time.Second)
}

func firstEnvPresent(getenv func(string) string, keys ...string) string {
	for _, k := range keys {
		if strings.TrimSpace(getenv(k)) != "" {
			return k
		}
	}
	return ""
}

func checkCopilotAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	if envKey := firstEnvPresent(getenv, "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"); envKey != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
	}
	dir := copilotHomeDir(getenv)
	if dir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	var doc map[string]any
	if json.Unmarshal(bytes.TrimSpace(raw), &doc) != nil {
		return AuthStatus{State: AuthStateUnknown}
	}
	if u := extractStringField(doc, "logged_in_user", "login", "username", "email", "user"); u != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: u}
	}
	if tok := extractStringField(doc, "oauth_token", "token", "github_token"); tok != "" {
		return AuthStatus{State: AuthStateLoggedIn}
	}
	if users, ok := doc["logged_in_users"].([]any); ok && len(users) > 0 {
		if first, ok := users[0].(map[string]any); ok {
			return AuthStatus{State: AuthStateLoggedIn, Account: extractStringField(first, "login", "username", "email")}
		}
		return AuthStatus{State: AuthStateLoggedIn}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkCursorAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	if envKey := firstEnvPresent(getenv, "CURSOR_API_KEY"); envKey != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
	}
	dir := cursorConfigDir(getenv)
	if dir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	for _, name := range []string{"auth.json", "cli-config.json"} {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		if extractStringField(doc, "accessToken", "access_token", "apiKey", "api_key", "token") != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: extractStringField(doc, "email", "user", "username")}
		}
		if name == "cli-config.json" && extractStringField(doc, "email", "user") != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: extractStringField(doc, "email", "user")}
		}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkQwenAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	if envKey := firstEnvPresent(getenv, "DASHSCOPE_API_KEY", "BAILIAN_TOKEN_PLAN_API_KEY", "OPENAI_API_KEY"); envKey != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
	}
	dir := qwenHomeDir(getenv)
	if dir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "oauth_creds.json")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		var doc map[string]any
		if json.Unmarshal(raw, &doc) == nil && extractStringField(doc, "access_token", "refresh_token", "token") != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: extractStringField(doc, "email", "username", "user")}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "settings.json")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		var doc struct {
			Env      map[string]string `json:"env"`
			Security struct {
				Auth struct {
					SelectedType string `json:"selectedType"`
				} `json:"auth"`
			} `json:"security"`
		}
		if json.Unmarshal(raw, &doc) == nil {
			for _, k := range []string{"DASHSCOPE_API_KEY", "BAILIAN_TOKEN_PLAN_API_KEY", "OPENAI_API_KEY"} {
				if strings.TrimSpace(doc.Env[k]) != "" {
					return AuthStatus{State: AuthStateLoggedIn, Account: k}
				}
			}
			if t := strings.TrimSpace(doc.Security.Auth.SelectedType); t != "" {
				return AuthStatus{State: AuthStateLoggedIn, Account: t}
			}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkCodeBuddyAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	if envKey := firstEnvPresent(getenv, "CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"); envKey != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
	}
	dir := codebuddyConfigDir(getenv)
	if dir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "credentials.json")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		var doc map[string]any
		if json.Unmarshal(raw, &doc) == nil && extractStringField(doc, "apiKey", "api_key", "accessToken", "access_token", "token") != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: extractStringField(doc, "email", "username", "user")}
		}
	}
	if entries, err := os.ReadDir(filepath.Join(dir, "local_storage")); err == nil && len(entries) > 0 {
		return AuthStatus{State: AuthStateLoggedIn}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkTraeAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	if envKey := firstEnvPresent(getenv, "TRAECLI_PERSONAL_ACCESS_TOKEN", "TRAE_ACCESS_TOKEN"); envKey != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
	}
	cliDir := traeCLIHomeDir(getenv)
	traeDir := traeHomeDir(getenv)
	var candidates []string
	if cliDir != "" {
		candidates = append(candidates, filepath.Join(cliDir, "auth.json"))
	}
	if traeDir != "" {
		fallback := filepath.Join(traeDir, "auth.json")
		if len(candidates) == 0 || !procutil.SamePath(fallback, candidates[0]) {
			candidates = append(candidates, fallback)
		}
	}
	if len(candidates) == 0 {
		return AuthStatus{State: AuthStateUnknown}
	}
	for _, p := range candidates {
		raw, err := os.ReadFile(p)
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		if nested, ok := doc["trae"].(map[string]any); ok {
			if extractStringField(nested, "access_token", "token", "refresh_token") != "" {
				return AuthStatus{
					State:   AuthStateLoggedIn,
					Account: extractStringField(nested, "user_email", "email", "user_name", "username", "user_id"),
				}
			}
		}
		if tokens, ok := doc["tokens"].(map[string]any); ok {
			if extractStringField(tokens, "access_token", "refresh_token", "id_token") != "" {
				return AuthStatus{
					State:   AuthStateLoggedIn,
					Account: extractStringField(doc, "user_email", "email", "user_name", "username"),
				}
			}
		}
		if extractStringField(doc, "OPENAI_API_KEY", "access_token", "token", "api_key", "apiKey") != "" {
			return AuthStatus{
				State:   AuthStateLoggedIn,
				Account: extractStringField(doc, "user_email", "email", "user_name", "username", "user_id"),
			}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func extractStringField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}
