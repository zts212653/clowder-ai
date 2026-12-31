package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func pluginToAccountDriver(p plugins.ActiveCLIPlugin) accounts.AccountDriver {
	m := p.Manifest
	cfg := accounts.PluginDriverConfig{
		ID:               m.ID,
		AccountKind:      "account",
		ResolveConfigDir: p.ResolveConfigDir,
	}
	applyPluginAccountsManifest(&cfg, p)
	attachPluginAccountHooks(p, &cfg)
	return accounts.NewPluginDriver(cfg)
}

func applyPluginAccountsManifest(cfg *accounts.PluginDriverConfig, p plugins.ActiveCLIPlugin) {
	m := p.Manifest
	effCfgDir := m.EffectiveAccountsConfigDir()
	if m.Accounts == nil {
		cfg.ConfigDirEnv = strings.TrimSpace(effCfgDir.Env)
		return
	}
	ac := m.Accounts
	if ac.Kind != "" {
		cfg.AccountKind = ac.Kind
	}
	cfg.AcceptsAPIProviders = ac.AcceptsAPIProviders
	cfg.CanOAuthAdd = ac.CanOAuthAdd
	cfg.CanTokenAdd = ac.CanTokenAdd
	cfg.TokenLabel = ac.TokenLabel
	cfg.TokenPlaceholder = ac.TokenPlaceholder
	cfg.TokenHint = ac.TokenHint
	cfg.SupportsQuota = ac.SupportsQuota && m.Hook.SupportsAction("probe_quota")
	cfg.SupportsAutoSwitch = ac.SupportsAutoSwitch
	cfg.ManualAddHint = ac.ManualAddHint
	cfg.ConfigDirEnv = pluginFirstNonEmpty(ac.ConfigDirEnv, effCfgDir.Env)
	cfg.CredentialFile = ac.CredentialFile
	cfg.TokenEnv = ac.TokenEnv
	cfg.TokenJSONField = ac.TokenJSONField
	cfg.StripEnv = append([]string(nil), ac.StripEnv...)
	cfg.SymlinkHostItems = derivePluginSymlinkHostItems(p)
	cfg.IsolateDefaultHome = ac.IsolateDefaultHome
}

func derivePluginSymlinkHostItems(p plugins.ActiveCLIPlugin) []string {
	m := p.Manifest
	var out []string
	seen := map[string]bool{}
	add := func(item string) {
		item = strings.TrimSpace(item)
		if item == "" {
			return
		}
		key := strings.ToLower(item)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, item)
	}
	if m.Accounts != nil {
		for _, item := range m.Accounts.SymlinkHostItems {
			add(item)
		}
	}
	if m.Library == nil {
		return out
	}
	// Only auto-inherit library paths into isolated account profiles when accounts and library share the same configDir.
	accDir, libDir := "", ""
	if p.ResolveConfigDir != nil {
		accDir = strings.TrimSpace(p.ResolveConfigDir())
	}
	if p.ResolveLibraryConfigDir != nil {
		libDir = strings.TrimSpace(p.ResolveLibraryConfigDir())
	}
	if accDir == "" || libDir == "" || !procutil.SamePath(accDir, libDir) {
		return out
	}
	credTop := ""
	if m.Accounts != nil {
		credTop = firstRelativePathSegment(m.Accounts.CredentialFile)
	}
	for _, raw := range []string{
		m.Library.Instructions,
		m.Library.OverrideInstructions,
		m.Library.MCPPath,
		m.Library.MCPPathOnEnv,
		m.Library.SkillsDir,
	} {
		seg := firstRelativePathSegment(raw)
		if seg == "" {
			continue
		}
		if credTop != "" && strings.EqualFold(seg, credTop) {
			continue
		}
		add(seg)
	}
	return out
}

func firstRelativePathSegment(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	if s == "" || strings.HasPrefix(s, "/") || strings.HasPrefix(s, "~") || strings.ContainsAny(s, ":%") {
		return ""
	}
	cleaned := path.Clean(s)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return ""
	}
	if idx := strings.IndexByte(cleaned, '/'); idx >= 0 {
		cleaned = cleaned[:idx]
	}
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return ""
	}
	return cleaned
}

func attachPluginAccountHooks(p plugins.ActiveCLIPlugin, cfg *accounts.PluginDriverConfig) {
	m := p.Manifest
	if m.Hook.SupportsAction("read_live") {
		cfg.ReadLiveHook = func(ctx context.Context, configDir string) ([]accounts.Account, string, bool) {
			return pluginHookReadLive(p, ctx, configDir)
		}
	}
	if m.Hook.SupportsAction("write_live") {
		cfg.WriteLiveHook = func(ctx context.Context, configDir string, acc accounts.Account) (bool, error) {
			_, err := p.InvokeHook(ctx, plugins.HookRequest{
				Action: "write_live", ConfigDir: configDir, Payload: map[string]any{"account": acc},
			})
			return true, err
		}
	}
	if m.Hook.SupportsAction("parse_account") {
		cfg.ParseAccountHook = func(ctx context.Context, rawCred []byte, alias string) (accounts.Account, bool, error) {
			return pluginHookParseAccount(p, ctx, rawCred, alias)
		}
	}
	if m.Hook.SupportsAction("prepare_isolated_login") {
		cfg.PrepareIsolatedLoginHook = func(ctx context.Context, configDir, tempDir string) (map[string]string, []string, bool, error) {
			return pluginHookPrepareIsolatedLogin(p, ctx, configDir, tempDir)
		}
	}
	if m.Hook.SupportsAction("import_isolated_login") {
		cfg.ImportIsolatedLoginHook = func(ctx context.Context, configDir, tempDir, alias string) (accounts.Account, bool, error) {
			return pluginHookImportIsolatedLogin(p, ctx, configDir, tempDir, alias)
		}
	}
	if m.Hook.SupportsAction("prepare_runtime") {
		cfg.PrepareRuntimeHook = func(ctx context.Context, configDir string, acc accounts.Account, profileDir string, concurrent bool) (map[string]string, []string, string, bool, error) {
			return pluginHookPrepareRuntime(p, ctx, configDir, acc, profileDir, concurrent)
		}
	}
	if m.Hook.SupportsAction("probe_quota") {
		cfg.ProbeQuotaHook = func(ctx context.Context, acc accounts.Account, isActive bool, now time.Time) (accounts.AccountQuota, bool, bool) {
			return pluginHookProbeQuota(p, ctx, acc, isActive, now)
		}
	}
}

func pluginHookPrepareIsolatedLogin(p plugins.ActiveCLIPlugin, ctx context.Context, configDir, tempDir string) (map[string]string, []string, bool, error) {
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action:    "prepare_isolated_login",
		ConfigDir: configDir,
		Payload:   map[string]any{"tempDir": tempDir},
	})
	if err != nil {
		return nil, nil, true, err
	}
	var doc struct {
		ExtraEnv map[string]string `json:"extraEnv"`
		StripEnv []string          `json:"stripEnv"`
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, nil, true, err
		}
	}
	return doc.ExtraEnv, doc.StripEnv, true, nil
}

func pluginHookImportIsolatedLogin(p plugins.ActiveCLIPlugin, ctx context.Context, configDir, tempDir, alias string) (accounts.Account, bool, error) {
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action:    "import_isolated_login",
		ConfigDir: configDir,
		Payload:   map[string]any{"tempDir": tempDir, "alias": alias},
	})
	if err != nil {
		return accounts.Account{}, true, err
	}
	var item pluginHookAccountPayload
	if err := json.Unmarshal(raw, &item); err != nil {
		return accounts.Account{}, true, fmt.Errorf("解析插件隔离登录账号失败: %w", err)
	}
	return item.toAccount(p.Manifest.ID, time.Now().UTC()), true, nil
}

func pluginHookReadLive(p plugins.ActiveCLIPlugin, ctx context.Context, configDir string) ([]accounts.Account, string, bool) {
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{Action: "read_live", ConfigDir: configDir})
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, "", true
	}
	var doc struct {
		Accounts []pluginHookAccountPayload `json:"accounts"`
		ActiveID string                     `json:"activeId"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil, "", true
	}
	out := make([]accounts.Account, 0, len(doc.Accounts))
	activeID := doc.ActiveID
	now := time.Now().UTC()
	for _, item := range doc.Accounts {
		acc := item.toAccount(p.Manifest.ID, now)
		if activeID != "" && (activeID == item.ID || activeID == item.User) {
			activeID = acc.ID
		}
		out = append(out, acc)
	}
	if activeID == "" && len(out) > 0 {
		activeID = out[0].ID
	}
	return out, activeID, true
}

func pluginHookParseAccount(p plugins.ActiveCLIPlugin, ctx context.Context, rawCred []byte, alias string) (accounts.Account, bool, error) {
	cfgDir := ""
	if p.ResolveConfigDir != nil {
		cfgDir = p.ResolveConfigDir()
	}
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action: "parse_account", ConfigDir: cfgDir,
		Payload: map[string]any{"raw": string(rawCred), "alias": alias},
	})
	if err != nil {
		return accounts.Account{}, true, err
	}
	var item pluginHookAccountPayload
	if err := json.Unmarshal(raw, &item); err != nil {
		return accounts.Account{}, true, fmt.Errorf("解析插件账号输出失败: %w", err)
	}
	return item.toAccount(p.Manifest.ID, time.Now().UTC()), true, nil
}

func pluginHookPrepareRuntime(p plugins.ActiveCLIPlugin, ctx context.Context, configDir string, acc accounts.Account, profileDir string, concurrent bool) (map[string]string, []string, string, bool, error) {
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action: "prepare_runtime", ConfigDir: configDir,
		Payload: map[string]any{"account": acc, "profileDir": profileDir, "concurrent": concurrent},
	})
	if err != nil {
		return nil, nil, "", true, err
	}
	var doc struct {
		ExtraEnv  map[string]string `json:"extraEnv"`
		StripEnv  []string          `json:"stripEnv"`
		WatchFile string            `json:"watchFile"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, nil, "", true, err
	}
	return doc.ExtraEnv, doc.StripEnv, doc.WatchFile, true, nil
}

func pluginHookProbeQuota(p plugins.ActiveCLIPlugin, ctx context.Context, acc accounts.Account, isActive bool, _ time.Time) (accounts.AccountQuota, bool, bool) {
	cfgDir := ""
	if p.ResolveConfigDir != nil {
		cfgDir = p.ResolveConfigDir()
	}
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action: "probe_quota", ConfigDir: cfgDir,
		Payload: map[string]any{"account": acc, "isActive": isActive},
	})
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return accounts.AccountQuota{}, false, false
	}
	var doc struct {
		Quota      accounts.AccountQuota `json:"quota"`
		MarkLapsed bool                  `json:"markLapsed"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return accounts.AccountQuota{}, false, false
	}
	return doc.Quota, doc.MarkLapsed, true
}

type pluginHookAccountPayload struct {
	ID       string          `json:"id"`
	User     string          `json:"user"`
	Email    string          `json:"email"`
	Alias    string          `json:"alias"`
	Plan     string          `json:"plan"`
	Source   string          `json:"source"`
	AuthKind string          `json:"authKind"`
	Auth     json.RawMessage `json:"auth"`
	Profile  json.RawMessage `json:"profile"`
}

func (h pluginHookAccountPayload) toAccount(adapter string, now time.Time) accounts.Account {
	user := strings.TrimSpace(h.User)
	if user == "" {
		user = adapter + "-" + accounts.ShortContentHash(h.Auth)
	}
	id := strings.TrimSpace(h.ID)
	if id == "" {
		id = accounts.StablePluginAccountID(adapter, user)
	}
	alias := strings.TrimSpace(h.Alias)
	if alias == "" {
		alias = user
	}
	return accounts.Account{
		ID:        id,
		Adapter:   adapter,
		User:      user,
		Email:     strings.TrimSpace(h.Email),
		Alias:     alias,
		Plan:      strings.TrimSpace(h.Plan),
		Source:    pluginFirstNonEmpty(strings.TrimSpace(h.Source), "live"),
		AuthKind:  strings.TrimSpace(h.AuthKind),
		InPool:    true,
		SeenAt:    now,
		UpdatedAt: now,
		Auth:      h.Auth,
		Profile:   h.Profile,
	}
}

func pluginToProviderSyncer(p plugins.ActiveCLIPlugin) (accounts.PluginProviderSyncer, bool) {
	m := p.Manifest
	if m.Accounts == nil || !m.Accounts.AcceptsAPIProviders || !m.Hook.SupportsAction("sync_providers") {
		return accounts.PluginProviderSyncer{}, false
	}
	syncer := accounts.PluginProviderSyncer{
		ConfigHint: m.Accounts.ProviderConfigHint,
		Sync: func(providers []accounts.APIProvider, prevOwned []string) ([]string, error) {
			cfgDir := ""
			if p.ResolveConfigDir != nil {
				cfgDir = p.ResolveConfigDir()
			}
			raw, err := p.InvokeHook(context.Background(), plugins.HookRequest{
				Action:    "sync_providers",
				ConfigDir: cfgDir,
				Payload: map[string]any{
					"targetId":  m.ID,
					"providers": providers,
					"prevOwned": prevOwned,
				},
			})
			if err != nil {
				return prevOwned, err
			}
			var doc struct {
				Owned []string `json:"owned"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				return prevOwned, err
			}
			return doc.Owned, nil
		},
	}
	if m.Hook.SupportsAction("prepare_provider_runtime") {
		syncer.PrepareProviderKeyRuntime = func(prov accounts.APIProvider, key accounts.APIProviderKey, profileDir string) (map[string]string, []string, error) {
			cfgDir := ""
			if p.ResolveConfigDir != nil {
				cfgDir = p.ResolveConfigDir()
			}
			raw, err := p.InvokeHook(context.Background(), plugins.HookRequest{
				Action:    "prepare_provider_runtime",
				ConfigDir: cfgDir,
				Payload: map[string]any{
					"provider":   prov,
					"key":        key,
					"profileDir": profileDir,
				},
			})
			if err != nil {
				return nil, nil, err
			}
			var doc struct {
				ExtraEnv map[string]string `json:"extraEnv"`
				StripEnv []string          `json:"stripEnv"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				return nil, nil, err
			}
			return doc.ExtraEnv, doc.StripEnv, nil
		}
	}
	return syncer, true
}
