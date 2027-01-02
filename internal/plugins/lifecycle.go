package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	lifecycleActionInstall   = "install"
	lifecycleActionUpdate    = "update"
	lifecycleActionUninstall = "uninstall"
)

var validBundledSkillNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// BundledSkill describes a skill folder bundled inside an active plugin directory.
type BundledSkill struct {
	PluginID string
	Name     string
	Dir      string
}

// BundledMCPServer describes a validated MCP server contributed by an active plugin.
type BundledMCPServer struct {
	PluginID       string
	Name           string
	Transport      string
	Command        string
	Args           []string
	Env            map[string]string
	URL            string
	Headers        map[string]string
	StartupTimeout int
	CallTimeout    int
	RouteMode      string
	Note           string
}

// BundledLibrary aggregates all native library contributions from active plugins.
type BundledLibrary struct {
	Skills     []BundledSkill
	MCPServers []BundledMCPServer
}

type installedPluginCommit struct {
	ID          string
	Manifest    Manifest
	Existed     bool
	PrevEntry   RegistryEntry
	PrevVersion string
	BackupDir   string
}

func hasLifecycleHook(h *HookSpec) bool {
	if h == nil {
		return false
	}
	return h.SupportsAction(lifecycleActionInstall) ||
		h.SupportsAction(lifecycleActionUpdate) ||
		h.SupportsAction(lifecycleActionUninstall)
}

func lifecycleCapabilities(mf Manifest) []string {
	var caps []string
	if len(mf.Skills) > 0 {
		caps = append(caps, "技能包")
	}
	if len(mf.MCPServers) > 0 {
		caps = append(caps, "MCP 服务")
	}
	if hasLifecycleHook(mf.Hook) {
		caps = append(caps, "工具生命周期")
	}
	if mf.Service != nil {
		caps = append(caps, "后台服务")
	}
	caps = append(caps, settingsCapabilities(mf)...)
	return caps
}

func hasOneClickCLIInstall(mf Manifest) bool {
	if mf.Hook.SupportsAction("install_cli") {
		return true
	}
	cu := mf.CLIUpdate
	if cu == nil {
		return false
	}
	if cu.InstallScript != nil && (strings.TrimSpace(cu.InstallScript.Unix) != "" || strings.TrimSpace(cu.InstallScript.Windows) != "") {
		return true
	}
	return len(cu.NPM) > 0 || len(cu.Brew) > 0 || len(cu.WinGet) > 0 || strings.TrimSpace(cu.PyPI) != ""
}

func hasCLIVersionUpgrade(mf Manifest) bool {
	if mf.Hook.SupportsAction("check_latest") || mf.Hook.SupportsAction("update_cli") {
		return true
	}
	cu := mf.CLIUpdate
	if cu == nil {
		return false
	}
	if cu.SelfUpdate != nil && len(cu.SelfUpdate.Args) > 0 {
		return true
	}
	return len(cu.NPM) > 0 || len(cu.Brew) > 0 || len(cu.WinGet) > 0 || strings.TrimSpace(cu.PyPI) != ""
}

func hasDirectUsageCapability(mf Manifest) bool {
	if mf.Usage != nil && strings.EqualFold(strings.TrimSpace(mf.Usage.Mode), "direct") && mf.Hook.SupportsAction("fetch_usage") {
		return true
	}
	if mf.Accounts != nil && mf.Accounts.SupportsQuota && mf.Hook.SupportsAction("probe_quota") {
		return true
	}
	return false
}

func cliHarnessCapabilities(mf Manifest) []string {
	caps := []string{"CLI 运行 (" + strings.ToUpper(firstNonEmpty(mf.Runtime.Protocol, "acp")) + ")"}
	if mf.Library != nil {
		caps = append(caps, "资源库写回")
	}
	if mf.Accounts != nil {
		if mf.Accounts.AcceptsAPIProviders {
			caps = append(caps, "API 服务商同步")
		} else {
			caps = append(caps, "多账号隔离")
		}
	}
	if hasDirectUsageCapability(mf) {
		caps = append(caps, "用量管理")
	}
	if hasOneClickCLIInstall(mf) {
		caps = append(caps, "一键安装")
	}
	if hasCLIVersionUpgrade(mf) {
		caps = append(caps, "版本升级")
	}
	if mf.CatCafe != nil {
		caps = append(caps, "猫咖主题")
	}
	caps = append(caps, lifecycleCapabilities(mf)...)
	return caps
}

func validateBundledMCPServers(pluginID string, raw []BundledMCPManifest) ([]BundledMCPManifest, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	out := make([]BundledMCPManifest, 0, len(raw))
	for i, item := range raw {
		norm, err := normalizeBundledMCPManifest(pluginID, i, item)
		if err != nil {
			return nil, err
		}
		if seen[norm.Name] {
			return nil, fmt.Errorf("插件 %q 声明了重复的 MCP 服务 %q", pluginID, norm.Name)
		}
		seen[norm.Name] = true
		out = append(out, norm)
	}
	return out, nil
}

func normalizeBundledMCPManifest(pluginID string, idx int, item BundledMCPManifest) (BundledMCPManifest, error) {
	name := strings.TrimSpace(item.Name)
	if !validBundledSkillNameRe.MatchString(name) || strings.EqualFold(name, "clowder-router") {
		return BundledMCPManifest{}, fmt.Errorf("插件 %q 的 mcpServers[%d].name %q 无效", pluginID, idx, item.Name)
	}
	transport := strings.ToLower(strings.TrimSpace(item.Transport))
	if transport == "" {
		if strings.TrimSpace(item.URL) != "" {
			transport = "http"
		} else {
			transport = "stdio"
		}
	}
	if transport != "stdio" && transport != "http" && transport != "sse" {
		return BundledMCPManifest{}, fmt.Errorf("插件 %q 的 MCP %q 使用了不支持的 transport %q", pluginID, name, item.Transport)
	}
	routeMode := strings.ToLower(strings.TrimSpace(item.RouteMode))
	if routeMode != "" && routeMode != "router" && routeMode != "direct" {
		return BundledMCPManifest{}, fmt.Errorf("插件 %q 的 MCP %q 使用了无效的 routeMode %q", pluginID, name, item.RouteMode)
	}
	norm := BundledMCPManifest{
		Name:           name,
		Transport:      transport,
		StartupTimeout: item.StartupTimeout,
		CallTimeout:    item.CallTimeout,
		RouteMode:      routeMode,
		Note:           strings.TrimSpace(item.Note),
	}
	if transport == "stdio" {
		norm.Command = strings.TrimSpace(item.Command)
		if norm.Command == "" {
			return BundledMCPManifest{}, fmt.Errorf("插件 %q 的 stdio MCP %q 缺少 command", pluginID, name)
		}
		if len(item.Args) > 0 {
			norm.Args = append([]string(nil), item.Args...)
		}
		if len(item.Env) > 0 {
			norm.Env = cloneStringMap(item.Env)
		}
	} else {
		norm.URL = strings.TrimSpace(item.URL)
		if !strings.HasPrefix(norm.URL, "http://") && !strings.HasPrefix(norm.URL, "https://") {
			return BundledMCPManifest{}, fmt.Errorf("插件 %q 的远程 MCP %q 缺少合法 http(s) URL", pluginID, name)
		}
		if len(item.Headers) > 0 {
			norm.Headers = cloneStringMap(item.Headers)
		}
	}
	return norm, nil
}

func cloneStringMap(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]string, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func expandPluginDirPlaceholder(val, pluginDir string) string {
	if pluginDir == "" || !strings.Contains(val, "${PLUGIN_DIR}") {
		return val
	}
	return strings.ReplaceAll(val, "${PLUGIN_DIR}", pluginDir)
}

func resolveBundledMCPServers(pluginID, pluginDir string, items []BundledMCPManifest) []BundledMCPServer {
	if len(items) == 0 {
		return nil
	}
	realDir := ""
	if strings.TrimSpace(pluginDir) != "" {
		if abs, err := filepath.Abs(pluginDir); err == nil {
			realDir = abs
			if eval, err := procutil.EvalPath(abs); err == nil {
				realDir = eval
			}
		}
	}
	out := make([]BundledMCPServer, 0, len(items))
	for _, raw := range items {
		srv := BundledMCPServer{
			PluginID:       pluginID,
			Name:           raw.Name,
			Transport:      raw.Transport,
			Command:        expandPluginDirPlaceholder(raw.Command, realDir),
			URL:            raw.URL,
			StartupTimeout: raw.StartupTimeout,
			CallTimeout:    raw.CallTimeout,
			RouteMode:      raw.RouteMode,
			Note:           raw.Note,
		}
		if len(raw.Args) > 0 {
			srv.Args = make([]string, len(raw.Args))
			for i, a := range raw.Args {
				srv.Args[i] = expandPluginDirPlaceholder(a, realDir)
			}
		}
		if len(raw.Env) > 0 {
			srv.Env = make(map[string]string, len(raw.Env))
			for k, v := range raw.Env {
				srv.Env[k] = expandPluginDirPlaceholder(v, realDir)
			}
		}
		if len(raw.Headers) > 0 {
			srv.Headers = cloneStringMap(raw.Headers)
		}
		out = append(out, srv)
	}
	return out
}

func validateBundledSkillPaths(pluginID string, rels []string) ([]string, error) {
	if len(rels) == 0 {
		return nil, nil
	}
	seenPaths := map[string]bool{}
	seenNames := map[string]bool{}
	out := make([]string, 0, len(rels))
	for i, raw := range rels {
		cleaned, name, err := sanitizeBundledSkillRelPath(raw)
		if err != nil {
			return nil, fmt.Errorf("插件 %q 的 skills[%d] 无效: %w", pluginID, i, err)
		}
		if seenPaths[cleaned] || seenNames[name] {
			return nil, fmt.Errorf("插件 %q 声明了重复的技能 %q", pluginID, name)
		}
		seenPaths[cleaned] = true
		seenNames[name] = true
		out = append(out, cleaned)
	}
	return out, nil
}

func sanitizeBundledSkillRelPath(raw string) (cleaned, name string, err error) {
	s := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	if s == "" {
		return "", "", fmt.Errorf("技能路径不能为空")
	}
	if strings.HasPrefix(s, "/") || strings.Contains(s, ":") {
		return "", "", fmt.Errorf("技能路径必须为相对路径")
	}
	cleaned = path.Clean(s)
	if cleaned == "." || cleaned == "" || strings.HasPrefix(cleaned, "..") {
		return "", "", fmt.Errorf("技能路径越界")
	}
	if !validViewPath(cleaned) {
		return "", "", fmt.Errorf("技能路径包含非法字符")
	}
	name = path.Base(cleaned)
	if !validBundledSkillNameRe.MatchString(name) {
		return "", "", fmt.Errorf("技能目录名 %q 不合法", name)
	}
	return cleaned, name, nil
}

func resolveBundledSkills(pluginID, pluginDir string, rels []string) []BundledSkill {
	if len(rels) == 0 || strings.TrimSpace(pluginDir) == "" {
		return nil
	}
	absRoot, err := filepath.Abs(pluginDir)
	if err != nil {
		return nil
	}
	out := make([]BundledSkill, 0, len(rels))
	for _, rel := range rels {
		cleaned, name, err := sanitizeBundledSkillRelPath(rel)
		if err != nil {
			continue
		}
		realTarget, err := procutil.ResolveWithinRoot(absRoot, cleaned, procutil.ResolveRootOptions{RequireExisting: true})
		if err != nil {
			continue
		}
		st, err := os.Stat(realTarget)
		if err != nil || !st.IsDir() {
			continue
		}
		if fi, err := os.Stat(filepath.Join(realTarget, "SKILL.md")); err != nil || fi.IsDir() {
			continue
		}
		out = append(out, BundledSkill{
			PluginID: pluginID,
			Name:     name,
			Dir:      realTarget,
		})
	}
	return out
}

func lifecycleHookTimeout(spec *HookSpec, action string) time.Duration {
	minTimeout := 60 * time.Second
	if action == lifecycleActionInstall || action == lifecycleActionUpdate {
		minTimeout = 5 * time.Minute
	}
	if spec != nil && spec.TimeoutSeconds > 0 {
		if configured := time.Duration(spec.TimeoutSeconds) * time.Second; configured > minTimeout {
			return configured
		}
	}
	return minTimeout
}

func invokeLifecycleHook(ctx context.Context, pluginDir, pluginID string, spec *HookSpec, action string, payload map[string]any, proxyURL string) error {
	if !spec.SupportsAction(action) {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	_, err := invokeStreamingHook(ctx, lifecycleHookTimeout(spec, action), pluginDir, pluginID, spec, HookRequest{
		Action:   action,
		Payload:  payload,
		proxyURL: proxyURL,
	}, nil)
	return err
}

func speechHookProxyURL(mf Manifest) string {
	if mf.Speech != nil {
		return "https://github.com"
	}
	return ""
}

func (m *Manager) runInstallLifecycleHooks(ctx context.Context, commits []installedPluginCommit) error {
	for i, item := range commits {
		action := lifecycleActionInstall
		if item.Existed && item.Manifest.Hook.SupportsAction(lifecycleActionUpdate) {
			action = lifecycleActionUpdate
		}
		if !item.Manifest.Hook.SupportsAction(action) {
			if item.BackupDir != "" {
				_ = procutil.RemoveAll(item.BackupDir)
			}
			continue
		}
		pluginDir := filepath.Join(m.dir, item.ID)
		payload := map[string]any{
			"version":         item.Manifest.Version,
			"previousVersion": item.PrevVersion,
			"reinstall":       item.Existed,
		}
		if s := m.settingsPayloadForHook(item.ID, item.Manifest.Settings); s != nil {
			payload["settings"] = s
		}
		if err := invokeLifecycleHook(ctx, pluginDir, item.ID, item.Manifest.Hook, action, payload, speechHookProxyURL(item.Manifest)); err != nil {
			for j := i; j < len(commits); j++ {
				c := commits[j]
				m.rollbackFailedPluginUpdate(c.ID, c.BackupDir, c.Existed, c.PrevEntry)
			}
			return fmt.Errorf("插件 %q 执行 %s 钩子失败: %w", item.ID, action, err)
		}
		if item.BackupDir != "" {
			_ = procutil.RemoveAll(item.BackupDir)
		}
	}
	return nil
}

// rollbackFailedPluginUpdate restores the prior plugin directory and registry entry
// after a failed install/update lifecycle hook, preserving concurrent disable or
// uninstall decisions made while the hook was running. If restoring the prior
// directory fails, it disables the plugin in registry.json (fail-closed) so
// uninitialized new code never runs.
func (m *Manager) rollbackFailedPluginUpdate(id, backupDir string, existed bool, prevEntry RegistryEntry) {
	m.mu.Lock()
	defer m.mu.Unlock()
	reg := m.readRegistryLocked()
	if !existed {
		if backupDir != "" {
			_ = restorePluginDirBackup(m.dir, id, backupDir)
		} else {
			_ = procutil.RemoveAll(filepath.Join(m.dir, id))
		}
		delete(reg.Plugins, id)
		_ = m.writeRegistryLocked(reg)
		return
	}
	cur, stillPresent := reg.Plugins[id]
	if !stillPresent {
		if backupDir != "" {
			_ = procutil.RemoveAll(backupDir)
		}
		return
	}
	if err := restorePluginDirBackup(m.dir, id, backupDir); err != nil {
		log.Printf("warn: rollback plugin %q directory failed (%v); disabling plugin fail-closed", id, err)
		cur.Enabled = false
		reg.Plugins[id] = cur
		_ = m.writeRegistryLocked(reg)
		return
	}
	if prevEntry.ID != "" {
		prevEntry.Enabled = cur.Enabled
		reg.Plugins[id] = prevEntry
	} else {
		delete(reg.Plugins, id)
	}
	if err := m.writeRegistryLocked(reg); err != nil {
		log.Printf("warn: restore plugin %q registry entry failed (%v)", id, err)
	}
}

func (m *Manager) runUpdateLifecycleHook(ctx context.Context, id string, mf Manifest, prevVersion string) error {
	action := lifecycleActionUpdate
	if !mf.Hook.SupportsAction(action) {
		action = lifecycleActionInstall
	}
	if !mf.Hook.SupportsAction(action) {
		return nil
	}
	pluginDir := filepath.Join(m.dir, id)
	payload := map[string]any{
		"version":         mf.Version,
		"previousVersion": prevVersion,
		"reinstall":       true,
	}
	if s := m.settingsPayloadForHook(id, mf.Settings); s != nil {
		payload["settings"] = s
	}
	return invokeLifecycleHook(ctx, pluginDir, id, mf.Hook, action, payload, speechHookProxyURL(mf))
}

// RemoveContext uninstalls a plugin directory and registry entry (running its optional
// `uninstall` lifecycle hook before deleting files), then reloads registries and skills.
func (m *Manager) RemoveContext(ctx context.Context, id string) error {
	id = strings.ToLower(strings.TrimSpace(id))
	if !validPluginIDRe.MatchString(id) {
		return fmt.Errorf("无效的插件 id %q", id)
	}
	lp, loaded := m.loadedPlugin(id)
	dirPath := filepath.Join(m.dir, id)
	_, statErr := os.Stat(dirPath)

	if !loaded && statErr != nil {
		return fmt.Errorf("未找到插件 %q", id)
	}

	var hookSpec *HookSpec
	var version string
	var settingFields []SettingFieldSpec
	if loaded && lp != nil && lp.Err == "" {
		hookSpec = lp.Manifest.Hook
		version = lp.Manifest.Version
		settingFields = lp.Manifest.Settings
	} else if statErr == nil {
		if mf, err := ParseManifest(dirPath); err == nil {
			hookSpec = mf.Hook
			version = mf.Version
			settingFields = mf.Settings
		}
	}
	if hookSpec.SupportsAction(lifecycleActionUninstall) {
		uctx := ctx
		var cancel context.CancelFunc
		if uctx == nil {
			uctx, cancel = context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()
		}
		payload := map[string]any{
			"version": version,
		}
		if s := m.settingsPayloadForHook(id, settingFields); s != nil {
			payload["settings"] = s
		}
		if err := invokeLifecycleHook(uctx, dirPath, id, hookSpec, lifecycleActionUninstall, payload, ""); err != nil {
			log.Printf("warn: plugin %q uninstall hook failed (continuing removal): %v", id, err)
		}
	}

	finish := m.suspendServicesScope(id)
	defer finish(true)

	m.mu.Lock()
	if err := procutil.RemoveAll(dirPath); err != nil {
		m.mu.Unlock()
		return err
	}
	_ = procutil.Remove(m.settingsFilePath(id))
	_ = procutil.RemoveAll(m.serviceStateDir(id))
	reg := m.readRegistryLocked()
	delete(reg.Plugins, id)
	if m.hasBundledSeedLocked(id) {
		if reg.DismissedBundled == nil {
			reg.DismissedBundled = map[string]bool{}
		}
		reg.DismissedBundled[id] = true
	}
	if err := m.writeRegistryLocked(reg); err != nil {
		m.mu.Unlock()
		return err
	}
	m.mu.Unlock()

	finish(false)
	m.Reload()
	return nil
}

func (m *Manager) commitInstalledPlugins(discovered []discoveredPlugin, only []string, srcType, src, ref, commit string) ([]installedPluginCommit, []string, error) {
	onlySet := map[string]bool{}
	for _, id := range only {
		if s := strings.ToLower(strings.TrimSpace(id)); s != "" {
			onlySet[s] = true
		}
	}
	builtins := builtinIDSet()

	m.mu.Lock()
	defer m.mu.Unlock()
	reg := m.readRegistryLocked()
	var commits []installedPluginCommit
	var skipped []string
	now := time.Now().UTC().Format(time.RFC3339Nano)

	rollbackSwapped := func() {
		for i := len(commits) - 1; i >= 0; i-- {
			c := commits[i]
			if c.BackupDir != "" {
				_ = restorePluginDirBackup(m.dir, c.ID, c.BackupDir)
			} else {
				_ = procutil.RemoveAll(filepath.Join(m.dir, c.ID))
			}
		}
	}

	for _, dp := range discovered {
		id := dp.Manifest.ID
		if len(onlySet) > 0 && !onlySet[id] {
			continue
		}
		if builtins[id] {
			skipped = append(skipped, fmt.Sprintf("%s（与内置 CLI 同名，已跳过）", id))
			continue
		}
		if reg.Plugins[id].SourceType == themeOwned || strings.HasPrefix(id, "theme-") && hasThemeMetadata(m.dir, id) {
			rollbackSwapped()
			return nil, nil, ErrThemeConflict
		}
		backupDir, err := stagePluginDirSwap(m.dir, id, dp.Dir)
		if err != nil {
			rollbackSwapped()
			return nil, nil, fmt.Errorf("安装插件 %q 失败: %w", id, err)
		}
		prev, existed := reg.Plugins[id]
		installedAt, enabled := now, true
		if existed {
			if prev.InstalledAt != "" {
				installedAt = prev.InstalledAt
			}
			enabled = prev.Enabled
		}
		reg.Plugins[id] = RegistryEntry{
			ID: id, Enabled: enabled, SourceType: srcType, Source: src, Subpath: dp.Subpath,
			Ref: ref, Commit: commit, InstalledVersion: dp.Manifest.Version,
			InstalledAt: installedAt, UpdatedAt: now,
		}
		delete(reg.DismissedBundled, id)
		commits = append(commits, installedPluginCommit{
			ID:          id,
			Manifest:    dp.Manifest,
			Existed:     existed,
			PrevEntry:   prev,
			PrevVersion: prev.InstalledVersion,
			BackupDir:   backupDir,
		})
	}
	if len(commits) == 0 {
		if len(skipped) > 0 {
			return nil, skipped, fmt.Errorf("没有可安装的插件: %s", strings.Join(skipped, "; "))
		}
		return nil, nil, errors.New("未匹配到任何可安装的插件")
	}
	if err := m.writeRegistryLocked(reg); err != nil {
		rollbackSwapped()
		return nil, nil, err
	}
	return commits, skipped, nil
}

func (m *Manager) commitPluginUpdate(c *updateCandidate, src discoveredPlugin, commit string) (prevEntry RegistryEntry, prevVer, backupDir string, applied bool, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	reg := m.readRegistryLocked()
	entry, ok := reg.Plugins[c.ID]
	if ok && !c.UpdateAvailable {
		// A concurrent check may already have advanced exactly this baseline.
		verified := c.entry
		verified.Commit = commit
		if entry == verified {
			return RegistryEntry{}, "", "", false, nil
		}
	}
	if !ok || entry != c.entry {
		return RegistryEntry{}, "", "", false, fmt.Errorf("插件 %q 登记已变化，请重试", c.ID)
	}
	prevEntry = entry
	prevVer = entry.InstalledVersion
	if c.UpdateAvailable {
		var swapErr error
		backupDir, swapErr = stagePluginDirSwap(m.dir, c.ID, src.Dir)
		if swapErr != nil {
			return RegistryEntry{}, "", "", false, swapErr
		}
		entry.InstalledVersion = c.LatestVersion
		entry.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	entry.Commit = commit
	reg.Plugins[c.ID] = entry
	if err := m.writeRegistryLocked(reg); err != nil {
		if backupDir != "" {
			_ = restorePluginDirBackup(m.dir, c.ID, backupDir)
		}
		return RegistryEntry{}, "", "", false, err
	}
	if lp := m.loadedPluginLocked(c.ID); !c.UpdateAvailable && lp != nil {
		lp.Entry = entry
	}
	return prevEntry, prevVer, backupDir, true, nil
}

func (m *Manager) readThemeSnapshot(id string) (ThemePreview, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.snapshotTheme(id, m.readRegistryLocked())
}

func (m *Manager) inspectThemeConflicts(v ThemePreview) (ThemePreview, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	reg := m.readRegistryLocked()
	err := m.themeConflict(reg, v.Manifest.ID, v.Manifest.Name, "")
	if errors.Is(err, ErrThemeConflict) {
		v.Conflict = true
		v.ConflictKind, v.Existing = m.inspectConflictLocked(reg, v.Manifest.ID, v.Manifest.Name)
		if v.ConflictKind == "" {
			v.ConflictKind = "name"
		}
		err = nil
	}
	return v, err
}

func (m *Manager) commitSavedTheme(stage string, v ThemePreview, kind, source, revision, match string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.commitTheme(stage, v, kind, source, revision, match, m.writeRegistryLocked)
}

func readRegistryFile(dir string) RegistryFile {
	reg := RegistryFile{
		Version: 1,
		Plugins: map[string]RegistryEntry{},
	}
	if strings.TrimSpace(dir) == "" {
		return reg
	}
	p := filepath.Join(dir, RegistryFileName)
	raw, err := os.ReadFile(p)
	if err != nil {
		return reg
	}
	if json.Unmarshal(raw, &reg) != nil || reg.Plugins == nil {
		return RegistryFile{Version: 1, Plugins: map[string]RegistryEntry{}}
	}
	if reg.Version == 0 {
		reg.Version = 1
	}
	return reg
}
