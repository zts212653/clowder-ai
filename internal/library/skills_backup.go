package library

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	skillBackupLinksFile  = "links.json"
	skillBackupContentDir = "content"
	skillBackupLinkFile   = "link-target.txt"
)

type backupLinkRecord struct {
	Rel    string `json:"rel"`
	Target string `json:"target"`
}

func (m *Manager) backupRootDir() string {
	ts := time.Now().Format("2006-01-02_15-04-05")
	return filepath.Join(m.dir, "backups", ts+"-"+generateShortID())
}

// writeBackupLinkTarget records a top-level symlink or junction target without following it.
func writeBackupLinkTarget(dst, target string) error {
	if strings.TrimSpace(target) == "" {
		return errors.New("link target is empty or unreadable")
	}
	tmp := dst + ".tmp-" + generateShortID()
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		return err
	}
	content := target + "\n"
	if err := os.WriteFile(filepath.Join(tmp, skillBackupLinkFile), []byte(content), 0o600); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if err := procutil.RenameWithRetry(tmp, dst); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	return nil
}

// backupTreeRaw creates a lossless backup of a directory without filtering .git,
// hidden files, or marker files, and without following symlinks or junctions.
// Directory contents are stored under <dst>/content/ and any link metadata is
// stored at <dst>/links.json so user files are never overwritten.
// Writes to a temporary sibling directory first and atomically renames into place.
func backupTreeRaw(src, dst string) error {
	if target, isLink := readDirLink(src); isLink {
		return writeBackupLinkTarget(dst, target)
	}
	fi, err := os.Lstat(src)
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return fmt.Errorf("backup source is not a directory: %s", src)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".tmp-" + generateShortID()
	contentDst := filepath.Join(tmp, skillBackupContentDir)
	if err := os.MkdirAll(contentDst, 0o755); err != nil {
		return err
	}
	var links []backupLinkRecord
	if err := copyTreeRawRecursive(src, src, contentDst, &links); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	if len(links) > 0 {
		b, err := json.MarshalIndent(links, "", "  ")
		if err != nil {
			_ = removeAllForce(tmp)
			return err
		}
		b = append(b, '\n')
		if err := os.WriteFile(filepath.Join(tmp, skillBackupLinksFile), b, 0o600); err != nil {
			_ = removeAllForce(tmp)
			return err
		}
	}
	if err := procutil.RenameWithRetry(tmp, dst); err != nil {
		_ = removeAllForce(tmp)
		return err
	}
	return nil
}

func copyTreeRawRecursive(root, src, dst string, links *[]backupLinkRecord) error {
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		srcPath := filepath.Join(src, entry.Name())
		dstPath := filepath.Join(dst, entry.Name())
		rel, _ := filepath.Rel(root, srcPath)

		if target, isLink := readDirLink(srcPath); isLink {
			if err := os.Symlink(target, dstPath); err != nil {
				*links = append(*links, backupLinkRecord{Rel: filepath.ToSlash(rel), Target: target})
			}
			continue
		}
		fi, err := os.Lstat(srcPath)
		if err != nil {
			return err
		}
		if fi.IsDir() {
			if err := os.MkdirAll(dstPath, 0o755); err != nil {
				return err
			}
			if err := copyTreeRawRecursive(root, srcPath, dstPath, links); err != nil {
				return err
			}
			continue
		}
		if fi.Mode().IsRegular() {
			if err := copyFile(srcPath, dstPath, fi.Mode().Perm()); err != nil {
				return err
			}
			continue
		}
		// Preserve non-regular metadata record without hanging on special files.
		*links = append(*links, backupLinkRecord{Rel: filepath.ToSlash(rel), Target: "mode:" + fi.Mode().String()})
	}
	return nil
}

func removeAllForce(path string) error {
	return procutil.RemoveAll(path)
}

// stageSkillEntry prepares a managed skill link (symlink or Windows NTFS junction)
// or copy in a sibling path next to dst.
func (m *syncRound) stageSkillEntry(src, staged string, asCopy bool) error {
	if !asCopy {
		if err := linkSkillDirFn(src, staged); err == nil {
			return nil
		}
		// Fall back to copy if both symlink and NTFS junction fail.
	}
	h, err := m.copyHash(src)
	if err != nil {
		return err
	}
	return writeSkillCopy(src, staged, h)
}
func writeSkillCopy(src, staged, h string) error {
	if err := copyDirContents(src, staged); err != nil {
		_ = removeAllForce(staged)
		return err
	}
	marker := fmt.Sprintf("copied from %s\nhash %s\n", src, h)
	if err := os.WriteFile(filepath.Join(staged, skillCopyMarker), []byte(marker), 0o644); err != nil {
		_ = removeAllForce(staged)
		return err
	}
	return nil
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
