package library

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Manager owns all reads, writes, and synchronization for one Clowder Library directory.
type Manager struct {
	mu             sync.RWMutex
	builtinSkills  []builtinSkillSpec
	writeSeq       uint64
	problems       []Problem
	dir            string // e.g. ~/.clowder-l/library
	homeDir        string // user home dir (overridable in tests)
	magpieDir      string // default ~/.config/magpie (overridable in tests)
	usePATH        bool   // whether DetectTargets checks PATH (false in isolated tests)
	clowderBin     atomic.Pointer[string]
	onRouterChange func()
	routerStatsFn  func() map[string]MCPRouterServerInfo
	removeAllFn    func(string) error
	localeMu       sync.RWMutex
	localeFn       func() i18n.Locale

	metaCache        *libraryMetaCache
	targetCache      *targetDetectCache
	mcpFileCache     *statCache[[]parsedMCPServer]
	skillMetaCache   *statCache[skillMetaEntry]
	skillDigestCache *skillDigestCache
	// Protected by mu. roundHashes lives only during one sync.
	roundHashes    map[string]string
	copyHashes     map[string]copyHashEntry
	instrFileCache *statCache[string]
	viewFlight     viewFlightGroup
}

// SetClowderBin sets the executable path used when writing managed stdio entries such as clowder-router.
func (m *Manager) SetClowderBin(bin string) {
	m.mu.Lock()
	bin = strings.TrimSpace(bin)
	m.clowderBin.Store(&bin)
	m.writeSeq++
	m.mu.Unlock()
}

// Discovery also reads the host path outside the metadata lock.
func (m *Manager) hostPath() string {
	if p := m.clowderBin.Load(); p != nil {
		return *p
	}
	return ""
}

// SetRouterHooks registers callbacks so the MCP router runtime stays synchronized with library mutations
// and can report cached server tool counts into View().
func (m *Manager) SetRouterHooks(onChange func(), statsFn func() map[string]MCPRouterServerInfo) {
	m.mu.Lock()
	m.onRouterChange = onChange
	m.routerStatsFn = statsFn
	m.writeSeq++
	m.mu.Unlock()
}

// SetLocaleResolver wires the instance locale used for fresh/restored built-in instruction templates.
// Without a resolver the manager keeps the canonical zh-CN templates (deterministic for tests/CLI).
func (m *Manager) SetLocaleResolver(fn func() i18n.Locale) {
	m.localeMu.Lock()
	m.localeFn = fn
	m.localeMu.Unlock()
}

func (m *Manager) resolvedLocale() i18n.Locale {
	m.localeMu.RLock()
	fn := m.localeFn
	m.localeMu.RUnlock()
	if fn != nil {
		if loc := i18n.NormalizeLocale(string(fn())); loc != "" {
			return loc
		}
	}
	return i18n.LocaleZhCN
}

// Options customizes Manager paths and cache behavior (mostly for testing).
type Options struct {
	HomeDir        string
	MagpieDir      string
	DisablePATH    bool
	TargetCacheTTL time.Duration // 0 uses defaultTargetCacheTTL (30s); <0 disables target caching
}

// DefaultDirForDB returns the library directory sibling to the Clowder SQLite DB file.
func DefaultDirForDB(dbPath string) string {
	if strings.TrimSpace(dbPath) == "" {
		return filepath.Join(procutil.HostHomeDir(), ".clowder-l", "library")
	}
	return filepath.Join(filepath.Dir(filepath.Clean(dbPath)), "library")
}

// NewManager creates a Library Manager rooted at dir.
func NewManager(dir string, opts ...Options) *Manager {
	home := procutil.HostHomeDir()
	var opt Options
	if len(opts) > 0 {
		opt = opts[0]
	}
	if opt.HomeDir != "" {
		home = opt.HomeDir
	}
	magpieDir := opt.MagpieDir
	if magpieDir == "" {
		magpieDir = filepath.Join(home, ".config", "magpie")
	}
	return &Manager{
		dir:              filepath.Clean(dir),
		homeDir:          filepath.Clean(home),
		magpieDir:        filepath.Clean(magpieDir),
		usePATH:          !opt.DisablePATH,
		metaCache:        newLibraryMetaCache(),
		targetCache:      newTargetDetectCache(opt.TargetCacheTTL),
		mcpFileCache:     newStatCache[[]parsedMCPServer](),
		skillMetaCache:   newStatCache[skillMetaEntry](),
		skillDigestCache: newSkillDigestCache(),
		instrFileCache:   newStatCache[string](),
	}
}

func (m *Manager) Dir() string { return m.dir }

func (m *Manager) metaPath() string { return filepath.Join(m.dir, "library.json") }

// InvalidateTargetCache drops the cached DetectTargets result so the next read or sync
// re-probes installed CLIs and desktop apps.
func (m *Manager) InvalidateTargetCache() {
	if m.targetCache != nil {
		m.targetCache.invalidate()
	}
}

func (m *Manager) targets() []*Target {
	if m.targetCache == nil {
		return DetectTargets(m.homeDir, m.usePATH)
	}
	return m.targetCache.get(m.homeDir, m.usePATH, false)
}

func (m *Manager) targetsFresh() []*Target {
	if m.targetCache == nil {
		return DetectTargets(m.homeDir, m.usePATH)
	}
	return m.targetCache.get(m.homeDir, m.usePATH, true)
}

// loadReadOnlyLocked returns a strictly immutable *Library snapshot validated against
// library.json's file stat metadata. Callers MUST NOT mutate the returned *Library.
func (m *Manager) loadReadOnlyLocked(loc i18n.Locale) (*Library, bool, error) {
	if m.metaCache == nil {
		return readLibraryFromDisk(m.metaPath(), loc)
	}
	return m.metaCache.loadReadOnly(m.metaPath(), loc)
}

// loadLocked returns a fresh mutable clone of the library metadata for write paths.
func (m *Manager) loadLocked() (*Library, bool, error) {
	lib, isFresh, err := m.loadReadOnlyLocked(m.resolvedLocale())
	if err != nil {
		return nil, false, err
	}
	lib = cloneLibrary(lib)
	for i, s := range lib.MCP {
		lib.MCP[i] = m.bindContextBuiltin(s)
	}
	return lib, isFresh, nil
}

func (m *Manager) materializeFreshBuiltinsLocked(lib *Library, isFresh bool) error {
	if !isFresh {
		return nil
	}
	for _, s := range lib.Instructions.Sets {
		tpl, ok := LookupBuiltinInstructionTemplate(s.ID)
		if !ok {
			continue
		}
		if _, err := os.Stat(m.setFilePath(s.ID)); os.IsNotExist(err) {
			if err := m.writeSetText(s.ID, tpl.ForLocale(m.resolvedLocale()).DefaultText); err != nil {
				return err
			}
		}
	}
	return nil
}

func (m *Manager) saveLocked(lib *Library) error {
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return err
	}
	lib.Version = 1
	b, err := json.MarshalIndent(lib, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if err := atomicWriteFile(m.metaPath(), b, 0o644); err != nil {
		return err
	}
	if m.metaCache != nil {
		m.metaCache.storeAfterSave(m.metaPath(), lib)
	}
	m.writeSeq++
	return nil
}

func (m *Manager) syncLocked(lib *Library, targets []*Target) SyncResult {
	return m.syncWithOptions(lib, targets, syncOptions{})
}

type syncOptions struct {
	onlyGlobal   bool
	onlyProjects bool
	skipInstr    bool
	skipMCP      bool
	skipSkills   bool
	skillNames   []string
	projectDir   string
	refresh      bool
}

var (
	syncInstrOnly = syncOptions{onlyGlobal: true, skipMCP: true, skipSkills: true}
	syncMCPOnly   = syncOptions{skipInstr: true, skipSkills: true}
)

func syncGlobalSkills(names ...string) syncOptions {
	return syncOptions{onlyGlobal: true, skipInstr: true, skipMCP: true, skipSkills: len(names) == 0, skillNames: names}
}

func syncSkillsScope(names ...string) syncOptions {
	return syncOptions{skipInstr: true, skipMCP: true, skipSkills: len(names) == 0, skillNames: names}
}

func (o syncOptions) isScoped() bool {
	return o.onlyGlobal || o.onlyProjects || o.skipInstr || o.skipMCP || o.skipSkills || len(o.skillNames) > 0 || o.projectDir != ""
}

func (o syncOptions) skillFilter() map[string]bool {
	if len(o.skillNames) == 0 {
		return nil
	}
	filter := make(map[string]bool, len(o.skillNames))
	for _, name := range o.skillNames {
		if name != "" {
			filter[name] = true
		}
	}
	if len(filter) == 0 {
		return nil
	}
	return filter
}

func (o syncOptions) replacesProblem(p Problem, skillFilter, checkedSkillScopes, touchedProjects map[string]bool) bool {
	switch p.Kind {
	case "instructions":
		return !o.onlyProjects && !o.skipInstr
	case "mcp":
		return !o.onlyProjects && !o.skipMCP
	case "skill":
		if o.onlyProjects || o.skipSkills {
			return false
		}
		if skillFilter == nil {
			return true
		}
		if skillFilter[p.Item] {
			return true
		}
		return checkedSkillScopes[p.Scope] && validateSkillName(p.Item) != nil
	case "project":
		if o.onlyGlobal {
			return false
		}
		if o.projectDir != "" && !sameCanonicalProjectPath(p.Scope, o.projectDir) {
			return false
		}
		if !touchedProjects[procutil.PathKey(p.Scope)] {
			return false
		}
		switch p.projectPart {
		case projectPartInstr:
			return !o.skipInstr
		case projectPartMCP:
			return !o.skipMCP
		case projectPartSkill:
			if o.skipSkills {
				return false
			}
			return skillFilter == nil || skillFilter[p.projectSkillName]
		default:
			return true
		}
	default:
		return false
	}
}

func (m *Manager) beginRoundHashes() func() {
	if m.roundHashes != nil {
		return func() {}
	}
	m.roundHashes = make(map[string]string)
	return func() { m.roundHashes = nil }
}

func (m *Manager) syncWithOptions(lib *Library, targets []*Target, opts syncOptions) SyncResult {
	skillFilter := opts.skillFilter()
	if !opts.skipSkills {
		defer m.beginRoundHashes()()
	}
	if opts.refresh {
		clear(m.copyHashes)
	}
	res := SyncResult{SyncedAt: time.Now().UTC()}
	var checkedSkillScopes map[string]bool
	if !opts.onlyProjects {
		if !opts.skipInstr {
			m.syncInstructions(lib, targets, &res)
		}
		if !opts.skipMCP {
			m.syncMCP(lib, targets, &res)
		}
		if !opts.skipSkills {
			checkedSkillScopes = m.syncSkills(lib, targets, skillFilter, &res)
		}
	}
	var touchedProjects map[string]bool
	if !opts.onlyGlobal {
		touchedProjects = m.syncProjects(lib, &res, opts, skillFilter)
	}
	if opts.isScoped() {
		for _, p := range m.problems {
			if !opts.replacesProblem(p, skillFilter, checkedSkillScopes, touchedProjects) {
				res.Problems = append(res.Problems, p)
			}
		}
	}
	m.problems = res.Problems
	m.writeSeq++
	return res
}

func (m *Manager) mutateAndSync(opts syncOptions, fn func(lib *Library) error) (SyncResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return SyncResult{}, err
	}
	if err := fn(lib); err != nil {
		return SyncResult{}, err
	}
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return SyncResult{}, err
	}
	if err := m.saveLocked(lib); err != nil {
		return SyncResult{}, err
	}
	var targets []*Target
	if opts.refresh {
		targets = m.targetsFresh()
	} else {
		targets = m.targets()
	}
	res := m.syncWithOptions(lib, targets, opts)
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	return res, nil
}

func resourceAgents(ids []string, all bool) []string {
	if all {
		return []string{}
	}
	return uniqueSortedStrings(ids)
}

func problemEqual(a, b Problem) bool {
	return a.Scope == b.Scope &&
		a.Kind == b.Kind &&
		a.Item == b.Item &&
		a.Code == b.Code &&
		a.Path == b.Path &&
		a.Error == b.Error &&
		slices.Equal(a.Agents, b.Agents)
}

// SyncIfMissingForAllAgents only reconciles new assignments after detection.
func (m *Manager) SyncIfMissingForAllAgents() (ids []string, res SyncResult, err error) {
	m.InvalidateTargetCache()
	m.mu.Lock()
	defer m.mu.Unlock()
	defer func() {
		if err != nil {
			m.problems = append(res.Problems, Problem{Kind: "library", Error: err.Error()})
			m.writeSeq++
		}
	}()
	lib, _, err := m.loadLocked()
	if err != nil {
		return nil, res, err
	}
	var servers []MCPServer
	var skills []string
	for _, srv := range lib.MCP {
		if srv.AllAgents && !srv.Disabled {
			servers = append(servers, srv)
		}
	}
	for _, sk := range lib.Skills {
		if sk.AllAgents {
			skills = append(skills, sk.Name)
		}
	}
	if len(servers)+len(skills) == 0 {
		return nil, res, nil
	}
	targets := m.targetsFresh()
	pathMigrated := false
	for _, t := range targets {
		if !t.Installed {
			continue
		}
		ap := lib.Applied[t.ID]
		useRouter := lib.MCPRouter && EffectiveAgentRouterMode(lib, t.ID, t.SameAs...) != AgentRouterModeDirect
		pathChanged := t.MCPPath != "" && len(ap.MCP) > 0 && ap.MCPPath != "" && !procutil.SamePath(ap.MCPPath, t.MCPPath)
		var targetMCPNames map[string]bool
		if t.MCPPath != "" && len(ap.MCP) > 0 && ap.MCPPath == "" {
			targetMCPNames = map[string]bool{}
			for _, item := range m.readTargetMCPServersCached(t, t.MCPPath) {
				targetMCPNames[item.Server.Name] = true
			}
		}
		missingMCP := t.MCPPath != "" && slices.ContainsFunc(servers, func(s MCPServer) bool {
			if validateMCPForFormat(t.MCPFormat, s) != nil {
				return false
			}
			want := s.Name
			if useRouter && s.EffectiveRouteMode() == RouteModeRouter {
				want = RouterEntryName
			}
			if !slices.Contains(ap.MCP, want) {
				return true
			}
			if pathChanged {
				return true
			}
			return targetMCPNames != nil && !targetMCPNames[want]
		})
		if missingMCP && pathChanged {
			pathMigrated = true
		}
		missingSkill := t.SkillsDir != "" && slices.ContainsFunc(skills, func(name string) bool { return !slices.Contains(ap.Skills, name) })
		if missingMCP || missingSkill {
			ids = append(ids, t.ID)
		}
	}
	if len(ids) == 0 {
		return nil, res, nil
	}
	previous := m.problems
	res = m.syncLocked(lib, targets)
	if res.Changed == 0 {
		if pathMigrated {
			if saveErr := m.saveLocked(lib); saveErr != nil {
				return ids, res, saveErr
			}
		}
		// A user-owned skill remains a visible conflict, but only notify on a new warning.
		if len(res.Problems) == 0 || slices.EqualFunc(previous, res.Problems, problemEqual) {
			ids = nil
		}
		return ids, res, nil
	}
	return ids, res, m.saveLocked(lib)
}

// Sync synchronizes the entire library to all installed agents and configured projects.
func (m *Manager) Sync() (SyncResult, error) {
	return m.mutateAndSync(syncOptions{refresh: true}, func(_ *Library) error { return nil })
}

// View returns the complete read-only snapshot for Web UI and CLI.
func (m *Manager) View() (View, error) {
	loc := m.resolvedLocale()
	m.mu.RLock()
	seq := m.writeSeq
	m.mu.RUnlock()

	return m.viewFlight.do(viewFlightKey{writeSeq: seq, locale: loc}, func() (View, error) {
		return m.buildView(loc)
	})
}

func (m *Manager) buildView(loc i18n.Locale) (View, error) {
	m.mu.RLock()
	lib, isFresh, err := m.loadReadOnlyLocked(loc)
	if err != nil {
		m.mu.RUnlock()
		return View{}, err
	}
	problems := slices.Clone(m.problems)
	routerStatsFn := m.routerStatsFn
	m.mu.RUnlock()

	allTargets := m.targets()
	_, magpieErr := os.Stat(filepath.Join(m.magpieDir, "library.json"))
	discoveredMCP, discoveredGroups, builtinResiduals, observations := m.discoverMCPState(lib, allTargets)
	discoveredSkillGroups := m.discoverSkillGroups(lib, allTargets)

	return View{
		Problems:              problems,
		Dir:                   m.dir,
		SkillMode:             lib.SkillMode,
		Targets:               m.buildTargetInfoViews(allTargets, lib),
		InstrAgents:           nonNilStrings(lib.Instructions.Agents),
		InstrExtras:           cloneStringMap(lib.Instructions.Extras),
		InstrSets:             m.buildInstrSetViews(lib, isFresh, loc),
		BuiltinInstrTemplates: BuiltinInstructionTemplates(),
		MCP:                   buildMCPViews(lib),
		MCPRouter:             buildRouterView(lib, allTargets, routerStatsFn),
		DiscoveredMCP:         discoveredMCP,
		McpObservations:       observations,
		DiscoveredMCPGroups:   discoveredGroups,
		BuiltinMCPResiduals:   builtinResiduals,
		Skills:                m.buildSkillViews(lib),
		DiscoveredSkillGroups: discoveredSkillGroups,
		Projects:              buildProjectViews(lib),
		MagpieDir:             m.magpieDir,
		MagpieDetected:        magpieErr == nil,
		MagpieImported:        lib.MagpieImported,
	}, nil
}

func (m *Manager) buildTargetInfoViews(allTargets []*Target, lib *Library) []TargetInfo {
	targetInfos := make([]TargetInfo, 0, len(allTargets))
	for _, t := range allTargets {
		if t.Installed {
			info := t.toInfo(m.readTargetInstrTextCached)
			info.AppliedMCP = slices.Clone(lib.Applied[t.ID].MCP)
			targetInfos = append(targetInfos, info)
		}
	}
	return targetInfos
}

func (m *Manager) buildInstrSetViews(lib *Library, isFresh bool, loc i18n.Locale) []InstrSetView {
	sets := make([]InstrSetView, 0, len(lib.Instructions.Sets))
	for _, s := range lib.Instructions.Sets {
		text := m.readSetTextCachedForState(s.ID, isFresh, loc)
		name := s.Name
		if s.ID == DefaultSetID && (strings.TrimSpace(name) == "" || name == "默认全局指令" || name == "Default Global Instructions") {
			name = i18n.Pick(loc, "默认全局指令", "Default Global Instructions")
		}
		tpl, isBuiltin := LookupBuiltinInstructionTemplate(s.ID)
		if isBuiltin {
			name = localizedBuiltinSetName(name, tpl, loc)
		}
		truncated := false
		if v, ok := store.ClipRunes(name, store.MaxTitleRunes); ok {
			name = v
			truncated = true
		}
		if v, ok := store.ClipBytes(text, store.MaxContentBytes); ok {
			text = v
			truncated = true
		}
		sets = append(sets, InstrSetView{
			ID:        s.ID,
			Name:      name,
			On:        s.On,
			Agents:    nonNilStrings(s.Agents),
			Picked:    s.Picked,
			Text:      text,
			Lines:     countNonEmptyLines(text),
			Builtin:   isBuiltin,
			Truncated: truncated,
		})
	}
	return sets
}

// localizedBuiltinSetName localizes untouched built-in set names for display without rewriting
// persisted metadata, while preserving any custom name the user has typed.
func localizedBuiltinSetName(stored string, tpl BuiltinInstrTemplate, loc i18n.Locale) string {
	name := strings.TrimSpace(stored)
	if name == "" || name == tpl.Name || (strings.TrimSpace(tpl.NameEn) != "" && name == tpl.NameEn) {
		return tpl.ForLocale(loc).Name
	}
	return stored
}

func (m *Manager) readSkillMetaCached(skillDir string) (name, description string, hasSkillMD bool) {
	if m.skillMetaCache == nil {
		return readSkillMeta(skillDir)
	}
	mdPath := filepath.Join(skillDir, "SKILL.md")
	ent, ok := m.skillMetaCache.getOrLoad(filepath.Clean(mdPath), mdPath, func() (skillMetaEntry, bool) {
		n, d, has := readSkillMeta(skillDir)
		if !has {
			return skillMetaEntry{}, false
		}
		return skillMetaEntry{name: n, description: d, hasSkillMD: true}, true
	})
	if !ok {
		return "", "", false
	}
	return ent.name, ent.description, ent.hasSkillMD
}

func (m *Manager) buildSkillViews(lib *Library) []SkillView {
	skills := make([]SkillView, 0, len(lib.Skills))
	for _, sk := range lib.Skills {
		p := m.skillPath(sk.Name)
		_, liveDesc, hasMD := m.readSkillMetaCached(p)
		desc := sk.Description
		if liveDesc != "" {
			desc = liveDesc
		}
		truncated := false
		if v, ok := store.ClipRunes(desc, store.MaxSummaryRunes); ok {
			desc = v
			truncated = true
		}
		skills = append(skills, SkillView{
			Name:        sk.Name,
			Description: desc,
			Agents:      nonNilStrings(sk.Agents),
			AllAgents:   sk.AllAgents,
			PluginID:    sk.PluginID,
			Source:      sk.Source,
			Path:        p,
			HasSkillMD:  hasMD,
			UpdatedAt:   sk.UpdatedAt,
			Truncated:   truncated,
		})
	}
	sort.Slice(skills, func(i, j int) bool { return skills[i].Name < skills[j].Name })
	return skills
}

func buildMCPViews(lib *Library) []MCPServer {
	mcpList := make([]MCPServer, len(lib.MCP))
	for i, srv := range lib.MCP {
		mcpList[i] = redactMCPServerForView(srv)
		if v, ok := store.ClipRunes(mcpList[i].Note, store.MaxSummaryRunes); ok {
			mcpList[i].Note = v
		}
	}
	sort.Slice(mcpList, func(i, j int) bool { return mcpList[i].Name < mcpList[j].Name })
	return mcpList
}

// GetMCP returns the stored (unredacted) definition for a single named MCP server.
// Use View() for list/UI display so credentials remain redacted.
func (m *Manager) GetMCP(name string) (MCPServer, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	lib, _, err := m.loadLocked()
	if err != nil {
		return MCPServer{}, false, err
	}
	for _, s := range lib.MCP {
		if s.Name == name {
			return cloneMCPServer(s), true, nil
		}
	}
	return MCPServer{}, false, nil
}

func buildProjectViews(lib *Library) []ProjectView {
	projects := make([]ProjectView, 0, len(lib.Projects))
	for _, p := range lib.Projects {
		exists := false
		inGit := false
		if !procutil.IsUNCOrDevicePath(p.Dir) {
			fi, serr := libraryPathStat(p.Dir)
			exists = serr == nil && fi.IsDir()
			if exists {
				_, inGit = gitOf(p.Dir)
			}
		}
		instr := p.Instr
		truncated := false
		if v, ok := store.ClipBytes(instr, store.MaxContentBytes); ok {
			instr = v
			truncated = true
		}
		projects = append(projects, ProjectView{
			Dir:         p.Dir,
			Name:        filepath.Base(p.Dir),
			Exists:      exists,
			InGit:       inGit,
			Copy:        p.Copy,
			Instr:       instr,
			InstrAgents: nonNilStrings(p.InstrAgents),
			Skills:      cloneStringSliceMap(p.Skills),
			Servers:     cloneStringSliceMap(p.Servers),
			PlacedCount: len(p.Placed) + len(p.MadeFiles) + len(p.InstrFiles),
			Truncated:   truncated,
		})
	}
	return projects
}

// ============================================================================
// Atomic file & backup utilities
// ============================================================================

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	return procutil.WriteFileAtomic(path, data, perm)
}

func (m *Manager) backupFile(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	ts := time.Now().Format("2006-01-02_15-04-05")
	dst := filepath.Join(m.dir, "backups", ts, filepath.Base(path))
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o600)
}

func (m *Manager) backupDir(src string, sub ...string) error {
	if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
		return err
	}
	ts := time.Now().Format("2006-01-02_15-04-05")
	parts := append([]string{m.dir, "backups", ts}, sub...)
	dst := filepath.Join(parts...)
	return copyDirContents(src, dst)
}

func nonNilStrings(in []string) []string {
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneStringSliceMap(in map[string][]string) map[string][]string {
	out := make(map[string][]string, len(in))
	for k, v := range in {
		out[k] = nonNilStrings(v)
	}
	return out
}

func uniqueSortedStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func generateShortID() string {
	var b [5]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
