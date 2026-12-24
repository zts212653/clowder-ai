package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type deepseekDriver struct{}

type dshStoredAuth struct {
	APIKey string `json:"apiKey,omitempty"`
	YAML   string `json:"yaml,omitempty"`
}

func (deepseekDriver) ID() string { return AdapterDeepSeek }

func (deepseekDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindBYOK,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         false,
		CanTokenAdd:         true,
		TokenLabel:          "API Key",
		TokenPlaceholder:    "sk-...",
		TokenHint:           "此处可保存官方 API Key。本机模型和自定义服务商也可直接使用。",
		SupportsQuota:       true,
		SupportsAutoSwitch:  false,
	}
}

func (deepseekDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := m.dshHomeFn()
	makeAPIKeyAccount := func(key string) ([]Account, string) {
		user := "dsh-" + shortHash([]byte(key))
		blob, _ := json.Marshal(dshStoredAuth{APIKey: key})
		accID := stableAccountID(AdapterDeepSeek, user)
		return []Account{{
			ID:       accID,
			Adapter:  AdapterDeepSeek,
			User:     user,
			Plan:     "API Key",
			Source:   "live",
			AuthKind: AuthKindAPIKey,
			InPool:   true,
			SeenAt:   time.Now().UTC(),
			Auth:     blob,
		}}, accID
	}
	if dir != "" {
		if raw, err := os.ReadFile(filepath.Join(dir, ".env")); err == nil {
			for _, ln := range strings.Split(string(raw), "\n") {
				k, v, ok := strings.Cut(strings.TrimSpace(ln), "=")
				if ok && strings.TrimSpace(k) == "DEEPSEEK_API_KEY" {
					key := strings.Trim(strings.TrimSpace(v), `"'`)
					if key != "" {
						return makeAPIKeyAccount(key)
					}
				}
			}
		}
		if raw, err := os.ReadFile(filepath.Join(dir, ".credentials.yaml")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			if key := clowderruntime.ExtractDSHAPIKeyFromCredentialsYAML(raw); key != "" {
				return makeAPIKeyAccount(key)
			}
		}
	}
	if key := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")); key != "" {
		return makeAPIKeyAccount(key)
	}
	return nil, ""
}

// isStaleDSHYAMLAccount identifies legacy live DSH vault entries captured from `.credentials.yaml`
// files that contain only browser-session / platform-grant metadata without a usable DEEPSEEK_API_KEY.
func isStaleDSHYAMLAccount(a Account) bool {
	if a.Adapter != AdapterDeepSeek || a.Source != "live" || a.AuthKind != AuthKindOAuth {
		return false
	}
	var stored dshStoredAuth
	if json.Unmarshal(a.Auth, &stored) != nil {
		return false
	}
	if strings.TrimSpace(stored.APIKey) != "" {
		return false
	}
	if strings.TrimSpace(stored.YAML) == "" {
		return true
	}
	return clowderruntime.ExtractDSHAPIKeyFromCredentialsYAML([]byte(stored.YAML)) == ""
}

func (deepseekDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.dshHomeFn()
	if dir == "" {
		return errors.New("未找到 DeepSeek (DSH) 配置目录")
	}
	var stored dshStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil {
		return errors.New("无效的 DeepSeek 凭证")
	}
	if stored.YAML != "" {
		return writeFileAtomic(filepath.Join(dir, ".credentials.yaml"), []byte(stored.YAML), 0o600)
	}
	if stored.APIKey == "" {
		return errors.New("缺少 DeepSeek API Key")
	}
	return syncDSHEnvFile(filepath.Join(dir, ".env"), map[string]string{"DEEPSEEK_API_KEY": stored.APIKey}, nil)
}

func (deepseekDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("DeepSeek (DSH) 请通过粘贴 API Key 添加多账号")
}

func (deepseekDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("DeepSeek (DSH) 请通过粘贴 API Key 添加多账号")
}

func (deepseekDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	key, err := validateAPIKey(token, 8)
	if err != nil {
		return Account{}, errors.New("无效的 DeepSeek API Key（不能包含换行、空白或控制字符）")
	}
	user := "dsh-" + shortHash([]byte(key))
	blob, _ := json.Marshal(dshStoredAuth{APIKey: key})
	return Account{
		ID:       stableAccountID(AdapterDeepSeek, user),
		Adapter:  AdapterDeepSeek,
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

func (deepseekDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (deepseekDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	var stored dshStoredAuth
	if json.Unmarshal(acc.Auth, &stored) != nil || stored.APIKey == "" {
		return AccountQuota{Windows: []QuotaWindow{{Name: "状态", Display: "DSH 凭证已保存"}}, ReadAt: &now}, false
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(m.deepseekBaseURL, "/") + "/user/balance"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return AccountQuota{Error: err.Error(), ReadAt: &now}, false
	}
	req.Header.Set("Authorization", "Bearer "+stored.APIKey)
	req.Header.Set("Accept", "application/json")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return AccountQuota{Error: fmt.Sprintf("请求失败: %v", err), ReadAt: &now}, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return AccountQuota{Error: "DeepSeek API Key 无效", ReadAt: &now}, true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return AccountQuota{Error: fmt.Sprintf("上游返回 HTTP %d", resp.StatusCode), ReadAt: &now}, false
	}
	balance, wins, held, ok := usage.ParseDeepSeekBalanceJSON(body)
	if !ok {
		return AccountQuota{Error: "无法解析 DeepSeek 余额", ReadAt: &now}, false
	}
	return AccountQuota{
		Plan:    "API",
		Balance: balance,
		Held:    held,
		Windows: convertUsageWindows(wins),
		ReadAt:  &now,
	}, false
}
