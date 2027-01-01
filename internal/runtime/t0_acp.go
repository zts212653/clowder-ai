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

// cursorACPArgs launches Cursor Agent CLI as an ACP server with workspace trust enabled.
// Cursor CLI defines --trust as a parent-level flag that must precede the `acp` subcommand
// (flags placed after `acp` are ignored by the subcommand); --trust grants workspace trust
// only without escalating to --yolo / --force tool auto-approval.
var cursorACPArgs = []string{"--trust", "acp"}

// CursorRunner runs Cursor Agent CLI via native ACP (`cursor-agent --trust acp`).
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
	return (&ACPRunner{Binary: bin, Args: cursorACPArgs}).Run(ctx, req)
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
	return ProbeACPModels(ctx, binPath, cursorACPArgs, 15*time.Second)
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
	if json.Unmarshal(bytes.TrimSpace(StripJSONC(raw)), &doc) != nil {
		return AuthStatus{State: AuthStateUnknown}
	}
	if account, ok := ParseCopilotConfigAuth(doc); ok {
		return AuthStatus{State: AuthStateLoggedIn, Account: account}
	}
	return AuthStatus{State: AuthStateUnknown}
}

// StripJSONC strips an optional UTF-8 BOM, // and /* */ comments, and trailing
// commas before } or ] while preserving string literals.
func StripJSONC(src []byte) []byte {
	src = bytes.TrimPrefix(src, []byte{0xEF, 0xBB, 0xBF})
	out := make([]byte, 0, len(src))
	inStr := false
	escaped := false
	for i := 0; i < len(src); i++ {
		c := src[i]
		if inStr {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			out = append(out, c)
			continue
		}
		if c == '/' && i+1 < len(src) {
			if src[i+1] == '/' {
				i += 2
				for i < len(src) && src[i] != '\n' {
					i++
				}
				if i < len(src) {
					out = append(out, '\n')
				}
				continue
			}
			if src[i+1] == '*' {
				i += 2
				for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
					i++
				}
				i++
				out = append(out, ' ')
				continue
			}
		}
		if c == '}' || c == ']' {
			j := len(out) - 1
			for j >= 0 && isJSONSpace(out[j]) {
				j--
			}
			if j >= 0 && out[j] == ',' {
				k := j - 1
				for k >= 0 && isJSONSpace(out[k]) {
					k--
				}
				if k >= 0 && out[k] != '[' && out[k] != '{' && out[k] != ',' {
					out = append(out[:j], out[j+1:]...)
				}
			}
		}
		out = append(out, c)
	}
	return out
}

func isJSONSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n'
}

// ParseCopilotConfigAuth extracts sign-in state and the active account identifier
// from a decoded Copilot CLI config.json object (supporting both 1.0+ camelCase
// and legacy snake_case schemas).
func ParseCopilotConfigAuth(doc map[string]any) (account string, loggedIn bool) {
	if len(doc) == 0 {
		return "", false
	}
	for _, k := range []string{"lastLoggedInUser", "last_logged_in_user", "loggedInUser", "logged_in_user"} {
		if u := extractUserIdentity(doc[k]); u != "" {
			return u, true
		}
	}
	if u := extractStringField(doc, "login", "username", "email", "user"); u != "" {
		return u, true
	}
	for _, k := range []string{"loggedInUsers", "logged_in_users"} {
		if users, ok := doc[k].([]any); ok {
			for _, item := range users {
				if u := extractUserIdentity(item); u != "" {
					return u, true
				}
			}
		}
	}
	if extractStringField(doc, "oauthToken", "oauth_token", "token", "githubToken", "github_token", "accessToken", "access_token") != "" {
		return "", true
	}
	for _, k := range []string{"copilotTokens", "copilot_tokens"} {
		if tokens, ok := doc[k].(map[string]any); ok {
			for _, v := range tokens {
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					return "", true
				}
			}
		}
	}
	return "", false
}

func extractUserIdentity(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case map[string]any:
		return extractStringField(x, "login", "username", "email", "user")
	default:
		return ""
	}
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

// CodeBuddyAuthSession captures the parsed identity and OAuth token fields from
// CodeBuddy CLI's native Tencent-Cloud.coding-copilot.info session file.
type CodeBuddyAuthSession struct {
	UID              string
	Nickname         string
	EnterpriseID     string
	EnterpriseName   string
	PhoneNumber      string
	AccessToken      string
	RefreshToken     string
	Domain           string
	InternetEnv      string
	ExpiresAt        int64
	RefreshExpiresAt int64
}

// CodeBuddyInternetEnvForDomain maps a CodeBuddy session auth.domain to its
// CODEBUDDY_INTERNET_ENVIRONMENT value (matching CodeBuddy CLI's product.json).
func CodeBuddyInternetEnvForDomain(domain string) string {
	host := strings.ToLower(strings.TrimSpace(domain))
	if host == "" {
		return ""
	}
	if i := strings.Index(host, "://"); i >= 0 {
		host = host[i+3:]
	}
	if i := strings.IndexAny(host, "/:?#"); i >= 0 {
		host = host[:i]
	}
	switch host {
	case "copilot.tencent.com", "staging-copilot.tencent.com",
		"www.codebuddy.cn", "staging.codebuddy.cn",
		"www.workbuddy.cn", "staging.workbuddy.cn":
		return "internal"
	case "www.codebuddy.ai", "staging-codebuddy.tencent.com":
		return "external"
	case "tencent.sso.copilot.tencent.com", "tencent.sso.copilot-staging.tencent.com",
		"tencent.sso.codebuddy.cn", "tencent.staging-sso.codebuddy.cn":
		return "ioa"
	}
	switch {
	case strings.HasSuffix(host, ".sso.copilot.tencent.com"),
		strings.HasSuffix(host, ".sso.copilot-staging.tencent.com"),
		strings.HasSuffix(host, ".copilot.qq.com"),
		strings.HasSuffix(host, ".copilot-staging.qq.com"):
		return "cloudhosted"
	case strings.HasSuffix(host, ".codebuddy.cn"), strings.HasSuffix(host, ".workbuddy.cn"):
		return "internal"
	case strings.HasSuffix(host, ".codebuddy.ai"):
		return "external"
	default:
		return ""
	}
}

// ParseCodeBuddyAuthSession decodes CodeBuddy CLI's native auth session JSON.
func ParseCodeBuddyAuthSession(raw []byte) (CodeBuddyAuthSession, bool) {
	cleaned := bytes.TrimSpace(StripJSONC(raw))
	if len(cleaned) == 0 {
		return CodeBuddyAuthSession{}, false
	}
	var doc struct {
		Account struct {
			UID            string `json:"uid"`
			Nickname       string `json:"nickname"`
			EnterpriseID   string `json:"enterpriseId"`
			EnterpriseName string `json:"enterpriseName"`
			PhoneNumber    string `json:"phoneNumber"`
		} `json:"account"`
		Auth struct {
			AccessToken      string `json:"accessToken"`
			RefreshToken     string `json:"refreshToken"`
			Domain           string `json:"domain"`
			ExpiresAt        int64  `json:"expiresAt"`
			RefreshExpiresAt int64  `json:"refreshExpiresAt"`
		} `json:"auth"`
	}
	if json.Unmarshal(cleaned, &doc) != nil {
		return CodeBuddyAuthSession{}, false
	}
	access := strings.TrimSpace(doc.Auth.AccessToken)
	refresh := strings.TrimSpace(doc.Auth.RefreshToken)
	if access == "" && refresh == "" {
		return CodeBuddyAuthSession{}, false
	}
	dom := strings.TrimSpace(doc.Auth.Domain)
	return CodeBuddyAuthSession{
		UID:              strings.TrimSpace(doc.Account.UID),
		Nickname:         strings.TrimSpace(doc.Account.Nickname),
		EnterpriseID:     strings.TrimSpace(doc.Account.EnterpriseID),
		EnterpriseName:   strings.TrimSpace(doc.Account.EnterpriseName),
		PhoneNumber:      strings.TrimSpace(doc.Account.PhoneNumber),
		AccessToken:      access,
		RefreshToken:     refresh,
		Domain:           dom,
		InternetEnv:      CodeBuddyInternetEnvForDomain(dom),
		ExpiresAt:        doc.Auth.ExpiresAt,
		RefreshExpiresAt: doc.Auth.RefreshExpiresAt,
	}, true
}

func checkCodeBuddyAuth(ctx context.Context, _ string) AuthStatus {
	getenv := probeGetenv(ctx)
	if envKey := firstEnvPresent(getenv, "CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"); envKey != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
	}
	if authPath := codebuddyAuthPath(getenv); authPath != "" {
		if _, err := os.Stat(authPath + ".logged-out"); err == nil {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		if raw, err := os.ReadFile(authPath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			if sess, ok := ParseCodeBuddyAuthSession(raw); ok {
				account := sess.Nickname
				if account == "" {
					account = sess.UID
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: account}
			}
		}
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
