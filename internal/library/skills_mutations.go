package library

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type builtinSkillSpec struct {
	name string
	src  fs.FS
}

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

// SyncBuiltinSkills seeds each bundled skill once and refreshes only owned copies.
func (m *Manager) SyncBuiltinSkills() (res SyncResult, err error) {
	err = m.withLockedLibrary(func(lib *Library, fresh bool) (lockErr error) {
		specs := m.builtinSkills
		if specs == nil {
			src, sErr := fs.Sub(clowder.EmbeddedBuiltinSkills, ".agents/skills/rsi-evolution")
			if sErr != nil {
				return sErr
			}
			specs = []builtinSkillSpec{{"rsi-evolution", src}}
		}
		seeded := len(lib.SeededBuiltinSkills)
		var changed, created []string
		defer func() {
			for _, dir := range created {
				lockErr = errors.Join(lockErr, removeAllForce(dir))
			}
		}()
		for _, spec := range specs {
			name, src := spec.name, spec.src
			dst, source := m.skillPath(name), "builtin:"+name
			sk := findSkillByName(lib, name)
			first := !slices.Contains(lib.SeededBuiltinSkills, name)
			if first {
				lib.SeededBuiltinSkills = append(lib.SeededBuiltinSkills, name)
				if sk != nil {
					continue
				}
				if _, sErr := os.Lstat(dst); sErr == nil {
					continue
				} else if !os.IsNotExist(sErr) {
					return sErr
				}
				lib.Skills = append(lib.Skills, Skill{Name: name, Source: source, AllAgents: true, Agents: []string{}})
				sk = &lib.Skills[len(lib.Skills)-1]
			} else if sk == nil || sk.Source != source || sk.PluginID != "" {
				continue // Deleted or taken over by the user or a plugin.
			}
			b, rErr := fs.ReadFile(src, "SKILL.md")
			if rErr != nil {
				return rErr
			}
			_, desc, _ := parseSkillMeta(b)
			same, mErr := skillDirsMatch(src, dst)
			if mErr != nil {
				return mErr
			}
			if same && sk.Description == desc {
				continue
			}
			if rErr := m.replaceSkillDirWith(dst, name, func(stage string) error { return os.CopyFS(stage, src) }); rErr != nil {
				return rErr
			}
			if first {
				created = append(created, dst)
			}
			sk.Description, sk.UpdatedAt = desc, time.Now().UTC().Format(time.RFC3339)
			changed = append(changed, name)
		}
		if len(changed) == 0 && len(lib.SeededBuiltinSkills) == seeded {
			return nil
		}
		if mErr := m.materializeFreshBuiltinsLocked(lib, fresh); mErr != nil {
			return mErr
		}
		if len(lib.SeededBuiltinSkills) != seeded {
			if sErr := m.saveLocked(lib); sErr != nil {
				return sErr
			}
			created = nil // Ownership is durable before any CLI receives the skill.
		}
		if len(changed) == 0 {
			return nil
		}
		res = m.newSyncRound().syncWithOptions(lib, m.targets(), syncOptions{skipInstr: true, skipMCP: true, skillNames: changed, refresh: true})
		return m.saveLocked(lib)
	})
	return res, err
}

type preparedSkillImport struct {
	cand         stagedSkillCandidate
	dst          string
	stageDir     string
	oldDir       string
	existsOnDisk bool
	swapped      bool
}

func (m *Manager) ImportSkills(ctx context.Context, source string, agents []string, all bool) ([]Skill, SyncResult, error) {
	return m.ImportSkillsWithReplace(ctx, source, agents, all, nil)
}

// ImportSkillsWithReplace imports skills from source after checking for existing names in the
// library under m.mu. Existing skills require explicit authorization in replaceNames, are backed
// up losslessly before swap, and preserve their existing Agents/AllAgents distribution scope.
func (m *Manager) ImportSkillsWithReplace(ctx context.Context, source string, agents []string, all bool, replaceNames []string) ([]Skill, SyncResult, error) {
	cleanedAgents := resourceAgents(agents, all)
	candidates, cleanup, err := m.prepareSkillImport(ctx, source)
	if err != nil {
		return nil, SyncResult{}, err
	}
	if cleanup != nil {
		defer cleanup()
	}
	if err := checkBatchDuplicateSkillNames(candidates); err != nil {
		return nil, SyncResult{}, err
	}

	replaceSet := buildReplaceSet(replaceNames)

	m.mu.Lock()
	defer m.mu.Unlock()
	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return nil, SyncResult{}, err
	}
	existingByName, err := m.checkExistingSkillConflicts(lib, candidates, replaceSet)
	if err != nil {
		return nil, SyncResult{}, err
	}
	prepared, err := m.prepareImportBatch(candidates)
	if err != nil {
		return nil, SyncResult{}, err
	}
	if err := commitImportBatch(prepared); err != nil {
		return nil, SyncResult{}, err
	}
	imported := applyImportedSkillsMetadata(lib, prepared, existingByName, cleanedAgents, all)
	if err := m.persistImportBatchLocked(lib, isFresh, prepared); err != nil {
		return imported, SyncResult{}, err
	}
	for i := range prepared {
		if prepared[i].oldDir != "" {
			_ = removeAllForce(prepared[i].oldDir)
		}
	}
	importedNames := make([]string, 0, len(imported))
	for _, sk := range imported {
		importedNames = append(importedNames, sk.Name)
	}
	res := m.newSyncRound().syncWithOptions(lib, m.targets(), syncSkillsScope(importedNames...))
	return imported, res, m.saveLocked(lib)
}

func buildReplaceSet(replaceNames []string) map[string]bool {
	replaceSet := make(map[string]bool, len(replaceNames))
	for _, n := range replaceNames {
		n = strings.TrimSpace(n)
		if n != "" {
			replaceSet[n] = true
		}
	}
	return replaceSet
}

func checkBatchDuplicateSkillNames(candidates []stagedSkillCandidate) error {
	seen := make(map[string]string, len(candidates))
	for _, cand := range candidates {
		if prevDir, dup := seen[cand.Name]; dup {
			return fmt.Errorf("duplicate skill name %q in import batch (%s and %s)", cand.Name, prevDir, cand.SrcDir)
		}
		seen[cand.Name] = cand.SrcDir
	}
	return nil
}

func (m *Manager) checkExistingSkillConflicts(lib *Library, candidates []stagedSkillCandidate, replaceSet map[string]bool) (map[string]int, error) {
	existingByName := make(map[string]int, len(lib.Skills))
	for i := range lib.Skills {
		existingByName[lib.Skills[i].Name] = i
	}
	var conflicts []string
	for _, cand := range candidates {
		_, inLib := existingByName[cand.Name]
		_, onDiskErr := os.Lstat(m.skillPath(cand.Name))
		if (inLib || onDiskErr == nil) && !replaceSet[cand.Name] {
			conflicts = append(conflicts, cand.Name)
		}
	}
	if len(conflicts) > 0 {
		return nil, &SkillExistsError{Existing: uniqueSortedStrings(conflicts)}
	}
	return existingByName, nil
}

func (m *Manager) prepareImportBatch(candidates []stagedSkillCandidate) ([]preparedSkillImport, error) {
	if err := os.MkdirAll(m.skillsRoot(), 0o755); err != nil {
		return nil, err
	}
	prepared := make([]preparedSkillImport, 0, len(candidates))
	var backupRoot string
	for _, cand := range candidates {
		dst := m.skillPath(cand.Name)
		_, onDiskErr := os.Lstat(dst)
		existsOnDisk := onDiskErr == nil
		if existsOnDisk {
			if backupRoot == "" {
				backupRoot = m.backupRootDir()
			}
			backupDst := filepath.Join(backupRoot, "library-skills", cand.Name)
			if err := backupTreeRaw(dst, backupDst); err != nil {
				cleanupImportStages(prepared)
				return nil, fmt.Errorf("backup existing library skill %s: %w", cand.Name, err)
			}
		}
		stageDir := filepath.Join(m.skillsRoot(), ".clowder-stage-"+cand.Name+"-"+generateShortID())
		if err := copyDirContents(cand.SrcDir, stageDir); err != nil {
			_ = removeAllForce(stageDir)
			cleanupImportStages(prepared)
			return nil, fmt.Errorf("copy skill %s: %w", cand.Name, err)
		}
		oldDir := ""
		if existsOnDisk {
			oldDir = filepath.Join(m.skillsRoot(), ".clowder-old-"+cand.Name+"-"+generateShortID())
		}
		prepared = append(prepared, preparedSkillImport{
			cand:         cand,
			dst:          dst,
			stageDir:     stageDir,
			oldDir:       oldDir,
			existsOnDisk: existsOnDisk,
		})
	}
	return prepared, nil
}

func commitImportBatch(prepared []preparedSkillImport) error {
	for i := range prepared {
		p := &prepared[i]
		if p.existsOnDisk {
			if err := procutil.RenameWithRetry(p.dst, p.oldDir); err != nil {
				return wrapRollbackErr(fmt.Errorf("replace library skill %s: %w", p.cand.Name, err), prepared)
			}
		}
		if err := procutil.RenameWithRetry(p.stageDir, p.dst); err != nil {
			var extra []string
			if p.existsOnDisk {
				if rErr := procutil.RenameWithRetry(p.oldDir, p.dst); rErr != nil {
					extra = append(extra, fmt.Sprintf("restore %s: %v", p.cand.Name, rErr))
				}
			}
			rbErrs := append(extra, rollbackImportSwaps(prepared)...)
			cleanupImportStages(prepared)
			if len(rbErrs) > 0 {
				return fmt.Errorf("commit library skill %s: %w (rollback issues: %s)", p.cand.Name, err, strings.Join(rbErrs, "; "))
			}
			return fmt.Errorf("commit library skill %s: %w", p.cand.Name, err)
		}
		p.swapped = true
	}
	return nil
}

func (m *Manager) persistImportBatchLocked(lib *Library, isFresh bool, prepared []preparedSkillImport) error {
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return wrapRollbackErr(err, prepared)
	}
	if err := m.saveLocked(lib); err != nil {
		return wrapRollbackErr(err, prepared)
	}
	return nil
}

func wrapRollbackErr(base error, prepared []preparedSkillImport) error {
	rbErrs := rollbackImportSwaps(prepared)
	cleanupImportStages(prepared)
	if len(rbErrs) > 0 {
		return fmt.Errorf("%w (rollback issues: %s)", base, strings.Join(rbErrs, "; "))
	}
	return base
}

func cleanupImportStages(prepared []preparedSkillImport) {
	for i := range prepared {
		if prepared[i].stageDir != "" {
			_ = removeAllForce(prepared[i].stageDir)
		}
	}
}

func rollbackImportSwaps(prepared []preparedSkillImport) []string {
	var errs []string
	for i := len(prepared) - 1; i >= 0; i-- {
		p := &prepared[i]
		if !p.swapped {
			continue
		}
		if err := procutil.RenameWithRetry(p.dst, p.stageDir); err != nil {
			errs = append(errs, fmt.Sprintf("revert %s: %v", p.cand.Name, err))
			continue
		}
		if p.existsOnDisk && p.oldDir != "" {
			if err := procutil.RenameWithRetry(p.oldDir, p.dst); err != nil {
				errs = append(errs, fmt.Sprintf("restore %s: %v", p.cand.Name, err))
				continue
			}
		}
		p.swapped = false
	}
	return errs
}

func applyImportedSkillsMetadata(
	lib *Library,
	prepared []preparedSkillImport,
	existingByName map[string]int,
	cleanedAgents []string,
	all bool,
) []Skill {
	now := time.Now().UTC().Format(time.RFC3339)
	imported := make([]Skill, 0, len(prepared))
	for i := range prepared {
		cand := prepared[i].cand
		if idx, inLib := existingByName[cand.Name]; inLib {
			// Preserve existing distribution scope when re-importing an existing skill.
			lib.Skills[idx].Description = cand.Description
			lib.Skills[idx].Source = cand.Source
			lib.Skills[idx].Subpath = cand.Subpath
			lib.Skills[idx].UpdatedAt = now
			imported = append(imported, lib.Skills[idx])
			continue
		}
		sk := Skill{
			Name:        cand.Name,
			Description: cand.Description,
			Agents:      append([]string(nil), cleanedAgents...),
			AllAgents:   all,
			Source:      cand.Source,
			Subpath:     cand.Subpath,
			UpdatedAt:   now,
		}
		lib.Skills = append(lib.Skills, sk)
		imported = append(imported, sk)
	}
	return imported
}

func newUnmanagedProblem(g *skillDirGroup, name, dst, msg string) Problem {
	return Problem{
		Scope:  g.primary.ID,
		Kind:   "skill",
		Item:   name,
		Code:   ProblemCodeSkillUnmanaged,
		Path:   dst,
		Agents: nonNilStrings(g.memberIDs()),
		Error:  msg,
	}
}

// ResolveSkillConflicts resolves multiple unmanaged skill conflicts in a single lock,
// with one full sync pass and strict two-phase persistence to prevent problem drift.
func (m *Manager) ResolveSkillConflicts(action string, items []SkillConflictItem) ([]SkillBackup, []SkillConflictResolution, SyncResult, error) {
	action = strings.TrimSpace(action)
	if action != SkillResolveActionTakeover && action != SkillResolveActionStop {
		return nil, nil, SyncResult{}, &SkillResolveBadRequestError{
			Err: fmt.Errorf("invalid resolve action %q (expected %q or %q)", action, SkillResolveActionTakeover, SkillResolveActionStop),
		}
	}
	if len(items) == 0 {
		return nil, nil, SyncResult{}, &SkillResolveBadRequestError{
			Err: errors.New("at least one conflict item is required"),
		}
	}
	for _, item := range items {
		if err := validateSkillName(item.Name); err != nil {
			return nil, nil, SyncResult{}, &SkillResolveBadRequestError{Err: err}
		}
		if len(uniqueSortedStrings(item.Agents)) == 0 {
			return nil, nil, SyncResult{}, &SkillResolveBadRequestError{
				Err: fmt.Errorf("skill %q requires at least one agent", item.Name),
			}
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	lib, fresh, err := m.loadLocked()
	if err != nil {
		return nil, nil, SyncResult{}, err
	}
	targets := m.targets()
	groups := groupSkillTargets(targets)
	tasks, results := normalizeConflictTasks(items, buildGroupByAgent(groups))
	skills := buildSkillIndex(lib)
	if action == SkillResolveActionTakeover {
		return m.resolveTakeoverLocked(lib, fresh, targets, skills, tasks, results)
	}
	return m.resolveStopLocked(lib, fresh, targets, groups, skills, tasks, results)
}

// TakeoverDiscoveredSkill imports an unregistered external skill directory from sourceAgent
// (verifying variantID against a fresh uncached disk scan), validates every selected target
// belongs to the discovered scope and is within comparison limits, reuses takeoverSkillGroup
// for lossless backup + atomic swap, and rolls back on library.json save failure.
func (m *Manager) TakeoverDiscoveredSkill(name, sourceAgent, variantID string, targetAgents []string) (SkillTakeoverResult, error) {
	name = strings.TrimSpace(name)
	sourceAgent = strings.TrimSpace(sourceAgent)
	variantID = strings.TrimSpace(variantID)
	if err := validateSkillName(name); err != nil {
		return SkillTakeoverResult{}, err
	}
	if sourceAgent == "" || variantID == "" {
		return SkillTakeoverResult{}, errors.New("sourceAgent and variantId are required")
	}
	selected := uniqueSortedStrings(targetAgents)
	if len(selected) == 0 {
		return SkillTakeoverResult{}, errors.New("at least one target agent must be selected")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	lib, fresh, err := m.loadLocked()
	if err != nil {
		return SkillTakeoverResult{}, err
	}
	return m.takeoverDiscoveredSkillLocked(lib, fresh, name, sourceAgent, variantID, selected)
}

// TakeoverSkill backs up unmanaged skill entries for the requested agents and replaces them
// with Clowder-managed entries, then runs a single sync pass for the batch.
func (m *Manager) TakeoverSkill(name string, agents []string) ([]SkillBackup, SyncResult, error) {
	name = strings.TrimSpace(name)
	if err := validateSkillName(name); err != nil {
		return nil, SyncResult{}, err
	}
	reqAgents := uniqueSortedStrings(agents)
	if len(reqAgents) == 0 {
		return nil, SyncResult{}, errors.New("at least one agent is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	lib, isFresh, err := m.loadLocked()
	if err != nil {
		return nil, SyncResult{}, err
	}
	var backups []SkillBackup
	sk := findSkillByName(lib, name)
	if sk == nil {
		return nil, SyncResult{}, fmt.Errorf("skill %q not found", name)
	}
	src := m.skillPath(name)
	if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
		return nil, SyncResult{}, fmt.Errorf("skill %q folder missing from library", name)
	}

	targets := m.targets()
	selected, err := resolveTakeoverGroups(targets, sk, name, reqAgents)
	if err != nil {
		return backups, SyncResult{}, err
	}

	copyMode := lib.SkillMode == "copy"
	backupRoot := m.backupRootDir()
	round := m.newSyncRound()
	takeoverProblems := map[string]Problem{}
	for _, g := range selected {
		backup, prob := round.takeoverSkillGroup(g, name, src, backupRoot, copyMode)
		if prob != nil {
			takeoverProblems[g.primary.ID+"\x00"+name] = *prob
			continue
		}
		if backup != nil {
			backups = append(backups, *backup)
		}
	}

	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return backups, SyncResult{}, err
	}
	res := round.syncWithOptions(lib, targets, syncGlobalSkills(name))
	if len(takeoverProblems) > 0 {
		res.Problems = mergeTakeoverProblems(res.Problems, takeoverProblems)
		m.setProblemsLocked(res.Problems)
	}
	return backups, res, m.saveLocked(lib)
}

func findSkillByName(lib *Library, name string) *Skill {
	for i := range lib.Skills {
		if lib.Skills[i].Name == name {
			return &lib.Skills[i]
		}
	}
	return nil
}

func resolveTakeoverGroups(targets []*Target, sk *Skill, name string, reqAgents []string) ([]*skillDirGroup, error) {
	groupByAgent := map[string]*skillDirGroup{}
	for _, g := range groupSkillTargets(targets) {
		for _, member := range g.members {
			groupByAgent[member.ID] = g
		}
	}
	var selected []*skillDirGroup
	seenDir := map[string]bool{}
	for _, id := range reqAgents {
		g, ok := groupByAgent[id]
		if !ok {
			return nil, fmt.Errorf("agent %q is not installed or does not support skills", id)
		}
		key := procutil.PathKey(g.primary.SkillsDir)
		if seenDir[key] {
			continue
		}
		seenDir[key] = true
		inScope := sk.AllAgents
		if !inScope {
			for _, member := range g.members {
				if slices.Contains(sk.Agents, member.ID) {
					inScope = true
					break
				}
			}
		}
		if !inScope {
			return nil, fmt.Errorf("skill %q is not assigned to agent %q", name, id)
		}
		selected = append(selected, g)
	}
	return selected, nil
}

func (m *syncRound) takeoverSkillGroup(g *skillDirGroup, name, src, backupRoot string, copyMode bool) (*SkillBackup, *Problem) {
	dst := filepath.Join(g.primary.SkillsDir, name)
	fi, err := os.Lstat(dst)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		p := newUnmanagedProblem(g, name, dst, fmt.Sprintf("inspect failed: %v", err))
		return nil, &p
	}
	if m.isManagedSkillEntry(dst, name) {
		return nil, nil
	}

	backupDst := filepath.Join(backupRoot, "skills", g.primary.ID, name)
	linkTarget, isLink := readDirLink(dst)
	if isLink {
		if strings.TrimSpace(linkTarget) == "" {
			p := newUnmanagedProblem(g, name, dst, "backup link failed: link target is empty or unreadable")
			return nil, &p
		}
	} else if !fi.IsDir() {
		p := newUnmanagedProblem(g, name, dst, "existing entry is not a directory or link; stop distributing instead")
		return nil, &p
	}

	staged := filepath.Join(filepath.Dir(dst), ".clowder-stage-"+name+"-"+generateShortID())
	if err := m.stageSkillEntry(src, staged, copyMode); err != nil {
		p := newUnmanagedProblem(g, name, dst, fmt.Sprintf("stage managed skill failed: %v", err))
		return nil, &p
	}
	if isLink {
		if err := writeBackupLinkTarget(backupDst, linkTarget); err != nil {
			_ = removeAllForce(staged)
			p := newUnmanagedProblem(g, name, dst, fmt.Sprintf("backup link failed: %v", err))
			return nil, &p
		}
	} else if err := backupTreeRaw(dst, backupDst); err != nil {
		_ = removeAllForce(staged)
		p := newUnmanagedProblem(g, name, dst, fmt.Sprintf("backup failed: %v", err))
		return nil, &p
	}

	oldPath := filepath.Join(filepath.Dir(dst), ".clowder-old-"+name+"-"+generateShortID())
	if err := procutil.RenameWithRetry(dst, oldPath); err != nil {
		_ = removeAllForce(staged)
		p := newUnmanagedProblem(g, name, dst, fmt.Sprintf("move existing entry failed: %v", err))
		return nil, &p
	}
	if err := procutil.RenameWithRetry(staged, dst); err != nil {
		msg := fmt.Sprintf("place managed entry failed: %v", err)
		if restoreErr := procutil.RenameWithRetry(oldPath, dst); restoreErr != nil {
			msg = fmt.Sprintf("place managed entry failed: %v (rollback failed, original kept at %s: %v)", err, oldPath, restoreErr)
		}
		_ = removeAllForce(staged)
		p := newUnmanagedProblem(g, name, dst, msg)
		return nil, &p
	}
	if isLink {
		_ = procutil.Remove(oldPath)
	} else {
		_ = removeAllForce(oldPath)
	}
	return &SkillBackup{
		Agent:  g.primary.ID,
		Agents: nonNilStrings(g.memberIDs()),
		Path:   backupDst,
	}, nil
}

func mergeTakeoverProblems(current []Problem, takeoverProblems map[string]Problem) []Problem {
	merged := make([]Problem, 0, len(current)+len(takeoverProblems))
	replaced := map[string]bool{}
	for _, p := range current {
		if p.Kind == "skill" {
			key := p.Scope + "\x00" + p.Item
			if tp, ok := takeoverProblems[key]; ok {
				merged = append(merged, tp)
				replaced[key] = true
				continue
			}
		}
		merged = append(merged, p)
	}
	for key, tp := range takeoverProblems {
		if !replaced[key] {
			merged = append(merged, tp)
		}
	}
	return merged
}
