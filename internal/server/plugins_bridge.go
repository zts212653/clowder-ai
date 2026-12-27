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
	"github.com/meow-club/clowder-ai-air/internal/procutil"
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
		if dirs := pluginStorageDirs(p); len(dirs) > 0 {
			storageDirs = append(storageDirs, storage.PluginCLISpec{ID: p.ID, Label: p.Manifest.Name, Dirs: dirs})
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

func pluginStorageDirs(p plugins.ActiveCLIPlugin) []string {
	var dirs []string
	add := func(d string) {
		d = strings.TrimSpace(d)
		if d == "" {
			return
		}
		for _, prev := range dirs {
			if procutil.SamePath(prev, d) {
				return
			}
		}
		dirs = append(dirs, d)
	}
	if p.ResolveConfigDir != nil {
		add(p.ResolveConfigDir())
	}
	if p.ResolveLibraryConfigDir != nil {
		add(p.ResolveLibraryConfigDir())
	}
	return dirs
}

func pluginToLibraryTarget(p plugins.ActiveCLIPlugin) (library.PluginTargetSpec, bool) {
	m := p.Manifest
	if m.Library == nil {
		return library.PluginTargetSpec{}, false
	}
	lib := m.Library
	cfgDir := m.EffectiveLibraryConfigDir()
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
		ConfigDirEnv:     cfgDir.Env,
		ConfigDirUnix:    cfgDir.Unix,
		ConfigDirWindows: cfgDir.Windows,
		InstructionsPath: lib.Instructions,
		OverridePath:     lib.OverrideInstructions,
		InstructionsJSON: lib.InstructionsJSON,
		Frontmatter:      lib.Frontmatter,
		SameAs:           append([]string(nil), lib.SameAs...),
		MCPPath:          lib.MCPPath,
		MCPPathWhenEnv:   lib.MCPPathOnEnv,
		MCPFormat:        lib.MCPFormat,
		MCPKeyPath:       append([]string(nil), lib.MCPKeyPath...),
		NativeLazyMCP:    lib.NativeLazyMCP,
		SkillsDir:        lib.SkillsDir,
	}
	if lib.Project != nil {
		spec.ProjectSkillsDir = lib.Project.SkillsDir
		spec.ProjectMCPPath = lib.Project.MCPPath
		spec.ProjectMCPFormat = lib.Project.MCPFormat
		spec.ProjectMCPKeyPath = append([]string(nil), lib.Project.MCPKeyPath...)
		spec.ProjectInstrNames = append([]string(nil), lib.Project.Instructions...)
	}
	if m.Hook.SupportsAction("read_mcp") {
		plugin := p
		spec.ReadMCPHook = func(mcpPath string) ([]library.MCPServer, bool, error) {
			return pluginHookReadMCP(plugin, mcpPath)
		}
	}
	if m.Hook.SupportsAction("sync_mcp") {
		plugin := p
		spec.SyncMCPHook = func(mcpPath string, desired map[string]library.MCPServer, owned []string, allowOverwriteUnmanaged bool) ([]string, bool, []string, error) {
			return pluginHookSyncMCP(plugin, mcpPath, desired, owned, allowOverwriteUnmanaged)
		}
	}
	return spec, true
}

func pluginHookReadMCP(p plugins.ActiveCLIPlugin, mcpPath string) ([]library.MCPServer, bool, error) {
	cfgDir := ""
	if p.ResolveLibraryConfigDir != nil {
		cfgDir = p.ResolveLibraryConfigDir()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action:    "read_mcp",
		ConfigDir: cfgDir,
		Payload:   map[string]any{"path": mcpPath},
	})
	if err != nil {
		return nil, true, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, true, nil
	}
	var doc struct {
		Servers []library.MCPServer `json:"servers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, true, err
	}
	return doc.Servers, true, nil
}

func pluginHookSyncMCP(p plugins.ActiveCLIPlugin, mcpPath string, desired map[string]library.MCPServer, owned []string, allowOverwriteUnmanaged bool) ([]string, bool, []string, error) {
	cfgDir := ""
	if p.ResolveLibraryConfigDir != nil {
		cfgDir = p.ResolveLibraryConfigDir()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	raw, err := p.InvokeHook(ctx, plugins.HookRequest{
		Action:    "sync_mcp",
		ConfigDir: cfgDir,
		Payload: map[string]any{
			"path":                    mcpPath,
			"desired":                 desired,
			"owned":                   owned,
			"allowOverwriteUnmanaged": allowOverwriteUnmanaged,
		},
	})
	if err != nil {
		return nil, false, nil, err
	}
	var doc struct {
		Written   []string `json:"written"`
		Changed   bool     `json:"changed"`
		Conflicts []string `json:"conflicts"`
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, false, nil, err
		}
	}
	return doc.Written, doc.Changed, doc.Conflicts, nil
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
