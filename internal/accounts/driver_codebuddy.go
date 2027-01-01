package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

type codebuddyDriver struct{}

var codebuddySymlinkItems = []string{"CODEBUDDY.md", "CODEBUDDY.mdc", ".mcp.json", "mcp.json", "skills", "settings.json"}

func codebuddyStripEnv() []string {
	return []string{
		"CODEBUDDY_API_KEY",
		"CODEBUDDY_AUTH_TOKEN",
		"CODEBUDDY_INTERNET_ENVIRONMENT",
		"CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT",
	}
}

func (codebuddyDriver) ID() string { return AdapterCodeBuddy }

func (codebuddyDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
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
		TokenLabel:         "CodeBuddy API Key / 登录凭证 JSON",
		TokenPlaceholder:   "cb_...",
		TokenHint:          "粘贴 CODEBUDDY_API_KEY 或原生登录会话 JSON，或使用上方微信 / Google / GitHub 登录。",
		SupportsQuota:      false,
		SupportsAutoSwitch: true,
	}
}

func (codebuddyDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	authPath := strings.TrimSpace(m.codebuddyAuthPathFn())
	if authPath == "" {
		return nil, ""
	}
	if _, err := os.Stat(authPath + ".logged-out"); err == nil {
		return nil, ""
	}
	raw, err := os.ReadFile(authPath)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	acc, ok := parseCodeBuddyCredential(raw, "")
	if !ok {
		return nil, ""
	}
	acc.Source = "live"
	return []Account{acc}, acc.ID
}

func (codebuddyDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	raw := bytes.TrimSpace(acc.Auth)
	if len(raw) == 0 {
		return errors.New("缺少 codebuddy 凭证")
	}
	sess, ok := clowderruntime.ParseCodeBuddyAuthSession(raw)
	if !ok || sess.AccessToken == "" {
		// CodeBuddy CLI stores pluginSecrets in ~/.codebuddy/credentials.json and never reads
		// API keys from that file; refuse host switching for non-native credentials while still
		// allowing per-member account binding via PrepareRuntime.
		return errors.New("CodeBuddy API Key 账号不支持设为本机默认登录，请直接绑定给指定成员使用")
	}
	authPath := strings.TrimSpace(m.codebuddyAuthPathFn())
	if authPath == "" {
		return errors.New("未找到 CodeBuddy 凭证目录")
	}
	if err := writeFileAtomic(authPath, append(cloneRaw(raw), '\n'), 0o600); err != nil {
		return err
	}
	_ = procutil.Remove(authPath + ".logged-out")
	return nil
}

func (codebuddyDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-codebuddy-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	// CodeBuddy CLI stores OAuth sessions under os.homedir() (CodeBuddyExtension/Data/Public/auth/),
	// ignoring CODEBUDDY_CONFIG_DIR. Isolate HOME/USERPROFILE so adding an account never logs out
	// the host session or hits CodeBuddy's logout-watcher cancellation race during ACP authenticate.
	extra := map[string]string{"CODEBUDDY_CONFIG_DIR": filepath.Join(dir, ".codebuddy")}
	if runtime.GOOS == "windows" {
		extra["LOCALAPPDATA"] = filepath.Join(dir, "AppData", "Local")
	}
	return dir, isolatedHomeEnv(dir, extra), codebuddyStripEnv(), nil
}

func (codebuddyDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	authPath := clowderruntime.CodeBuddyAuthPathForHome(dir)
	if authPath != "" {
		if _, err := os.Stat(authPath + ".logged-out"); err != nil {
			if raw, err := os.ReadFile(authPath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
				acc, ok := parseCodeBuddyCredential(raw, alias)
				if !ok {
					return Account{}, errors.New("无法解析 CodeBuddy 登录凭证")
				}
				acc.Source = "oauth"
				return acc, nil
			}
		}
	}
	return Account{}, errors.New("未检测到 CodeBuddy 登录凭证，请确认网页授权已完成")
}

func (codebuddyDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	if len(raw) == 0 {
		return Account{}, errors.New("凭证内容不能为空")
	}
	if acc, ok := parseCodeBuddyCredential(raw, alias); ok {
		if acc.AuthKind == AuthKindAPIKey {
			acc.Source = "api-key"
		} else {
			acc.Source = "oauth"
		}
		return acc, nil
	}
	payload, err := json.Marshal(map[string]string{"apiKey": string(raw)})
	if err != nil {
		return Account{}, err
	}
	user := AdapterCodeBuddy + "-" + shortHash(payload)
	acc := newCodeBuddyAccount(user, alias, "", "API Key", AuthKindAPIKey, "", payload)
	acc.Source = "api-key"
	return acc, nil
}

func (codebuddyDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) {
	return Account{}, false
}

func (codebuddyDriver) ProbeQuota(_ context.Context, _ *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	readAt := now
	return AccountQuota{Plan: acc.Plan, ReadAt: &readAt}, false
}

func (codebuddyDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 codebuddy 凭证")
	}
	if key, internetEnv, ok := parseCodeBuddyAPIKeyJSON(rawAuth); ok {
		env := map[string]string{"CODEBUDDY_API_KEY": key}
		if internetEnv != "" {
			env["CODEBUDDY_INTERNET_ENVIRONMENT"] = internetEnv
		}
		return env, codebuddyStripEnv(), nil, nil
	}

	sess, ok := clowderruntime.ParseCodeBuddyAuthSession(rawAuth)
	if !ok || sess.AccessToken == "" {
		return nil, nil, nil, errors.New("无法解析 codebuddy 凭证，请重新登录")
	}
	// CustomTokenAuthenticationStorage (CODEBUDDY_AUTH_TOKEN) carries no refreshToken and
	// does not write back rotated tokens, so fail fast once accessToken has expired.
	if sess.ExpiresAt > 0 && time.Now().After(time.UnixMilli(sess.ExpiresAt)) {
		return nil, nil, nil, errors.New("CodeBuddy 账号登录凭证已过期，请重新登录")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	if hostDir := strings.TrimSpace(m.codebuddyConfigDirFn()); hostDir != "" {
		symlinkHostItems(hostDir, profileDir, codebuddySymlinkItems...)
	}
	// Inject OAuth accessToken via CODEBUDDY_AUTH_TOKEN (CodeBuddy's highest-priority
	// CustomTokenAuthenticationStorage) so concurrent members stay isolated without
	// overriding HOME/USERPROFILE (which would break git/ssh/gh in agent shell tools).
	env := map[string]string{
		"CODEBUDDY_CONFIG_DIR": profileDir,
		"CODEBUDDY_AUTH_TOKEN": sess.AccessToken,
	}
	if sess.InternetEnv != "" {
		env["CODEBUDDY_INTERNET_ENVIRONMENT"] = sess.InternetEnv
	}
	return env, codebuddyStripEnv(), nil, nil
}

func parseCodeBuddyAPIKeyJSON(raw []byte) (apiKey, internetEnv string, ok bool) {
	var obj map[string]any
	if json.Unmarshal(bytes.TrimSpace(clowderruntime.StripJSONC(raw)), &obj) != nil || len(obj) == 0 || len(obj) > 3 {
		return "", "", false
	}
	key := firstNonEmptyStr(strField(obj, "apiKey"), strField(obj, "api_key"))
	if key == "" {
		return "", "", false
	}
	return key, strField(obj, "internetEnvironment"), true
}

func newCodeBuddyAccount(user, alias, email, plan, authKind, lapsed string, auth []byte) Account {
	now := time.Now().UTC()
	return Account{
		ID:        stableAccountID(AdapterCodeBuddy, user),
		Adapter:   AdapterCodeBuddy,
		User:      user,
		Email:     email,
		Alias:     firstNonEmptyStr(alias, user),
		Plan:      plan,
		AuthKind:  authKind,
		InPool:    true,
		Lapsed:    lapsed,
		SeenAt:    now,
		UpdatedAt: now,
		Auth:      json.RawMessage(append([]byte(nil), auth...)),
	}
}

func parseCodeBuddyCredential(raw []byte, alias string) (Account, bool) {
	cleaned := bytes.TrimSpace(clowderruntime.StripJSONC(raw))
	if len(cleaned) == 0 {
		return Account{}, false
	}
	if sess, ok := clowderruntime.ParseCodeBuddyAuthSession(cleaned); ok {
		display := firstNonEmptyStr(sess.Nickname, sess.PhoneNumber, sess.UID, AdapterCodeBuddy+"-"+shortHash(cleaned))
		if sess.EnterpriseName != "" && !strings.Contains(display, sess.EnterpriseName) {
			display += " · " + sess.EnterpriseName
		}
		// Account.User is the canonical dedup key in upsertAccount, so key by UID +
		// enterprise + region instead of nickname to keep CN/Intl/same-name accounts distinct.
		user := firstNonEmptyStr(sess.UID, display)
		if sess.EnterpriseID != "" {
			user += ":" + sess.EnterpriseID
		}
		if sess.InternetEnv != "" {
			user += "@" + sess.InternetEnv
		}
		plan := firstNonEmptyStr(sess.EnterpriseName, map[string]string{
			"internal": "国内版",
			"external": "国际版",
			"ioa":      "iOA",
		}[sess.InternetEnv])
		lapsed := ""
		if sess.ExpiresAt > 0 && time.Now().After(time.UnixMilli(sess.ExpiresAt)) {
			lapsed = "登录已过期，请重新登录"
		}
		return newCodeBuddyAccount(user, firstNonEmptyStr(alias, display), emailIfContainsAt(sess.Nickname), plan, AuthKindOAuth, lapsed, cleaned), true
	}

	if key, _, ok := parseCodeBuddyAPIKeyJSON(cleaned); ok && key != "" {
		var obj map[string]any
		_ = json.Unmarshal(cleaned, &obj)
		user := firstNonEmptyStr(strField(obj, "email"), strField(obj, "username"), strField(obj, "user"), AdapterCodeBuddy+"-"+shortHash(cleaned))
		return newCodeBuddyAccount(user, alias, emailIfContainsAt(user), "API Key", AuthKindAPIKey, "", cleaned), true
	}
	return Account{}, false
}
