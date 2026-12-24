package storage

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var topicID = regexp.MustCompile(`^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)
var workID = regexp.MustCompile(`^wk_[a-f0-9]{8}-[a-f0-9]$`)
var ErrUnsafe = errors.New("storage item unavailable or no longer safe to clean")

func validID(cat, id string) bool {
	if cat == "works" {
		return workID.MatchString(id)
	}
	return (cat == "attachments" || cat == "visuals") && topicID.MatchString(id)
}

func unchanged(e Entry) bool {
	if e.original == nil {
		return false
	}
	p, err := resolveRoot(e.Path)
	if err != nil || !procutil.SamePath(p, e.Path) {
		return false
	}
	fi, err := os.Lstat(p)
	return err == nil && !link(fi) && os.SameFile(e.original, fi)
}

// The client supplies only a capability from the last completed scan.
// Derive every deletion path again from host settings and check live ownership.
func (s Sources) clean(ctx context.Context, e Entry) error {
	return s.cleanWithResult(ctx, e, &BranchResult{})
}
func (s Sources) cleanWithResult(ctx context.Context, e Entry, branch *BranchResult) error {
	s.DataPath = anchored(s.DataPath)
	if e.Group == "untracked" && e.CleanKind == CleanKindUntrackedShell && s.RemoveUntrackedShell != nil {
		if !SameFileIdentity(e) || procutil.HasPathPrefix(s.DataPath, e.Path) {
			return ErrUnsafe
		}
		for _, cli := range cliEntries() {
			if !filepath.IsAbs(cli.Path) {
				continue
			}
			p, err := resolveRoot(cli.Path)
			if err == nil && (procutil.HasPathPrefix(p, e.Path) || procutil.HasPathPrefix(e.Path, p)) {
				return ErrUnsafe
			}
		}
		if e.Category != UntrackedEmptyDir && e.Category != UntrackedLinkShell {
			return ErrUnsafe
		}
		cleanupPhase(ctx, "removing")
		return s.RemoveUntrackedShell(ctx, e)
	}
	if !unchanged(e) || procutil.HasPathPrefix(s.DataPath, e.Path) {
		return ErrUnsafe
	}
	// A configured CLI home can overlap a registered project or cache.
	for _, cli := range cliEntries() {
		if !filepath.IsAbs(cli.Path) {
			continue
		}
		p, err := resolveRoot(cli.Path)
		if err == nil && (procutil.HasPathPrefix(p, e.Path) || procutil.HasPathPrefix(e.Path, p)) {
			return ErrUnsafe
		}
	}
	if e.Group == "worktrees" && worktreeKind(e.CleanKind) && s.RemoveWorktree != nil {
		if e.PRNumber > 0 && e.MergeOID == "" {
			return ErrUnsafe
		}
		cleanupPhase(ctx, "removing")
		return s.RemoveWorktree(ctx, e, branch)
	}
	if e.Group != "clowder" {
		return ErrUnsafe
	}
	dir := filepath.Dir(s.DataPath)
	id := filepath.Base(e.Path)
	var expected string
	switch e.CleanKind {
	case "rotated_log":
		if !rotated.MatchString(id) || !e.original.Mode().IsRegular() {
			return ErrUnsafe
		}
		expected = filepath.Join(dir, id)
	case "library_backup":
		expected = filepath.Join(dir, "library", "backups")
	case "dsh_cache":
		if s.DSHIdle == nil || !s.DSHIdle(ctx) {
			return ErrUnsafe
		}
		expected = cacheDir()
	case "orphan_topic_dir":
		if !validID(e.Category, id) || s.Orphan == nil || !s.Orphan(ctx, e.Category, id) {
			return ErrUnsafe
		}
		expected = filepath.Join(s.DataPath+"."+e.Category, id)
	default:
		return ErrUnsafe
	}
	if !procutil.SamePath(expected, e.Path) {
		return ErrUnsafe
	}
	if e.CleanKind == "rotated_log" {
		cleanupPhase(ctx, "removing")
		return procutil.Remove(expected)
	}
	if !e.original.IsDir() {
		return ErrUnsafe
	}
	if e.CleanKind == "library_backup" {
		// Keep the backup root. Never follow or delete a newly linked backup.
		root, err := os.OpenRoot(expected)
		if err != nil {
			return err
		}
		defer root.Close()
		items, err := os.ReadDir(expected)
		if err != nil {
			return err
		}
		for _, item := range items {
			fi, err := root.Lstat(item.Name())
			if err != nil {
				return err
			}
			if link(fi) {
				return ErrUnsafe
			}
		}
		cleanupPhase(ctx, "removing")
		for _, item := range items {
			if err := root.RemoveAll(item.Name()); err != nil {
				return err
			}
		}
		return nil
	}
	cleanupPhase(ctx, "removing")
	return procutil.RemoveAll(expected)
}
