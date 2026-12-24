package library

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

const (
	defaultTargetCacheTTL = 30 * time.Second
	// racyCleanWindow guards against coarse OS file mtime granularity (e.g. Windows
	// ~15.6ms timer tick) when an external writer replaces a file with the exact same
	// byte length right after a read or save.
	racyCleanWindow     = 25 * time.Millisecond
	maxStatCacheEntries = 512
)

type fileStamp struct {
	exists  bool
	size    int64
	modTime int64 // UnixNano
}

func statFile(path string) (fileStamp, error) {
	fi, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return fileStamp{}, nil
		}
		return fileStamp{}, err
	}
	if fi.IsDir() {
		return fileStamp{}, fmt.Errorf("%s is a directory", path)
	}
	return fileStamp{
		exists:  true,
		size:    fi.Size(),
		modTime: fi.ModTime().UnixNano(),
	}, nil
}

func (s fileStamp) isStable(now time.Time) bool {
	if !s.exists {
		return true
	}
	return now.UnixNano()-s.modTime >= int64(racyCleanWindow)
}

// statCache caches parsed read-only file data keyed by logical key and validated
// against the backing file's (exists, size, mtime). External edits invalidate
// entries immediately without any stale TTL window.
type statCache[V any] struct {
	mu      sync.RWMutex
	entries map[string]statCacheEntry[V]
}

type statCacheEntry[V any] struct {
	stamp fileStamp
	val   V
}

func newStatCache[V any]() *statCache[V] {
	return &statCache[V]{
		entries: make(map[string]statCacheEntry[V]),
	}
}

func (c *statCache[V]) getOrLoad(key, filePath string, load func() (V, bool)) (V, bool) {
	var zero V
	stamp, err := statFile(filePath)
	if err != nil || !stamp.exists {
		c.delete(key)
		return zero, false
	}
	if stamp.isStable(time.Now()) {
		c.mu.RLock()
		ent, ok := c.entries[key]
		c.mu.RUnlock()
		if ok && ent.stamp == stamp {
			return ent.val, true
		}
	}
	val, ok := load()
	if !ok {
		c.delete(key)
		return zero, false
	}
	c.mu.Lock()
	if len(c.entries) >= maxStatCacheEntries {
		clear(c.entries)
	}
	c.entries[key] = statCacheEntry[V]{stamp: stamp, val: val}
	c.mu.Unlock()
	return val, true
}

func (c *statCache[V]) delete(key string) {
	c.mu.Lock()
	delete(c.entries, key)
	c.mu.Unlock()
}

type skillMetaEntry struct {
	name        string
	description string
	hasSkillMD  bool
}

// libraryMetaCache holds the parsed immutable snapshot of library.json validated
// against its file stat metadata. Callers that mutate the library must clone it.
type libraryMetaCache struct {
	mu      sync.RWMutex
	valid   bool
	stamp   fileStamp
	isFresh bool
	locale  i18n.Locale
	lib     *Library
}

func newLibraryMetaCache() *libraryMetaCache {
	return &libraryMetaCache{}
}

func (c *libraryMetaCache) loadReadOnly(metaPath string, loc i18n.Locale) (*Library, bool, error) {
	stamp, err := statFile(metaPath)
	if err != nil {
		return nil, false, fmt.Errorf("read library.json: %w", err)
	}
	now := time.Now()
	if stamp.isStable(now) {
		c.mu.RLock()
		if c.valid && c.stamp == stamp && (!c.isFresh || c.locale == loc) {
			lib, isFresh := c.lib, c.isFresh
			c.mu.RUnlock()
			return lib, isFresh, nil
		}
		c.mu.RUnlock()
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	// Re-stat under lock so concurrent cold readers coalesce to one disk read.
	stamp, err = statFile(metaPath)
	if err != nil {
		return nil, false, fmt.Errorf("read library.json: %w", err)
	}
	if stamp.isStable(time.Now()) && c.valid && c.stamp == stamp && (!c.isFresh || c.locale == loc) {
		return c.lib, c.isFresh, nil
	}

	lib, isFresh, err := readLibraryFromDisk(metaPath, loc)
	if err != nil {
		return nil, false, err
	}
	c.lib = lib
	c.isFresh = isFresh
	c.locale = loc
	c.stamp = stamp
	c.valid = true
	return lib, isFresh, nil
}

func (c *libraryMetaCache) storeAfterSave(metaPath string, lib *Library) {
	stamp, err := statFile(metaPath)
	cloned := cloneLibrary(lib)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err != nil || !stamp.exists {
		c.valid = false
		c.lib = nil
		return
	}
	c.lib = cloned
	c.isFresh = false
	c.stamp = stamp
	c.valid = true
}

func readLibraryFromDisk(metaPath string, loc i18n.Locale) (*Library, bool, error) {
	lib := &Library{
		Version:   1,
		SkillMode: "link",
		Instructions: Instructions{
			Agents: []string{},
		},
		MCP:      []MCPServer{},
		Skills:   []Skill{},
		Projects: []*Project{},
		Applied:  map[string]Applied{},
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		if os.IsNotExist(err) {
			lib.Instructions.Sets = defaultFreshInstructionSets(loc)
			return lib, true, nil
		}
		return nil, false, fmt.Errorf("read library.json: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		lib.Instructions.Sets = defaultFreshInstructionSets(loc)
		return lib, true, nil
	}
	if err := json.Unmarshal(raw, lib); err != nil {
		return nil, false, fmt.Errorf("parse library.json: %w", err)
	}
	if lib.SkillMode != "copy" {
		lib.SkillMode = "link"
	}
	if lib.Instructions.Agents == nil {
		lib.Instructions.Agents = []string{}
	}
	if lib.MCP == nil {
		lib.MCP = []MCPServer{}
	}
	if lib.Skills == nil {
		lib.Skills = []Skill{}
	}
	if lib.Projects == nil {
		lib.Projects = []*Project{}
	} else {
		lib.Projects = dedupeProjects(lib.Projects)
	}
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	ensureDefaultSet(lib)
	return lib, false, nil
}

func cloneLibrary(src *Library) *Library {
	if src == nil {
		return nil
	}
	out := &Library{
		Version:         src.Version,
		MCPRouter:       src.MCPRouter,
		MCPRouterAgents: cloneStringMap(src.MCPRouterAgents),
		SkillMode:       src.SkillMode,
		Instructions: Instructions{
			Agents: nonNilStrings(src.Instructions.Agents),
			Sets:   make([]InstrSet, len(src.Instructions.Sets)),
			Extras: cloneStringMap(src.Instructions.Extras),
		},
		MCP:      make([]MCPServer, len(src.MCP)),
		Skills:   make([]Skill, len(src.Skills)),
		Projects: make([]*Project, len(src.Projects)),
		Applied:  make(map[string]Applied, len(src.Applied)),
	}
	for i, s := range src.Instructions.Sets {
		s.Agents = slices.Clone(s.Agents)
		out.Instructions.Sets[i] = s
	}
	for i, srv := range src.MCP {
		out.MCP[i] = cloneMCPServer(srv)
	}
	for i, sk := range src.Skills {
		sk.Agents = nonNilStrings(sk.Agents)
		out.Skills[i] = sk
	}
	for i, p := range src.Projects {
		if p == nil {
			continue
		}
		cp := *p
		cp.InstrAgents = slices.Clone(p.InstrAgents)
		cp.InstrFiles = slices.Clone(p.InstrFiles)
		cp.Skills = cloneStringSliceMap(p.Skills)
		cp.Placed = slices.Clone(p.Placed)
		cp.MadeDirs = slices.Clone(p.MadeDirs)
		cp.Servers = cloneStringSliceMap(p.Servers)
		cp.WroteMCP = cloneStringSliceMap(p.WroteMCP)
		cp.MadeFiles = slices.Clone(p.MadeFiles)
		out.Projects[i] = &cp
	}
	for k, ap := range src.Applied {
		ap.MCP = slices.Clone(ap.MCP)
		ap.Skills = slices.Clone(ap.Skills)
		out.Applied[k] = ap
	}
	return out
}

func cloneMCPServer(srv MCPServer) MCPServer {
	srv.Args = slices.Clone(srv.Args)
	srv.Env = cloneStringMap(srv.Env)
	srv.Headers = cloneStringMap(srv.Headers)
	srv.Agents = nonNilStrings(srv.Agents)
	srv.PausedAgents = slices.Clone(srv.PausedAgents)
	return srv
}

// targetDetectCache caches DetectTargets results per Manager with a configurable TTL,
// singleflight deduplication, automatic invalidation on plugin target registry or relevant
// environment changes, and explicit invalidation/force-refresh support.
type targetDetectCache struct {
	mu       sync.Mutex
	ttl      time.Duration
	nowFn    func() time.Time
	detectFn func(homeDir string, usePATH bool) []*Target

	valid     bool
	epoch     uint64
	pluginGen uint64
	envKey    string
	expiresAt time.Time
	targets   []*Target

	inflight      *targetFlight
	inflightEpoch uint64
	inflightPGen  uint64
	inflightEnv   string
}

type targetFlight struct {
	done    chan struct{}
	targets []*Target
}

func newTargetDetectCache(ttl time.Duration) *targetDetectCache {
	if ttl == 0 {
		ttl = defaultTargetCacheTTL
	}
	return &targetDetectCache{
		ttl:      ttl,
		nowFn:    time.Now,
		detectFn: DetectTargets,
	}
}

func (c *targetDetectCache) invalidate() {
	c.mu.Lock()
	c.valid = false
	c.epoch++
	c.inflight = nil
	c.mu.Unlock()
}

func (c *targetDetectCache) get(homeDir string, usePATH bool, force bool) []*Target {
	if c.ttl < 0 {
		return c.detectFn(homeDir, usePATH)
	}
	pGen := pluginTargetsGen.Load()
	envKey := targetEnvFingerprint(usePATH)
	now := c.nowFn()

	c.mu.Lock()
	if !force && c.valid && now.Before(c.expiresAt) && c.pluginGen == pGen && c.envKey == envKey {
		res := c.targets
		c.mu.Unlock()
		return res
	}
	if !force && c.inflight != nil && c.inflightEpoch == c.epoch && c.inflightPGen == pGen && c.inflightEnv == envKey {
		fl := c.inflight
		c.mu.Unlock()
		<-fl.done
		return fl.targets
	}
	if force {
		c.epoch++
	}
	startEpoch := c.epoch
	fl := &targetFlight{done: make(chan struct{})}
	c.inflight = fl
	c.inflightEpoch = startEpoch
	c.inflightPGen = pGen
	c.inflightEnv = envKey
	c.mu.Unlock()

	detected := c.detectFn(homeDir, usePATH)

	c.mu.Lock()
	if c.epoch == startEpoch && pluginTargetsGen.Load() == pGen {
		c.targets = detected
		c.pluginGen = pGen
		c.envKey = envKey
		c.expiresAt = c.nowFn().Add(c.ttl)
		c.valid = true
	}
	if c.inflight == fl {
		c.inflight = nil
	}
	fl.targets = detected
	close(fl.done)
	c.mu.Unlock()
	return detected
}

var targetProbeEnvKeys = []string{
	"PATH",
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"DSH_HOME",
	"DSH_DESKTOP_ROOT",
	"PI_CODING_AGENT_DIR",
	"KIMI_CODE_HOME",
	"KIMI_SHARE_DIR",
	"GROK_HOME",
	"CODEBUDDY_CONFIG_DIR",
	"WORKBUDDY_CONFIG_DIR",
	"LOCALAPPDATA",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"APPDATA",
	"USERPROFILE",
	"HOME",
}

func targetEnvFingerprint(usePATH bool) string {
	if !usePATH {
		return ""
	}
	var b strings.Builder
	for _, k := range targetProbeEnvKeys {
		b.WriteString(os.Getenv(k))
		b.WriteByte(0)
	}
	for _, sp := range snapshotPluginTargets() {
		if sp.ConfigDirEnv != "" {
			b.WriteString(sp.ConfigDirEnv)
			b.WriteByte('=')
			b.WriteString(os.Getenv(sp.ConfigDirEnv))
			b.WriteByte(0)
		}
	}
	return b.String()
}

// viewFlightGroup coalesces concurrent in-flight View() calls sharing the same
// writeSeq and locale. Completed calls are removed immediately so sequential reads
// always observe external file edits with zero stale window.
type viewFlightKey struct {
	writeSeq uint64
	locale   i18n.Locale
}

type viewFlightCall struct {
	done chan struct{}
	view View
	err  error
}

type viewFlightGroup struct {
	mu      sync.Mutex
	flights map[viewFlightKey]*viewFlightCall
}

func (g *viewFlightGroup) do(key viewFlightKey, fn func() (View, error)) (View, error) {
	g.mu.Lock()
	if g.flights == nil {
		g.flights = make(map[viewFlightKey]*viewFlightCall)
	}
	if call, ok := g.flights[key]; ok {
		g.mu.Unlock()
		<-call.done
		if call.err != nil {
			return View{}, call.err
		}
		return cloneView(call.view), nil
	}
	call := &viewFlightCall{done: make(chan struct{})}
	g.flights[key] = call
	g.mu.Unlock()

	call.view, call.err = fn()

	g.mu.Lock()
	delete(g.flights, key)
	close(call.done)
	g.mu.Unlock()

	if call.err != nil {
		return View{}, call.err
	}
	return cloneView(call.view), nil
}

func cloneView(src View) View {
	out := src
	out.Problems = slices.Clone(src.Problems)
	out.InstrAgents = nonNilStrings(src.InstrAgents)
	out.InstrExtras = cloneStringMap(src.InstrExtras)
	out.BuiltinInstrTemplates = slices.Clone(src.BuiltinInstrTemplates)

	if src.Targets != nil {
		out.Targets = make([]TargetInfo, len(src.Targets))
		for i, t := range src.Targets {
			t.AppliedMCP = slices.Clone(t.AppliedMCP)
			t.SameAs = slices.Clone(t.SameAs)
			out.Targets[i] = t
		}
	}
	if src.InstrSets != nil {
		out.InstrSets = make([]InstrSetView, len(src.InstrSets))
		for i, s := range src.InstrSets {
			s.Agents = nonNilStrings(s.Agents)
			out.InstrSets[i] = s
		}
	}
	if src.MCP != nil {
		out.MCP = make([]MCPServer, len(src.MCP))
		for i, srv := range src.MCP {
			out.MCP[i] = cloneMCPServer(srv)
		}
	}
	out.MCPRouter = MCPRouterView{
		Enabled:     src.MCPRouter.Enabled,
		EntryName:   src.MCPRouter.EntryName,
		Agents:      cloneStringMap(src.MCPRouter.Agents),
		NativeLazy:  maps.Clone(src.MCPRouter.NativeLazy),
		ServerTools: maps.Clone(src.MCPRouter.ServerTools),
	}
	if src.DiscoveredMCP != nil {
		out.DiscoveredMCP = make([]DiscoveredMCP, len(src.DiscoveredMCP))
		for i, d := range src.DiscoveredMCP {
			d.Args = slices.Clone(d.Args)
			d.Env = cloneStringMap(d.Env)
			d.Headers = cloneStringMap(d.Headers)
			out.DiscoveredMCP[i] = d
		}
	}
	out.McpObservations = slices.Clone(src.McpObservations)
	for i := range out.McpObservations {
		o := &out.McpObservations[i]
		o.States = slices.Clone(o.States)
		o.Agents = slices.Clone(o.Agents)
		if o.Sources != nil {
			o.Sources = slices.Clone(o.Sources)
			for j := range o.Sources {
				s := &o.Sources[j]
				s.Agents = slices.Clone(s.Agents)
				s.ConfigPaths = slices.Clone(s.ConfigPaths)
			}
		}
	}
	if src.DiscoveredMCPGroups != nil {
		out.DiscoveredMCPGroups = make([]DiscoveredMCPGroup, len(src.DiscoveredMCPGroups))
		for i, g := range src.DiscoveredMCPGroups {
			g.Agents = slices.Clone(g.Agents)
			if g.Variants != nil {
				g.Variants = make([]DiscoveredMCPVariant, len(g.Variants))
				for j, v := range src.DiscoveredMCPGroups[i].Variants {
					v.Agents = slices.Clone(v.Agents)
					v.Args = slices.Clone(v.Args)
					v.EnvKeys = slices.Clone(v.EnvKeys)
					v.EnvSummary = cloneStringMap(v.EnvSummary)
					v.HeaderKeys = slices.Clone(v.HeaderKeys)
					v.HeaderSummary = cloneStringMap(v.HeaderSummary)
					g.Variants[j] = v
				}
			}
			out.DiscoveredMCPGroups[i] = g
		}
	}
	if src.BuiltinMCPResiduals != nil {
		out.BuiltinMCPResiduals = make([]BuiltinMCPResidual, len(src.BuiltinMCPResiduals))
		for i, r := range src.BuiltinMCPResiduals {
			r.Agents = slices.Clone(r.Agents)
			out.BuiltinMCPResiduals[i] = r
		}
	}
	if src.Skills != nil {
		out.Skills = make([]SkillView, len(src.Skills))
		for i, sk := range src.Skills {
			sk.Agents = nonNilStrings(sk.Agents)
			out.Skills[i] = sk
		}
	}
	if src.DiscoveredSkillGroups != nil {
		out.DiscoveredSkillGroups = make([]DiscoveredSkillGroup, len(src.DiscoveredSkillGroups))
		for i, g := range src.DiscoveredSkillGroups {
			g.Agents = nonNilStrings(g.Agents)
			if g.Variants != nil {
				g.Variants = make([]DiscoveredSkillVariant, len(g.Variants))
				for j, v := range src.DiscoveredSkillGroups[i].Variants {
					v.Agents = nonNilStrings(v.Agents)
					g.Variants[j] = v
				}
			} else {
				g.Variants = []DiscoveredSkillVariant{}
			}
			out.DiscoveredSkillGroups[i] = g
		}
	}
	if src.Projects != nil {
		out.Projects = make([]ProjectView, len(src.Projects))
		for i, p := range src.Projects {
			p.InstrAgents = nonNilStrings(p.InstrAgents)
			p.Skills = cloneStringSliceMap(p.Skills)
			p.Servers = cloneStringSliceMap(p.Servers)
			out.Projects[i] = p
		}
	}
	return out
}
