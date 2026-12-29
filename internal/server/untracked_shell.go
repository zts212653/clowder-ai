package server

import (
	"context"
	"os"
	"path/filepath"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func (s *Server) storageRemoveUntrackedShell(ctx context.Context, e storage.Entry) error {
	if e.Group != "untracked" || !filepath.IsAbs(e.Path) || !storage.SameFileIdentity(e) {
		return storage.ErrUnsafe
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return err
	}
	inspection, err := s.prepareRepos(ctx, projects, "")
	if err != nil || inspection.signalErr != nil {
		return storage.ErrUnsafe
	}
	root := canonicalPath(e.Path)
	for _, p := range projects {
		if isPathWithin(canonicalPath(p.Path), root) {
			return storage.ErrUnsafe
		}
	}
	if inspection.signals != nil {
		signals, err := inspection.signals()
		if err != nil {
			return err
		}
		for _, sig := range signals {
			if sig.Working {
				for _, p := range sig.Paths {
					if isPathWithin(canonicalPath(p), root) {
						return storage.ErrUnsafe
					}
				}
			}
		}
	}
	found := false
	for _, item := range untrackedEntries(inspection.repos, projects) {
		if procutil.SamePath(item.Path, e.Path) {
			found = true
			break
		}
	}
	if !found || !storage.SameFileIdentity(e) {
		return storage.ErrUnsafe
	}
	if e.CleanKind == storage.Directory {
		if err := unlinkTree(ctx, e.Path, false); err != nil {
			return err
		}
		if !storage.SameFileIdentity(e) || ctx.Err() != nil {
			return storage.ErrUnsafe
		}
		if err := procutil.RemoveAll(e.Path); err != nil {
			return storage.DiagnoseRemoval(ctx, e.Path, err)
		}
		return nil
	}
	if e.CleanKind != storage.CleanKindUntrackedShell || e.Category != storage.UntrackedEmptyDir && e.Category != storage.UntrackedLinkShell {
		return storage.ErrUnsafe
	}
	fi, err := os.Lstat(e.Path)
	if err != nil {
		return storage.ErrUnsafe
	}
	return removeUntrackedShell(ctx, e.Path, fi, e.Category)
}

func removeUntrackedShell(ctx context.Context, path string, fi os.FileInfo, category string) error {
	if storage.ClassifyUntrackedCtx(ctx, path, fi) != category {
		return storage.ErrUnsafe
	}
	if category == storage.UntrackedEmptyDir {
		return procutil.Remove(path)
	}
	parent, name := filepath.Dir(path), filepath.Base(path)
	if !storage.IsLink(fi) {
		name = filepath.Join(name, "node_modules")
		if _, err := os.Lstat(filepath.Join(parent, name)); os.IsNotExist(err) {
			name = filepath.Join(filepath.Base(path), "web", "node_modules")
		}
	}
	root, err := os.OpenRoot(parent)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := removeLink(ctx, root, name); err != nil {
		return err
	}
	if storage.IsLink(fi) {
		return nil
	}
	if filepath.Dir(name) != filepath.Base(path) {
		if err := root.Remove(filepath.Dir(name)); err != nil {
			return err
		}
	}
	return procutil.Remove(path)
}
