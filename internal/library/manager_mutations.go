package library

import (
	"errors"
	"fmt"
	"os"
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
	srv.Name = strings.TrimSpace(srv.Name)
	if err := validateServerName(srv.Name); err != nil {
		return SyncResult{}, err
	}
	if err := store.CheckMaxRunes("note", srv.Note, store.MaxSummaryRunes); err != nil {
		return SyncResult{}, err
	}
	if err := store.CheckMaxRunes("command", srv.Command, store.MaxSummaryRunes); err != nil {
		return SyncResult{}, err
	}
	if err := store.CheckMaxRunes("url", srv.URL, store.MaxSummaryRunes); err != nil {
		return SyncResult{}, err
	}
	transport, err := parseTransport(srv)
	if err != nil {
		return SyncResult{}, err
	}
	srv.Transport = transport
	if srv.Remote() {
		srv.URL = strings.TrimSpace(srv.URL)
		if err := validateMCPURL(srv.URL); err != nil {
			return SyncResult{}, err
		}
		srv.Command = ""
		srv.Args = nil
		srv.Env = nil
	} else {
		srv.Command = strings.TrimSpace(srv.Command)
		if srv.Command == "" {
			return SyncResult{}, errors.New("command is required for stdio MCP server")
		}
		srv.URL = ""
		srv.Headers = nil
	}
	if normRoute, err := NormalizeRouteMode(srv.RouteMode); err != nil {
		return SyncResult{}, err
	} else {
		srv.RouteMode = normRoute
	}
	srv.Agents = resourceAgents(srv.Agents, srv.AllAgents)
	if err := rejectRedactedPlaceholders(srv); err != nil {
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

func (m *Manager) mutateMCPWithCleanup(name string, cleanup bool, mutate func(*Library) error) (SyncResult, error) {
	var cleanRes *MCPCleanupResult
	if cleanup {
		m.mu.Lock()
		lib, _, err := m.loadLocked()
		if err == nil {
			if idx := slices.IndexFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name }); idx < 0 {
				err = fmt.Errorf("MCP server %q not found", name)
			} else {
				cr, changed := m.cleanupLibraryMCPLocked(lib, lib.MCP[idx])
				cleanRes = &cr
				if changed {
					err = m.saveLocked(lib)
				}
			}
		}
		m.mu.Unlock()
		if err != nil {
			return SyncResult{Cleanup: cleanRes}, err
		}
		if len(cleanRes.Failed) > 0 {
			return SyncResult{SyncedAt: cleanRes.Sync.SyncedAt, Changed: cleanRes.Sync.Changed, Problems: cleanRes.Sync.Problems, Cleanup: cleanRes}, nil
		}
	}
	res, err := m.mutateAndSync(syncMCPOnly, mutate)
	res.Cleanup = cleanRes
	if err == nil {
		m.notifyRouterChanged()
	}
	return res, err
}

func (m *Manager) ToggleMCP(name string, enabled bool, cleanupExternal ...bool) (SyncResult, error) {
	wantCleanup := !enabled && len(cleanupExternal) > 0 && cleanupExternal[0]
	return m.mutateMCPWithCleanup(name, wantCleanup, func(lib *Library) error {
		for i := range lib.MCP {
			if lib.MCP[i].Name != name {
				continue
			}
			s := &lib.MCP[i]
			if !enabled {
				if !s.Disabled {
					s.PausedAgents = append([]string(nil), s.Agents...)
					s.Disabled = true
				}
			} else {
				s.Disabled = false
				if !s.AllAgents && len(s.Agents) == 0 && len(s.PausedAgents) > 0 {
					s.Agents = append([]string(nil), s.PausedAgents...)
				}
				s.PausedAgents = nil
			}
			return nil
		}
		return fmt.Errorf("MCP server %q not found", name)
	})
}

func (m *Manager) DeleteMCP(name string, cleanupExternal ...bool) (SyncResult, error) {
	wantCleanup := len(cleanupExternal) > 0 && cleanupExternal[0]
	return m.mutateMCPWithCleanup(name, wantCleanup, func(lib *Library) error {
		idx := slices.IndexFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name })
		if idx < 0 {
			return fmt.Errorf("MCP server %q not found", name)
		}
		lib.MCP = slices.Delete(lib.MCP, idx, idx+1)
		for _, p := range lib.Projects {
			delete(p.Servers, name)
		}
		return nil
	})
}

// ============================================================================
// Skills Mutations
// ============================================================================

func (m *Manager) SetSkillAgents(name string, agents []string, all bool) (SyncResult, error) {
	cleaned := resourceAgents(agents, all)
	return m.mutateAndSync(syncGlobalSkills(name), func(lib *Library) error {
		for i := range lib.Skills {
			if lib.Skills[i].Name == name {
				lib.Skills[i].AllAgents = all
				lib.Skills[i].Agents = cleaned
				return nil
			}
		}
		return fmt.Errorf("skill %q not found", name)
	})
}

func (m *Manager) SetSkillMode(mode string) (SyncResult, error) {
	if mode != "link" && mode != "copy" {
		return SyncResult{}, fmt.Errorf("invalid skill mode %q (expected link or copy)", mode)
	}
	return m.mutateAndSync(syncOptions{skipInstr: true, skipMCP: true}, func(lib *Library) error {
		lib.SkillMode = mode
		return nil
	})
}

func (m *Manager) DeleteSkill(name string, noBackup bool) (SyncResult, error) {
	return m.mutateAndSync(syncSkillsScope(name), func(lib *Library) error {
		idx := -1
		for i, s := range lib.Skills {
			if s.Name == name {
				idx = i
				break
			}
		}
		if idx < 0 {
			return fmt.Errorf("skill %q not found", name)
		}
		src := m.skillPath(name)
		if !noBackup {
			_ = m.backupDir(src, "skills", name)
		}
		removeAll := m.removeAllFn
		if removeAll == nil {
			removeAll = procutil.RemoveAll
		}
		if err := removeAll(src); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("remove skill %q: %w", name, err)
		}
		lib.Skills = slices.Delete(lib.Skills, idx, idx+1)
		for _, p := range lib.Projects {
			delete(p.Skills, name)
		}
		return nil
	})
}

func (m *Manager) ReadSkillContent(name string) (string, error) {
	if err := validateSkillName(name); err != nil {
		return "", err
	}
	b, err := os.ReadFile(filepath.Join(m.skillPath(name), "SKILL.md"))
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// ============================================================================
// Project Mutations
// ============================================================================

var libraryPathStat = os.Stat

func validateLibraryProjectDir(dir, homeDir string) (string, error) {
	res, err := procutil.ValidateLocalDir(dir, procutil.LocalDirOptions{
		ExpandHome:    true,
		HomeDir:       homeDir,
		AllowRelative: true,
		Stat:          libraryPathStat,
	})
	if err != nil {
		trimmed := strings.TrimSpace(dir)
		switch {
		case errors.Is(err, procutil.ErrPathEmpty):
			return "", errors.New("project directory is required")
		case errors.Is(err, procutil.ErrPathUNCOrDevice):
			return "", fmt.Errorf("UNC, device, and remote file:// paths are not supported: %s", trimmed)
		case errors.Is(err, procutil.ErrPathIsRoot):
			return "", fmt.Errorf("cannot register filesystem or drive root as a project: %s", trimmed)
		case errors.Is(err, procutil.ErrPathNotDir), errors.Is(err, os.ErrNotExist):
			return "", fmt.Errorf("directory %q does not exist", expandHome(trimmed, homeDir))
		default:
			return "", err
		}
	}
	return res.Path, nil
}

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
	m.mu.Lock()
	defer m.mu.Unlock()
	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return SyncResult{}, err
	}
	res, err := m.removeProject(lib, target)
	if err != nil {
		return SyncResult{}, err
	}
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return res, err
	}
	if err := m.saveLocked(lib); err != nil {
		return res, err
	}
	return res, nil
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

func findOrAddProject(lib *Library, absDir string) *Project {
	absDir = filepath.Clean(absDir)
	for _, p := range lib.Projects {
		if sameCanonicalProjectPath(p.Dir, absDir) {
			return p
		}
	}
	p := &Project{
		Dir:     absDir,
		Skills:  map[string][]string{},
		Servers: map[string][]string{},
	}
	lib.Projects = append(lib.Projects, p)
	return p
}
