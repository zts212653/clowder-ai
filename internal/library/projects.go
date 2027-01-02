package library

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func (m *syncRound) syncProjects(lib *Library, res *SyncResult, opts syncOptions, skillFilter map[string]bool) map[string]bool {
	var touched map[string]bool
	skillsOnlyScoped := opts.skipInstr && opts.skipMCP && !opts.skipSkills && skillFilter != nil
	for _, p := range lib.Projects {
		if opts.projectDir != "" && !sameCanonicalProjectPath(p.Dir, opts.projectDir) {
			continue
		}
		if skillsOnlyScoped && opts.projectDir == "" && !projectTouchesSkills(p, skillFilter) {
			continue
		}
		if touched == nil {
			touched = map[string]bool{}
		}
		touched[procutil.PathKey(p.Dir)] = true
		m.syncProjectWithOptions(lib, p, res, opts, skillFilter)
	}
	return touched
}

func projectTouchesSkills(p *Project, skillFilter map[string]bool) bool {
	if skillFilter == nil {
		return true
	}
	for name := range p.Skills {
		if skillFilter[name] {
			return true
		}
	}
	for _, rel := range p.Placed {
		if skillFilter[filepath.Base(filepath.FromSlash(rel))] {
			return true
		}
	}
	return false
}

func (m *Manager) syncProject(lib *Library, p *Project, res *SyncResult) {
	m.newSyncRound().syncProjectWithOptions(lib, p, res, syncOptions{}, nil)
}

func (m *syncRound) syncProjectWithOptions(lib *Library, p *Project, res *SyncResult, opts syncOptions, skillFilter map[string]bool) {
	if _, err := procutil.ValidateLocalDir(p.Dir, procutil.LocalDirOptions{Stat: libraryPathStat}); err != nil {
		msg := "project directory does not exist"
		if errors.Is(err, procutil.ErrPathUNCOrDevice) {
			msg = "UNC, device, and remote file:// paths are not supported"
		} else if errors.Is(err, procutil.ErrPathIsRoot) {
			msg = "filesystem or drive root cannot be used as a project directory"
		}
		res.Problems = append(res.Problems, Problem{
			Scope: p.Dir, Kind: "project", Error: msg,
		})
		return
	}

	if !opts.skipInstr {
		start := len(res.Problems)
		m.syncProjectInstructions(p, res)
		for i := start; i < len(res.Problems); i++ {
			res.Problems[i].projectPart = projectPartInstr
		}
	}
	if !opts.skipSkills {
		start := len(res.Problems)
		m.syncProjectSkills(lib, p, skillFilter, res)
		for i := start; i < len(res.Problems); i++ {
			res.Problems[i].projectPart = projectPartSkill
			if res.Problems[i].projectSkillName == "" {
				res.Problems[i].projectSkillName = filepath.Base(filepath.FromSlash(res.Problems[i].Item))
			}
		}
	}
	if !opts.skipMCP {
		start := len(res.Problems)
		m.syncProjectMCP(lib, p, res)
		for i := start; i < len(res.Problems); i++ {
			res.Problems[i].projectPart = projectPartMCP
		}
	}

	// Collect all clowder-owned paths to keep out of git via .git/info/exclude
	var exclude []string
	exclude = append(exclude, p.Placed...)
	exclude = append(exclude, p.MadeFiles...)
	for _, f := range p.InstrFiles {
		if f.Created {
			exclude = append(exclude, f.Rel)
		}
	}
	if err := writeProjectGitExclude(p.Dir, exclude); err != nil {
		res.Problems = append(res.Problems, Problem{
			Scope: p.Dir, Kind: "project", Item: "info/exclude", Error: err.Error(),
		})
	}
}

func projectInstrFileForAgent(projectDir, agentID string) string {
	order := projectInstrLookupOrder[agentID]
	if len(order) == 0 {
		order = lookupProjectInstrNames(agentID)
	}
	if len(order) == 0 {
		return ""
	}
	for _, rel := range order {
		if _, err := os.Stat(filepath.Join(projectDir, rel)); err == nil {
			return rel
		}
	}
	names := lookupProjectInstrNames(agentID)
	if len(names) == 0 {
		return order[0]
	}
	return names[0]
}

func (m *Manager) syncProjectInstructions(p *Project, res *SyncResult) {
	wantFiles := map[string]bool{}
	body := strings.TrimSpace(p.Instr)
	if body != "" {
		for _, agentID := range p.InstrAgents {
			if rel := projectInstrFileForAgent(p.Dir, agentID); rel != "" {
				wantFiles[rel] = true
			}
		}
	}

	prevByRel := map[string]ProjectInstrFile{}
	for _, f := range p.InstrFiles {
		prevByRel[f.Rel] = f
	}

	// Remove managed block from previously written files that are no longer targeted.
	for rel, rec := range prevByRel {
		if wantFiles[rel] {
			continue
		}
		abs := filepath.Join(p.Dir, rel)
		if !insideProject(p.Dir, abs) {
			continue
		}
		raw, err := os.ReadFile(abs)
		if err != nil {
			continue
		}
		next, changed := applyManagedBlock(string(raw), "", "")
		if !changed {
			continue
		}
		if strings.TrimSpace(next) == "" && rec.Created {
			_ = procutil.Remove(abs)
		} else {
			_ = atomicWriteFile(abs, []byte(next), 0o644)
		}
		res.Changed++
	}

	var nextRecs []ProjectInstrFile
	rels := make([]string, 0, len(wantFiles))
	for rel := range wantFiles {
		rels = append(rels, rel)
	}
	sort.Strings(rels)

	for _, rel := range rels {
		abs := filepath.Join(p.Dir, rel)
		if !insideProject(p.Dir, abs) {
			res.Problems = append(res.Problems, Problem{
				Scope: p.Dir, Kind: "project", Item: rel, Error: "path escapes project root",
			})
			continue
		}
		raw, rerr := os.ReadFile(abs)
		existed := rerr == nil
		if rerr != nil && !os.IsNotExist(rerr) {
			res.Problems = append(res.Problems, Problem{
				Scope: p.Dir, Kind: "project", Item: rel, Error: rerr.Error(),
			})
			continue
		}
		next, changed := applyManagedBlock(string(raw), body, "")
		if changed {
			if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
				res.Problems = append(res.Problems, Problem{
					Scope: p.Dir, Kind: "project", Item: rel, Error: err.Error(),
				})
				continue
			}
			if err := atomicWriteFile(abs, []byte(next), 0o644); err != nil {
				res.Problems = append(res.Problems, Problem{
					Scope: p.Dir, Kind: "project", Item: rel, Error: err.Error(),
				})
				continue
			}
			res.Changed++
		}
		prev, hadPrev := prevByRel[rel]
		created := !existed || (hadPrev && prev.Created)
		nextRecs = append(nextRecs, ProjectInstrFile{
			Rel:      rel,
			Created:  created,
			LastHash: hashText(body),
		})
	}
	p.InstrFiles = nextRecs
}

type wantProjectSkill struct {
	name      string
	dirRel    string
	forceCopy bool
}

func (m *syncRound) syncProjectSkills(lib *Library, p *Project, skillFilter map[string]bool, res *SyncResult) {
	wanted := collectWantedProjectSkills(lib, p, skillFilter)
	var untouched, retained []string

	for _, oldRel := range p.Placed {
		skillName := filepath.Base(filepath.FromSlash(oldRel))
		if skillFilter != nil && !skillFilter[skillName] {
			untouched = append(untouched, oldRel)
			continue
		}
		if _, still := wanted[oldRel]; still {
			continue
		}
		resolved, err := procutil.ResolveWithinRoot(p.Dir, oldRel, procutil.ResolveRootOptions{
			RequireExisting:     true,
			PreserveLeafSymlink: true,
		})
		if err != nil {
			continue
		}
		if !m.isManagedSkillEntry(resolved, skillName) {
			continue
		}
		if err := removeSkillEntry(resolved); err != nil {
			res.Problems = append(res.Problems, Problem{Scope: p.Dir, Kind: "project", Item: oldRel, Error: err.Error()})
			retained = append(retained, oldRel)
		} else {
			res.Changed++
		}
	}

	madeSet := map[string]bool{}
	for _, d := range p.MadeDirs {
		madeSet[d] = true
	}
	nextPlaced := m.placeProjectSkills(p.Dir, wanted, madeSet, res)
	p.Placed = uniqueSortedStrings(append(append(nextPlaced, untouched...), retained...))
	p.MadeDirs = tidyEmptyProjectSkillDirs(p.Dir, madeSet)
}

func collectWantedProjectSkills(lib *Library, p *Project, skillFilter map[string]bool) map[string]wantProjectSkill {
	wanted := map[string]wantProjectSkill{}
	for skillName, agentIDs := range p.Skills {
		if skillFilter != nil && !skillFilter[skillName] {
			continue
		}
		for _, agentID := range agentIDs {
			dirRel := lookupProjectSkillsDir(agentID)
			if dirRel == "" {
				continue
			}
			rel := filepath.ToSlash(filepath.Join(dirRel, skillName))
			cur := wanted[rel]
			cur.name = skillName
			cur.dirRel = dirRel
			// Antigravity ignores symlinks inside <project>/.agents/skills on macOS
			if p.Copy || lib.SkillMode == "copy" || agentID == "agy" || agentID == "antigravity" {
				cur.forceCopy = true
			}
			wanted[rel] = cur
		}
	}
	return wanted
}

func (m *syncRound) placeProjectSkills(projectDir string, wanted map[string]wantProjectSkill, madeSet map[string]bool, res *SyncResult) []string {
	rels := make([]string, 0, len(wanted))
	for rel := range wanted {
		rels = append(rels, rel)
	}
	sort.Strings(rels)

	var nextPlaced []string
	for _, rel := range rels {
		w := wanted[rel]
		if err := validateSkillName(w.name); err != nil {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: err.Error()})
			continue
		}
		srcReal, srcErr := procutil.ResolveWithinRoot(m.skillsRoot(), w.name, procutil.ResolveRootOptions{RequireExisting: true})
		if srcErr != nil {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: "skill missing from library"})
			continue
		}
		if fi, err := os.Stat(srcReal); err != nil || !fi.IsDir() {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: "skill missing from library"})
			continue
		}
		src := m.skillPath(w.name)
		skillsDir, dirErr := procutil.ResolveWithinRoot(projectDir, w.dirRel)
		if dirErr != nil {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: "path escapes project root"})
			continue
		}
		abs := filepath.Join(skillsDir, w.name)
		if !procutil.HasPathPrefix(abs, skillsDir) {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: "path escapes project root"})
			continue
		}
		parentRel := filepath.ToSlash(filepath.Dir(rel))
		if _, err := os.Stat(skillsDir); os.IsNotExist(err) {
			madeSet[parentRel] = true
		}
		changed, err := m.placeSkill(src, abs, w.name, w.forceCopy)
		if err != nil {
			res.Problems = append(res.Problems, Problem{Scope: projectDir, Kind: "project", Item: rel, Error: err.Error()})
			continue
		}
		if changed {
			res.Changed++
		}
		nextPlaced = append(nextPlaced, rel)
	}
	return nextPlaced
}

func tidyEmptyProjectSkillDirs(projectDir string, madeSet map[string]bool) []string {
	var remainingMade []string
	madeList := make([]string, 0, len(madeSet))
	for d := range madeSet {
		madeList = append(madeList, d)
	}
	sort.Slice(madeList, func(i, j int) bool { return len(madeList[i]) > len(madeList[j]) })
	for _, d := range madeList {
		abs := filepath.Join(projectDir, filepath.FromSlash(d))
		entries, err := os.ReadDir(abs)
		if err == nil && len(entries) == 0 {
			_ = procutil.Remove(abs)
			parent := filepath.Dir(abs)
			if !procutil.SamePath(parent, projectDir) {
				if pe, perr := os.ReadDir(parent); perr == nil && len(pe) == 0 {
					_ = procutil.Remove(parent)
				}
			}
		} else if err == nil {
			remainingMade = append(remainingMade, d)
		}
	}
	return remainingMade
}

type projectMCPFileTarget struct {
	format  mcpFormat
	keyPath []string
	desired map[string]MCPServer
}

func (m *Manager) syncProjectMCP(lib *Library, p *Project, res *SyncResult) {
	byRel := collectProjectMCPTargets(lib, p)
	if p.WroteMCP == nil {
		p.WroteMCP = map[string][]string{}
	}
	madeSet := map[string]bool{}
	for _, f := range p.MadeFiles {
		madeSet[f] = true
	}

	rels := make([]string, 0, len(byRel))
	for rel := range byRel {
		rels = append(rels, rel)
	}
	sort.Strings(rels)

	for _, rel := range rels {
		ft := byRel[rel]
		abs := filepath.Join(p.Dir, filepath.FromSlash(rel))
		if !insideProject(p.Dir, abs) {
			res.Problems = append(res.Problems, Problem{Scope: p.Dir, Kind: "project", Item: rel, Error: "path escapes project root"})
			continue
		}
		_, statErr := os.Stat(abs)
		existed := statErr == nil
		owned := map[string]bool{}
		for _, n := range p.WroteMCP[rel] {
			owned[n] = true
		}
		fileRes, err := m.syncMCPFile(abs, ft.format, ft.desired, owned, false, mcpSyncOpts{keyPath: ft.keyPath})
		if err != nil {
			res.Problems = append(res.Problems, Problem{Scope: p.Dir, Kind: "project", Item: rel, Error: err.Error()})
			continue
		}
		for _, c := range fileRes.conflicts {
			res.Problems = append(res.Problems, newUnmanagedMCPProblem(p.Dir, "project", nil, c))
		}
		written, changed := fileRes.written, fileRes.changed
		if changed {
			res.Changed++
		}
		if !existed && len(written) > 0 {
			madeSet[rel] = true
		}
		if len(written) > 0 {
			p.WroteMCP[rel] = written
		} else {
			delete(p.WroteMCP, rel)
			if madeSet[rel] && isEmptyMCPFile(abs) {
				_ = procutil.Remove(abs)
				delete(madeSet, rel)
			}
		}
	}

	var nextMade []string
	for f := range madeSet {
		nextMade = append(nextMade, f)
	}
	sort.Strings(nextMade)
	p.MadeFiles = nextMade
}

func collectProjectMCPTargets(lib *Library, p *Project) map[string]*projectMCPFileTarget {
	serverByName := map[string]MCPServer{}
	for _, s := range lib.MCP {
		if !s.Disabled {
			serverByName[s.Name] = s
		}
	}
	byRel := map[string]*projectMCPFileTarget{}
	for srvName, agentIDs := range p.Servers {
		srv, ok := serverByName[srvName]
		if !ok {
			continue
		}
		for _, agentID := range agentIDs {
			spec, ok := lookupProjectMCPFile(agentID)
			if !ok {
				continue
			}
			ft, exists := byRel[spec.Rel]
			if !exists {
				ft = &projectMCPFileTarget{format: spec.Format, keyPath: spec.KeyPath, desired: map[string]MCPServer{}}
				byRel[spec.Rel] = ft
			}
			ft.desired[srvName] = srv
		}
	}
	for rel := range p.WroteMCP {
		if _, ok := byRel[rel]; !ok {
			fmtKind, kp := inferProjectMCPTarget(rel)
			byRel[rel] = &projectMCPFileTarget{format: fmtKind, keyPath: kp, desired: map[string]MCPServer{}}
		}
	}
	return byRel
}

func inferProjectMCPTarget(rel string) (mcpFormat, []string) {
	for _, spec := range projectMCPFiles {
		if spec.Rel == rel {
			return spec.Format, nil
		}
	}
	for _, sp := range snapshotPluginTargets() {
		if strings.TrimSpace(sp.ProjectMCPPath) == rel {
			kp := sp.ProjectMCPKeyPath
			if len(kp) == 0 {
				kp = sp.MCPKeyPath
			}
			if f := mcpFormat(strings.TrimSpace(sp.ProjectMCPFormat)); f != "" {
				return f, append([]string(nil), kp...)
			}
			if f := mcpFormat(strings.TrimSpace(sp.MCPFormat)); f != "" {
				return f, append([]string(nil), kp...)
			}
			return fmtClaude, append([]string(nil), kp...)
		}
	}
	if strings.HasSuffix(rel, ".toml") {
		return fmtCodex, nil
	}
	return fmtClaude, nil
}

func isEmptyMCPFile(path string) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	s := strings.TrimSpace(string(b))
	if s == "" || s == "{}" {
		return true
	}
	var root map[string]any
	if err := json.Unmarshal(b, &root); err != nil {
		return false
	}
	return isEmptyJSONMap(root)
}

func isEmptyJSONMap(m map[string]any) bool {
	for _, v := range m {
		sub, ok := v.(map[string]any)
		if !ok || !isEmptyJSONMap(sub) {
			return false
		}
	}
	return true
}

func (m *Manager) removeProject(lib *Library, dir string) (SyncResult, error) {
	dir = filepath.Clean(dir)
	idx := -1
	for i, p := range lib.Projects {
		if sameCanonicalProjectPath(p.Dir, dir) {
			idx = i
			break
		}
	}
	if idx < 0 {
		return SyncResult{}, fmt.Errorf("project %q not found", dir)
	}
	p := lib.Projects[idx]
	// Clear desired entries and run one cleanup sync pass so all placed files & exclude blocks are removed safely.
	p.Instr = ""
	p.InstrAgents = nil
	p.Skills = nil
	p.Servers = nil
	res := SyncResult{}
	if _, err := procutil.ValidateLocalDir(p.Dir, procutil.LocalDirOptions{Stat: libraryPathStat}); err == nil {
		m.syncProject(lib, p, &res)
	}
	lib.Projects = slices.Delete(lib.Projects, idx, idx+1)
	return res, nil
}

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
