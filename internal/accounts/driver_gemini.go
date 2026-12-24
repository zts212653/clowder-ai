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

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type geminiDriver struct{}

func (geminiDriver) ID() string { return AdapterGemini }

func (geminiDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        false,
		CanTokenAdd:        true,
		TokenLabel:         "OAuth JSON",
		TokenPlaceholder:   `{"access_token":"...","refresh_token":"..."}`,
		TokenHint:          "在终端登录不同 Google 账号后猫咖会自动记住；也可直接粘贴 oauth_creds.json 内容或从 Magpie 导入。",
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
		ManualAddHint:      "在终端运行 gemini 切换 Google 账号后，猫咖会自动记住每个账号快照，之后即可在此一键互切。",
	}
}

func (geminiDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := m.geminiHomeFn()
	if dir == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(dir, "oauth_creds.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	var mCred map[string]any
	if json.Unmarshal(raw, &mCred) != nil || firstNonEmptyStr(strField(mCred, "access_token"), strField(mCred, "refresh_token")) == "" {
		return nil, ""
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
	user := firstNonEmptyStr(strings.TrimSpace(email), "gemini-"+shortHash(raw))
	prof, _ := json.Marshal(map[string]string{"email": strings.TrimSpace(email)})
	accID := stableAccountID(AdapterGemini, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterGemini,
		User:     user,
		Email:    emailIfContainsAt(email),
		Plan:     "Google OAuth",
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
		Profile:  prof,
	}}, accID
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
	return nil
}

func (geminiDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("Gemini CLI 暂不支持非交互式浏览器登录，请在终端运行 gemini 登录或粘贴 oauth_creds.json")
}

func (geminiDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Gemini CLI 请通过终端自动发现或粘贴 oauth_creds.json 添加")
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
				return AccountQuota{Plan: acc.Plan, Error: "OAuth 访问令牌已过期，下次运行时将自动刷新", ReadAt: &now}, false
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
