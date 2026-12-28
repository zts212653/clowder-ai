package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// fileBackedDriver implements AccountDriver for built-in CLI harnesses that store
// credentials inside a config directory and/or accept a direct API token env var.
type fileBackedDriver struct {
	id                string
	tokenLabel        string
	tokenPlaceholder  string
	tokenHint         string
	manualAddHint     string
	hostDirFn         func(*Manager) string
	liveCredPathFn    func(*Manager) string
	configDirEnv      string
	extraDirEnvs      func(dir string) map[string]string
	credFile          string
	tokenEnv          string
	extraTokenEnvs    []string
	stripEnv          []string
	symlinkItems      []string
	tomlFileStoreFile string
	isoSeedFiles      map[string]string
}

func copilotDriver() AccountDriver {
	return fileBackedDriver{
		id:               AdapterCopilot,
		tokenLabel:       "GitHub Token / config.json",
		tokenPlaceholder: "github_pat_...",
		tokenHint:        "粘贴含 Copilot 权限的 GitHub Fine-Grained PAT（github_pat_...）或使用上方官方登录。",
		hostDirFn:        func(m *Manager) string { return m.copilotHomeFn() },
		configDirEnv:     "COPILOT_HOME",
		credFile:         "config.json",
		tokenEnv:         "COPILOT_GITHUB_TOKEN",
		stripEnv:         []string{"COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"},
		symlinkItems:     []string{"copilot-instructions.md", "mcp-config.json", "skills"},
		isoSeedFiles:     map[string]string{"config.json": "{\"storeTokenPlaintext\":true}\n"},
	}
}

func cursorDriver() AccountDriver {
	return fileBackedDriver{
		id:               AdapterCursor,
		tokenLabel:       "Cursor API Key / auth.json",
		tokenPlaceholder: "key_...",
		tokenHint:        "粘贴 Cursor API Key（CURSOR_API_KEY）或使用上方浏览器登录。",
		hostDirFn:        func(m *Manager) string { return m.cursorConfigDirFn() },
		configDirEnv:     "CURSOR_CONFIG_DIR",
		credFile:         "auth.json",
		tokenEnv:         "CURSOR_API_KEY",
		stripEnv:         []string{"CURSOR_API_KEY"},
		symlinkItems:     []string{"rules", "mcp.json", "skills", "cli-config.json"},
	}
}

func qwenDriver() AccountDriver {
	return fileBackedDriver{
		id:               AdapterQwen,
		tokenLabel:       "API Key / oauth_creds.json",
		tokenPlaceholder: "sk-...",
		tokenHint:        "粘贴 DashScope / OpenAI API Key，或粘贴 ~/.qwen/oauth_creds.json 凭据。",
		manualAddHint:    "也可在终端运行 qwen 后执行 /auth 完成登录。",
		hostDirFn:        func(m *Manager) string { return m.qwenHomeFn() },
		configDirEnv:     "QWEN_HOME",
		credFile:         "oauth_creds.json",
		tokenEnv:         "DASHSCOPE_API_KEY",
		extraTokenEnvs:   []string{"OPENAI_API_KEY"},
		stripEnv:         []string{"DASHSCOPE_API_KEY", "BAILIAN_TOKEN_PLAN_API_KEY", "OPENAI_API_KEY"},
		symlinkItems:     []string{"QWEN.md", "AGENTS.md", "settings.json", "skills"},
	}
}

func codebuddyDriver() AccountDriver {
	return fileBackedDriver{
		id:               AdapterCodeBuddy,
		tokenLabel:       "CodeBuddy API Key / credentials.json",
		tokenPlaceholder: "cb_...",
		tokenHint:        "粘贴 CODEBUDDY_API_KEY 或使用上方微信 / Google / GitHub 登录。",
		hostDirFn:        func(m *Manager) string { return m.codebuddyConfigDirFn() },
		configDirEnv:     "CODEBUDDY_CONFIG_DIR",
		credFile:         "credentials.json",
		tokenEnv:         "CODEBUDDY_API_KEY",
		stripEnv:         []string{"CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"},
		symlinkItems:     []string{"CODEBUDDY.md", "CODEBUDDY.mdc", ".mcp.json", "mcp.json", "skills", "settings.json"},
	}
}

func traeDriver() AccountDriver {
	return fileBackedDriver{
		id:               AdapterTrae,
		tokenLabel:       "TRAE PAT / auth.json",
		tokenPlaceholder: "粘贴 TRAECLI_PERSONAL_ACCESS_TOKEN 或 ~/.trae/cli/auth.json",
		tokenHint:        "粘贴企业 PAT（TRAECLI_PERSONAL_ACCESS_TOKEN）或 ~/.trae/cli/auth.json 凭据，也可使用上方浏览器登录。",
		hostDirFn:        func(m *Manager) string { return m.traeHomeFn() },
		liveCredPathFn:   func(m *Manager) string { return filepath.Join(m.traeCLIHomeFn(), "auth.json") },
		configDirEnv:     "TRAE_HOME",
		extraDirEnvs: func(dir string) map[string]string {
			return map[string]string{"TRAECLI_HOME": filepath.Join(dir, "cli")}
		},
		credFile:          filepath.FromSlash("cli/auth.json"),
		tokenEnv:          "TRAECLI_PERSONAL_ACCESS_TOKEN",
		stripEnv:          []string{"TRAECLI_PERSONAL_ACCESS_TOKEN", "TRAE_ACCESS_TOKEN"},
		symlinkItems:      []string{"AGENTS.md", "skills", "rules", "agents"},
		tomlFileStoreFile: "traecli.toml",
		isoSeedFiles:      map[string]string{"traecli.toml": "cli_auth_credentials_store = \"file\"\n"},
	}
}

func (d fileBackedDriver) ID() string { return d.id }

func (d fileBackedDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        true,
		TokenLabel:         d.tokenLabel,
		TokenPlaceholder:   d.tokenPlaceholder,
		TokenHint:          d.tokenHint,
		ManualAddHint:      d.manualAddHint,
		SupportsQuota:      false,
		SupportsAutoSwitch: true,
	}
}

func (d fileBackedDriver) liveCredPath(m *Manager) string {
	if d.liveCredPathFn != nil {
		return strings.TrimSpace(d.liveCredPathFn(m))
	}
	dir := strings.TrimSpace(d.hostDirFn(m))
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, d.credFile)
}

func (d fileBackedDriver) dirEnv(dir string) map[string]string {
	env := map[string]string{d.configDirEnv: dir}
	if d.extraDirEnvs != nil {
		for k, v := range d.extraDirEnvs(dir) {
			env[k] = v
		}
	}
	return env
}

func (d fileBackedDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	p := d.liveCredPath(m)
	if p == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	acc, ok := d.parseCredentialJSON(bytes.TrimSpace(raw), "")
	if !ok {
		return nil, ""
	}
	acc.Source = "live"
	return []Account{acc}, acc.ID
}

func (d fileBackedDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	p := d.liveCredPath(m)
	if p == "" {
		return fmt.Errorf("未找到 %s 配置目录", d.id)
	}
	raw := bytes.TrimSpace(acc.Auth)
	if len(raw) == 0 {
		return fmt.Errorf("缺少 %s 凭证", d.id)
	}
	return writeFileAtomic(p, append(raw, '\n'), 0o600)
}

func (d fileBackedDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-"+d.id+"-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	if sub := filepath.Dir(d.credFile); sub != "" && sub != "." {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			return "", nil, nil, err
		}
	}
	for rel, content := range d.isoSeedFiles {
		_ = writeFileAtomic(filepath.Join(dir, filepath.FromSlash(rel)), []byte(content), 0o600)
	}
	return dir, d.dirEnv(dir), append([]string(nil), d.stripEnv...), nil
}

func (d fileBackedDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, d.credFile))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, fmt.Errorf("未检测到 %s 登录凭证", d.id)
	}
	acc, ok := d.parseCredentialJSON(bytes.TrimSpace(raw), alias)
	if !ok {
		return Account{}, fmt.Errorf("无法解析 %s 登录凭证", d.id)
	}
	acc.Source = "oauth"
	return acc, nil
}

func (d fileBackedDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	if len(raw) == 0 {
		return Account{}, errors.New("凭证内容不能为空")
	}
	if json.Valid(raw) {
		if acc, ok := d.parseCredentialJSON(raw, alias); ok {
			acc.Source = "api-key"
			return acc, nil
		}
	}
	payload, err := json.Marshal(map[string]string{"apiKey": string(raw)})
	if err != nil {
		return Account{}, err
	}
	user := d.id + "-" + shortHash(payload)
	lbl := strings.TrimSpace(alias)
	if lbl == "" {
		lbl = user
	}
	now := time.Now().UTC()
	return Account{
		ID:        stableAccountID(d.id, user),
		Adapter:   d.id,
		User:      user,
		Alias:     lbl,
		Plan:      "API Key",
		Source:    "api-key",
		AuthKind:  AuthKindAPIKey,
		InPool:    true,
		SeenAt:    now,
		UpdatedAt: now,
		Auth:      payload,
	}, nil
}

func (d fileBackedDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) {
	return Account{}, false
}

func (d fileBackedDriver) ProbeQuota(_ context.Context, _ *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	readAt := now
	return AccountQuota{Plan: acc.Plan, ReadAt: &readAt}, false
}

func (d fileBackedDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, fmt.Errorf("缺少 %s 凭证", d.id)
	}
	// Pure API-key payload injects directly via env without touching the filesystem.
	var obj map[string]any
	if json.Unmarshal(rawAuth, &obj) == nil {
		if key, ok := obj["apiKey"].(string); ok && strings.TrimSpace(key) != "" && len(obj) <= 2 {
			env := map[string]string{d.tokenEnv: strings.TrimSpace(key)}
			for _, extra := range d.extraTokenEnvs {
				env[extra] = strings.TrimSpace(key)
			}
			if d.id == AdapterCodeBuddy {
				if ie, ok := obj["internetEnvironment"].(string); ok && strings.TrimSpace(ie) != "" {
					env["CODEBUDDY_INTERNET_ENVIRONMENT"] = strings.TrimSpace(ie)
				}
			}
			return env, append([]string(nil), d.stripEnv...), nil, nil
		}
	}

	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	hostDir := strings.TrimSpace(d.hostDirFn(m))
	if hostDir != "" && len(d.symlinkItems) > 0 {
		symlinkHostItems(hostDir, profileDir, d.symlinkItems...)
	}
	if d.tomlFileStoreFile != "" {
		var rawHostCfg string
		if hostDir != "" {
			if raw, err := os.ReadFile(filepath.Join(hostDir, d.tomlFileStoreFile)); err == nil {
				rawHostCfg = string(raw)
			}
		}
		if err := writeCodexFileStoreConfigText(rawHostCfg, filepath.Join(profileDir, d.tomlFileStoreFile)); err != nil {
			return nil, nil, nil, err
		}
	}
	credPath := filepath.Join(profileDir, d.credFile)
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(credPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}
	return d.dirEnv(profileDir),
		append([]string(nil), d.stripEnv...),
		syncBack,
		nil
}

func (d fileBackedDriver) parseCredentialJSON(raw []byte, alias string) (Account, bool) {
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil || len(obj) == 0 {
		return Account{}, false
	}
	hasSecret := false
	for _, k := range []string{"apiKey", "api_key", "OPENAI_API_KEY", "accessToken", "access_token", "refresh_token", "oauth_token", "token", "github_token", "logged_in_user"} {
		if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
			hasSecret = true
			break
		}
	}
	nestedTrae, _ := obj["trae"].(map[string]any)
	nestedTokens, _ := obj["tokens"].(map[string]any)
	if !hasSecret {
		for _, sub := range []map[string]any{nestedTrae, nestedTokens} {
			for _, k := range []string{"access_token", "token", "refresh_token", "id_token"} {
				if s, ok := sub[k].(string); ok && strings.TrimSpace(s) != "" {
					hasSecret = true
					break
				}
			}
		}
	}
	if !hasSecret {
		if users, ok := obj["logged_in_users"].([]any); ok && len(users) > 0 {
			hasSecret = true
		}
	}
	if !hasSecret {
		return Account{}, false
	}
	user := ""
	email := ""
	for _, src := range []map[string]any{obj, nestedTrae} {
		for _, k := range []string{"user_email", "email", "logged_in_user", "login", "user_name", "username", "user", "user_id", "account"} {
			if s, ok := src[k].(string); ok && strings.TrimSpace(s) != "" {
				if (k == "email" || k == "user_email") && email == "" {
					email = strings.TrimSpace(s)
				}
				if user == "" {
					user = strings.TrimSpace(s)
				}
			}
		}
	}
	if user == "" {
		if users, ok := obj["logged_in_users"].([]any); ok && len(users) > 0 {
			if first, ok := users[0].(map[string]any); ok {
				for _, k := range []string{"login", "username", "email", "user"} {
					if s, ok := first[k].(string); ok && strings.TrimSpace(s) != "" {
						user = strings.TrimSpace(s)
						if k == "email" && email == "" {
							email = user
						}
						break
					}
				}
			}
		}
	}
	if user == "" {
		user = d.id + "-" + shortHash(raw)
	}
	lbl := strings.TrimSpace(alias)
	if lbl == "" {
		lbl = user
	}
	authKind := AuthKindOAuth
	plan := ""
	if k, ok := obj["apiKey"].(string); ok && strings.TrimSpace(k) != "" && len(obj) <= 2 {
		authKind = AuthKindAPIKey
		plan = "API Key"
	}
	now := time.Now().UTC()
	return Account{
		ID:        stableAccountID(d.id, user),
		Adapter:   d.id,
		User:      user,
		Email:     email,
		Alias:     lbl,
		Plan:      plan,
		AuthKind:  authKind,
		InPool:    true,
		SeenAt:    now,
		UpdatedAt: now,
		Auth:      json.RawMessage(append([]byte(nil), raw...)),
	}, true
}
