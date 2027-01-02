package library

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	maxSkillDigestFiles  = 200
	maxSkillDigestBytes  = 4 << 20
	maxSkillPreviewBytes = 64 << 10
	maxSkillPreviewFiles = 100
)

type discoveredSkillEntry struct {
	name         string
	group        *skillDirGroup
	path         string
	resolvedPath string
	digest       skillDigestResult
}

func resolveSkillDirPath(path string) string {
	cur := filepath.Clean(path)
	for i := 0; i < 8; i++ {
		target, isLink := procutil.ReadLink(cur)
		if !isLink || target == "" {
			break
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(cur), target)
		}
		next := filepath.Clean(target)
		if next == cur {
			break
		}
		cur = next
	}
	if resolved, err := procutil.EvalPath(cur); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	return cur
}

// isSkillFileContained checks that filePath (after resolving any symlink) stays strictly inside rootDir.
func isSkillFileContained(rootDir, filePath string) bool {
	fi, err := os.Lstat(filePath)
	if err != nil {
		return false
	}
	resolvedRoot := resolveSkillDirPath(rootDir)
	if !procutil.IsLinkInfo(fi) {
		return true
	}
	resolvedFile, err := procutil.EvalPath(filePath)
	if err != nil || resolvedFile == "" {
		return false
	}
	return procutil.HasPathPrefix(filepath.Clean(resolvedFile), resolvedRoot)
}

func hasValidSkillMD(dir string) bool {
	mdPath := filepath.Join(dir, "SKILL.md")
	fi, err := os.Lstat(mdPath)
	return err == nil && !fi.IsDir() && isSkillFileContained(dir, mdPath)
}

func (m *Manager) discoverSkillEntries(targets []*Target) map[string][]discoveredSkillEntry {
	byName := map[string][]discoveredSkillEntry{}
	for _, g := range groupSkillTargets(targets) {
		entries, err := os.ReadDir(g.primary.SkillsDir)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			name := ent.Name()
			if strings.HasPrefix(name, ".") || validateSkillName(name) != nil {
				continue
			}
			full := filepath.Join(g.primary.SkillsDir, name)
			fi, serr := os.Stat(full)
			if serr != nil || !fi.IsDir() {
				continue
			}
			if m.isManagedSkillEntry(full, name) {
				continue
			}
			resolved := resolveSkillDirPath(full)
			// Skip plain directories with no SKILL.md; keep symlinked SKILL.md so preview can explicitly reject escapes.
			if _, lerr := os.Lstat(filepath.Join(resolved, "SKILL.md")); os.IsNotExist(lerr) {
				continue
			}
			byName[name] = append(byName[name], discoveredSkillEntry{
				name:         name,
				group:        g,
				path:         full,
				resolvedPath: resolved,
			})
		}
	}
	return byName
}

func (m *Manager) discoverSkillGroups(lib *Library, targets []*Target) []DiscoveredSkillGroup {
	libByName := make(map[string]Skill, len(lib.Skills))
	for _, sk := range lib.Skills {
		libByName[sk.Name] = sk
	}

	byName := m.discoverSkillEntries(targets)
	var groups []DiscoveredSkillGroup

	for name, entries := range byName {
		_, inLib := libByName[name]
		if inLib {
			libDir := m.skillPath(name)
			libResolved := resolveSkillDirPath(libDir)
			var differing []discoveredSkillEntry
			for _, e := range entries {
				if procutil.SamePath(e.resolvedPath, libResolved) {
					continue
				}
				e.digest = m.skillDirDigestCached(e.resolvedPath)
				differing = append(differing, e)
			}
			if len(differing) == 0 {
				continue
			}
			libDigest := m.skillDirDigestCached(libResolved)
			var finalDiff []discoveredSkillEntry
			for _, e := range differing {
				if e.digest.incomplete || libDigest.incomplete || e.digest.id != libDigest.id {
					finalDiff = append(finalDiff, e)
				}
			}
			if len(finalDiff) == 0 {
				continue
			}
			groups = append(groups, m.buildDiscoveredSkillGroup(name, finalDiff, libResolved, &libDigest))
			continue
		}

		m.populateEntryDigests(entries, false)
		groups = append(groups, m.buildDiscoveredSkillGroup(name, entries, "", nil))
	}

	sort.Slice(groups, func(i, j int) bool {
		if groups[i].InLibrary != groups[j].InLibrary {
			return !groups[i].InLibrary
		}
		return groups[i].Name < groups[j].Name
	})
	return groups
}

func (m *Manager) populateEntryDigests(entries []discoveredSkillEntry, bypassCache bool) {
	if len(entries) == 0 {
		return
	}
	byPhysical := map[string]skillDigestResult{}
	for i := range entries {
		key := procutil.PathKey(entries[i].resolvedPath)
		if d, ok := byPhysical[key]; ok {
			entries[i].digest = d
			continue
		}
		var d skillDigestResult
		if bypassCache {
			d = computeSkillDirDigest(entries[i].resolvedPath)
		} else {
			d = m.skillDirDigestCached(entries[i].resolvedPath)
		}
		byPhysical[key] = d
		entries[i].digest = d
	}
}

func (m *Manager) buildDiscoveredSkillGroup(name string, entries []discoveredSkillEntry, libDir string, libDigest *skillDigestResult) DiscoveredSkillGroup {
	grp := DiscoveredSkillGroup{
		Name:      name,
		InLibrary: libDigest != nil,
		Agents:    []string{},
		Variants:  []DiscoveredSkillVariant{},
	}
	byID := map[string]*DiscoveredSkillVariant{}
	var order []string
	allAgents := map[string]bool{}

	if libDigest != nil {
		_, desc, hasMD := m.readSkillMetaCached(libDir)
		v := DiscoveredSkillVariant{
			ID:                libDigest.id,
			Agents:            []string{},
			Description:       desc,
			HasSkillMD:        hasMD,
			FileCount:         libDigest.fileCount,
			TotalBytes:        libDigest.totalBytes,
			CompareIncomplete: libDigest.incomplete,
			SameAsLibrary:     true,
		}
		byID[v.ID] = &v
		order = append(order, v.ID)
		if libDigest.incomplete {
			grp.CompareIncomplete = true
		}
	}

	for _, e := range entries {
		agentID := e.group.primary.ID
		allAgents[agentID] = true
		v, ok := byID[e.digest.id]
		if !ok {
			_, desc, hasMD := m.readSkillMetaCached(e.resolvedPath)
			nv := DiscoveredSkillVariant{
				ID:                e.digest.id,
				Agents:            []string{},
				Description:       desc,
				HasSkillMD:        hasMD,
				FileCount:         e.digest.fileCount,
				TotalBytes:        e.digest.totalBytes,
				CompareIncomplete: e.digest.incomplete,
			}
			byID[nv.ID] = &nv
			v = byID[nv.ID]
			order = append(order, nv.ID)
		}
		if !slices.Contains(v.Agents, agentID) {
			v.Agents = append(v.Agents, agentID)
		}
		if e.digest.incomplete {
			grp.CompareIncomplete = true
		}
	}

	for _, id := range order {
		v := byID[id]
		if v.Agents == nil {
			v.Agents = []string{}
		}
		sort.Strings(v.Agents)
		grp.Variants = append(grp.Variants, *v)
	}
	for id := range allAgents {
		grp.Agents = append(grp.Agents, id)
	}
	sort.Strings(grp.Agents)
	if libDigest != nil {
		grp.HasDiff = true
	} else {
		grp.HasDiff = len(grp.Variants) > 1
	}
	return grp
}

func (m *Manager) findDiscoveredSkillEntries(targets []*Target, name string, bypassCache bool) ([]discoveredSkillEntry, error) {
	byName := m.discoverSkillEntries(targets)
	entries := byName[name]
	if len(entries) == 0 {
		return nil, fmt.Errorf("discovered skill %q not found", name)
	}
	m.populateEntryDigests(entries, bypassCache)
	return entries, nil
}

func matchSkillEntry(entries []discoveredSkillEntry, agentID, variantID string) (*discoveredSkillEntry, error) {
	for i := range entries {
		e := &entries[i]
		matchesAgent := e.group.primary.ID == agentID || slices.ContainsFunc(e.group.members, func(t *Target) bool { return t.ID == agentID })
		if matchesAgent && e.digest.id == variantID {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("selected variant %q for skill not found in agent %q (config may have changed; refresh and retry)", variantID, agentID)
}

// GetDiscoveredSkillPreview reads SKILL.md and a bounded file list for an external discovered skill.
// It resolves the directory strictly from a fresh scan and rejects symlinks escaping the skill root.
func (m *Manager) GetDiscoveredSkillPreview(name, agentID, variantID string) (DiscoveredSkillPreview, error) {
	name = strings.TrimSpace(name)
	agentID = strings.TrimSpace(agentID)
	variantID = strings.TrimSpace(variantID)
	if err := validateSkillName(name); err != nil {
		return DiscoveredSkillPreview{}, err
	}
	if agentID == "" || variantID == "" {
		return DiscoveredSkillPreview{}, errors.New("agent and variantId are required")
	}

	entries, err := m.findDiscoveredSkillEntries(m.targets(), name, true)
	if err != nil {
		return DiscoveredSkillPreview{}, err
	}
	entry, err := matchSkillEntry(entries, agentID, variantID)
	if err != nil {
		return DiscoveredSkillPreview{}, err
	}

	files := listSkillPreviewFiles(entry.resolvedPath)
	preview := DiscoveredSkillPreview{
		Name:      name,
		Agent:     entry.group.primary.ID,
		VariantID: entry.digest.id,
		Files:     files,
	}
	mdPath := filepath.Join(entry.resolvedPath, "SKILL.md")
	if _, lerr := os.Lstat(mdPath); lerr != nil {
		if os.IsNotExist(lerr) {
			return preview, nil
		}
		return DiscoveredSkillPreview{}, lerr
	}
	if !isSkillFileContained(entry.resolvedPath, mdPath) {
		return DiscoveredSkillPreview{}, errors.New("SKILL.md symlink points outside skill directory")
	}
	f, ferr := os.Open(mdPath)
	if ferr != nil {
		return DiscoveredSkillPreview{}, ferr
	}
	defer f.Close()

	buf, rerr := io.ReadAll(io.LimitReader(f, maxSkillPreviewBytes+1))
	if rerr != nil {
		return DiscoveredSkillPreview{}, rerr
	}
	preview.HasSkillMD = true
	if len(buf) > maxSkillPreviewBytes {
		buf = truncateUTF8(buf[:maxSkillPreviewBytes])
		preview.Truncated = true
	}
	preview.Content = string(buf)
	return preview, nil
}

func truncateUTF8(b []byte) []byte {
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return b
}

func listSkillPreviewFiles(root string) []string {
	files := []string{}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || p == root {
			return nil
		}
		base := d.Name()
		if d.IsDir() {
			if shouldSkipSkillEntry(base, true) {
				return filepath.SkipDir
			}
			return nil
		}
		if shouldSkipSkillEntry(base, false) {
			return nil
		}
		if len(files) >= maxSkillPreviewFiles {
			return fs.SkipAll
		}
		if rel, rerr := filepath.Rel(root, p); rerr == nil {
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	sort.Strings(files)
	return files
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

	var res SkillTakeoverResult
	err := m.withLockedLibrary(func(lib *Library, isFresh bool) error {
		var tErr error
		res, tErr = m.takeoverDiscoveredSkillLocked(lib, isFresh, name, sourceAgent, variantID, selected)
		return tErr
	})
	return res, err
}

func (m *Manager) takeoverDiscoveredSkillLocked(lib *Library, isFresh bool, name, sourceAgent, variantID string, selected []string) (SkillTakeoverResult, error) {
	if slices.ContainsFunc(lib.Skills, func(s Skill) bool { return s.Name == name }) {
		return SkillTakeoverResult{}, fmt.Errorf("skill %q already exists in library; local diff view is read-only", name)
	}

	targets := m.targets()
	entries, err := m.findDiscoveredSkillEntries(targets, name, true)
	if err != nil {
		return SkillTakeoverResult{}, err
	}
	sourceEntry, err := matchSkillEntry(entries, sourceAgent, variantID)
	if err != nil {
		return SkillTakeoverResult{}, err
	}
	if sourceEntry.digest.incomplete {
		return SkillTakeoverResult{}, fmt.Errorf("skill %q in %q exceeded comparison limits and cannot be auto-adopted", name, sourceAgent)
	}
	if !hasValidSkillMD(sourceEntry.resolvedPath) {
		return SkillTakeoverResult{}, fmt.Errorf("skill %q in %q is missing a valid SKILL.md", name, sourceAgent)
	}

	// Validate every selected target belongs to the real discovered scope and is within limits.
	targetGroups, err := validateDiscoveredSkillTargets(entries, name, selected)
	if err != nil {
		return SkillTakeoverResult{}, err
	}

	// Copy chosen variant into library root atomically.
	if err := os.MkdirAll(m.skillsRoot(), 0o755); err != nil {
		return SkillTakeoverResult{}, err
	}
	libDst := m.skillPath(name)
	tmpLib := libDst + ".tmp-" + generateShortID()
	if err := copyDirContents(sourceEntry.resolvedPath, tmpLib); err != nil {
		_ = removeAllForce(tmpLib)
		return SkillTakeoverResult{}, fmt.Errorf("copy skill to library: %w", err)
	}
	if err := procutil.RenameWithRetry(tmpLib, libDst); err != nil {
		_ = removeAllForce(tmpLib)
		return SkillTakeoverResult{}, fmt.Errorf("place skill in library: %w", err)
	}

	_, desc, _ := readSkillMeta(libDst)
	lib.Skills = append(lib.Skills, Skill{
		Name:        name,
		Description: desc,
		Agents:      selected,
		AllAgents:   false,
		Source:      "local",
		UpdatedAt:   time.Now().UTC().Format(time.RFC3339),
	})
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		_ = removeAllForce(libDst)
		return SkillTakeoverResult{}, err
	}

	res := SkillTakeoverResult{
		Name: name,
		Sync: SyncResult{SyncedAt: time.Now().UTC()},
	}
	copyMode := lib.SkillMode == "copy"
	backupRoot := m.backupRootDir()
	var backedUp []*SkillBackup

	for _, g := range targetGroups {
		backup, prob := m.takeoverSkillGroup(g, name, libDst, backupRoot, copyMode)
		if prob != nil {
			if res.Failed == nil {
				res.Failed = map[string]string{}
			}
			res.Failed[g.primary.ID] = prob.Error
			res.Sync.Problems = append(res.Sync.Problems, *prob)
			continue
		}
		res.Sync.Changed++
		res.Agents = append(res.Agents, g.primary.ID)
		if backup != nil {
			backedUp = append(backedUp, backup)
		}
		for _, member := range g.members {
			if lib.Applied == nil {
				lib.Applied = map[string]Applied{}
			}
			ap := lib.Applied[member.ID]
			if !slices.Contains(ap.Skills, name) {
				ap.Skills = append(ap.Skills, name)
				sort.Strings(ap.Skills)
				lib.Applied[member.ID] = ap
			}
		}
	}

	sort.Strings(res.Agents)
	if len(backedUp) > 0 {
		res.BackupDir = backupRoot
	}
	if err := m.saveLocked(lib); err != nil {
		rollbackErr := rollbackSkillTakeover(libDst, backedUp, targetGroups, name)
		if rollbackErr != nil {
			return res, fmt.Errorf("save library failed: %w (rollback partial: %v; backups kept at %s)", err, rollbackErr, backupRoot)
		}
		return res, fmt.Errorf("save library failed (rolled back): %w", err)
	}
	m.mergeSkillTakeoverProblems(name, targetGroups, res.Sync.Problems)
	return res, nil
}

// mergeSkillTakeoverProblems replaces only the scoped skill alerts for the taken-over
// skill and its target agents, keeping unrelated global/library alerts intact.
func (m *Manager) mergeSkillTakeoverProblems(name string, groups []*skillDirGroup, fresh []Problem) {
	scope := map[string]bool{}
	for _, g := range groups {
		scope[g.primary.ID] = true
		for _, id := range g.memberIDs() {
			if id != "" {
				scope[id] = true
			}
		}
	}
	m.mergeScopedProblemsLocked(scope, "skill", name, fresh)
}

func validateDiscoveredSkillTargets(entries []discoveredSkillEntry, name string, selected []string) ([]*skillDirGroup, error) {
	byAgent := map[string]discoveredSkillEntry{}
	for _, e := range entries {
		byAgent[e.group.primary.ID] = e
		for _, m := range e.group.members {
			byAgent[m.ID] = e
		}
	}
	seenGroup := map[string]bool{}
	var groups []*skillDirGroup
	for _, id := range selected {
		ent, ok := byAgent[id]
		if !ok {
			return nil, fmt.Errorf("target agent %q does not have discovered skill %q", id, name)
		}
		if ent.digest.incomplete {
			return nil, fmt.Errorf("target agent %q copy of skill %q exceeded comparison limits and cannot be auto-replaced", id, name)
		}
		if !hasValidSkillMD(ent.resolvedPath) {
			return nil, fmt.Errorf("target agent %q copy of skill %q is missing a valid SKILL.md", id, name)
		}
		gKey := procutil.PathKey(ent.group.primary.SkillsDir)
		if !seenGroup[gKey] {
			seenGroup[gKey] = true
			groups = append(groups, ent.group)
		}
	}
	if len(groups) == 0 {
		return nil, errors.New("at least one valid target agent must be selected")
	}
	return groups, nil
}

func rollbackSkillTakeover(libDst string, backedUp []*SkillBackup, targetGroups []*skillDirGroup, name string) error {
	var errs []string
	groupByID := map[string]*skillDirGroup{}
	for _, g := range targetGroups {
		groupByID[g.primary.ID] = g
	}
	for _, b := range backedUp {
		g := groupByID[b.Agent]
		if g == nil {
			continue
		}
		dst := filepath.Join(g.primary.SkillsDir, name)
		contentSrc := filepath.Join(b.Path, skillBackupContentDir)
		linkFile := filepath.Join(b.Path, skillBackupLinkFile)
		if rawLink, err := os.ReadFile(linkFile); err == nil {
			target := strings.TrimSpace(string(rawLink))
			_ = removeSkillEntry(dst)
			if lerr := linkSkillDirFn(target, dst); lerr != nil {
				errs = append(errs, fmt.Sprintf("%s: %v", b.Agent, lerr))
			}
			continue
		}
		if _, err := os.Stat(contentSrc); err == nil {
			tmp := filepath.Join(filepath.Dir(dst), ".clowder-restore-"+name+"-"+generateShortID())
			if cerr := copyTreeRaw(contentSrc, tmp); cerr != nil {
				_ = removeAllForce(tmp)
				errs = append(errs, fmt.Sprintf("%s: %v", b.Agent, cerr))
				continue
			}
			_ = removeSkillEntry(dst)
			if rerr := procutil.RenameWithRetry(tmp, dst); rerr != nil {
				_ = removeAllForce(tmp)
				errs = append(errs, fmt.Sprintf("%s: %v", b.Agent, rerr))
			}
		}
	}
	if err := removeAllForce(libDst); err != nil {
		errs = append(errs, fmt.Sprintf("library: %v", err))
	}
	if len(errs) > 0 {
		return errors.New(strings.Join(errs, "; "))
	}
	return nil
}

func copyTreeRaw(src, dst string) error {
	var links []backupLinkRecord
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	return copyTreeRawRecursive(src, src, dst, &links)
}
