package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"sort"
	"strings"
	"time"
)

type grokAuthEntry struct {
	Key         string `json:"key"`
	AccessToken string `json:"access_token"`
	Token       string `json:"token"`
	Email       string `json:"email"`
	ExpiresAt   string `json:"expires_at"`
}

var (
	agySignedInRe = regexp.MustCompile(`(?i)signed in as\s+([^\s(]+)`)
)

// parseGrokAuthJSON supports both Grok Build CLI's nested map schema
// (`{"https://accounts.x.ai": {"key": "...", "email": "...", "expires_at": "..."}}`)
// and flat credential objects.
func parseGrokAuthJSON(raw []byte) (grokAuthEntry, bool, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return grokAuthEntry{}, false, true
	}
	var flat grokAuthEntry
	if err := json.Unmarshal(raw, &flat); err != nil {
		return grokAuthEntry{}, false, false
	}
	if strings.TrimSpace(flat.Key) != "" || strings.TrimSpace(flat.AccessToken) != "" || strings.TrimSpace(flat.Token) != "" {
		return flat, true, true
	}
	var nested map[string]grokAuthEntry
	if err := json.Unmarshal(raw, &nested); err == nil && len(nested) > 0 {
		keys := make([]string, 0, len(nested))
		for k := range nested {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			c := nested[k]
			if strings.TrimSpace(c.Key) != "" || strings.TrimSpace(c.AccessToken) != "" || strings.TrimSpace(c.Token) != "" {
				return c, true, true
			}
		}
	}
	return grokAuthEntry{}, false, true
}

func checkGrokAuth(_ context.Context, _ string) AuthStatus {
	if strings.TrimSpace(os.Getenv("XAI_API_KEY")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "XAI_API_KEY"}
	}
	grokHome := strings.TrimSpace(os.Getenv("GROK_HOME"))
	if grokHome == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return AuthStatus{State: AuthStateUnknown}
		}
		grokHome = filepath.Join(home, ".grok")
	}
	raw, err := os.ReadFile(filepath.Join(grokHome, "auth.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	cred, found, validJSON := parseGrokAuthJSON(raw)
	if !validJSON {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "凭证格式无效"}
	}
	if !found {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	if exp := strings.TrimSpace(cred.ExpiresAt); exp != "" {
		if t, err := time.Parse(time.RFC3339, exp); err == nil && time.Now().After(t) {
			return AuthStatus{State: AuthStateLoggedOut, Account: cred.Email, Detail: "登录已过期"}
		}
	}
	return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimSpace(cred.Email)}
}

func checkClaudeAuth(ctx context.Context, binPath string) AuthStatus {
	if strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")) != "" || strings.TrimSpace(os.Getenv("ANTHROPIC_AUTH_TOKEN")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "API Key"}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, _ := runProbeStdout(tctx, binPath, "auth", "status")
	if len(bytes.TrimSpace(out)) == 0 {
		return AuthStatus{State: AuthStateUnknown}
	}
	var resp struct {
		LoggedIn   bool   `json:"loggedIn"`
		AuthMethod string `json:"authMethod"`
		Email      string `json:"email"`
	}
	if err := json.Unmarshal(out, &resp); err != nil {
		return AuthStatus{State: AuthStateUnknown}
	}
	if resp.LoggedIn {
		acct := strings.TrimSpace(resp.Email)
		if acct == "" {
			acct = strings.TrimSpace(resp.AuthMethod)
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: acct}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkCodexAuth(ctx context.Context, binPath string) AuthStatus {
	home := CodexHomeDir()
	if p, ok := CodexProviderAt(home); ok {
		if p.EnvKey != "" && strings.TrimSpace(os.Getenv(p.EnvKey)) == "" && p.DotEnvValue(home) == "" {
			return AuthStatus{State: AuthStateLoggedOut, Provider: p.DisplayName, Detail: "未配置环境变量 " + p.EnvKey}
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: p.DisplayName, Provider: p.DisplayName}
	}
	if strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "OPENAI_API_KEY"}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, ok := runProbeCombinedOutput(tctx, binPath, "login", "status")
	return parseCodexLoginStatus(out, ok)
}

func parseCodexLoginStatus(out []byte, ok bool) AuthStatus {
	txt := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(string(out), ""))
	lower := strings.ToLower(txt)
	if strings.Contains(lower, "not logged in") {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	if ok && strings.Contains(lower, "logged in") {
		acct := strings.TrimSpace(strings.TrimPrefix(txt, "Logged in using "))
		if acct == txt {
			acct = ""
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: acct}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkDevinAuth(ctx context.Context, binPath string) AuthStatus {
	credPath := devinCredentialsPath()
	if credPath == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	raw, err := os.ReadFile(credPath)
	if err != nil {
		if os.IsNotExist(err) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
		}
		return AuthStatus{State: AuthStateUnknown}
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	// Enrich with real account email via `devin auth status` when binary is available.
	// Devin CLI contacts Devin's servers which can take 3-11s in real networks.
	if strings.TrimSpace(binPath) != "" {
		tctx, cancel := context.WithTimeout(ctx, devinAuthCheckTimeout)
		out, ok := runProbeCombinedOutput(tctx, binPath, "auth", "status")
		cancel()
		if st, parsed := parseDevinAuthStatusOutput(string(out), ok); parsed {
			return st
		}
	}
	return AuthStatus{State: AuthStateLoggedIn, Account: "Devin"}
}

func devinCredentialsPath() string {
	if goruntime.GOOS == "windows" {
		if app := strings.TrimSpace(os.Getenv("APPDATA")); app != "" {
			return filepath.Join(app, "devin", "credentials.toml")
		}
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "devin", "credentials.toml")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "devin", "credentials.toml")
}

func parseDevinAuthStatusOutput(raw string, ok bool) (AuthStatus, bool) {
	cleaned := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(raw, ""))
	if cleaned == "" {
		return AuthStatus{}, false
	}
	lower := strings.ToLower(cleaned)
	// Revoked/expired Devin tokens may still print "Logged in" at the top followed
	// by "Invalid token" / "Authentication required" / "try logging out and logging in again".
	for _, revoked := range []string{
		"not logged in",
		"not authenticated",
		"authentication required",
		"invalid token",
		"try logging out and logging in again",
	} {
		if strings.Contains(lower, revoked) {
			return AuthStatus{State: AuthStateLoggedOut, Detail: "登录已失效"}, true
		}
	}
	if !ok && !strings.Contains(lower, "logged in") {
		return AuthStatus{}, false
	}
	var email, name, tier string
	for _, ln := range strings.Split(cleaned, "\n") {
		k, v, has := strings.Cut(strings.TrimSpace(ln), ":")
		if !has {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "email":
			if email == "" && v != "" {
				email = v
			}
		case "name":
			if name == "" && v != "" {
				name = v
			}
		case "tier":
			if tier == "" && v != "" {
				tier = v
			}
		}
	}
	acct := email
	if acct == "" {
		acct = name
	}
	if acct == "" {
		acct = "Devin"
	}
	if strings.Contains(lower, "logged in") || email != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: acct, Detail: tier}, true
	}
	return AuthStatus{}, false
}

func checkAntigravityAuth(ctx context.Context, binPath string) AuthStatus {
	if strings.TrimSpace(binPath) == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	tctx, cancel := context.WithTimeout(ctx, authStatusCheckTimout)
	defer cancel()
	out, ok := runProbeCombinedOutput(tctx, binPath, "login", "--status")
	return parseAntigravityAuthOutput(string(out), ok)
}

func parseAntigravityAuthOutput(raw string, ok bool) AuthStatus {
	txt := strings.TrimSpace(ansiEscapeRe.ReplaceAllString(raw, ""))
	lower := strings.ToLower(txt)
	if strings.Contains(lower, "unknown flag") || strings.Contains(lower, "unknown command") || strings.Contains(lower, "unrecognized") {
		return AuthStatus{State: AuthStateUnknown}
	}
	if strings.Contains(lower, "not signed in") || strings.Contains(lower, "not logged in") || strings.Contains(lower, "no credentials") {
		return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
	}
	if !ok {
		return AuthStatus{State: AuthStateUnknown}
	}
	if m := agySignedInRe.FindStringSubmatch(txt); len(m) == 2 {
		return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimRight(m[1], ".,;:")}
	}
	if strings.Contains(lower, "signed in") || strings.Contains(lower, "logged in") {
		return AuthStatus{State: AuthStateLoggedIn, Account: "Antigravity"}
	}
	return AuthStatus{State: AuthStateUnknown}
}

func checkPiAuth(_ context.Context, _ string) AuthStatus {
	agentDir := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR"))
	if agentDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return AuthStatus{State: AuthStateUnknown}
		}
		agentDir = filepath.Join(home, ".pi", "agent")
	}
	var ready []string
	seen := map[string]bool{}
	addReady := func(name string) {
		name = strings.TrimSpace(name)
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		ready = append(ready, name)
	}

	if raw, err := os.ReadFile(filepath.Join(agentDir, "auth.json")); err == nil {
		var entries map[string]map[string]any
		if json.Unmarshal(raw, &entries) == nil {
			for prov, val := range entries {
				if hasNonEmptyStringField(val, "key", "apiKey", "api_key", "access", "accessToken", "access_token", "token", "refresh") {
					addReady(prov)
				}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(agentDir, "models.json")); err == nil {
		var cfg struct {
			Providers map[string]struct {
				APIKey string `json:"apiKey"`
			} `json:"providers"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			for prov, p := range cfg.Providers {
				if strings.TrimSpace(p.APIKey) != "" {
					addReady(prov)
				}
			}
		}
	}
	if len(ready) > 0 {
		sort.Strings(ready)
		label := strings.Join(ready, ", ")
		if len(ready) > 2 {
			label = fmt.Sprintf("%s, %s +%d", ready[0], ready[1], len(ready)-2)
		}
		return AuthStatus{State: AuthStateLoggedIn, Account: label}
	}
	for _, envKey := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未配置凭证"}
}

func checkKimiAuth(_ context.Context, _ string) AuthStatus {
	for _, envKey := range []string{"KIMI_API_KEY", "MOONSHOT_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	shareDir := KimiHomeDir()
	if shareDir == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	for _, credName := range []string{"credentials.json", "auth.json"} {
		if raw, err := os.ReadFile(filepath.Join(shareDir, credName)); err == nil {
			var m map[string]any
			if json.Unmarshal(raw, &m) == nil && hasNonEmptyStringField(m, "access_token", "accessToken", "token", "refresh_token", "api_key", "key") {
				acct, _ := m["email"].(string)
				if strings.TrimSpace(acct) == "" {
					acct = "Kimi"
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: strings.TrimSpace(acct)}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(shareDir, "config.toml")); err == nil {
		if kimiConfigHasAPIKey(string(raw)) {
			return AuthStatus{State: AuthStateLoggedIn, Account: "config.toml"}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkOpenCodeAuth(_ context.Context, _ string) AuthStatus {
	home, _ := os.UserHomeDir()
	var authPaths []string
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		authPaths = append(authPaths, filepath.Join(xdg, "opencode", "auth.json"))
	}
	if home != "" {
		authPaths = append(authPaths,
			filepath.Join(home, ".local", "share", "opencode", "auth.json"),
			filepath.Join(home, ".opencode", "auth.json"),
		)
	}
	for _, p := range authPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var entries map[string]map[string]any
		if json.Unmarshal(raw, &entries) == nil {
			var ready []string
			for prov, val := range entries {
				if hasNonEmptyStringField(val, "key", "apiKey", "access", "access_token", "token", "refresh") {
					ready = append(ready, prov)
				}
			}
			if len(ready) > 0 {
				sort.Strings(ready)
				label := strings.Join(ready, ", ")
				if len(ready) > 2 {
					label = fmt.Sprintf("%s, %s +%d", ready[0], ready[1], len(ready)-2)
				}
				return AuthStatus{State: AuthStateLoggedIn, Account: label}
			}
		}
	}

	var cfgPaths []string
	if p := strings.TrimSpace(os.Getenv("OPENCODE_CONFIG")); p != "" {
		cfgPaths = append(cfgPaths, p)
	}
	if home != "" {
		cfgPaths = append(cfgPaths,
			filepath.Join(home, ".config", "opencode", "opencode.json"),
			filepath.Join(home, ".opencode", "opencode.json"),
		)
	}
	for _, p := range cfgPaths {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var cfg struct {
			Provider map[string]struct {
				Options map[string]any `json:"options"`
			} `json:"provider"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			for prov, pr := range cfg.Provider {
				if hasNonEmptyStringField(pr.Options, "apiKey", "api_key", "key", "token") {
					return AuthStatus{State: AuthStateLoggedIn, Account: prov}
				}
			}
		}
	}
	for _, envKey := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func checkGeminiAuth(_ context.Context, _ string) AuthStatus {
	for _, envKey := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"} {
		if strings.TrimSpace(os.Getenv(envKey)) != "" {
			return AuthStatus{State: AuthStateLoggedIn, Account: envKey}
		}
	}
	if strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")) != "" && strings.TrimSpace(os.Getenv("GOOGLE_GENAI_USE_VERTEXAI")) != "" {
		return AuthStatus{State: AuthStateLoggedIn, Account: "Vertex AI"}
	}
	geminiHome := GeminiConfigDir()
	if geminiHome == "" {
		return AuthStatus{State: AuthStateUnknown}
	}
	var activeEmail string
	if raw, err := os.ReadFile(filepath.Join(geminiHome, "google_accounts.json")); err == nil {
		var acc struct {
			Active string `json:"active"`
		}
		if json.Unmarshal(raw, &acc) == nil && strings.TrimSpace(acc.Active) != "" {
			activeEmail = strings.TrimSpace(acc.Active)
		}
	}
	if raw, err := os.ReadFile(filepath.Join(geminiHome, "oauth_creds.json")); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && hasNonEmptyStringField(m, "access_token", "refresh_token", "id_token") {
			acct := activeEmail
			if acct == "" {
				acct = "Google OAuth"
			}
			return AuthStatus{State: AuthStateLoggedIn, Account: acct}
		}
	}
	return AuthStatus{State: AuthStateLoggedOut, Detail: "未登录"}
}

func hasNonEmptyStringField(m map[string]any, keys ...string) bool {
	if len(m) == 0 {
		return false
	}
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}
