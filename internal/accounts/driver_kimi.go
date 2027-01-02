package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type kimiDriver struct{}

type kimiStoredAuth struct {
	File       string `json:"file"` // credentials/kimi-code.json | credentials.json | auth.json
	Raw        string `json:"raw"`
	Email      string `json:"email,omitempty"`
	APIKey     string `json:"apiKey,omitempty"`
	Region     string `json:"region,omitempty"`     // mainland-cn | global
	ConfigTOML string `json:"configToml,omitempty"` // Kimi Code 2.x managed provider config.toml
}

var kimiStripEnvVars = []string{
	"KIMI_API_KEY",
	"MOONSHOT_API_KEY",
	"KIMI_CODE_OAUTH_HOST",
	"KIMI_OAUTH_HOST",
	"KIMI_CODE_BASE_URL",
}

func kimiSafeRelPath(rel string) string {
	clean := path.Clean(strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/"))
	if clean == "" || clean == "." || strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") {
		return "credentials.json"
	}
	return clean
}

// writeKimiManagedConfigAndRegion merges only the managed:kimi-code section from stored
// into hostDir/config.toml (preserving custom providers/settings) and writes region to targetDir.
func writeKimiManagedConfigAndRegion(hostDir, targetDir string, stored kimiStoredAuth, rel string) error {
	if stored.Region != "" {
		if err := writeFileAtomic(filepath.Join(targetDir, "region"), []byte(stored.Region+"\n"), 0o600); err != nil {
			return err
		}
	}
	if !strings.HasPrefix(rel, "credentials/") && stored.ConfigTOML == "" {
		return nil
	}
	var baseCfg string
	if hostDir != "" {
		b, err := os.ReadFile(filepath.Join(hostDir, "config.toml"))
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		baseCfg = string(b)
	}
	merged, err := clowderruntime.MergeKimiManagedConfig(baseCfg, stored.ConfigTOML, rel, stored.Region)
	if err != nil {
		return fmt.Errorf("合并 Kimi config.toml 失败: %w", err)
	}
	cfgPath := filepath.Join(targetDir, "config.toml")
	if procutil.IsLink(cfgPath) {
		if err := procutil.Remove(cfgPath); err != nil {
			return err
		}
	}
	return writeFileAtomic(cfgPath, []byte(merged), 0o600)
}

func (kimiDriver) ID() string { return AdapterKimi }

func (kimiDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	cap := platformAccountCapability(spec, installed)
	cap.CanTokenAdd = true
	cap.TokenLabel = "API Key"
	cap.TokenPlaceholder = "sk-kimi-..."
	cap.TokenHint = "粘贴 Kimi Code / Moonshot API Key，或使用上方官方 OAuth 登录。"
	return cap
}

func readKimiFromDir(dir string) (Account, bool) {
	cred, ok := clowderruntime.ResolveKimiCredential(dir)
	if !ok {
		return Account{}, false
	}
	claims := decodeJWTClaims(cred.Token)
	userID := firstNonEmptyStr(strField(claims, "user_id"), strField(claims, "sub"))
	user := firstNonEmptyStr(cred.Email, func() string {
		if userID != "" {
			return "kimi-" + userID
		}
		return "kimi-" + shortHash([]byte(cred.Raw))
	}())
	plan := "Kimi Code"
	if cred.Region == "global" {
		user += " (global)"
		plan = "Kimi Code (国际区)"
	}
	blob, _ := json.Marshal(kimiStoredAuth{
		File:       cred.RelPath,
		Raw:        cred.Raw,
		Email:      cred.Email,
		APIKey:     cred.Token,
		Region:     cred.Region,
		ConfigTOML: cred.ConfigTOML,
	})
	return Account{
		ID:       stableAccountID(AdapterKimi, user),
		Adapter:  AdapterKimi,
		User:     user,
		Email:    emailIfContainsAt(cred.Email),
		Plan:     plan,
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     blob,
	}, true
}

// Old live imports hashed the file before trimming it for storage. These
// unverified claims are only a display hint, never authority to change an
// account, its credentials, its bindings, or its quota history.
type kimiDisplayIdentity struct{ user, issuer, client string }

func kimiLoginIdentity(a Account) (kimiDisplayIdentity, kimiStoredAuth, bool) {
	var auth kimiStoredAuth
	if a.Adapter != AdapterKimi || a.AuthKind != AuthKindOAuth || json.Unmarshal(a.Auth, &auth) != nil {
		return kimiDisplayIdentity{}, auth, false
	}
	token, refresh, email, _, ok := clowderruntime.ParseKimiCredentialJSON([]byte(auth.Raw))
	if !ok || token == "" || token != auth.APIKey || email != "" || auth.Email != "" {
		return kimiDisplayIdentity{}, auth, false
	}
	claims := decodeJWTClaims(token)
	id := kimiDisplayIdentity{strField(claims, "user_id"), strField(claims, "iss"), strField(claims, "client_id")}
	return id, auth, id.user != "" && id.issuer != "" && id.client != "" &&
		strField(decodeJWTClaims(refresh), "user_id") == id.user
}

func markPreviousKimiLogins(accounts []Account, views []AccountView, activeID string) {
	if activeID == "" {
		return
	}
	i := findAccountIndex(accounts, activeID, AdapterKimi)
	if i < 0 || !views[i].Active || views[i].Lapsed != "" {
		return
	}
	active := accounts[i]
	id, auth, ok := kimiLoginIdentity(active)
	if !ok || auth.Region != "mainland-cn" || active.User != "kimi-"+id.user {
		return
	}
	for j, a := range accounts {
		if a.Adapter != AdapterKimi || views[j].Active || a.Lapsed == "" || a.Source != "live" ||
			a.Alias != "" || a.Email != "" || len(a.Profile) != 0 || !a.InPool || !a.SeenAt.Before(active.SeenAt) {
			continue
		}
		old, stored, ok := kimiLoginIdentity(a)
		if !ok || old != id || stored.Region != "" || (stored.File != "credentials.json" && stored.File != "auth.json") {
			continue
		}
		for _, suffix := range []string{"", "\n", "\r\n"} {
			if a.User == "kimi-"+shortHash([]byte(stored.Raw+suffix)) && a.ID == stableAccountID(AdapterKimi, a.User) {
				views[j].PreviousLogin = true
				break
			}
		}
	}
}

func (kimiDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	acc, ok := readKimiFromDir(m.kimiHomeFn())
	if !ok {
		if key := firstNonEmptyStr(strings.TrimSpace(os.Getenv("KIMI_API_KEY")), strings.TrimSpace(os.Getenv("MOONSHOT_API_KEY"))); key != "" {
			user := "kimi-" + shortHash([]byte(key))
			blob, _ := json.Marshal(kimiStoredAuth{APIKey: key})
			acc = Account{ID: stableAccountID(AdapterKimi, user), Adapter: AdapterKimi, User: user, Plan: "Kimi Code", AuthKind: AuthKindAPIKey, InPool: true, SeenAt: time.Now().UTC(), Auth: blob}
			ok = true
		}
	}
	if !ok {
		return nil, ""
	}
	acc.Source = "live"
	return []Account{acc}, acc.ID
}

func (kimiDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.kimiHomeFn()
	if dir == "" {
		return errors.New("未找到 Kimi 配置目录")
	}
	var stored kimiStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.Raw) == "" {
		return errors.New("无效的 Kimi 凭证")
	}
	rel := kimiSafeRelPath(stored.File)
	if err := writeFileAtomic(filepath.Join(dir, filepath.FromSlash(rel)), append([]byte(stored.Raw), '\n'), 0o600); err != nil {
		return err
	}
	return writeKimiManagedConfigAndRegion(dir, dir, stored, rel)
}

func (kimiDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-kimi-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	return dir, map[string]string{
		"KIMI_SHARE_DIR": dir,
		"KIMI_CODE_HOME": dir,
	}, kimiStripEnvVars, nil
}

func (kimiDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	acc, ok := readKimiFromDir(dir)
	if !ok {
		return Account{}, errors.New("未检测到 Kimi 登录凭证")
	}
	acc.Alias = strings.TrimSpace(alias)
	acc.Source = "oauth"
	return acc, nil
}

func (kimiDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	tok, err := validateAPIKey(token, 8)
	if err != nil {
		return Account{}, errors.New("无效的 Kimi API Key（不能包含换行、空白或控制字符）")
	}
	rawCred, _ := json.Marshal(map[string]string{"api_key": tok})
	user := "kimi-key-" + shortHash([]byte(tok))
	blob, _ := json.Marshal(kimiStoredAuth{File: "credentials.json", Raw: string(rawCred), APIKey: tok})
	return Account{
		ID:       stableAccountID(AdapterKimi, user),
		Adapter:  AdapterKimi,
		User:     user,
		Alias:    strings.TrimSpace(alias),
		Plan:     "API Key",
		Source:   "api-key",
		AuthKind: AuthKindAPIKey,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     blob,
	}, nil
}

func (kimiDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (kimiDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	var stored kimiStoredAuth
	if json.Unmarshal(acc.Auth, &stored) != nil {
		return AccountQuota{Error: "凭据缺失", ReadAt: &now}, true
	}
	apiKey := strings.TrimSpace(stored.APIKey)
	if apiKey == "" && strings.TrimSpace(stored.Raw) != "" {
		if tok, _, _, revoked, ok := clowderruntime.ParseKimiCredentialJSON([]byte(stored.Raw)); ok && !revoked {
			apiKey = tok
		}
	}
	if apiKey == "" {
		return AccountQuota{Error: "凭据缺失", ReadAt: &now}, true
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	baseURL := m.kimiBaseURL
	if baseURL == defaultKimiBaseURL {
		baseURL = firstNonEmptyStr(clowderruntime.KimiRegionBaseURL(stored.Region), baseURL)
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/usages"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return AccountQuota{Error: err.Error(), ReadAt: &now}, false
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")
	resp, err := m.getHTTPClient().Do(req)
	if err != nil {
		return AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now}, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		if acc.AuthKind == AuthKindAPIKey {
			if q, ok := probeMoonshotBalanceFallback(reqCtx, m, apiKey, now); ok {
				return q, false
			}
		}
		if kimiAccessTokenRenewable(stored.Raw, now) {
			return AccountQuota{Error: "暂时读不到额度，Kimi 下次运行后自动恢复，无需重新登录", ReadAt: &now, Renewable: true}, false
		}
		return AccountQuota{Error: "登录态已过期，请重新登录", ReadAt: &now}, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return AccountQuota{Error: fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode), ReadAt: &now}, false
	}
	q := AccountQuota{Plan: firstNonEmptyStr(acc.Plan, "Kimi Code"), Windows: []QuotaWindow{}, ReadAt: &now}
	if wins, ok := usage.ParseKimiCodeUsageJSON(body); ok && len(wins) > 0 {
		q.Windows = convertUsageWindows(wins)
	}
	if len(q.Windows) == 0 {
		q.Windows = []QuotaWindow{{Name: "状态", Display: "凭证有效"}}
	}
	return q, false
}

// kimiAccessTokenRenewable reports whether a rejected Kimi credential merely has an expired
// short-lived (15 min) access token that the CLI renews on its next run. Clowder must not redeem
// the refresh token itself: Kimi serializes renewal with its own file lock and records the
// credential as revoked when it loses that race.
func kimiAccessTokenRenewable(raw string, now time.Time) bool {
	access, refresh, _, _, ok := clowderruntime.ParseKimiCredentialJSON([]byte(raw))
	if !ok || refresh == "" {
		return false
	}
	accessExp := anyFloatVal(decodeJWTClaims(access)["exp"])
	refreshExp := anyFloatVal(decodeJWTClaims(refresh)["exp"])
	unix := float64(now.Unix())
	return accessExp > 0 && accessExp <= unix && refreshExp > unix
}

// probeMoonshotBalanceFallback falls back to Moonshot API balance endpoint when a Moonshot API key was added via AddToken.
func probeMoonshotBalanceFallback(reqCtx context.Context, m *Manager, apiKey string, now time.Time) (AccountQuota, bool) {
	moonBase := strings.TrimSpace(m.moonshotBaseURL)
	if moonBase == "" && m.kimiBaseURL == defaultKimiBaseURL {
		moonBase = "https://api.moonshot.cn"
	}
	if moonBase == "" {
		return AccountQuota{}, false
	}
	mReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimRight(moonBase, "/")+"/v1/users/me/balance", nil)
	if err != nil {
		return AccountQuota{}, false
	}
	mReq.Header.Set("Authorization", "Bearer "+apiKey)
	mReq.Header.Set("Accept", "application/json")
	mResp, err := m.getHTTPClient().Do(mReq)
	if err != nil {
		return AccountQuota{}, false
	}
	mBody, _ := io.ReadAll(io.LimitReader(mResp.Body, 128<<10))
	_ = mResp.Body.Close()
	if mResp.StatusCode < 200 || mResp.StatusCode >= 300 {
		return AccountQuota{}, false
	}
	var mb struct {
		Data struct {
			AvailableBalance float64 `json:"available_balance"`
		} `json:"data"`
	}
	q := AccountQuota{Plan: "Moonshot API", Windows: []QuotaWindow{}, ReadAt: &now}
	if json.Unmarshal(mBody, &mb) == nil {
		disp := fmt.Sprintf("¥%.2f", mb.Data.AvailableBalance)
		q.Balance = disp
		q.Windows = []QuotaWindow{{Name: "可用余额", Display: disp}}
	} else {
		q.Windows = []QuotaWindow{{Name: "状态", Display: "凭证有效"}}
	}
	return q, true
}

func (kimiDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored kimiStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.Raw) == "" {
		return nil, nil, nil, errors.New("无效的 Kimi 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	rel := kimiSafeRelPath(stored.File)
	if strings.HasPrefix(rel, "credentials/") || stored.ConfigTOML != "" {
		symlinkHostItems(m.kimiHomeFn(), profileDir, "AGENTS.md", "KIMI.md", "mcp.json", "skills")
		if err := writeKimiManagedConfigAndRegion(m.kimiHomeFn(), profileDir, stored, rel); err != nil {
			return nil, nil, nil, err
		}
	} else {
		symlinkHostItems(m.kimiHomeFn(), profileDir, "AGENTS.md", "KIMI.md", "config.toml", "mcp.json", "skills")
		if stored.Region != "" {
			if err := writeFileAtomic(filepath.Join(profileDir, "region"), []byte(stored.Region+"\n"), 0o600); err != nil {
				return nil, nil, nil, err
			}
		}
	}

	credPath := filepath.Join(profileDir, filepath.FromSlash(rel))
	if err := writeProfileAuth(m, profileDir, credPath, append([]byte(stored.Raw), '\n')); err != nil {
		return nil, nil, nil, err
	}

	origRaw := strings.TrimSpace(stored.Raw)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origRaw {
			return nil, nil, false
		}
		tok, _, email, revoked, valid := clowderruntime.ParseKimiCredentialJSON(raw)
		if !valid && !revoked {
			return nil, nil, false
		}
		next := stored
		next.File = rel
		next.Raw = string(raw)
		if revoked {
			next.APIKey = ""
		} else {
			next.APIKey = tok
			if email != "" {
				next.Email = email
			}
		}
		updated, err := json.Marshal(next)
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	return map[string]string{
			"KIMI_SHARE_DIR": profileDir,
			"KIMI_CODE_HOME": profileDir,
		},
		kimiStripEnvVars,
		syncBack,
		nil
}
