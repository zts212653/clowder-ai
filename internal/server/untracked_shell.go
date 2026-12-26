package server

import (
	"context"
	"os"
	"path/filepath"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func (s *Server) storageRemoveUntrackedShell(ctx context.Context, e storage.Entry) error {
	if e.Group != "untracked" || e.CleanKind != storage.CleanKindUntrackedShell {
		return storage.ErrUnsafe
	}
	if e.Category != storage.UntrackedEmptyDir && e.Category != storage.UntrackedLinkShell {
		return storage.ErrUnsafe
	}
	if !filepath.IsAbs(e.Path) || !storage.SameFileIdentity(e) {
		return storage.ErrUnsafe
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return err
	}
	repos, err := discoverRepos(ctx, projects)
	if err != nil {
		return storage.ErrUnsafe
	}
	targetKey := removalPathKey(e.Path)
	parentDir := filepath.Dir(e.Path)
	parentKey := removalPathKey(parentDir)
	inContainer := false
	registered := map[string]bool{}
	for _, p := range projects {
		pk := removalPathKey(p.Path)
		if pk != "" && (procutil.HasPathPrefix(p.Path, e.Path) || procutil.HasPathPrefix(e.Path, p.Path)) {
			// Allow target inside container's worktrees dir only (checked below).
			if !procutil.HasPathPrefix(e.Path, filepath.Join(p.Path, "worktrees")) {
				return storage.ErrUnsafe
			}
		}
	}
	for _, r := range repos {
		for _, w := range r.list {
			registered[removalPathKey(w.Path)] = true
		}
		if r.container == "" {
			continue
		}
		wtDir := filepath.Join(r.container, "worktrees")
		if removalPathKey(wtDir) != parentKey {
			continue
		}
		if _, err := os.Lstat(filepath.Join(r.container, ".git")); !os.IsNotExist(err) {
			return storage.ErrUnsafe
		}
		fi, err := os.Lstat(wtDir)
		if err != nil || storage.IsLink(fi) || !fi.IsDir() {
			return storage.ErrUnsafe
		}
		if _, err := os.Lstat(filepath.Join(wtDir, ".git")); !os.IsNotExist(err) {
			return storage.ErrUnsafe
		}
		inContainer = true
	}
	if !inContainer || registered[targetKey] || registered[parentKey] {
		return storage.ErrUnsafe
	}
	dataPath := s.commonsDataPath()
	if dataPath != "" && (procutil.HasPathPrefix(dataPath, e.Path) || procutil.HasPathPrefix(e.Path, dataPath)) {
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
