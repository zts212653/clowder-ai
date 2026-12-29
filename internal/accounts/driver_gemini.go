package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type geminiDriver struct{}

func (geminiDriver) ID() string { return AdapterGemini }

func (geminiDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	cap := platformAccountCapability(spec, installed)
	cap.CanTokenAdd = true
	cap.TokenLabel = "OAuth JSON"
	cap.TokenPlaceholder = `{"access_token":"...","refresh_token":"..."}`
	cap.TokenHint = "支持直接点击上方 Google 浏览器登录添加多账号，也可粘贴 oauth_creds.json 内容或从 Magpie 导入。"
	cap.ManualAddHint = "也可在终端运行 gemini 切换 Google 账号，猫咖会自动记住每个账号快照。"
	return cap
}

func readGeminiAccountFromDir(dir, source, alias string) (Account, bool) {
	if strings.TrimSpace(dir) == "" {
		return Account{}, false
	}
	raw, err := os.ReadFile(filepath.Join(dir, "oauth_creds.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, false
	}
	var mCred map[string]any
	if json.Unmarshal(raw, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return Account{}, false
	}
	var email string
	if acctRaw, err := os.ReadFile(filepath.Join(dir, "google_accounts.json")); err == nil {
		var ga struct {
			Active string `json:"active"`
		}
		if json.Unmarshal(acctRaw, &ga) == nil {
			email = strings.TrimSpace(ga.Active)
		}
	}
	if email == "" {
		if idTok := strField(mCred, "id_token"); idTok != "" {
			if claims := decodeJWTClaims(idTok); claims != nil {
				email, _ = claims["email"].(string)
			}
		}
	}
	user := firstNonEmptyStr(strings.TrimSpace(email), strings.TrimSpace(alias), "gemini-"+shortHash(raw))
	prof, _ := json.Marshal(map[string]string{"email": strings.TrimSpace(email)})
	accID := stableAccountID(AdapterGemini, user)
	return Account{
		ID:       accID,
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Plan:     "Google OAuth",
		Source:   source,
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
		Profile:  prof,
	}, true
}

// ensureGeminiOAuthSettings merges security.auth.selectedType="oauth-personal"
// into dstPath (seeded from srcPath when present) so `gemini --acp` uses
// oauth_creds.json instead of defaulting to API-key auth.
func ensureGeminiOAuthSettings(srcPath, dstPath string) error {
	doc := readJSONObjectFile(srcPath)
	sec, _ := doc["security"].(map[string]any)
	if sec == nil {
		sec = map[string]any{}
	}
	auth, _ := sec["auth"].(map[string]any)
	if auth == nil {
		auth = map[string]any{}
	}
	auth["selectedType"] = "oauth-personal"
	sec["auth"] = auth
	doc["security"] = sec
	return writeJSONObjectFile(dstPath, doc)
}

func (geminiDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	acc, ok := readGeminiAccountFromDir(m.geminiHomeFn(), "live", "")
	if !ok {
		return nil, ""
	}
	return []Account{acc}, acc.ID
}

func (geminiDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.geminiHomeFn()
	if dir == "" {
		return errors.New("未找到 Gemini CLI 配置目录")
	}
	if err := writeFileAtomic(filepath.Join(dir, "oauth_creds.json"), append(bytes.TrimSpace(acc.Auth), '\n'), 0o600); err != nil {
		return err
	}
	if acc.Email != "" {
		gaPath := filepath.Join(dir, "google_accounts.json")
		doc := map[string]any{"active": acc.Email, "old": []string{}}
		if raw, err := os.ReadFile(gaPath); err == nil {
			_ = json.Unmarshal(raw, &doc)
			doc["active"] = acc.Email
		}
		if out, err := json.MarshalIndent(doc, "", "  "); err == nil {
			_ = writeFileAtomic(gaPath, append(out, '\n'), 0o600)
		}
	}
	settingsPath := filepath.Join(dir, "settings.json")
	_ = ensureGeminiOAuthSettings(settingsPath, settingsPath)
	return nil
}

func (geminiDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-gemini-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	if err := os.MkdirAll(filepath.Join(dir, ".gemini"), 0o700); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", nil, nil, err
	}
	return dir,
		map[string]string{"GEMINI_CLI_HOME": dir},
		[]string{
			"GEMINI_API_KEY",
			"GOOGLE_API_KEY",
			"GOOGLE_GENAI_USE_VERTEXAI",
			"GOOGLE_CLOUD_PROJECT",
			"GEMINI_FORCE_ENCRYPTED_FILE_STORAGE",
		},
		nil
}

func (geminiDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	acc, ok := readGeminiAccountFromDir(filepath.Join(dir, ".gemini"), "oauth", alias)
	if !ok {
		return Account{}, errors.New("未在登录目录检测到 Gemini OAuth 凭证，请确认授权已完成")
	}
	return acc, nil
}

func (geminiDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	var mCred map[string]any
	if json.Unmarshal(raw, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return Account{}, errors.New("请粘贴有效的 Gemini oauth_creds.json（需包含 access_token 或 refresh_token）")
	}
	var email string
	if idTok := strField(mCred, "id_token"); idTok != "" {
		if claims := decodeJWTClaims(idTok); claims != nil {
			email, _ = claims["email"].(string)
		}
	}
	user := firstNonEmptyStr(strings.TrimSpace(email), strings.TrimSpace(alias), "gemini-"+shortHash(raw))
	return Account{
		ID:       stableAccountID(AdapterGemini, user),
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Plan:     "Google OAuth",
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     raw,
	}, nil
}

func (geminiDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterGemini {
		return Account{}, false
	}
	var mCred map[string]any
	if json.Unmarshal(e.Auth, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return Account{}, false
	}
	user := firstNonEmptyStr(strings.TrimSpace(e.User), "gemini-"+shortHash(e.Auth))
	return Account{
		ID:       stableAccountID(AdapterGemini, user),
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(user),
		Plan:     firstNonEmptyStr(strings.TrimSpace(e.Plan), "Google OAuth"),
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func (geminiDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	var mCred map[string]any
	if json.Unmarshal(bytes.TrimSpace(acc.Auth), &mCred) != nil {
		return AccountQuota{Error: "凭据缺失或格式无效", ReadAt: &now}, true
	}
	accessTok := strings.TrimSpace(strField(mCred, "access_token"))
	if accessTok == "" {
		return AccountQuota{Windows: []QuotaWindow{{Name: "状态", Display: "Google OAuth 凭据已保存"}}, ReadAt: &now}, false
	}
	project := firstNonEmptyStr(
		strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")),
		strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT_ID")),
	)
	plan, wins, status, err := usage.ProbeGeminiCodeAssist(ctx, m.httpClient, m.geminiBaseURL, accessTok, project, now)
	if err != nil {
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			if strings.TrimSpace(strField(mCred, "refresh_token")) != "" {
				return AccountQuota{Plan: acc.Plan, Error: "OAuth 访问令牌已过期，下次运行时将自动刷新", ReadAt: &now, Renewable: true}, false
			}
			return AccountQuota{Error: "OAuth 凭据已过期，请运行 gemini 重新登录", ReadAt: &now}, true
		}
		return AccountQuota{Plan: acc.Plan, Error: fmt.Sprintf("查询失败: %v", err), ReadAt: &now}, false
	}
	return AccountQuota{
		Plan:    firstNonEmptyStr(plan, acc.Plan, "Google OAuth"),
		Windows: convertUsageWindows(wins),
		ReadAt:  &now,
	}, false
}

func (geminiDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Gemini CLI 凭证")
	}
	// Official @google/gemini-cli looks for config & auth under $GEMINI_CLI_HOME/.gemini/.
	geminiDir := filepath.Join(profileDir, ".gemini")
	if err := os.MkdirAll(geminiDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	hostDir := m.geminiHomeFn()
	symlinkHostItems(hostDir, geminiDir, "GEMINI.md", "skills", "extensions", "mcp.json")
	if err := ensureGeminiOAuthSettings(filepath.Join(hostDir, "settings.json"), filepath.Join(geminiDir, "settings.json")); err != nil {
		return nil, nil, nil, err
	}

	credPath := filepath.Join(geminiDir, "oauth_creds.json")
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if acc.Email != "" {
		if out, err := json.MarshalIndent(map[string]any{"active": acc.Email, "old": []string{}}, "", "  "); err == nil {
			_ = writeFileAtomic(filepath.Join(geminiDir, "google_accounts.json"), append(out, '\n'), 0o600)
		}
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(credPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"GEMINI_CLI_HOME": profileDir},
		[]string{"GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_FORCE_ENCRYPTED_FILE_STORAGE"},
		syncBack,
		nil
}
