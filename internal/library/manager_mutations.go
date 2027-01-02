package library

import (
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ============================================================================
// Instructions Mutations
// ============================================================================

func (m *Manager) SetInstructionAgents(agents []string) (SyncResult, error) {
	cleaned := uniqueSortedStrings(agents)
	return m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		lib.Instructions.Agents = cleaned
		return nil
	})
}

func (m *Manager) CreateInstructionSet(name, text string, agents []string, on bool) (InstrSet, SyncResult, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return InstrSet{}, SyncResult{}, errors.New("instruction set name is required")
	}
	if err := store.CheckMaxRunes("name", name, store.MaxTitleRunes); err != nil {
		return InstrSet{}, SyncResult{}, err
	}
	if err := store.CheckMaxBytes("text", text, store.MaxContentBytes); err != nil {
		return InstrSet{}, SyncResult{}, err
	}
	id := generateShortID()
	var created InstrSet
	res, err := m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		for _, s := range lib.Instructions.Sets {
			if s.ID == id {
				id = generateShortID()
			}
		}
		if err := m.writeSetText(id, text); err != nil {
			return err
		}
		picked := len(agents) > 0
		created = InstrSet{
			ID:     id,
			Name:   name,
			On:     on,
			Agents: uniqueSortedStrings(agents),
			Picked: picked,
		}
		lib.Instructions.Sets = append(lib.Instructions.Sets, created)
		return nil
	})
	return created, res, err
}

type UpdateInstrSetInput struct {
	Name   *string
	Text   *string
	On     *bool
	Agents *[]string
	Picked *bool
}

func (m *Manager) UpdateInstructionSet(id string, in UpdateInstrSetInput) (SyncResult, error) {
	if in.Name != nil {
		if err := store.CheckMaxRunes("name", *in.Name, store.MaxTitleRunes); err != nil {
			return SyncResult{}, err
		}
	}
	if in.Text != nil {
		if err := store.CheckMaxBytes("text", *in.Text, store.MaxContentBytes); err != nil {
			return SyncResult{}, err
		}
	}
	if strings.TrimSpace(id) == "" {
		id = DefaultSetID
	}
	return m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		idx := -1
		for i, s := range lib.Instructions.Sets {
			if s.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("instruction set %q not found", id)
		}
		s := &lib.Instructions.Sets[idx]
		if in.Name != nil {
			s.Name = strings.TrimSpace(*in.Name)
		}
		if in.On != nil {
			s.On = *in.On
		}
		if in.Agents != nil {
			s.Agents = uniqueSortedStrings(*in.Agents)
			if in.Picked == nil {
				s.Picked = true
			}
		}
		if in.Picked != nil {
			s.Picked = *in.Picked
			if !s.Picked {
				s.Agents = nil
			}
		}
		if in.Text != nil {
			if err := m.writeSetText(id, *in.Text); err != nil {
				return err
			}
		}
		return nil
	})
}

func (m *Manager) DeleteInstructionSet(id string) (SyncResult, error) {
	if id == "" || id == DefaultSetID {
		return SyncResult{}, errors.New("cannot delete the default instruction set")
	}
	if err := validateInstrSetID(id); err != nil {
		return SyncResult{}, err
	}
	return m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		idx := -1
		for i, s := range lib.Instructions.Sets {
			if s.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("instruction set %q not found", id)
		}
		_ = m.backupFile(m.setFilePath(id))
		_ = procutil.Remove(m.setFilePath(id))
		lib.Instructions.Sets = slices.Delete(lib.Instructions.Sets, idx, idx+1)
		return nil
	})
}

// RestoreBuiltinInstructionSet adds a built-in starter instruction set if missing,
// or resets its markdown text back to the built-in template (backing up any existing content first).
func (m *Manager) RestoreBuiltinInstructionSet(id string) (InstrSet, SyncResult, error) {
	tpl, ok := LookupBuiltinInstructionTemplate(id)
	if !ok {
		return InstrSet{}, SyncResult{}, fmt.Errorf("unknown built-in instruction template %q", id)
	}
	localized := tpl.ForLocale(m.resolvedLocale())
	var restored InstrSet
	res, err := m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		_ = m.backupFile(m.setFilePath(tpl.ID))
		if err := m.writeSetText(tpl.ID, localized.DefaultText); err != nil {
			return err
		}
		for i := range lib.Instructions.Sets {
			if lib.Instructions.Sets[i].ID == tpl.ID {
				if strings.TrimSpace(lib.Instructions.Sets[i].Name) == "" {
					lib.Instructions.Sets[i].Name = localized.Name
				}
				// Restoring text should not silently enable an optional playbook that was off,
				// while preserving the historical "restore enables core built-ins" behavior.
				lib.Instructions.Sets[i].On = lib.Instructions.Sets[i].On || localized.DefaultOn
				restored = lib.Instructions.Sets[i]
				return nil
			}
		}
		restored = InstrSet{
			ID:   tpl.ID,
			Name: localized.Name,
			On:   localized.DefaultOn,
		}
		lib.Instructions.Sets = append(lib.Instructions.Sets, restored)
		return nil
	})
	return restored, res, err
}

// UpsertManagedInstructionSet creates or updates an instruction set with a stable explicit ID
// (e.g. synced companion living memories) and synchronizes it to external CLIs.
func (m *Manager) UpsertManagedInstructionSet(id, name, text string, agents []string, on bool) (SyncResult, error) {
	id = strings.TrimSpace(id)
	if id == "" || id == DefaultSetID {
		return SyncResult{}, errors.New("managed instruction set id is required")
	}
	if err := validateInstrSetID(id); err != nil {
		return SyncResult{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = id
	}
	if clipped, ok := store.ClipRunes(name, store.MaxTitleRunes); ok {
		name = clipped
	}
	if err := store.CheckMaxBytes("text", text, store.MaxContentBytes); err != nil {
		return SyncResult{}, err
	}
	return m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		if err := m.writeSetText(id, text); err != nil {
			return err
		}
		picked := len(agents) > 0
		sortedAgents := uniqueSortedStrings(agents)
		for i := range lib.Instructions.Sets {
			if lib.Instructions.Sets[i].ID == id {
				lib.Instructions.Sets[i].Name = name
				lib.Instructions.Sets[i].On = on
				lib.Instructions.Sets[i].Picked = picked
				if picked {
					lib.Instructions.Sets[i].Agents = sortedAgents
				} else {
					lib.Instructions.Sets[i].Agents = nil
				}
				return nil
			}
		}
		set := InstrSet{
			ID:     id,
			Name:   name,
			On:     on,
			Picked: picked,
		}
		if picked {
			set.Agents = sortedAgents
		}
		lib.Instructions.Sets = append(lib.Instructions.Sets, set)
		return nil
	})
}

// RemoveManagedInstructionSet removes a managed instruction set if present and re-syncs external CLIs.
func (m *Manager) RemoveManagedInstructionSet(id string) (SyncResult, error) {
	id = strings.TrimSpace(id)
	if id == "" || id == DefaultSetID {
		return SyncResult{}, nil
	}
	if err := validateInstrSetID(id); err != nil {
		return SyncResult{}, err
	}
	return m.mutateAndSync(syncInstrOnly, func(lib *Library) error {
		idx := -1
		for i, s := range lib.Instructions.Sets {
			if s.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return nil
		}
		_ = m.backupFile(m.setFilePath(id))
		_ = procutil.Remove(m.setFilePath(id))
		lib.Instructions.Sets = slices.Delete(lib.Instructions.Sets, idx, idx+1)
		return nil
	})
}

// ============================================================================
// MCP Mutations
// ============================================================================

func (m *Manager) UpsertMCP(srv MCPServer) (SyncResult, error) {
	return m.upsertMCP(srv, false)
}

// UpsertBuiltinMCP keeps the user's scope when reinstalling a bundled server.
func (m *Manager) UpsertBuiltinMCP(srv MCPServer) (SyncResult, error) {
	srv.AllAgents = true
	return m.upsertMCP(srv, true)
}

func (m *Manager) upsertMCP(srv MCPServer, builtin bool) (SyncResult, error) {
	var err error
	srv, err = prepareMCPServerForUpsert(srv)
	if err != nil {
		return SyncResult{}, err
	}

	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		srv = m.bindContextBuiltin(srv)
		if srv.RouteMode == RouteModeRouter && srv.isContextBuiltin() {
			return fmt.Errorf("MCP server %q requires direct session context", srv.Name)
		}
		for i, existing := range lib.MCP {
			if existing.Name == srv.Name {
				if builtin {
					srv.AllAgents, srv.Agents = existing.AllAgents, existing.Agents
					if !srv.AllAgents && existing.Disabled && len(srv.Agents) == 0 {
						srv.Agents = existing.PausedAgents
					}
					if srv.RouteMode == "" {
						srv.RouteMode = existing.RouteMode
					}
				}
				lib.MCP[i] = srv
				return nil
			}
		}
		lib.MCP = append(lib.MCP, srv)
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) SetMCPAgents(name string, agents []string, all bool) (SyncResult, error) {
	cleaned := resourceAgents(agents, all)
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		for i := range lib.MCP {
			if lib.MCP[i].Name == name {
				lib.MCP[i].AllAgents = all
				lib.MCP[i].Agents = cleaned
				lib.MCP[i].PausedAgents = nil
				if all || len(cleaned) > 0 {
					lib.MCP[i].Disabled = false
				}
				return nil
			}
		}
		return fmt.Errorf("MCP server %q not found", name)
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) mutateMCPWithCleanup(name string, cleanup bool, mutate func(*Library, int)) (SyncResult, error) {
	// Use one library snapshot: cleanup must not race a replacement of the same name.
	var res SyncResult
	var cleaned *MCPCleanupResult
	err := m.withLockedLibrary(func(lib *Library, fresh bool) error {
		idx := slices.IndexFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name })
		if idx < 0 {
			return fmt.Errorf("MCP server %q not found", name)
		}
		if cleanup {
			cr, err := m.cleanupMCPResidualLocked(lib, name)
			cleaned = &cr
			if err != nil {
				return err
			}
			if len(cr.Failed) > 0 {
				res = cr.Sync
				return nil
			}
		}
		mutate(lib, idx)
		var err error
		res, err = m.saveAndSyncLocked(lib, fresh, syncMCPOnly)
		return err
	})
	res.Cleanup = cleaned
	if err == nil && (cleaned == nil || len(cleaned.Failed) == 0) {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) ToggleMCP(name string, enabled bool, cleanupExternal ...bool) (SyncResult, error) {
	wantCleanup := !enabled && len(cleanupExternal) > 0 && cleanupExternal[0]
	return m.mutateMCPWithCleanup(name, wantCleanup, func(lib *Library, idx int) {
		s := &lib.MCP[idx]
		if enabled {
			if !s.AllAgents && len(s.Agents) == 0 && len(s.PausedAgents) > 0 {
				s.Agents = slices.Clone(s.PausedAgents)
			}
			s.PausedAgents = nil
		} else if !s.Disabled {
			s.PausedAgents = slices.Clone(s.Agents)
		}
		s.Disabled = !enabled
	})
}

func (m *Manager) DeleteMCP(name string, cleanupExternal ...bool) (SyncResult, error) {
	wantCleanup := len(cleanupExternal) > 0 && cleanupExternal[0]
	return m.mutateMCPWithCleanup(name, wantCleanup, func(lib *Library, idx int) {
		lib.MCP = slices.Delete(lib.MCP, idx, idx+1)
		for _, p := range lib.Projects {
			delete(p.Servers, name)
		}
	})
}

// CleanupBuiltinMCPResidual backs up each affected agent config file and removes
// only authentic Clowder built-in MCP residual entries matching name.
// Each file and entry is verified independently so third-party servers reusing
// the same name (or entries in secondary DSH profiles) are never deleted.
func (m *Manager) CleanupBuiltinMCPResidual(name string) (MCPCleanupResult, error) {
	name = strings.TrimSpace(name)
	if !isBuiltinMCPName(name) {
		return MCPCleanupResult{}, fmt.Errorf("%q is not a built-in Clowder MCP server", name)
	}
	return m.cleanupMCP(name, true)
}

// CleanupLibraryMCP backs up each user-level agent config file and removes entries
// matching a disabled library MCP server name. Parse/read errors are reported in Failed.
func (m *Manager) CleanupLibraryMCP(name string) (MCPCleanupResult, error) {
	return m.cleanupMCP(strings.TrimSpace(name), false)
}

func (m *Manager) cleanupMCP(name string, unregisteredBuiltin bool) (MCPCleanupResult, error) {
	var res MCPCleanupResult
	err := m.withLockedLibrary(func(lib *Library, _ bool) error {
		idx := slices.IndexFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name })
		if unregisteredBuiltin {
			if idx >= 0 {
				return fmt.Errorf("built-in Clowder MCP %q is already registered in library; uninstall it instead", name)
			}
		} else if idx < 0 {
			return fmt.Errorf("MCP server %q not found", name)
		} else if !lib.MCP[idx].Disabled {
			return fmt.Errorf("disable MCP server %q before cleaning external configs", name)
		}
		var cerr error
		res, cerr = m.cleanupMCPResidualLocked(lib, name)
		return cerr
	})
	return res, err
}

// TakeoverDiscoveredMCP imports an unregistered discovered external MCP server
// directly from sourceAgentID's config file on disk (so literal env/header secrets
// never pass through the browser) and writes it only to targetAgents after backing
// up each file. When variantID is provided, the server re-reads disk and requires
// an exact fingerprint match before taking over. Already-registered library entries
// are rejected (diff view is read-only).
func (m *Manager) TakeoverDiscoveredMCP(name, sourceAgentID, variantID string, targetAgents []string) (MCPTakeoverResult, error) {
	name = strings.TrimSpace(name)
	sourceAgentID = strings.TrimSpace(sourceAgentID)
	variantID = strings.TrimSpace(variantID)
	if err := validateServerName(name); err != nil {
		return MCPTakeoverResult{}, err
	}
	if sourceAgentID == "" {
		return MCPTakeoverResult{}, errors.New("sourceAgentId is required")
	}
	selected := uniqueSortedStrings(targetAgents)
	if len(selected) == 0 {
		return MCPTakeoverResult{}, errors.New("at least one target agent must be selected")
	}

	var res MCPTakeoverResult
	err := m.withLockedLibrary(func(lib *Library, isFresh bool) error {
		var terr error
		res, terr = m.takeoverDiscoveredMCPLocked(lib, isFresh, name, sourceAgentID, variantID, selected)
		return terr
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// SetMCPRouter toggles the global MCP Router master switch and re-syncs all installed agents.
func (m *Manager) SetMCPRouter(enabled bool) (SyncResult, error) {
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		lib.MCPRouter = enabled
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// SetMCPRouterServerMode switches one library MCP server between "router" and "direct".
func (m *Manager) SetMCPRouterServerMode(name, mode string) (SyncResult, error) {
	norm, err := NormalizeRouteMode(mode)
	if err != nil {
		return SyncResult{}, err
	}
	if norm == "" {
		norm = RouteModeRouter
	}
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		for i := range lib.MCP {
			if lib.MCP[i].Name != name {
				continue
			}
			if norm == RouteModeRouter && IsRouterSelfServer(lib.MCP[i]) {
				return fmt.Errorf("MCP server %q cannot be routed into itself", name)
			}
			if norm == RouteModeRouter && lib.MCP[i].isContextBuiltin() {
				return fmt.Errorf("MCP server %q requires direct session context", name)
			}
			lib.MCP[i].RouteMode = norm
			return nil
		}
		return fmt.Errorf("MCP server %q not found", name)
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// SetMCPRouterAgentMode sets a per-agent router policy ("ondemand", "passthrough", "direct", or "" for default).
// Twin targets sharing the same config file (e.g. agy & antigravity) are updated together.
func (m *Manager) SetMCPRouterAgentMode(agentID, mode string) (SyncResult, error) {
	agentID = strings.ToLower(strings.TrimSpace(agentID))
	if agentID == "" {
		return SyncResult{}, fmt.Errorf("agent id is required")
	}
	norm, err := NormalizeAgentRouterMode(mode)
	if err != nil {
		return SyncResult{}, err
	}
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		targets := m.targets()
		ids := []string{agentID}
		for _, t := range targets {
			if t.ID == agentID {
				ids = append(ids, t.SameAs...)
				break
			}
		}
		if lib.MCPRouterAgents == nil {
			lib.MCPRouterAgents = map[string]string{}
		}
		for _, id := range ids {
			if norm == "" {
				delete(lib.MCPRouterAgents, id)
			} else {
				lib.MCPRouterAgents[id] = norm
			}
		}
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// ResetMCPRouterAgentModes clears all per-agent overrides back to smart defaults.
func (m *Manager) ResetMCPRouterAgentModes() (SyncResult, error) {
	res, err := m.mutateAndSync(syncMCPOnly, func(lib *Library) error {
		lib.MCPRouterAgents = nil
		return nil
	})
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

// ============================================================================
// Project Mutations
// ============================================================================

func (m *Manager) AddProject(dir string) (*Project, SyncResult, error) {
	abs, err := validateLibraryProjectDir(dir, m.homeDir)
	if err != nil {
		return nil, SyncResult{}, err
	}
	if sameCanonicalProjectPath(abs, m.homeDir) {
		return nil, SyncResult{}, errors.New("cannot register home directory as a project")
	}
	var proj *Project
	res, err := m.mutateAndSync(syncOptions{onlyProjects: true, projectDir: abs}, func(lib *Library) error {
		for _, p := range lib.Projects {
			if sameCanonicalProjectPath(p.Dir, abs) {
				proj = p
				return nil
			}
		}
		proj = &Project{
			Dir:     abs,
			Skills:  map[string][]string{},
			Servers: map[string][]string{},
		}
		lib.Projects = append(lib.Projects, proj)
		return nil
	})
	return proj, res, err
}

func (m *Manager) RemoveProject(dir string) (SyncResult, error) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return SyncResult{}, errors.New("project directory is required")
	}
	target := trimmed
	if !procutil.IsUNCOrDevicePath(trimmed) {
		abs, err := filepath.Abs(expandHome(trimmed, m.homeDir))
		if err != nil {
			return SyncResult{}, err
		}
		target = abs
		if canon := procutil.CanonicalPath(abs); canon != "" && !procutil.IsUNCOrDevicePath(canon) {
			target = canon
		}
	}
	var res SyncResult
	err := m.withLockedLibrary(func(lib *Library, isFresh bool) error {
		var rErr error
		res, rErr = m.removeProject(lib, target)
		if rErr != nil {
			return rErr
		}
		if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
			return err
		}
		return m.saveLocked(lib)
	})
	return res, err
}

func (m *Manager) SetProjectInstructions(dir, instr string, agents []string) (SyncResult, error) {
	if err := store.CheckMaxBytes("instr", instr, store.MaxContentBytes); err != nil {
		return SyncResult{}, err
	}
	abs, err := validateLibraryProjectDir(dir, m.homeDir)
	if err != nil {
		return SyncResult{}, err
	}
	cleanedAgents := uniqueSortedStrings(agents)
	return m.mutateAndSync(syncOptions{onlyProjects: true, skipMCP: true, skipSkills: true, projectDir: abs}, func(lib *Library) error {
		p := findOrAddProject(lib, abs)
		p.Instr = instr
		p.InstrAgents = cleanedAgents
		return nil
	})
}

func (m *Manager) SetProjectSkill(dir, skillName string, agents []string) (SyncResult, error) {
	if err := validateSkillName(skillName); err != nil {
		return SyncResult{}, err
	}
	abs, err := validateLibraryProjectDir(dir, m.homeDir)
	if err != nil {
		return SyncResult{}, err
	}
	cleanedAgents := uniqueSortedStrings(agents)
	return m.mutateAndSync(syncOptions{
		onlyProjects: true,
		skipInstr:    true,
		skipMCP:      true,
		projectDir:   abs,
		skillNames:   []string{skillName},
	}, func(lib *Library) error {
		p := findOrAddProject(lib, abs)
		if p.Skills == nil {
			p.Skills = map[string][]string{}
		}
		if len(cleanedAgents) == 0 {
			delete(p.Skills, skillName)
		} else {
			p.Skills[skillName] = cleanedAgents
		}
		return nil
	})
}

func (m *Manager) SetProjectMCP(dir, serverName string, agents []string) (SyncResult, error) {
	abs, err := validateLibraryProjectDir(dir, m.homeDir)
	if err != nil {
		return SyncResult{}, err
	}
	cleanedAgents := uniqueSortedStrings(agents)
	return m.mutateAndSync(syncOptions{onlyProjects: true, skipInstr: true, skipSkills: true, projectDir: abs}, func(lib *Library) error {
		p := findOrAddProject(lib, abs)
		if p.Servers == nil {
			p.Servers = map[string][]string{}
		}
		if len(cleanedAgents) == 0 {
			delete(p.Servers, serverName)
		} else {
			p.Servers[serverName] = cleanedAgents
		}
		return nil
	})
}

// ============================================================================
// Import & Plugin Resource Sync Mutations
// ============================================================================

// ImportFromMagpie imports instructions, MCP servers, skills, projects, and applied ownership
// from a Magpie config directory (defaults to ~/.config/magpie).
// When takeover is true (and dryRun is false), immediately runs Sync() to replace Magpie markers/symlinks.
func (m *Manager) ImportFromMagpie(sourceDir string, dryRun, takeover bool) (ImportMagpieResult, error) {
	plan, res, err := m.prepareMagpieImport(sourceDir, dryRun)
	if err != nil || dryRun {
		return res, err
	}
	err = m.withLockedLibrary(func(lib *Library, _ bool) error {
		return m.applyMagpieImportLocked(lib, plan, takeover, &res)
	})
	return res, err
}

// SyncPluginResources reconciles all plugin-owned skills and MCP servers in the native
// library in a single atomic pass. User-owned items (PluginID == "") are never overwritten,
// unchanged plugin items are a fast no-op, and items from disabled or uninstalled plugins
// are removed and withdrawn from all synced agents.
func (m *Manager) SyncPluginResources(desired PluginBundledResources) (SyncResult, error) {
	desiredSkills := indexValidPluginSkills(desired.Skills)
	desiredMCP := indexValidPluginMCP(desired.MCPServers)

	var (
		res        SyncResult
		mcpChanged bool
		noChange   bool
	)
	err := m.withLockedLibrary(func(lib *Library, isFresh bool) error {
		changedSkills, err := m.reconcilePluginSkillsLocked(lib, desiredSkills)
		if err != nil {
			return err
		}
		mcpChanged = reconcilePluginMCPLocked(lib, desiredMCP)
		if len(changedSkills) == 0 && !mcpChanged {
			noChange = true
			return nil
		}
		if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
			return err
		}
		res = m.newSyncRound().syncWithOptions(lib, m.targets(), syncOptions{
			skipInstr:  true,
			skipMCP:    !mcpChanged,
			skipSkills: len(changedSkills) == 0,
			skillNames: changedSkills,
		})
		return m.saveLocked(lib)
	})
	if err != nil {
		return res, err
	}
	if noChange {
		_, backfillRes, backfillErr := m.SyncIfMissingForAllAgents()
		return backfillRes, backfillErr
	}
	if mcpChanged {
		m.notifyRouterChanged()
	}
	if _, backfillRes, backfillErr := m.SyncIfMissingForAllAgents(); backfillErr != nil {
		return res, backfillErr
	} else {
		res.Changed += backfillRes.Changed
		res.Problems = append(res.Problems, backfillRes.Problems...)
	}
	return res, nil
}
