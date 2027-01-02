package library

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ============================================================================
// Lossless Importer & Takeover from Magpie (~/.config/magpie)
// ============================================================================

type magpieInstrSet struct {
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	File   string   `json:"file"`
	On     bool     `json:"on"`
	Agents []string `json:"agents"`
	Picked bool     `json:"picked"`
}

type magpieLibraryJSON struct {
	Instructions struct {
		Agents []string         `json:"agents"`
		Sets   []magpieInstrSet `json:"sets"`
		Active string           `json:"active"`
		Each   bool             `json:"each"`
	} `json:"instructions"`
	MCP []struct {
		Name           string            `json:"name"`
		Transport      string            `json:"transport"`
		Command        string            `json:"command"`
		Args           []string          `json:"args"`
		Env            map[string]string `json:"env"`
		URL            string            `json:"url"`
		Headers        map[string]string `json:"headers"`
		Agents         []string          `json:"agents"`
		StartupTimeout int               `json:"startupTimeout"`
		CallTimeout    int               `json:"callTimeout"`
		Local          bool              `json:"local"`
		Hidden         bool              `json:"hidden"`
		Paused         []string          `json:"paused"`
		Note           string            `json:"note"`
	} `json:"mcp"`
	Skills []struct {
		Name   string   `json:"name"`
		Agents []string `json:"agents"`
		From   string   `json:"from"`
		Source *struct {
			Kind string `json:"kind"`
			Repo string `json:"repo"`
			Dir  string `json:"dir"`
			Path string `json:"path"`
		} `json:"source"`
	} `json:"skills"`
	CopySkills bool `json:"copySkills"`
	Projects   []struct {
		Dir         string              `json:"dir"`
		Copy        bool                `json:"copy"`
		Instr       string              `json:"instr"`
		InstrAgents []string            `json:"instrAgents"`
		Skills      map[string][]string `json:"skills"`
		Servers     map[string][]string `json:"servers"`
	} `json:"projects"`
	Applied map[string]struct {
		Instructions bool     `json:"instructions"`
		MCP          []string `json:"mcp"`
		Skills       []string `json:"skills"`
	} `json:"applied"`
}

type preparedMagpieImport struct {
	sourceDir    string
	magpieLibDir string
	src          magpieLibraryJSON
	setsToImport []magpieInstrSet
}

func (m *Manager) prepareMagpieImport(sourceDir string, dryRun bool) (*preparedMagpieImport, ImportMagpieResult, error) {
	if strings.TrimSpace(sourceDir) == "" {
		sourceDir = m.magpieDir
	} else {
		res, err := procutil.ValidateLocalDir(sourceDir, procutil.LocalDirOptions{
			ExpandHome:    true,
			HomeDir:       m.homeDir,
			AllowRelative: true,
			Stat:          libraryPathStat,
		})
		if err != nil {
			if errors.Is(err, procutil.ErrPathUNCOrDevice) {
				return nil, ImportMagpieResult{}, fmt.Errorf("UNC, device, and remote file:// paths are not supported: %s", strings.TrimSpace(sourceDir))
			}
			return nil, ImportMagpieResult{}, fmt.Errorf("invalid Magpie source directory %s: %w", strings.TrimSpace(sourceDir), err)
		}
		sourceDir = res.Path
	}

	raw, err := os.ReadFile(filepath.Join(sourceDir, "library.json"))
	if err != nil {
		return nil, ImportMagpieResult{}, fmt.Errorf("read Magpie library.json in %s: %w", sourceDir, err)
	}
	var src magpieLibraryJSON
	if err := json.Unmarshal(raw, &src); err != nil {
		return nil, ImportMagpieResult{}, fmt.Errorf("parse Magpie library.json: %w", err)
	}

	magpieLibDir := filepath.Join(sourceDir, "library")
	setsToImport := src.Instructions.Sets
	if len(setsToImport) == 0 {
		setsToImport = append(setsToImport, magpieInstrSet{ID: DefaultSetID, Name: "默认全局指令", On: true})
	}
	res := previewMagpieImport(sourceDir, dryRun, magpieLibDir, &src, setsToImport)
	return &preparedMagpieImport{
		sourceDir:    sourceDir,
		magpieLibDir: magpieLibDir,
		src:          src,
		setsToImport: setsToImport,
	}, res, nil
}

func (m *Manager) applyMagpieImportLocked(lib *Library, plan *preparedMagpieImport, takeover bool, res *ImportMagpieResult) error {
	knownTargets := targetMap(m.targets())
	filterKnown := func(ids []string) []string {
		var out []string
		for _, id := range ids {
			if _, ok := knownTargets[id]; ok {
				out = append(out, id)
			}
		}
		return uniqueSortedStrings(out)
	}

	if plan.src.CopySkills {
		lib.SkillMode = "copy"
	}

	if err := m.importMagpieInstructions(lib, plan.magpieLibDir, &plan.src, plan.setsToImport, filterKnown); err != nil {
		return err
	}
	importMagpieMCP(lib, &plan.src, filterKnown)
	m.importMagpieSkills(lib, plan.magpieLibDir, &plan.src, filterKnown, res)
	importMagpieProjects(lib, &plan.src, filterKnown)
	importMagpieApplied(lib, &plan.src, knownTargets)
	lib.MagpieImported = true

	if err := m.saveLocked(lib); err != nil {
		return err
	}
	if takeover {
		res.Sync = m.syncLocked(lib, m.targets())
		if err := m.saveLocked(lib); err != nil {
			return err
		}
	}
	return nil
}

func validMagpieProjectDir(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed != "" && !strings.ContainsRune(trimmed, 0) && !procutil.IsUNCOrDevicePath(trimmed)
}

func normalizedMagpieSetID(s magpieInstrSet) (string, error) {
	if procutil.IsUNCOrDevicePath(s.File) {
		return "", procutil.ErrPathUNCOrDevice
	}
	setID := strings.TrimSpace(s.ID)
	if setID == "" {
		return DefaultSetID, nil
	}
	if err := validateInstrSetID(setID); err != nil {
		return "", err
	}
	return setID, nil
}

func previewMagpieImport(
	sourceDir string,
	dryRun bool,
	magpieLibDir string,
	src *magpieLibraryJSON,
	setsToImport []magpieInstrSet,
) ImportMagpieResult {
	res := ImportMagpieResult{
		SourceDir:   sourceDir,
		DryRun:      dryRun,
		MCPImported: len(src.MCP),
	}
	for _, s := range setsToImport {
		if _, err := normalizedMagpieSetID(s); err != nil {
			res.Skipped = append(res.Skipped, "instruction-set:"+s.ID+" (invalid id or file path)")
			continue
		}
		res.SetsImported++
	}
	for _, sp := range src.Projects {
		if !validMagpieProjectDir(sp.Dir) {
			res.Skipped = append(res.Skipped, "project:"+sp.Dir+" (invalid path)")
			continue
		}
		res.ProjectsImported++
	}
	skillsRoot := filepath.Join(magpieLibDir, "skills")
	for _, sk := range src.Skills {
		if err := validateSkillName(sk.Name); err != nil {
			res.Skipped = append(res.Skipped, "skill:"+sk.Name+" (invalid name)")
			continue
		}
		skSrc, rErr := procutil.ResolveWithinRoot(skillsRoot, sk.Name, procutil.ResolveRootOptions{RequireExisting: true})
		if rErr == nil {
			if fi, serr := os.Stat(skSrc); serr == nil && fi.IsDir() {
				res.SkillsImported++
				continue
			}
		}
		res.Skipped = append(res.Skipped, "skill:"+sk.Name+" (missing folder)")
	}
	return res
}

func (m *Manager) importMagpieInstructions(
	lib *Library,
	magpieLibDir string,
	src *magpieLibraryJSON,
	setsToImport []magpieInstrSet,
	filterKnown func([]string) []string,
) error {
	lib.Instructions.Agents = filterKnown(src.Instructions.Agents)
	var nextSets []InstrSet
	for _, s := range setsToImport {
		setID, idErr := normalizedMagpieSetID(s)
		if idErr != nil {
			continue
		}
		var textPath string
		if s.File != "" {
			textPath = s.File
		} else if setID == DefaultSetID {
			textPath = filepath.Join(magpieLibDir, "instructions.md")
		} else {
			textPath = filepath.Join(magpieLibDir, "instruction-sets", setID+".md")
		}
		contentBytes, _ := os.ReadFile(textPath)
		if err := m.writeSetText(setID, string(contentBytes)); err != nil {
			return fmt.Errorf("write instruction set %s: %w", setID, err)
		}
		name := strings.TrimSpace(s.Name)
		if setID == DefaultSetID && name == "" {
			name = "默认全局指令"
		}
		on := s.On
		if !src.Instructions.Each {
			active := src.Instructions.Active
			if active == "" {
				active = DefaultSetID
			}
			on = setID == active
		}
		nextSets = append(nextSets, InstrSet{
			ID:     setID,
			Name:   name,
			On:     on,
			Agents: filterKnown(s.Agents),
			Picked: s.Picked,
		})
	}
	lib.Instructions.Sets = nextSets
	ensureDefaultSet(lib)
	return nil
}

func importMagpieMCP(lib *Library, src *magpieLibraryJSON, filterKnown func([]string) []string) {
	existingMCP := map[string]int{}
	for i, s := range lib.MCP {
		existingMCP[s.Name] = i
	}
	for _, s := range src.MCP {
		srv := MCPServer{
			Name:           s.Name,
			Transport:      normalizeTransport(MCPServer{Transport: s.Transport, Command: s.Command, URL: s.URL}),
			Command:        s.Command,
			Args:           append([]string(nil), s.Args...),
			Env:            cloneStringMap(s.Env),
			URL:            s.URL,
			Headers:        cloneStringMap(s.Headers),
			Agents:         filterKnown(s.Agents),
			StartupTimeout: s.StartupTimeout,
			CallTimeout:    s.CallTimeout,
			Local:          s.Local,
			Disabled:       s.Hidden,
			PausedAgents:   filterKnown(s.Paused),
			Note:           s.Note,
		}
		if idx, ok := existingMCP[srv.Name]; ok {
			lib.MCP[idx] = srv
		} else {
			existingMCP[srv.Name] = len(lib.MCP)
			lib.MCP = append(lib.MCP, srv)
		}
	}
}

func (m *Manager) importMagpieSkills(
	lib *Library,
	magpieLibDir string,
	src *magpieLibraryJSON,
	filterKnown func([]string) []string,
	res *ImportMagpieResult,
) {
	existingSkills := map[string]int{}
	for i, sk := range lib.Skills {
		existingSkills[sk.Name] = i
	}
	now := time.Now().UTC().Format(time.RFC3339)
	skillsRoot := filepath.Join(magpieLibDir, "skills")
	for _, sk := range src.Skills {
		if err := validateSkillName(sk.Name); err != nil {
			res.Skipped = append(res.Skipped, fmt.Sprintf("skill:%s (invalid name)", sk.Name))
			continue
		}
		skSrc, rErr := procutil.ResolveWithinRoot(skillsRoot, sk.Name, procutil.ResolveRootOptions{RequireExisting: true})
		if rErr != nil {
			continue
		}
		fi, serr := os.Stat(skSrc)
		if serr != nil || !fi.IsDir() {
			continue
		}
		dst := m.skillPath(sk.Name)
		_ = procutil.RemoveAll(dst)
		if err := copyDirContents(skSrc, dst); err != nil {
			res.Skipped = append(res.Skipped, fmt.Sprintf("skill:%s (%v)", sk.Name, err))
			continue
		}
		_, desc, _ := readSkillMeta(dst)
		srcStr := sk.From
		if sk.Source != nil {
			if sk.Source.Repo != "" {
				srcStr = sk.Source.Repo
			} else if sk.Source.Dir != "" {
				srcStr = sk.Source.Dir
			}
		}
		item := Skill{
			Name:        sk.Name,
			Description: desc,
			Agents:      filterKnown(sk.Agents),
			Source:      srcStr,
			UpdatedAt:   now,
		}
		if idx, ok := existingSkills[item.Name]; ok {
			lib.Skills[idx] = item
		} else {
			existingSkills[item.Name] = len(lib.Skills)
			lib.Skills = append(lib.Skills, item)
		}
	}
}

func importMagpieProjects(lib *Library, src *magpieLibraryJSON, filterKnown func([]string) []string) {
	for _, sp := range src.Projects {
		if !validMagpieProjectDir(sp.Dir) {
			continue
		}
		p := findOrAddProject(lib, sp.Dir)
		p.Copy = sp.Copy
		if sp.Instr != "" {
			p.Instr = sp.Instr
			p.InstrAgents = filterKnown(sp.InstrAgents)
		}
		if len(sp.Skills) > 0 {
			if p.Skills == nil {
				p.Skills = map[string][]string{}
			}
			for k, v := range sp.Skills {
				if filtered := filterKnown(v); len(filtered) > 0 {
					p.Skills[k] = filtered
				}
			}
		}
		if len(sp.Servers) > 0 {
			if p.Servers == nil {
				p.Servers = map[string][]string{}
			}
			for k, v := range sp.Servers {
				if filtered := filterKnown(v); len(filtered) > 0 {
					p.Servers[k] = filtered
				}
			}
		}
	}
}

func importMagpieApplied(lib *Library, src *magpieLibraryJSON, knownTargets map[string]*Target) {
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	for agentID, ap := range src.Applied {
		if _, ok := knownTargets[agentID]; !ok {
			continue
		}
		cur := lib.Applied[agentID]
		if ap.Instructions {
			cur.Instructions = true
		}
		cur.MCP = uniqueSortedStrings(append(cur.MCP, ap.MCP...))
		cur.Skills = uniqueSortedStrings(append(cur.Skills, ap.Skills...))
		lib.Applied[agentID] = cur
	}
}
