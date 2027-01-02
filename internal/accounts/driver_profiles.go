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
	"sort"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// =========================================================================
// OpenCode (`opencode`) — XDG_DATA_HOME/opencode/auth.json profile swap
// =========================================================================

type opencodeDriver struct{}

func (opencodeDriver) ID() string { return AdapterOpenCode }

func (opencodeDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindBYOK,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         len(methods) > 0,
		LoginMethods:        methods,
		CanTokenAdd:         true,
		TokenLabel:          "auth.json",
		TokenPlaceholder:    `{"anthropic":{"type":"api","key":"..."}}`,
		TokenHint:           "粘贴 OpenCode auth.json 凭据配置集，或使用上方官方登录新增独立凭据集。",
		SupportsQuota:       false,
		SupportsAutoSwitch:  false,
	}
}

func (opencodeDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	p := m.opencodeAuthPathFn()
	if p == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return nil, ""
	}
	user := "opencode-" + shortHash(bytes.TrimSpace(raw))
	accID := stableAccountID(AdapterOpenCode, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterOpenCode,
		User:     user,
		Alias:    provs,
		Plan:     "Profile",
		Source:   "live",
		AuthKind: AuthKindProfile,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}}, accID
}

func (opencodeDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	p := m.opencodeAuthPathFn()
	if p == "" {
		return errors.New("未找到 OpenCode auth.json 路径")
	}
	return writeFileAtomic(p, append(bytes.TrimSpace(acc.Auth), '\n'), 0o600)
}

func (opencodeDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-opencode-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	return dir, map[string]string{"XDG_DATA_HOME": dir}, nil, nil
}

func (opencodeDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "opencode", "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, errors.New("未检测到 OpenCode 登录凭证")
	}
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return Account{}, errors.New("无法解析 OpenCode auth.json")
	}
	user := "opencode-" + shortHash(bytes.TrimSpace(raw))
	return Account{
		ID:       stableAccountID(AdapterOpenCode, user),
		Adapter:  AdapterOpenCode,
		User:     user,
		Alias:    firstNonEmptyStr(strings.TrimSpace(alias), provs),
		Plan:     "Profile",
		Source:   "oauth",
		AuthKind: AuthKindProfile,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}, nil
}

func (opencodeDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return Account{}, errors.New("请粘贴有效的 OpenCode auth.json 对象")
	}
	user := "opencode-" + shortHash(raw)
	return Account{
		ID:       stableAccountID(AdapterOpenCode, user),
		Adapter:  AdapterOpenCode,
		User:     user,
		Alias:    firstNonEmptyStr(strings.TrimSpace(alias), provs),
		Plan:     "Profile",
		Source:   "api-key",
		AuthKind: AuthKindProfile,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     raw,
	}, nil
}

func (opencodeDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (opencodeDriver) ProbeQuota(_ context.Context, _ *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	provs, _ := summarizeProviderMap(acc.Auth)
	if provs == "" {
		provs = "已保存"
	}
	return AccountQuota{Windows: []QuotaWindow{{Name: "已配提供商", Display: provs}}, ReadAt: &now}, false
}

func (opencodeDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 OpenCode auth.json")
	}
	ocDir := filepath.Join(profileDir, "opencode")
	if err := os.MkdirAll(ocDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	authPath := filepath.Join(ocDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || jsonRawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"XDG_DATA_HOME": profileDir}, nil, syncBack, nil
}

// =========================================================================
// Pi (`pi`) — PI_CODING_AGENT_DIR/auth.json profile swap
// =========================================================================

type piDriver struct{}

func (piDriver) ID() string { return AdapterPi }

func (piDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return byokAccountCapability(
		spec, installed,
		"auth.json",
		`{"zhipu":{"key":"..."},"openai":{"apiKey":"..."}}`,
		"在终端运行 pi 并执行 /login google-ai-ultra 登录后刷新账号，或粘贴一套 Pi auth.json 凭据配置集保存多套配置。",
		"在终端运行 pi，执行 /login google-ai-ultra 登录后刷新账号，或粘贴 auth.json。",
	)
}

func (piDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := m.piAgentDirFn()
	if dir == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return nil, ""
	}
	user, provs, plan, kind := piIdentity(bytes.TrimSpace(raw), provs, false)
	accID := stableAccountID(AdapterPi, user)
	return []Account{{
		ID:       accID,
		Adapter:  AdapterPi,
		User:     user,
		Alias:    provs,
		Plan:     plan,
		Source:   "live",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     bytes.TrimSpace(raw),
	}}, accID
}

func piHasOAuthEntries(raw []byte) bool {
	var entries map[string]json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return false
	}
	for _, v := range entries {
		var a struct{ Type, Access, Refresh string }
		if json.Unmarshal(v, &a) == nil && (strings.EqualFold(strings.TrimSpace(a.Type), "oauth") || strings.TrimSpace(a.Access) != "" || strings.TrimSpace(a.Refresh) != "") {
			return true
		}
	}
	return false
}

// isStalePiOAuthProfile identifies legacy live Pi vault entries captured under random
// content-hash IDs ("pi-<hash>", authKind "profile") before OAuth entries gained stable IDs.
func isStalePiOAuthProfile(a Account) bool {
	return a.Adapter == AdapterPi &&
		a.Source == "live" &&
		a.AuthKind == AuthKindProfile &&
		strings.HasPrefix(a.User, "pi-") &&
		piHasOAuthEntries(a.Auth)
}

func piOAuthFingerprint(raw []byte) string {
	var entries map[string]json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return shortHash(raw)
	}
	var parts []string
	for name, v := range entries {
		var a struct {
			Type    string `json:"type"`
			Access  string `json:"access"`
			Refresh string `json:"refresh"`
			DPoPKey *struct {
				X string `json:"x"`
				Y string `json:"y"`
			} `json:"dpopKey"`
		}
		if json.Unmarshal(v, &a) != nil {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(a.Type), "oauth") && strings.TrimSpace(a.Access) == "" && strings.TrimSpace(a.Refresh) == "" {
			continue
		}
		seed := ""
		if a.DPoPKey != nil && strings.TrimSpace(a.DPoPKey.X) != "" && strings.TrimSpace(a.DPoPKey.Y) != "" {
			seed = a.DPoPKey.X + ":" + a.DPoPKey.Y
		} else if strings.TrimSpace(a.Refresh) != "" {
			seed = strings.TrimSpace(a.Refresh)
		} else {
			seed = strings.TrimSpace(a.Access)
		}
		parts = append(parts, name+"="+seed)
	}
	if len(parts) == 0 {
		return shortHash(raw)
	}
	sort.Strings(parts)
	return shortHash([]byte(strings.Join(parts, "|")))
}

func piIdentity(raw []byte, alias string, distinctManual bool) (string, string, string, string) {
	var entries map[string]json.RawMessage
	var names []string
	if json.Unmarshal(raw, &entries) == nil {
		for name, v := range entries {
			var a struct{ Type, Access, Refresh string }
			if json.Unmarshal(v, &a) == nil && (strings.EqualFold(strings.TrimSpace(a.Type), "oauth") || strings.TrimSpace(a.Access) != "" || strings.TrimSpace(a.Refresh) != "") {
				names = append(names, name)
			}
		}
	}
	if len(names) == 0 {
		return "pi-" + shortHash(raw), alias, "Profile", AuthKindProfile
	}
	sort.Strings(names)
	baseUser := "oauth:" + strings.Join(names, ",")
	displayAlias := alias
	plan := "Profile"
	if len(names) == 1 && names[0] == "google-ai-ultra" {
		baseUser = names[0]
		displayAlias = "Google AI Ultra"
		plan = "Ultra"
	}
	if distinctManual {
		baseUser = baseUser + ":" + piOAuthFingerprint(raw)
	}
	return baseUser, displayAlias, plan, AuthKindOAuth
}

func (piDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := m.piAgentDirFn()
	if dir == "" {
		return errors.New("未找到 Pi agent 配置目录")
	}
	return writeFileAtomic(filepath.Join(dir, "auth.json"), append(bytes.TrimSpace(acc.Auth), '\n'), 0o600)
}

func (piDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("Pi 请粘贴 auth.json 凭据集或在终端运行 pi auth login <provider>")
}

func (piDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Pi 请通过 auth.json 添加凭据集")
}

func (piDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	provs, ok := summarizeProviderMap(raw)
	if !ok {
		return Account{}, errors.New("请粘贴有效的 Pi auth.json 对象")
	}
	user, provs, plan, kind := piIdentity(raw, provs, true)
	return Account{
		ID:       stableAccountID(AdapterPi, user),
		Adapter:  AdapterPi,
		User:     user,
		Alias:    firstNonEmptyStr(strings.TrimSpace(alias), provs),
		Plan:     plan,
		Source:   "api-key",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     raw,
	}, nil
}

func (piDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) { return Account{}, false }

func (piDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	if cred, ok := clowderruntime.ParsePiGoogleAIUltraAuthJSON(acc.Auth); ok {
		card := AccountQuota{Plan: "Ultra", ReadAt: &now}

		const expiredHint = "访问令牌已过期，向 Pi 发一条消息即可自动刷新；若授权已满 7 天，请在终端运行 pi 并执行 /login google-ai-ultra。"
		const forbiddenHint = "Google 拒绝了额度查询（403），请确认账号已订阅 Google AI Ultra，或在终端运行 pi 并执行 /login google-ai-ultra 重新授权。"
		if cred.Access == "" || (cred.ExpiresAt != nil && !cred.ExpiresAt.After(now)) {
			card.Error = expiredHint
			card.Renewable = cred.HasRefresh
			return card, false
		}
		reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		q, status, err := clowderruntime.FetchGoogleAIUltraQuota(reqCtx, m.getHTTPClient(), m.googleAIUltraBaseURL, cred.Access)
		if err != nil {
			switch status {
			case http.StatusUnauthorized:
				card.Error = expiredHint
				card.Renewable = cred.HasRefresh
			case http.StatusForbidden:
				card.Error = forbiddenHint
			default:
				card.Error = fmt.Sprintf("查询失败: %v", err)
			}
			return card, false
		}
		card.Windows = []QuotaWindow{{Name: "月度共享额度", UsedPercent: q.UsedPercent, SpanSeconds: 30 * 86400, ResetsAt: q.ResetTime}}
		if models := clowderruntime.FormatGoogleAIUltraModelUsages(q.ModelUsages); models != "" {
			card.Windows = append(card.Windows, QuotaWindow{Name: "已用占比", Display: models})
		}
		return card, false
	}
	provs, _ := summarizeProviderMap(acc.Auth)
	if provs == "" {
		provs = "已保存"
	}
	return AccountQuota{Windows: []QuotaWindow{{Name: "已配提供商", Display: provs}}, ReadAt: &now}, false
}

func (piDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Pi auth.json")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.piAgentDirFn(), profileDir, "settings.json", "models.json", "mcp.json", "extensions", "skills", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "prompts")

	authPath := filepath.Join(profileDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || jsonRawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"PI_CODING_AGENT_DIR": profileDir}, nil, syncBack, nil
}
