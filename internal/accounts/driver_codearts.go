package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type codeartsDriver struct{}

var codeartsStripEnvVars = []string{
	"CODEARTS_CLI_AK",
	"CODEARTS_CLI_SK",
	"HW_ACCESS_KEY",
	"HW_SECRET_KEY",
}

func (codeartsDriver) ID() string { return AdapterCodeArts }

func (codeartsDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindAccount,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         len(methods) > 0,
		LoginMethods:        methods,
		CanTokenAdd:         true,
		TokenLabel:          "CodeArts auth.json / 华为云凭据 JSON",
		TokenPlaceholder:    `{"access_key_id":"...","secret_access_key":"...","security_token":"..."}`,
		TokenHint:           "支持浏览器登录新增隔离账号、粘贴 auth.json 或华为云 OAuth 凭据 JSON，也支持在「API 服务商」勾选同步外部模型。",
		SupportsQuota:       true,
		SupportsAutoSwitch:  true,
	}
}

func parseCodeArtsAccountMeta(raw any) map[string]any {
	switch v := raw.(type) {
	case map[string]any:
		return v
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return map[string]any{}
		}
		var meta map[string]any
		if json.Unmarshal([]byte(s), &meta) == nil && meta != nil {
			return meta
		}
		return map[string]any{"user_name": s}
	default:
		return map[string]any{}
	}
}

func buildCodeArtsAccount(authDoc map[string]any, source, alias string) (Account, bool) {
	entry, ok := authDoc["inferhub-provider"].(map[string]any)
	if !ok || len(entry) == 0 {
		return Account{}, false
	}
	meta := parseCodeArtsAccountMeta(entry["accountId"])
	authBytes, err := json.Marshal(authDoc)
	if err != nil {
		return Account{}, false
	}
	cred, _ := usage.ExtractCodeArtsCredential(authBytes)
	user := firstNonEmptyStr(
		cred.UserPhone,
		cred.UserName,
		strField(meta, "user_name"),
		cred.DomainID,
		strField(meta, "domain_id"),
		"codearts-"+shortHash(authBytes),
	)
	lbl := strings.TrimSpace(alias)
	if lbl == "" {
		lbl = firstNonEmptyStr(strField(meta, "user_name"), strField(meta, "domain_name"), user)
	}
	plan := firstNonEmptyStr(strField(meta, "domain_name"), "CodeArts")
	profileBytes, _ := json.Marshal(meta)
	now := time.Now().UTC()
	return Account{
		ID:        stableAccountID(AdapterCodeArts, user),
		Adapter:   AdapterCodeArts,
		User:      user,
		Email:     emailIfContainsAt(user),
		Alias:     lbl,
		Plan:      plan,
		Source:    source,
		AuthKind:  AuthKindOAuth,
		InPool:    true,
		SeenAt:    now,
		UpdatedAt: now,
		Auth:      authBytes,
		Profile:   profileBytes,
	}, true
}

func (codeartsDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	dir := strings.TrimSpace(m.codeartsConfigDirFn())
	if dir == "" {
		return nil, ""
	}
	authDoc := readJSONObjectFile(filepath.Join(dir, "cli-data", "auth.json"))
	acc, ok := buildCodeArtsAccount(authDoc, "live", "")
	if !ok {
		return nil, ""
	}
	return []Account{acc}, acc.ID
}

func (codeartsDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	dir := strings.TrimSpace(m.codeartsConfigDirFn())
	if dir == "" {
		return errors.New("未找到 CodeArts 配置目录")
	}
	var authObj map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(acc.Auth), &authObj); err != nil || len(authObj) == 0 {
		return errors.New("缺少可写入的 CodeArts auth.json 数据")
	}
	authPath := filepath.Join(dir, "cli-data", "auth.json")
	current := readJSONObjectFile(authPath)
	if prov, ok := authObj["inferhub-provider"]; ok {
		current["inferhub-provider"] = prov
	} else {
		current["inferhub-provider"] = authObj
	}
	return writeJSONObjectFile(authPath, current)
}

func (codeartsDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-codearts-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	cfgDir := filepath.Join(dir, ".codeartsdoer")
	dataDir := filepath.Join(cfgDir, "cli-data")
	stateDir := filepath.Join(cfgDir, "state")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", nil, nil, err
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		_ = procutil.RemoveAll(dir)
		return "", nil, nil, err
	}
	env := map[string]string{
		"KERNEL_CONFIG_DIR": cfgDir,
		"KERNEL_DATA_DIR":   dataDir,
		"KERNEL_STATE_DIR":  stateDir,
		"OPENCODE_CONFIG":   filepath.Join(cfgDir, "codearts_cli.json"),
	}
	return dir, env, append([]string(nil), codeartsStripEnvVars...), nil
}

func (codeartsDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	for _, cand := range []string{
		filepath.Join(dir, ".codeartsdoer", "cli-data", "auth.json"),
		filepath.Join(dir, "cli-data", "auth.json"),
	} {
		authDoc := readJSONObjectFile(cand)
		if acc, ok := buildCodeArtsAccount(authDoc, "oauth", alias); ok {
			return acc, nil
		}
	}
	return Account{}, errors.New("未检测到 CodeArts 登录凭据（cli-data/auth.json）")
}

func (codeartsDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	raw := bytes.TrimSpace([]byte(token))
	if len(raw) == 0 {
		return Account{}, errors.New("请粘贴 CodeArts auth.json 或华为云 CodeArts OAuth 凭据 JSON")
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed == nil {
		return Account{}, errors.New("凭据必须是有效的 JSON 格式（auth.json 或包含 access_key_id 的凭据对象）")
	}
	cred, hasCred := usage.ExtractCodeArtsCredential(raw)
	entry, _ := parsed["inferhub-provider"].(map[string]any)
	if entry == nil {
		entry = parsed
	}
	if !hasCred && strField(entry, "access") == "" {
		return Account{}, errors.New("未在 JSON 中找到有效的 CodeArts 凭据（需要 inferhub-provider 或 access_key_id/secret_access_key）")
	}
	var authDoc map[string]any
	if _, wrapped := parsed["inferhub-provider"]; wrapped {
		authDoc = parsed
	} else if hasCred {
		credJSON, _ := json.Marshal(cred)
		metaJSON, _ := json.Marshal(map[string]string{
			"domain_id":   cred.DomainID,
			"domain_name": cred.DomainName,
			"user_name":   firstNonEmptyStr(cred.UserPhone, cred.UserName),
		})
		var expMs int64
		if t, err := time.Parse(time.RFC3339, cred.ExpiresAt); err == nil {
			expMs = t.UnixMilli()
		}
		authDoc = map[string]any{
			"inferhub-provider": map[string]any{
				"type":      "oauth",
				"access":    string(credJSON),
				"refresh":   cred.RefreshToken,
				"expires":   expMs,
				"accountId": string(metaJSON),
			},
		}
	} else {
		authDoc = map[string]any{"inferhub-provider": entry}
	}
	acc, ok := buildCodeArtsAccount(authDoc, "oauth", alias)
	if !ok {
		return Account{}, errors.New("无法解析 CodeArts 凭据")
	}
	return acc, nil
}

func (codeartsDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) {
	return Account{}, false
}

func (codeartsDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	readAt := now
	cred, ok := usage.ExtractCodeArtsCredential(acc.Auth)
	if !ok {
		if dir := strings.TrimSpace(m.codeartsConfigDirFn()); dir != "" {
			if raw, err := os.ReadFile(filepath.Join(dir, "cli-data", "auth.json")); err == nil {
				cred, ok = usage.ExtractCodeArtsCredential(raw)
			}
		}
	}
	if !ok {
		return AccountQuota{
			Plan:    acc.Plan,
			Windows: []QuotaWindow{{Name: "状态", UsedPercent: 0, Display: "已登录（本机加密凭据，暂无法直查积分）"}},
			ReadAt:  &readAt,
		}, false
	}

	card, markLapsed, staleReason := usage.FetchCodeArtsQuota(ctx, m.httpClient, cred, m.codeartsInferHubURL, m.codeartsOpenGWURL, now)
	if staleReason != "" {
		return AccountQuota{
			Plan:    acc.Plan,
			Windows: []QuotaWindow{{Name: "状态", UsedPercent: 0, Display: "已登录（临时凭据待 CLI 自动续期，暂无法查积分）"}},
			ReadAt:  &readAt,
		}, false
	}
	return AccountQuota{
		Plan:    firstNonEmptyStr(card.Plan, acc.Plan),
		Balance: card.Balance,
		Until:   card.Until,
		Windows: convertUsageWindows(card.Windows),
		ReadAt:  &readAt,
		Error:   card.Error,
	}, markLapsed
}

func (codeartsDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var authObj map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(acc.Auth), &authObj); err != nil || len(authObj) == 0 {
		return nil, nil, nil, errors.New("缺少 CodeArts 隔离账号凭据")
	}
	isoCfgDir := filepath.Join(profileDir, ".codeartsdoer")
	isoDataDir := filepath.Join(isoCfgDir, "cli-data")
	isoStateDir := filepath.Join(isoCfgDir, "state")
	if err := os.MkdirAll(isoDataDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	if err := os.MkdirAll(isoStateDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	if hostDir := strings.TrimSpace(m.codeartsConfigDirFn()); hostDir != "" {
		symlinkHostItems(hostDir, isoCfgDir, "codearts_cli.json", "AGENTS.md", "skills", "agents", "rule")
		symlinkHostItems(filepath.Join(hostDir, "cli-data"), isoDataDir, "settings.json")
	}
	authPayload := authObj
	if _, wrapped := authObj["inferhub-provider"]; !wrapped {
		authPayload = map[string]any{"inferhub-provider": authObj}
	}
	authBytes, err := json.MarshalIndent(authPayload, "", "  ")
	if err != nil {
		return nil, nil, nil, err
	}
	authPath := filepath.Join(isoDataDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(authBytes, '\n')); err != nil {
		return nil, nil, nil, err
	}
	origRaw := append([]byte(nil), bytes.TrimSpace(authBytes)...)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		cur, err := os.ReadFile(authPath)
		if err != nil {
			return nil, nil, false
		}
		trimmed := bytes.TrimSpace(cur)
		if len(trimmed) == 0 || bytes.Equal(trimmed, origRaw) || !json.Valid(trimmed) {
			return nil, nil, false
		}
		return json.RawMessage(trimmed), nil, true
	}
	env := map[string]string{
		"KERNEL_CONFIG_DIR": isoCfgDir,
		"KERNEL_DATA_DIR":   isoDataDir,
		"KERNEL_STATE_DIR":  isoStateDir,
		"OPENCODE_CONFIG":   filepath.Join(isoCfgDir, "codearts_cli.json"),
	}
	return env, append([]string(nil), codeartsStripEnvVars...), syncBack, nil
}

// --- External API provider sync & per-member provider-key runtime ---

func codeartsProviderSlug(p APIProvider) string {
	if nk := strings.TrimSpace(p.NativeKey); nk != "" {
		return sanitizeProviderSlug(nk)
	}
	base := sanitizeProviderSlug(firstNonEmptyStr(
		func() string {
			if p.Preset != "" && p.Preset != "custom" {
				return p.Preset
			}
			return ""
		}(),
		p.ID,
		p.Name,
	))
	return "clowder-" + base
}

func renderCodeArtsProviderBlock(p APIProvider, apiKey string) map[string]any {
	proto := strings.ToLower(strings.TrimSpace(p.Protocol))
	npmPkg := "@ai-sdk/openai-compatible"
	if proto == ProviderProtocolAnthropic || proto == "anthropic" {
		npmPkg = "@ai-sdk/anthropic"
	}
	baseURL := strings.TrimSpace(p.BaseURL)
	if baseURL == "" {
		if pre, ok := findProviderPreset(p.Preset); ok {
			baseURL = pre.DefaultBaseURL
		}
	}
	models := map[string]any{}
	if len(p.Models) > 0 {
		for _, raw := range p.Models {
			if id := strings.TrimSpace(raw); id != "" {
				models[id] = map[string]any{"name": id}
			}
		}
	}
	if len(models) == 0 {
		models["default"] = map[string]any{"name": "default"}
	}
	opts := map[string]any{}
	if baseURL != "" {
		opts["baseURL"] = baseURL
	}
	if apiKey != "" {
		opts["apiKey"] = apiKey
	}
	return map[string]any{
		"npm":     npmPkg,
		"name":    firstNonEmptyStr(p.Name, p.Preset, p.ID, "custom"),
		"options": opts,
		"models":  models,
	}
}

func ensureCodeArtsProviderHookFile(m *Manager) (string, error) {
	base := filepath.Dir(m.vaultPath)
	if strings.TrimSpace(base) == "" || base == "." {
		base = os.TempDir()
	}
	hookPath := filepath.Join(base, "runtime", "codearts-provider-hook.mjs")
	if err := writeFileAtomic(hookPath, []byte(clowderruntime.CodeArtsProviderHookScript), 0o600); err != nil {
		return "", err
	}
	return hookPath, nil
}

// attachCodeArtsProviderHook registers hookPath in cfg["plugin"] while automatically
// pruning any dangling legacy plugin hook entries (e.g. removed old plugins/codearts).
func attachCodeArtsProviderHook(cfg map[string]any, hookPath string) {
	var cleaned []string
	seen := false
	if rawList, ok := cfg["plugin"].([]any); ok {
		for _, item := range rawList {
			p, _ := item.(string)
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			if hookPath != "" && procutil.SamePath(p, hookPath) {
				if !seen {
					cleaned = append(cleaned, hookPath)
					seen = true
				}
				continue
			}
			if strings.EqualFold(filepath.Base(p), "codearts-provider-hook.mjs") {
				if _, err := os.Stat(p); err != nil {
					continue // prune dangling legacy plugin hook path
				}
			}
			cleaned = append(cleaned, p)
		}
	}
	if hookPath != "" && !seen {
		cleaned = append(cleaned, hookPath)
	}
	if len(cleaned) == 0 {
		delete(cfg, "plugin")
		return
	}
	out := make([]any, len(cleaned))
	for i, s := range cleaned {
		out[i] = s
	}
	cfg["plugin"] = out
}

func syncCodeArtsProviders(m *Manager, providers []APIProvider, prevOwned []string) ([]string, error) {
	dir := strings.TrimSpace(m.codeartsConfigDirFn())
	if dir == "" {
		return prevOwned, nil
	}
	desired := map[string]APIProvider{}
	var desiredSlugs []string
	for _, prov := range providers {
		if !prov.Targets[AdapterCodeArts] {
			continue
		}
		if _, ok := prov.activeKey(); !ok {
			continue
		}
		slug := codeartsProviderSlug(prov)
		desired[slug] = prov
		desiredSlugs = append(desiredSlugs, slug)
	}
	sort.Strings(desiredSlugs)
	if len(desiredSlugs) == 0 && len(prevOwned) == 0 {
		return nil, nil
	}

	cfgPath := filepath.Join(dir, "codearts_cli.json")
	cfg := readJSONObjectFile(cfgPath)
	provMap, _ := cfg["provider"].(map[string]any)
	if provMap == nil {
		provMap = map[string]any{}
	}
	for _, oldSlug := range prevOwned {
		if _, keep := desired[oldSlug]; !keep {
			delete(provMap, oldSlug)
		}
	}
	for _, slug := range desiredSlugs {
		prov := desired[slug]
		k, _ := prov.activeKey()
		provMap[slug] = renderCodeArtsProviderBlock(prov, k.APIKey)
	}
	cfg["provider"] = provMap

	if len(desiredSlugs) > 0 {
		hookPath, err := ensureCodeArtsProviderHookFile(m)
		if err != nil {
			return prevOwned, err
		}
		attachCodeArtsProviderHook(cfg, hookPath)
	} else {
		attachCodeArtsProviderHook(cfg, "")
	}
	if err := writeJSONObjectFile(cfgPath, cfg); err != nil {
		return prevOwned, err
	}
	return desiredSlugs, nil
}

func (m *Manager) prepareCodeArtsProviderKeyRuntime(prov APIProvider, key APIProviderKey, bindingID, alias, profileDir string) (PreparedRuntime, error) {
	isoCfgDir := filepath.Join(profileDir, ".codeartsdoer")
	isoDataDir := filepath.Join(isoCfgDir, "cli-data")
	isoStateDir := filepath.Join(isoCfgDir, "state")
	if err := os.MkdirAll(isoDataDir, 0o700); err != nil {
		return PreparedRuntime{}, err
	}
	if err := os.MkdirAll(isoStateDir, 0o700); err != nil {
		return PreparedRuntime{}, err
	}
	hostDir := strings.TrimSpace(m.codeartsConfigDirFn())
	if hostDir != "" {
		symlinkHostItems(hostDir, isoCfgDir, "AGENTS.md", "skills", "agents", "rule")
		symlinkHostItems(filepath.Join(hostDir, "cli-data"), isoDataDir, "settings.json")
	}
	baseCfg := map[string]any{}
	if hostDir != "" {
		baseCfg = readJSONObjectFile(filepath.Join(hostDir, "codearts_cli.json"))
	}
	provMap := cloneProviderEntry(func() map[string]any {
		p, _ := baseCfg["provider"].(map[string]any)
		return p
	}())
	provMap[codeartsProviderSlug(prov)] = renderCodeArtsProviderBlock(prov, key.APIKey)
	baseCfg["provider"] = provMap

	hookPath, err := ensureCodeArtsProviderHookFile(m)
	if err != nil {
		return PreparedRuntime{}, fmt.Errorf("写入 CodeArts provider hook 失败: %w", err)
	}
	attachCodeArtsProviderHook(baseCfg, hookPath)
	isoCfgPath := filepath.Join(isoCfgDir, "codearts_cli.json")
	if err := writeJSONObjectFile(isoCfgPath, baseCfg); err != nil {
		return PreparedRuntime{}, err
	}
	return PreparedRuntime{
		AccountID:    bindingID,
		AccountAlias: alias,
		ProfileDir:   profileDir,
		ExtraEnv: map[string]string{
			"KERNEL_CONFIG_DIR": isoCfgDir,
			"KERNEL_DATA_DIR":   isoDataDir,
			"KERNEL_STATE_DIR":  isoStateDir,
			"OPENCODE_CONFIG":   isoCfgPath,
		},
	}, nil
}
