package library

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	skillCopyMarker      = ".clowder-library"
	legacyMagpieCopyMark = ".magpie-library"
	skillNameRuleHint    = "must start with an ASCII letter or digit and contain only ASCII letters, digits, '.', '-', or '_' (1-64 chars)"
)

var (
	skillNameRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	linkSkillDirFn = procutil.LinkDir
)

func validateSkillName(name string) error {
	name = strings.TrimSpace(name)
	if !skillNameRe.MatchString(name) {
		return fmt.Errorf("invalid skill name %q: skill names %s", name, skillNameRuleHint)
	}
	return nil
}

func (m *Manager) skillsRoot() string {
	return filepath.Join(m.dir, "skills")
}

func (m *Manager) skillPath(name string) string {
	return filepath.Join(m.skillsRoot(), name)
}

const maxSkillMetaBytes = 16 << 10

// readSkillMeta parses YAML frontmatter name and description from SKILL.md if present.
// It rejects symlinks pointing outside skillDir and bounds reads to maxSkillMetaBytes.
func readSkillMeta(skillDir string) (name, description string, hasSkillMD bool) {
	p := filepath.Join(skillDir, "SKILL.md")
	if !isSkillFileContained(skillDir, p) {
		return "", "", false
	}
	f, err := os.Open(p)
	if err != nil {
		return "", "", false
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxSkillMetaBytes))
	if err != nil {
		return "", "", false
	}
	return parseSkillMeta(b)
}

func parseSkillMeta(b []byte) (name, description string, hasSkillMD bool) {
	hasSkillMD = true
	text := strings.ReplaceAll(string(b), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return "", firstParagraph(text), true
	}
	rest := text[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return "", firstParagraph(text), true
	}
	fm := rest[:end]
	lines := strings.Split(fm, "\n")
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "name":
			name = trimYAMLQuotes(v)
		case "description":
			if v == "|" || v == ">" || v == "|-" || v == ">-" || v == "" {
				var block []string
				for i+1 < len(lines) && (strings.HasPrefix(lines[i+1], " ") || strings.HasPrefix(lines[i+1], "\t") || strings.TrimSpace(lines[i+1]) == "") {
					i++
					trimmed := strings.TrimSpace(lines[i])
					if trimmed != "" {
						block = append(block, trimmed)
					}
				}
				description = strings.Join(block, " ")
			} else {
				description = trimYAMLQuotes(v)
			}
		}
	}
	if description == "" {
		body := strings.TrimSpace(rest[end+4:])
		description = firstParagraph(body)
	}
	return name, description, true
}

func trimYAMLQuotes(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

func firstParagraph(s string) string {
	for _, line := range strings.Split(s, "\n") {
		t := strings.TrimSpace(strings.TrimLeft(line, "#"))
		if t != "" {
			if len([]rune(t)) > 160 {
				return string([]rune(t)[:160]) + "…"
			}
			return t
		}
	}
	return ""
}

type skillDirGroup struct {
	primary *Target
	members []*Target
}

func (m *syncRound) syncSkills(lib *Library, targets []*Target, skillFilter map[string]bool, res *SyncResult) map[string]bool {
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}
	copyMode := lib.SkillMode == "copy"
	var checkedScopes map[string]bool
	for _, g := range groupSkillTargets(targets) {
		if m.syncSkillGroup(lib, g, copyMode, skillFilter, res) {
			if checkedScopes == nil {
				checkedScopes = map[string]bool{}
			}
			checkedScopes[g.primary.ID] = true
		}
	}
	return checkedScopes
}

func (g *skillDirGroup) memberIDs() []string {
	ids := make([]string, 0, len(g.members))
	for _, member := range g.members {
		ids = append(ids, member.ID)
	}
	return uniqueSortedStrings(ids)
}

func groupSkillTargets(targets []*Target) []*skillDirGroup {
	// Group installed targets by canonical skills directory so twins (agy + antigravity) sync once.
	var groups []*skillDirGroup
	byDir := map[string]*skillDirGroup{}
	for _, t := range targets {
		if !t.Installed || t.SkillsDir == "" {
			continue
		}
		key := procutil.PathKey(t.SkillsDir)
		g, ok := byDir[key]
		if !ok {
			g = &skillDirGroup{primary: t}
			byDir[key] = g
			groups = append(groups, g)
		}
		g.members = append(g.members, t)
	}
	return groups
}

func (m *syncRound) syncSkillGroup(lib *Library, g *skillDirGroup, copyMode bool, skillFilter map[string]bool, res *SyncResult) bool {
	t := g.primary
	desired := map[string]bool{}
	for _, sk := range lib.Skills {
		if skillFilter != nil && !skillFilter[sk.Name] {
			continue
		}
		for _, member := range g.members {
			if sk.AllAgents || slices.Contains(sk.Agents, member.ID) {
				desired[sk.Name] = true
				break
			}
		}
	}
	owned := map[string]bool{}
	var untouched []string
	for _, member := range g.members {
		for _, name := range lib.Applied[member.ID].Skills {
			if skillFilter != nil && !skillFilter[name] {
				untouched = append(untouched, name)
				continue
			}
			owned[name] = true
		}
	}
	if len(desired) == 0 && len(owned) == 0 {
		return false
	}
	checkedDir := false
	if len(desired) > 0 {
		checkedDir = true
		if err := ensureWritableSkillsDir(t.SkillsDir); err != nil {
			res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "skill", Item: t.SkillsDir, Error: err.Error()})
			return checkedDir
		}
	}
	var retained []string
	for name := range owned {
		if desired[name] {
			continue
		}
		dst := filepath.Join(t.SkillsDir, name)
		if m.isManagedSkillEntry(dst, name) {
			if err := removeSkillEntry(dst); err != nil {
				retained = append(retained, name)
				res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "skill", Item: name, Agents: nonNilStrings(g.memberIDs()), Error: err.Error()})
			} else {
				res.Changed++
			}
		}
	}
	placed := m.placeDesiredSkills(g, desired, copyMode, res)
	if len(untouched) > 0 {
		placed = append(placed, untouched...)
	}
	if len(retained) > 0 {
		placed = append(placed, retained...)
	}
	if len(untouched) > 0 || len(retained) > 0 {
		placed = uniqueSortedStrings(placed)
	}
	for _, member := range g.members {
		ap := lib.Applied[member.ID]
		ap.Skills = append([]string(nil), placed...)
		lib.Applied[member.ID] = ap
	}
	return checkedDir
}

func (m *syncRound) placeDesiredSkills(g *skillDirGroup, desired map[string]bool, copyMode bool, res *SyncResult) []string {
	t := g.primary
	agents := g.memberIDs()
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	var placed []string
	for _, name := range names {
		src := m.skillPath(name)
		if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
			res.Problems = append(res.Problems, Problem{Scope: t.ID, Kind: "skill", Item: name, Agents: nonNilStrings(agents), Error: "skill folder missing from library"})
			continue
		}
		changed, err := m.placeSkill(src, filepath.Join(t.SkillsDir, name), name, copyMode)
		if err != nil {
			prob := Problem{Scope: t.ID, Kind: "skill", Item: name, Agents: nonNilStrings(agents), Error: err.Error()}
			var uerr *unmanagedSkillError
			if errors.As(err, &uerr) {
				prob.Code = ProblemCodeSkillUnmanaged
				prob.Path = uerr.Path
			}
			res.Problems = append(res.Problems, prob)
			continue
		}
		if changed {
			res.Changed++
		}
		placed = append(placed, name)
	}
	return placed
}

func (m *Manager) isManagedSkillEntry(dst, name string) bool {
	if target, isLink := procutil.ReadLink(dst); isLink {
		if target == "" {
			return false
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(dst), target)
		}
		clean := filepath.Clean(target)
		if procutil.SamePath(target, m.skillPath(name)) {
			return true
		}
		// Seamless takeover of legacy .clowder-v2 and Magpie skill symlinks
		if strings.Contains(clean, filepath.Join(".clowder-v2", "library", "skills", name)) {
			return true
		}
		if m.magpieDir != "" && procutil.SamePath(target, filepath.Join(m.magpieDir, "library", "skills", name)) {
			return true
		}
		if strings.Contains(clean, filepath.Join("magpie", "library", "skills", name)) {
			return true
		}
		return false
	}
	fi, err := os.Lstat(dst)
	if err != nil {
		return false
	}
	if fi.IsDir() {
		if _, err := os.Stat(filepath.Join(dst, skillCopyMarker)); err == nil {
			return true
		}
		if _, err := os.Stat(filepath.Join(dst, legacyMagpieCopyMark)); err == nil {
			return true
		}
	}
	return false
}

// A partial removal must remain owned for retries, but never match a complete copy.
func removeSkillEntry(dst string) error {
	info, err := os.Lstat(dst)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.IsDir() && !procutil.IsLink(dst) {
		// With only .magpie-library, skillCopyMatchesHash already returns false and re-enabling recopies the skill.
		marker := filepath.Join(dst, skillCopyMarker)
		if _, err := os.Lstat(marker); err == nil {
			if err := procutil.WriteFileAtomic(marker, []byte("removing\n"), 0644); err != nil {
				return err
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		entries, err := os.ReadDir(dst)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if entry.Name() == skillCopyMarker || entry.Name() == legacyMagpieCopyMark {
				continue
			}
			if err := procutil.RemoveAll(filepath.Join(dst, entry.Name())); err != nil {
				return err
			}
		}
	}
	return procutil.RemoveAll(dst)
}

func (m *syncRound) placeSkill(src, dst, name string, asCopy bool) (bool, error) {
	if err := ensureWritableSkillsDir(filepath.Dir(dst)); err != nil {
		return false, err
	}
	fi, err := os.Lstat(dst)
	exists := err == nil
	if err != nil && !os.IsNotExist(err) {
		return false, err
	}

	if exists {
		if !m.isManagedSkillEntry(dst, name) {
			return false, &unmanagedSkillError{Path: dst}
		}
		curTarget, isLink := procutil.ReadLink(dst)
		if !asCopy && isLink {
			if curTarget != "" && procutil.SamePath(curTarget, src) {
				return false, nil
			}
			// The common link path below replaces a stale target.
		} else if !asCopy && fi.IsDir() && !isLink {
			// In link mode, encountering a managed copy (e.g. from a prior Windows fallback):
			// probe creating a sibling link first so users can switch back to links once allowed;
			// if linking still fails, reuse the copy when its hash matches to avoid full recopies.
			tmpLink := filepath.Join(filepath.Dir(dst), ".clowder-link-"+name+"-"+generateShortID())
			if lerr := linkSkillDirFn(src, tmpLink); lerr == nil {
				if rerr := removeSkillEntry(dst); rerr != nil {
					_ = procutil.Remove(tmpLink)
					return false, rerr
				}
				if rerr := procutil.RenameWithRetry(tmpLink, dst); rerr != nil {
					_ = procutil.Remove(tmpLink)
					return false, rerr
				}
				return true, nil
			}
			asCopy = true
		}
	}
	if !asCopy {
		if exists {
			if err := removeSkillEntry(dst); err != nil {
				return false, err
			}
		}
		if err := linkSkillDirFn(src, dst); err == nil {
			return true, nil
		}
		exists = false
	}
	wantHash, err := m.copyHash(src)
	if err != nil {
		return false, err
	}
	if exists {
		if _, link := procutil.ReadLink(dst); !link && fi.IsDir() && skillCopyMatchesHash(wantHash, dst) {
			return false, nil
		}
		if err := removeSkillEntry(dst); err != nil {
			return false, err
		}
	}
	if err := writeSkillCopy(src, dst, wantHash); err != nil {
		return false, err
	}
	return true, nil
}

func skillCopyMatchesHash(wantHash, dst string) bool {
	curMark, rerr := os.ReadFile(filepath.Join(dst, skillCopyMarker))
	return rerr == nil && strings.Contains(string(curMark), "hash "+wantHash)
}

func readDirLink(dir string) (string, bool) {
	return procutil.ReadLink(dir)
}

func probeDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".clowder-write-probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = procutil.Remove(name)
	return nil
}

// ensureWritableSkillsDir ensures dir exists as a writable directory.
// If dir itself is a symlink or junction pointing to a missing or unwritable target
// (for example, legacy installers linking ~/.claude/skills into read-only Program Files),
// it safely detaches only the link itself without touching the target directory and
// recreates dir as a regular writable directory. Writable user symlinks are preserved.
func ensureWritableSkillsDir(dir string) error {
	if target, isLink := readDirLink(dir); isLink {
		if err := probeDirWritable(dir); err == nil {
			return nil
		}
		if err := procutil.Remove(dir); err != nil {
			return fmt.Errorf("skills directory %s links to unwritable %q and could not be replaced: %w", dir, target, err)
		}
	}
	return os.MkdirAll(dir, 0o755)
}

// shouldSkipSkillEntry is the single ignore list shared by skill discovery, tree
// stamping, digesting, preview listing and copy/hash paths so they agree on what
// belongs to a skill's content.
func shouldSkipSkillEntry(name string, isDir bool) bool {
	switch name {
	case ".git", "node_modules":
		return isDir
	case ".DS_Store", skillCopyMarker, legacyMagpieCopyMark:
		return true
	}
	return false
}

func skillLink(path string, mode os.FileMode) (string, bool) {
	if mode&(os.ModeSymlink|os.ModeIrregular) == 0 {
		return "", false
	}
	return procutil.ReadLink(path)
}

// walkSkillContents gives hashing and copying the same logical tree, including
// linked directories. Only active ancestors count as cycles, so aliases are valid.
func walkSkillContents(root string, visit func(string, fs.DirEntry) error) error {
	// Descend through directory links under their logical relative names.
	ancestors := map[string]bool{}
	var walk func(string) error
	walk = func(dir string) error {
		real, err := procutil.EvalPath(dir)
		if err != nil {
			return err
		}
		key := procutil.PathKey(real)
		if ancestors[key] {
			return fmt.Errorf("cyclic skill directory link: %s", dir)
		}
		ancestors[key] = true
		defer delete(ancestors, key)
		return filepath.WalkDir(real, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if p == real {
				return nil
			}
			if real != dir {
				rel, err := filepath.Rel(real, p)
				if err != nil {
					return err
				}
				p = filepath.Join(dir, rel)
			}
			if shouldSkipSkillEntry(d.Name(), d.IsDir()) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if _, linked := skillLink(p, d.Type()); linked {
				info, err := os.Stat(p)
				if err != nil {
					return err
				}
				d = fs.FileInfoToDirEntry(info)
				if info.IsDir() {
					if err := visit(p, d); err != nil {
						return err
					}
					return walk(p)
				}
			}
			return visit(p, d)
		})
	}
	return walk(root)
}

func hashDir(root string) (string, error) {
	h := sha256.New()
	var files []string
	err := walkSkillContents(root, func(p string, d fs.DirEntry) error {
		if !d.IsDir() {
			files = append(files, p)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	sort.Strings(files)
	buf := make([]byte, 32*1024)
	for _, p := range files {
		rel, _ := filepath.Rel(root, p)
		_, _ = io.WriteString(h, rel+"\x00")
		f, oerr := os.Open(p)
		if oerr != nil {
			return "", oerr
		}
		_, cerr := io.CopyBuffer(h, f, buf)
		_ = f.Close()
		if cerr != nil {
			return "", cerr
		}
		_, _ = io.WriteString(h, "\x00")
	}
	return hex.EncodeToString(h.Sum(nil)[:8]), nil
}

func copyDirContents(src, dst string) error {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	return walkSkillContents(src, func(p string, d fs.DirEntry) error {
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		return copyFile(p, target, info.Mode().Perm())
	})
}

func copyFile(src, dst string, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if mode == 0 {
		mode = 0o644
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}
