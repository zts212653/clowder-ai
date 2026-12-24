package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// RegistryFile persists plugin installation provenance and enabled flags under <dataDir>/plugins/registry.json.
type RegistryFile struct {
	Version int                      `json:"version"`
	Plugins map[string]RegistryEntry `json:"plugins"`
}

type RegistryEntry struct {
	ID               string `json:"id"`
	Enabled          bool   `json:"enabled"`
	SourceType       string `json:"sourceType"` // "git" | "archive" | "local" | "manual" | "bundled"
	Source           string `json:"source,omitempty"`
	Subpath          string `json:"subpath,omitempty"`
	Ref              string `json:"ref,omitempty"`
	Commit           string `json:"commit,omitempty"`
	InstalledVersion string `json:"installedVersion,omitempty"`
	InstalledAt      string `json:"installedAt,omitempty"`
	UpdatedAt        string `json:"updatedAt,omitempty"`
}

// PluginInfo is the public status view returned by HTTP APIs and `clowder plugin list`.
type PluginInfo struct {
	ID                 string                `json:"id"`
	Name               string                `json:"name"`
	Version            string                `json:"version"`
	Description        string                `json:"description,omitempty"`
	Author             string                `json:"author,omitempty"`
	Homepage           string                `json:"homepage,omitempty"`
	Kind               string                `json:"kind"`
	Color              string                `json:"color,omitempty"`
	IconURL            string                `json:"iconUrl,omitempty"`
	AvatarURL          string                `json:"avatarUrl,omitempty"`
	Enabled            bool                  `json:"enabled"`
	Status             string                `json:"status"` // "active" | "disabled" | "error"
	Error              string                `json:"error,omitempty"`
	SourceType         string                `json:"sourceType"`
	Bundled            bool                  `json:"bundled,omitempty"`
	Source             string                `json:"source,omitempty"`
	Subpath            string                `json:"subpath,omitempty"`
	Ref                string                `json:"ref,omitempty"`
	Commit             string                `json:"commit,omitempty"`
	InstalledAt        string                `json:"installedAt,omitempty"`
	UpdatedAt          string                `json:"updatedAt,omitempty"`
	Dir                string                `json:"dir"`
	HasHook            bool                  `json:"hasHook"`
	HookActions        []string              `json:"hookActions,omitempty"`
	Capabilities       []string              `json:"capabilities,omitempty"`
	Settings           []SettingFieldSpec    `json:"settings,omitempty"`
	SettingsConfigured *bool                 `json:"settingsConfigured,omitempty"`
	SettingsMissing    []string              `json:"settingsMissing,omitempty"`
	CanTestSettings    bool                  `json:"canTestSettings,omitempty"`
	UiSlots            []UISlotSpec          `json:"uiSlots,omitempty"`
	ContentProviders   []ContentProviderSpec `json:"contentProviders,omitempty"`
}

type loadedPlugin struct {
	ID       string
	Dir      string
	Manifest Manifest
	Entry    RegistryEntry
	Enabled  bool
	Bundled  bool
	Err      string
	Settings storedSettingsFile
}

// Manager owns external plugin discovery, lifecycle, asset serving, and synchronization
// into Clowder's 6 core harness registries (runtime, accounts, library, usage, cliupdate, store).
type Manager struct {
	opMu           sync.Mutex // Serialize update snapshots without blocking List or concurrent installs.
	reloadMu       sync.Mutex // Serialize Reload scan + registry sync + callbacks so stale snapshots cannot overwrite newer state.
	dir            string
	bundledDirs    []string
	runners        *runtime.Registry
	mu             sync.RWMutex
	rev            uint64
	loaded         map[string]*loadedPlugin
	order          []string
	registrySyncer func([]ActiveCLIPlugin)
	librarySyncer  func(BundledLibrary)
	systemCASyncer func(netproxy.SystemCAMode)
	onReload       []func()
	discover       *discoverState
}

// DefaultPluginsDir returns `<dataDir>/plugins` next to the SQLite database path.
func DefaultPluginsDir(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "plugins")
}

// NewManager creates a plugin Manager backed by pluginsDir and optional runtime.Registry.
func NewManager(pluginsDir string, runners *runtime.Registry) *Manager {
	return &Manager{
		dir:         pluginsDir,
		bundledDirs: DefaultBundledPluginsDirs(),
		runners:     runners,
		loaded:      map[string]*loadedPlugin{},
	}
}

// SetBundledDirs overrides the read-only pre-installed plugin directories (used by tests or custom launchers).
func (m *Manager) SetBundledDirs(dirs ...string) {
	m.mu.Lock()
	m.bundledDirs = append([]string(nil), dirs...)
	m.mu.Unlock()
}

// Dir returns the root plugins storage directory.
func (m *Manager) Dir() string { return m.dir }

// SetRegistrySyncer registers the host-level bridge invoked on every Reload to synchronize
// enabled CLI plugins into domain registries (store, library, accounts, usage, cliupdate, storage).
func (m *Manager) SetRegistrySyncer(fn func([]ActiveCLIPlugin)) {
	m.mu.Lock()
	m.registrySyncer = fn
	active := m.activeCLIPluginsLocked()
	hasLoaded := len(m.order) > 0
	m.mu.Unlock()
	if fn != nil && hasLoaded {
		fn(active)
	}
}

// ActiveCLIPlugins returns read-only descriptors of all currently enabled, healthy CLI plugins.
func (m *Manager) ActiveCLIPlugins() []ActiveCLIPlugin {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.activeCLIPluginsLocked()
}

func (m *Manager) activeCLIPluginsLocked() []ActiveCLIPlugin {
	out := make([]ActiveCLIPlugin, 0, len(m.order))
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || lp.Err != "" || !lp.Enabled || lp.Manifest.Kind == "extension" {
			continue
		}
		out = append(out, lp.toActiveCLIPlugin())
	}
	return out
}

// OnReload registers a callback triggered after plugin state changes and all registries are synchronized.
func (m *Manager) OnReload(fn func()) {
	if fn == nil {
		return
	}
	m.mu.Lock()
	m.onReload = append(m.onReload, fn)
	m.mu.Unlock()
}

type pluginRegistryBundle struct {
	rtSpecs    []runtime.AdapterSpec
	activeCLI  []ActiveCLIPlugin
	bundledLib BundledLibrary
}

// Reload scans pluginsDir on disk, validates each plugin, atomically updates runtime and
// host-bridged registries, and notifies listeners (e.g. HTTP server cache invalidation + SSE broadcast).
func (m *Manager) Reload() []PluginInfo {
	m.reloadMu.Lock()
	defer m.reloadMu.Unlock()

	m.mu.Lock()
	reg := m.readRegistryLocked()
	nextLoaded, order, bundle := scanInstalledPlugins(m.dir, m.bundledDirs, reg)
	m.loaded = nextLoaded
	m.order = order
	m.rev++
	syncer := m.registrySyncer
	librarySyncer := m.librarySyncer
	systemCASyncer := m.systemCASyncer
	callbacks := append([]func(){}, m.onReload...)
	systemCAMode := effectiveSystemCAModeLocked(nextLoaded, order)
	m.mu.Unlock()

	m.invalidateDiscoverCacheIfSourcesChanged()
	m.syncPluginRegistries(bundle, syncer, librarySyncer)
	if systemCASyncer != nil {
		systemCASyncer(systemCAMode)
	}
	for _, cb := range callbacks {
		cb()
	}
	return m.List()
}

// SetSystemCASyncer registers a host callback invoked on Reload with the
// effective OS CA propagation mode requested by enabled host extensions.
func (m *Manager) SetSystemCASyncer(fn func(netproxy.SystemCAMode)) {
	m.mu.Lock()
	m.systemCASyncer = fn
	m.mu.Unlock()
}

// EffectiveSystemCAMode reports whether any enabled host extension requests
// full-stack OS CA propagation ("all"), defaulting to safe additive mode.
func (m *Manager) EffectiveSystemCAMode() netproxy.SystemCAMode {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return effectiveSystemCAModeLocked(m.loaded, m.order)
}

func effectiveSystemCAModeLocked(loaded map[string]*loadedPlugin, order []string) netproxy.SystemCAMode {
	for _, id := range order {
		lp := loaded[id]
		if lp == nil || !lp.Enabled || lp.Err != "" || lp.Manifest.Host == nil {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(lp.Manifest.Host.SystemCA), string(netproxy.SystemCAModeAll)) {
			return netproxy.SystemCAModeAll
		}
	}
	return netproxy.SystemCAModeSafe
}

// HostRelayPolicy summarizes the effective host-level relay/remote-device restrictions
// declared by enabled extension plugins (logical OR across all healthy enabled plugins).
type HostRelayPolicy struct {
	DisableRemoteDevices bool
	DisablePublicRelay   bool
}

// EffectiveHostRelayPolicy returns the aggregated relay policy from enabled host extensions.
func (m *Manager) EffectiveHostRelayPolicy() HostRelayPolicy {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var policy HostRelayPolicy
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || !lp.Enabled || lp.Err != "" || lp.Manifest.Host == nil || lp.Manifest.Host.Relay == nil {
			continue
		}
		if lp.Manifest.Host.Relay.DisableRemoteDevices {
			policy.DisableRemoteDevices = true
		}
		if lp.Manifest.Host.Relay.DisablePublicRelay {
			policy.DisablePublicRelay = true
		}
	}
	return policy
}

type scannedPluginCandidates struct {
	bundledPaths []string
	userPath     string
}

func scanInstalledPlugins(dir string, bundledDirs []string, reg RegistryFile) (map[string]*loadedPlugin, []string, pluginRegistryBundle) {
	builtins := builtinIDSet()
	discovered := map[string]*scannedPluginCandidates{}
	ensureCand := func(id string) *scannedPluginCandidates {
		c := discovered[id]
		if c == nil {
			c = &scannedPluginCandidates{}
			discovered[id] = c
		}
		return c
	}
	scanDir := func(root string, bundled bool) {
		if strings.TrimSpace(root) == "" {
			return
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			return
		}
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			if id := strings.ToLower(strings.TrimSpace(e.Name())); id != "" {
				c := ensureCand(id)
				p := filepath.Join(root, e.Name())
				if bundled {
					c.bundledPaths = append(c.bundledPaths, p)
				} else {
					c.userPath = p
				}
			}
		}
	}
	for _, bd := range bundledDirs {
		scanDir(bd, true)
	}
	scanDir(dir, false)

	ids := make([]string, 0, len(discovered))
	for id := range discovered {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	nextLoaded := map[string]*loadedPlugin{}
	var order []string
	bundle := pluginRegistryBundle{}

	for _, dirID := range ids {
		cand := discovered[dirID]
		lp := selectBestInstalledPlugin(dirID, cand, reg, builtins)
		if lp.Err == "" && len(lp.Manifest.Settings) > 0 {
			lp.Settings = readStoredSettingsFromDir(dir, dirID)
		}
		nextLoaded[dirID] = lp
		order = append(order, dirID)
		if lp.Err != "" || !lp.Enabled {
			continue
		}
		if len(lp.Manifest.Skills) > 0 {
			bundle.bundledLib.Skills = append(bundle.bundledLib.Skills, resolveBundledSkills(lp.ID, lp.Dir, lp.Manifest.Skills)...)
		}
		if len(lp.Manifest.MCPServers) > 0 {
			bundle.bundledLib.MCPServers = append(bundle.bundledLib.MCPServers, resolveBundledMCPServers(lp.ID, lp.Dir, lp.Manifest.MCPServers)...)
		}
		if lp.Manifest.Kind == "extension" {
			continue
		}
		bundle.rtSpecs = append(bundle.rtSpecs, lp.toRuntimeSpec())
		bundle.activeCLI = append(bundle.activeCLI, lp.toActiveCLIPlugin())
	}
	return nextLoaded, order, bundle
}

func selectBestInstalledPlugin(dirID string, cand *scannedPluginCandidates, reg RegistryFile, builtins map[string]bool) *loadedPlugin {
	var bestBundled *loadedPlugin
	for _, p := range cand.bundledPaths {
		cur := loadSingleInstalledPlugin(dirID, p, true, reg, builtins)
		if bestBundled == nil {
			bestBundled = cur
			continue
		}
		if bestBundled.Err != "" && cur.Err == "" {
			bestBundled = cur
			continue
		}
		if bestBundled.Err == "" && cur.Err == "" {
			if cmp, ok := comparePluginSemver(cur.Manifest.Version, bestBundled.Manifest.Version); ok && cmp > 0 {
				bestBundled = cur
			}
		}
	}
	if cand.userPath == "" {
		return bestBundled
	}
	userLP := loadSingleInstalledPlugin(dirID, cand.userPath, false, reg, builtins)
	if bestBundled == nil {
		return userLP
	}
	if preferBundledOverUser(bestBundled, userLP) {
		return bestBundled
	}
	return userLP
}

// preferBundledOverUser ensures a newer pre-installed plugin shipped with an app upgrade
// is not permanently shadowed by an older user-installed copy in `<dataDir>/plugins`.
// Equal or newer user versions (as well as non-semver local dev overrides) still win.
func preferBundledOverUser(bundled, user *loadedPlugin) bool {
	if bundled == nil || user == nil || bundled.Err != "" || user.Err != "" {
		return false
	}
	cmp, ok := comparePluginSemver(bundled.Manifest.Version, user.Manifest.Version)
	return ok && cmp > 0
}

type pluginSemver struct {
	nums [3]int
	pre  string
}

func parsePluginSemver(raw string) (pluginSemver, bool) {
	s := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(raw), "v"), "V")
	if i := strings.IndexByte(s, '+'); i >= 0 {
		s = s[:i]
	}
	var pre string
	if i := strings.IndexByte(s, '-'); i >= 0 {
		pre, s = s[i+1:], s[:i]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return pluginSemver{}, false
	}
	var sv pluginSemver
	sv.pre = pre
	for i, p := range parts {
		n, ok := parsePluginNonNegInt(p)
		if !ok {
			return pluginSemver{}, false
		}
		sv.nums[i] = n
	}
	return sv, true
}

func comparePluginSemver(a, b string) (int, bool) {
	sa, okA := parsePluginSemver(a)
	sb, okB := parsePluginSemver(b)
	if !okA || !okB {
		return 0, false
	}
	for i := 0; i < 3; i++ {
		if sa.nums[i] != sb.nums[i] {
			if sa.nums[i] < sb.nums[i] {
				return -1, true
			}
			return 1, true
		}
	}
	if sa.pre == sb.pre {
		return 0, true
	}
	if sa.pre == "" {
		return 1, true
	}
	if sb.pre == "" {
		return -1, true
	}
	pa, pb := strings.Split(sa.pre, "."), strings.Split(sb.pre, ".")
	for i := 0; i < len(pa) && i < len(pb); i++ {
		if pa[i] == pb[i] {
			continue
		}
		na, aNum := parsePluginNonNegInt(pa[i])
		nb, bNum := parsePluginNonNegInt(pb[i])
		if aNum && bNum {
			if na < nb {
				return -1, true
			}
			return 1, true
		}
		if aNum != bNum {
			if aNum {
				return -1, true
			}
			return 1, true
		}
		if pa[i] < pb[i] {
			return -1, true
		}
		return 1, true
	}
	if len(pa) < len(pb) {
		return -1, true
	}
	return 1, true
}

func parsePluginNonNegInt(s string) (int, bool) {
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.Atoi(s)
	return v, err == nil
}

func loadSingleInstalledPlugin(dirID, dirPath string, bundled bool, reg RegistryFile, builtins map[string]bool) *loadedPlugin {
	entry, hasEntry := reg.Plugins[dirID]
	enabled := true
	if hasEntry {
		enabled = entry.Enabled
	}
	if bundled {
		// Keep only the persisted enabled toggle for bundled plugins so stale provenance
		// (source/commit/sourceType) from a shadowed older user copy never leaks into updates/UI.
		entry = RegistryEntry{ID: dirID, Enabled: enabled, SourceType: "bundled"}
	} else if !hasEntry {
		entry = RegistryEntry{ID: dirID, Enabled: true, SourceType: "manual"}
	}
	lp := &loadedPlugin{ID: dirID, Dir: dirPath, Entry: entry, Enabled: enabled, Bundled: bundled}
	mf, err := ParseManifest(dirPath)
	switch {
	case err != nil:
		lp.Err = err.Error()
	case mf.ID != dirID:
		lp.Manifest = mf
		lp.Err = fmt.Sprintf("目录名 %q 与清单 id %q 不一致", dirID, mf.ID)
	case builtins[mf.ID]:
		lp.Manifest = mf
		lp.Err = fmt.Sprintf("插件 id %q 与内置 CLI 冲突，已禁用加载", mf.ID)
	default:
		lp.Manifest = mf
	}
	return lp
}

func (m *Manager) syncPluginRegistries(bundle pluginRegistryBundle, syncer func([]ActiveCLIPlugin), librarySyncer func(BundledLibrary)) {
	runtime.RegisterPluginSpecs(bundle.rtSpecs)
	if m.runners != nil {
		m.runners.SyncPluginRunners(bundle.rtSpecs)
	}
	if syncer != nil {
		syncer(bundle.activeCLI)
	}
	if librarySyncer != nil {
		librarySyncer(bundle.bundledLib)
	}
}

// List returns public views of all installed plugins in sorted order.
func (m *Manager) List() []PluginInfo {
	list, _ := m.ListSnapshot()
	return list
}

// ListSnapshot returns public views of all installed plugins alongside the
// monotonically increasing reload revision so clients can drop out-of-order responses.
func (m *Manager) ListSnapshot() ([]PluginInfo, uint64) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]PluginInfo, 0, len(m.order))
	for _, id := range m.order {
		if lp := m.loaded[id]; lp != nil {
			out = append(out, lp.toInfo())
		}
	}
	return out, m.rev
}

// SetEnabled enables or disables an installed plugin and reloads registries.
func (m *Manager) SetEnabled(id string, enabled bool) (PluginInfo, error) {
	return m.SetEnabledContext(context.Background(), id, enabled)
}

// SetEnabledContext enables or disables an installed plugin, invoking optional `enable`/`disable` hooks.
func (m *Manager) SetEnabledContext(ctx context.Context, id string, enabled bool) (PluginInfo, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	m.mu.RLock()
	lp, exists := m.loaded[id]
	m.mu.RUnlock()
	if !exists || lp == nil {
		return PluginInfo{}, fmt.Errorf("未找到插件 %q", id)
	}
	if err := m.invokeToggleHook(ctx, lp, enabled); err != nil {
		return PluginInfo{}, err
	}

	m.mu.Lock()
	lp, exists = m.loaded[id]
	if !exists || lp == nil {
		m.mu.Unlock()
		return PluginInfo{}, fmt.Errorf("未找到插件 %q", id)
	}
	reg := m.readRegistryLocked()
	entry, ok := reg.Plugins[id]
	if !ok {
		entry = lp.Entry
		entry.ID = id
	}
	entry.Enabled = enabled
	reg.Plugins[id] = entry
	if err := m.writeRegistryLocked(reg); err != nil {
		m.mu.Unlock()
		return PluginInfo{}, err
	}
	m.mu.Unlock()

	m.Reload()
	for _, info := range m.List() {
		if info.ID == id {
			return info, nil
		}
	}
	return PluginInfo{}, fmt.Errorf("未找到插件 %q", id)
}

// Remove uninstalls a plugin directory and registry entry, then reloads registries.
func (m *Manager) Remove(id string) error {
	return m.RemoveContext(context.Background(), id)
}

// ActiveFeedbackProvider returns the first enabled, healthy extension plugin that declares host.feedback.
func (m *Manager) ActiveFeedbackProvider() (ActiveFeedbackProvider, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || lp.Err != "" || !lp.Enabled || lp.Manifest.Host == nil || lp.Manifest.Host.Feedback == nil {
			continue
		}
		fb := *lp.Manifest.Host.Feedback
		var siblings []string
		if fbHost := effectiveAuthCookieHost(fb.Auth); fbHost != "" {
			for _, src := range lp.Manifest.Host.PluginSources {
				if effectiveAuthCookieHost(src.Auth) == fbHost {
					if fp := PluginSourceAuthSessionPath(m.dir, lp.ID, src.ID); fp != "" {
						siblings = append(siblings, fp)
					}
				}
			}
		}
		return ActiveFeedbackProvider{
			PluginID:         lp.ID,
			PluginDir:        lp.Dir,
			PluginsDir:       m.dir,
			SiblingAuthPaths: siblings,
			Spec:             fb,
			Hook:             lp.Manifest.Hook,
		}, true
	}
	return ActiveFeedbackProvider{}, false
}

// ActivePluginSources returns all custom plugin discovery sources declared by enabled extension plugins.
func (m *Manager) ActivePluginSources() []ActivePluginSource {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []ActivePluginSource
	seen := map[string]bool{}
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || lp.Err != "" || !lp.Enabled || lp.Manifest.Host == nil {
			continue
		}
		for _, spec := range lp.Manifest.Host.PluginSources {
			if seen[spec.ID] {
				continue
			}
			seen[spec.ID] = true
			out = append(out, ActivePluginSource{
				PluginID:   lp.ID,
				PluginDir:  lp.Dir,
				PluginsDir: m.dir,
				Spec:       spec,
				Hook:       lp.Manifest.Hook,
			})
		}
	}
	return out
}

// ActiveAppUpdateProvider returns the first enabled, healthy extension plugin that declares host.appUpdate.
func (m *Manager) ActiveAppUpdateProvider() (ActiveAppUpdateProvider, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || lp.Err != "" || !lp.Enabled || lp.Manifest.Host == nil || lp.Manifest.Host.AppUpdate == nil {
			continue
		}
		return ActiveAppUpdateProvider{
			PluginID:   lp.ID,
			PluginDir:  lp.Dir,
			PluginsDir: m.dir,
			Spec:       *lp.Manifest.Host.AppUpdate,
			Hook:       lp.Manifest.Hook,
		}, true
	}
	return ActiveAppUpdateProvider{}, false
}

// ResolveAssetPath safely resolves a plugin static asset URL relative path to a local file.
func (m *Manager) ResolveAssetPath(id, relPath string) (string, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	m.mu.RLock()
	lp, ok := m.loaded[id]
	m.mu.RUnlock()
	if !ok || lp.Dir == "" || lp.Err != "" {
		return "", fmt.Errorf("plugin %q not found", id)
	}
	if lp.Manifest.Kind != "extension" {
		return resolveAssetFile(lp.Dir, relPath, true)
	}
	icon, err := sanitizeAssetRelPath(lp.Manifest.Icon)
	if err != nil {
		return "", os.ErrNotExist
	}
	// pluginAssetURL omits the assets/ prefix. Always resolve the declared file.
	clean, err := sanitizeAssetRelPath(relPath)
	if err != nil || (clean != icon && clean != strings.TrimPrefix(icon, "assets/")) {
		return "", os.ErrNotExist
	}
	return resolveAssetFile(lp.Dir, icon, false)
}

var viewAssetTypes = map[string]string{
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
}

func inViewScope(rel, entry string) bool {
	prefix := ""
	if dir := path.Dir(entry); dir != "." {
		prefix = dir + "/"
	}
	rest, ok := strings.CutPrefix(rel, prefix)
	return strings.HasPrefix(rel, "assets/") || ok && (!strings.Contains(rest, "/") || strings.HasPrefix(rest, "assets/"))
}

func (m *Manager) OpenView(id, rel string) (*os.File, string, bool, error) {
	m.mu.RLock()
	lp := m.loaded[id]
	m.mu.RUnlock()
	if !validViewPath(rel) || lp == nil || !lp.Enabled || lp.Err != "" || lp.Manifest.Kind != "extension" {
		return nil, "", false, os.ErrNotExist
	}
	html, inStatic := false, false
	for _, s := range lp.Manifest.UiSlots {
		html = html || rel == s.Entry
		inStatic = inStatic || inViewScope(rel, s.Entry)
	}
	for _, p := range lp.Manifest.ContentProviders {
		html = html || rel == p.Entry
		inStatic = inStatic || inViewScope(rel, p.Entry)
	}
	contentType, staticOK := viewAssetTypes[strings.ToLower(path.Ext(rel))]
	if html {
		contentType = "text/html; charset=utf-8"
	} else if !staticOK || !inStatic || strings.Contains("|"+ManifestFileName+"|"+CollectionFileName+"|"+RegistryFileName+"|package.json|package-lock.json|", "|"+strings.ToLower(path.Base(rel))+"|") {
		return nil, "", false, os.ErrNotExist
	}
	root, err := os.OpenRoot(lp.Dir)
	if err != nil {
		return nil, "", false, err
	}
	defer root.Close()
	for p := rel; p != "."; p = path.Dir(p) {
		part, err := root.Lstat(filepath.FromSlash(p))
		if err != nil {
			return nil, "", false, err
		}
		if part.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || (p == rel && !part.Mode().IsRegular()) || (p != rel && !part.IsDir()) {
			return nil, "", false, os.ErrNotExist
		}
	}
	f, err := root.Open(filepath.FromSlash(rel))
	return f, contentType, html, err
}

func (lp *loadedPlugin) toInfo() PluginInfo {
	return lp.toInfoWithSettings(lp.Settings)
}

func (lp *loadedPlugin) toInfoWithSettings(stored storedSettingsFile) PluginInfo {
	mf := lp.Manifest
	name := mf.Name
	if name == "" {
		name = lp.ID
	}
	ver := mf.Version
	if ver == "" {
		ver = lp.Entry.InstalledVersion
	}
	status := "active"
	if lp.Err != "" {
		status = "error"
	} else if !lp.Enabled {
		status = "disabled"
	}
	var caps []string
	if mf.ID != "" && mf.Kind == "extension" {
		caps = append(caps, hostCapabilities(mf.Host)...)
		caps = append(caps, lifecycleCapabilities(mf)...)
	} else if mf.ID != "" {
		caps = append(caps, cliHarnessCapabilities(mf)...)
	}
	var hookActions []string
	hasHook := mf.Hook != nil && len(mf.Hook.resolveCommand("")) > 0
	if hasHook {
		hookActions = append([]string(nil), mf.Hook.Actions...)
	}
	info := PluginInfo{
		ID:           lp.ID,
		Name:         name,
		Version:      ver,
		Description:  mf.Description,
		Author:       mf.Author,
		Homepage:     mf.Homepage,
		Kind:         firstNonEmpty(mf.Kind, "cli-harness"),
		Color:        mf.Color,
		IconURL:      lp.iconURL(),
		AvatarURL:    lp.avatarURL(),
		Enabled:      lp.Enabled,
		Status:       status,
		Error:        lp.Err,
		SourceType:   firstNonEmpty(lp.Entry.SourceType, "manual"),
		Bundled:      lp.Bundled,
		Source:       lp.Entry.Source,
		Subpath:      lp.Entry.Subpath,
		Ref:          lp.Entry.Ref,
		Commit:       shortCommit(lp.Entry.Commit),
		InstalledAt:  lp.Entry.InstalledAt,
		UpdatedAt:    lp.Entry.UpdatedAt,
		Dir:          lp.Dir,
		HasHook:      hasHook,
		HookActions:  hookActions,
		Capabilities: caps,
	}
	if len(mf.Settings) > 0 && lp.Err == "" {
		eff := effectiveSettingsValues(mf.Settings, stored.Values)
		missing := missingRequiredSettingKeys(mf.Settings, eff)
		configured := len(missing) == 0
		info.Settings = append([]SettingFieldSpec(nil), mf.Settings...)
		info.SettingsMissing = missing
		info.SettingsConfigured = &configured
		info.CanTestSettings = mf.Hook.SupportsAction(settingsActionTest)
	}
	if status == "active" && mf.Kind == "extension" {
		info.UiSlots, info.ContentProviders = mf.UiSlots, mf.ContentProviders
	}
	return info
}

func (m *Manager) readRegistryLocked() RegistryFile {
	reg := RegistryFile{
		Version: 1,
		Plugins: map[string]RegistryEntry{},
	}
	p := filepath.Join(m.dir, RegistryFileName)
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

func (m *Manager) writeRegistryLocked(reg RegistryFile) error {
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return err
	}
	if reg.Version == 0 {
		reg.Version = 1
	}
	raw, err := json.MarshalIndent(reg, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return procutil.WriteFileAtomic(filepath.Join(m.dir, RegistryFileName), raw, 0o644)
}
