package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// AttachPluginRegistries wires a plugins.Manager into the host's 6 domain registries
// (storage, store, library, accounts, usage, cliupdate). Keeping this translation inside
// the server composition root keeps internal/plugins free of upward domain dependencies.
func AttachPluginRegistries(pm *plugins.Manager) {
	if pm == nil {
		return
	}
	pm.SetRegistrySyncer(syncPluginDomainRegistries)
	pm.SetSystemCASyncer(netproxy.InstallSystemCAEnv)
}

func syncPluginDomainRegistries(active []plugins.ActiveCLIPlugin) {
	var (
		storageDirs []storage.PluginCLISpec
		catPresets  []store.CatCafePreset
		libTargets  []library.PluginTargetSpec
		accDrivers  []accounts.AccountDriver
		provSyncers = map[string]accounts.PluginProviderSyncer{}
		quotaSpecs  []usage.QuotaSpec
		cliUpdSpecs []cliupdate.Spec
	)
	for _, p := range active {
		if p.ResolveConfigDir != nil {
			if d := p.ResolveConfigDir(); d != "" {
				storageDirs = append(storageDirs, storage.PluginCLISpec{ID: p.ID, Label: p.Manifest.Name, Dirs: []string{d}})
			}
		}
		catPresets = append(catPresets, pluginToCatCafePreset(p))
		if lt, ok := pluginToLibraryTarget(p); ok {
			libTargets = append(libTargets, lt)
		}
		accDrivers = append(accDrivers, pluginToAccountDriver(p))
		if ps, ok := pluginToProviderSyncer(p); ok {
			provSyncers[p.Manifest.ID] = ps
		}
		quotaSpecs = append(quotaSpecs, pluginToQuotaSpec(p))
		cliUpdSpecs = append(cliUpdSpecs, pluginToCLIUpdateSpec(p))
	}

	storage.RegisterPluginCLISpecs(storageDirs)
	store.RegisterPluginCatCafePresets(catPresets)
	library.RegisterPluginTargets(libTargets)
	accounts.RegisterPluginDrivers(accDrivers)
	accounts.RegisterPluginProviderSyncers(provSyncers)
	usage.RegisterPluginQuotaSpecs(quotaSpecs)
	cliupdate.RegisterPluginSpecs(cliUpdSpecs)
}

func pluginFirstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func pluginToCatCafePreset(p plugins.ActiveCLIPlugin) store.CatCafePreset {
	m := p.Manifest
	minName := m.Name
	if parts := strings.Fields(m.Name); len(parts) > 0 {
		minName = parts[0]
	}
	preset := store.CatCafePreset{
		Adapter:     m.ID,
		Nickname:    minName,
		MinimalName: minName,
		AccentColor: pluginFirstNonEmpty(m.Color, "#6b6962"),
		BrandColor:  pluginFirstNonEmpty(m.Color, "#6b6962"),
	}
	if m.CatCafe != nil {
		if strings.TrimSpace(m.CatCafe.Nickname) != "" {
			preset.Nickname = strings.TrimSpace(m.CatCafe.Nickname)
		}
		preset.Breed = strings.TrimSpace(m.CatCafe.Breed)
		if p.AvatarURL != "" {
			preset.Avatar = p.AvatarURL
		}
		if strings.TrimSpace(m.CatCafe.AccentColor) != "" {
			preset.AccentColor = strings.TrimSpace(m.CatCafe.AccentColor)
		}
	}
	return preset
}

func pluginToLibraryTarget(p plugins.ActiveCLIPlugin) (library.PluginTargetSpec, bool) {
	m := p.Manifest
	if m.Library == nil {
		return library.PluginTargetSpec{}, false
	}
	lib := m.Library
	bins := []string{m.Binary.Name}
	for _, a := range m.Binary.Aliases {
		if a = strings.TrimSpace(a); a != "" {
			bins = append(bins, a)
		}
	}
	if rb := strings.TrimSpace(m.Runtime.Binary); rb != "" && rb != m.Binary.Name {
		bins = append(bins, rb)
	}
	spec := library.PluginTargetSpec{
		ID:               m.ID,
		Name:             m.Name,
		IconURL:          p.IconURL,
		Binaries:         bins,
		ResolveBinary:    p.ResolveBinary,
		ConfigDirEnv:     lib.ConfigDir.Env,
		ConfigDirUnix:    lib.ConfigDir.Unix,
		ConfigDirWindows: lib.ConfigDir.Windows,
		InstructionsPath: lib.Instructions,
		MCPPath:          lib.MCPPath,
		MCPPathWhenEnv:   lib.MCPPathOnEnv,
		MCPFormat:        lib.MCPFormat,
		SkillsDir:        lib.SkillsDir,
	}
	if lib.Project != nil {
		spec.ProjectSkillsDir = lib.Project.SkillsDir
		spec.ProjectMCPPath = lib.Project.MCPPath
		spec.ProjectMCPFormat = lib.Project.MCPFormat
		spec.ProjectInstrNames = append([]string(nil), lib.Project.Instructions...)
	}
	return spec, true
}

func pluginToAccountDriver(p plugins.ActiveCLIPlugin) accounts.AccountDriver {
	m := p.Manifest
	cfg := accounts.PluginDriverConfig{
		ID:               m.ID,
		AccountKind:      "account",
		ResolveConfigDir: p.ResolveConfigDir,
	}
	applyPluginAccountsManifest(&cfg, m)
	attachPluginAccountHooks(p, &cfg)
	return accounts.NewPluginDriver(cfg)
}

func applyPluginAccountsManifest(cfg *accounts.PluginDriverConfig, m plugins.Manifest) {
	if m.Accounts == nil {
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
	cfg.ConfigDirEnv = ac.ConfigDirEnv
	cfg.CredentialFile = ac.CredentialFile
	cfg.TokenEnv = ac.TokenEnv
	cfg.TokenJSONField = ac.TokenJSONField
	cfg.StripEnv = append([]string(nil), ac.StripEnv...)
	cfg.SymlinkHostItems = append([]string(nil), ac.SymlinkHostItems...)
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
	if m.Hook.SupportsAction("prepare_runtime") {
		cfg.PrepareRuntimeHook = func(ctx context.Context, configDir string, acc accounts.Account, profileDir string) (map[string]string, []string, string, bool, error) {
			return pluginHookPrepareRuntime(p, ctx, configDir, acc, profileDir)
		}
	}
	if m.Hook.SupportsAction("probe_quota") {
		cfg.ProbeQuotaHook = func(ctx context.Context, acc accounts.Account, isActive bool, now time.Time) (accounts.AccountQuota, bool, bool) {
			return pluginHookProbeQuota(p, ctx, acc, isActive, now)
		}
	}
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

func pluginHookPrepareRuntime(p plugins.ActiveCLIPlugin, ctx context.Context, configDir string, acc accounts.Account, profileDir string) (map[string]string, []string, string, bool, error) {
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action: "prepare_runtime", ConfigDir: configDir,
		Payload: map[string]any{"account": acc, "profileDir": profileDir},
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

func pluginToQuotaSpec(p plugins.ActiveCLIPlugin) usage.QuotaSpec {
	m := p.Manifest
	sp := usage.QuotaSpec{
		SpecID: m.ID,
		Mode:   usage.QuotaModeDelegated,
	}
	if m.Usage != nil {
		sp.DelegatedNote = m.Usage.DelegatedNote
		sp.InvalidateProviders = append([]string(nil), m.Usage.InvalidateProviders...)
		if strings.EqualFold(m.Usage.Mode, string(usage.QuotaModeDirect)) && m.Hook.SupportsAction("fetch_usage") {
			sp.Mode = usage.QuotaModeDirect
			sp.ProviderID = m.ID
			sp.Probe = func(_ *usage.QuotaService, ctx context.Context, now time.Time) (usage.QuotaCard, bool) {
				cfgDir := ""
				if p.ResolveConfigDir != nil {
					cfgDir = p.ResolveConfigDir()
				}
				raw, err := p.InvokeHook(ctx, plugins.HookRequest{
					Action:    "fetch_usage",
					ConfigDir: cfgDir,
				})
				if err != nil || len(bytes.TrimSpace(raw)) == 0 {
					return usage.QuotaCard{}, false
				}
				var card usage.QuotaCard
				if json.Unmarshal(raw, &card) != nil {
					return usage.QuotaCard{}, false
				}
				if card.Provider == "" {
					card.Provider = m.ID
				}
				if card.Name == "" {
					card.Name = m.Name
				}
				if card.ReadAt == nil {
					t := now.UTC()
					card.ReadAt = &t
				}
				return card, true
			}
		}
	}
	if sp.Mode == usage.QuotaModeDelegated && sp.DelegatedNote == "" {
		sp.DelegatedNote = fmt.Sprintf("%s 暂未提供独立配额接口", m.Name)
	}
	return sp
}

func pluginToCLIUpdateSpec(p plugins.ActiveCLIPlugin) cliupdate.Spec {
	m := p.Manifest
	sp := cliupdate.Spec{
		ID:               m.ID,
		Label:            m.Name,
		Binary:           m.Binary.Name,
		Color:            m.Color,
		IconURL:          p.IconURL,
		InstallURL:       m.Homepage,
		SkipVersionProbe: m.Binary.SkipVersionProbe,
		ResolveBinary:    p.ResolveBinary,
	}
	if m.CLIUpdate != nil {
		cu := m.CLIUpdate
		sp.InstallHint = cu.InstallHint
		sp.InstallURL = pluginFirstNonEmpty(cu.InstallURL, m.Homepage)
		sp.InstallURLLabel = cu.InstallURLLabel
		sp.InstallNote = cu.InstallNote
		sp.NativeSource = cu.NativeSource
		if cu.InstallScript != nil && (strings.TrimSpace(cu.InstallScript.Unix) != "" || strings.TrimSpace(cu.InstallScript.Windows) != "") {
			sp.InstallScript = &cliupdate.InstallScript{
				Unix:          cu.InstallScript.Unix,
				Windows:       cu.InstallScript.Windows,
				Source:        cu.InstallScript.Source,
				EndsWithSetup: cu.InstallScript.EndsWithSetup,
			}
		}
		sp.NPM = append([]string(nil), cu.NPM...)
		sp.Brew = append([]string(nil), cu.Brew...)
		sp.BrewCask = cu.BrewCask
		sp.WinGet = append([]string(nil), cu.WinGet...)
		sp.PyPI = cu.PyPI
		sp.Scripts = cu.Scripts
		sp.Target = cu.Target
		if cu.SelfUpdate != nil && len(cu.SelfUpdate.Args) > 0 {
			needles := make([]string, 0, len(cu.SelfUpdate.PathContains))
			for _, s := range cu.SelfUpdate.PathContains {
				if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
					needles = append(needles, s)
				}
			}
			args := append([]string(nil), cu.SelfUpdate.Args...)
			sp.SelfCmd = func(bin, realSlash string) []string {
				if len(needles) == 0 {
					return append([]string{bin}, args...)
				}
				lower := strings.ToLower(realSlash)
				for _, n := range needles {
					if strings.Contains(lower, n) {
						return append([]string{bin}, args...)
					}
				}
				return nil
			}
		}
	}
	if m.Hook.SupportsAction("check_latest") {
		plugin := p
		sp.LatestFunc = func(ctx context.Context, _ *http.Client) (string, error) {
			cfgDir := ""
			if plugin.ResolveConfigDir != nil {
				cfgDir = plugin.ResolveConfigDir()
			}
			binPath := ""
			if plugin.ResolveBinary != nil {
				binPath, _ = plugin.ResolveBinary()
			}
			raw, err := plugin.InvokeHook(ctx, plugins.HookRequest{
				Action:    "check_latest",
				BinPath:   binPath,
				ConfigDir: cfgDir,
			})
			if err != nil {
				return "", err
			}
			var doc struct {
				Version string `json:"version"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				return "", err
			}
			v := cliupdate.ParseVersion(" " + doc.Version)
			if v == "" {
				return "", fmt.Errorf("plugin %s check_latest returned empty version", plugin.ID)
			}
			return v, nil
		}
	}
	if m.Hook.SupportsAction("install_cli") {
		plugin := p
		sp.NativeInstall = func(ctx context.Context, _ *http.Client, report func(step string, pct int)) error {
			cfgDir := ""
			if plugin.ResolveConfigDir != nil {
				cfgDir = plugin.ResolveConfigDir()
			}
			if report != nil {
				report("准备安装…", 5)
			}
			_, err := plugin.InvokeLongHook(ctx, 10*time.Minute, plugins.HookRequest{
				Action:    "install_cli",
				ConfigDir: cfgDir,
			}, makePluginHookProgressReporter(report))
			return err
		}
	}
	if m.Hook.SupportsAction("update_cli") {
		plugin := p
		sp.SelfUpgradeFn = func(ctx context.Context, bin, realSlash string, _ *http.Client, report func(step string, pct int)) error {
			cfgDir := ""
			if plugin.ResolveConfigDir != nil {
				cfgDir = plugin.ResolveConfigDir()
			}
			if report != nil {
				report("准备升级…", 5)
			}
			_, err := plugin.InvokeLongHook(ctx, 10*time.Minute, plugins.HookRequest{
				Action:    "update_cli",
				BinPath:   bin,
				ConfigDir: cfgDir,
				Payload:   map[string]any{"realPath": realSlash},
			}, makePluginHookProgressReporter(report))
			return err
		}
	}
	return sp
}

func makePluginHookProgressReporter(report func(step string, pct int)) func(string) {
	if report == nil {
		return nil
	}
	return func(line string) {
		rest, ok := strings.CutPrefix(strings.TrimSpace(line), "PROGRESS:")
		if !ok {
			return
		}
		pctStr, step, hasStep := strings.Cut(rest, ":")
		if !hasStep {
			return
		}
		pct, err := strconv.Atoi(strings.TrimSpace(pctStr))
		if err != nil {
			pct = 0
		}
		if pct < 0 {
			pct = 0
		} else if pct > 100 {
			pct = 100
		}
		if s := strings.TrimSpace(step); s != "" {
			report(s, pct)
		}
	}
}
