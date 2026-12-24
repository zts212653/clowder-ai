package server

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Only exact attachments inherit sibling file access, as in topicWorktreeRoots.
type discoveredRepo struct {
	project   store.Project
	path      string
	list      []parsedWorktree
	exact     bool
	container string
}

func discoverRepos(ctx context.Context, projects []store.Project) ([]discoveredRepo, error) {
	var failures []error
	var repos []discoveredRepo
	seen := map[string]int{}
	for _, p := range projects {
		if procutil.IsUNCOrDevicePath(p.Path) || !filepath.IsAbs(strings.TrimSpace(p.Path)) || procutil.IsFilesystemRoot(p.Path) {
			continue
		}
		add := func(path string, exact bool) bool {
			if ctx.Err() != nil || procutil.IsUNCOrDevicePath(path) {
				return false
			}
			git, list, err := listProjectGitWorktrees(ctx, path)
			if err != nil {
				failures = append(failures, err)
				return false
			}
			if !git {
				return false
			}
			var main string
			match := false
			key := canonicalPath(path)
			for _, w := range list {
				if w.IsMain {
					main = w.Path
				}
				if !w.Prunable && (exact || w.IsMain) && canonicalPath(w.Path) == key {
					match = true
				}
			}
			if !match || main == "" {
				return false
			}
			k := canonicalPath(main)
			r := discoveredRepo{project: p, path: main, list: list, exact: exact}
			if !exact {
				r.container = p.Path
			}
			if i, ok := seen[k]; ok {
				if exact && !repos[i].exact {
					r.container = repos[i].container
					repos[i] = r
				} else if !exact {
					repos[i].container = p.Path
				}
			} else {
				seen[k] = len(repos)
				repos = append(repos, r)
			}
			return true
		}
		if add(p.Path, true) {
			continue
		}
		children, err := worktreeReadDir(p.Path)
		if err != nil {
			failures = append(failures, err)
		}
		for _, d := range children {
			if !d.IsDir() || d.Type()&os.ModeSymlink != 0 {
				continue
			}
			path := filepath.Join(p.Path, d.Name())
			if _, err := worktreeLstat(filepath.Join(path, ".git")); err == nil {
				add(path, false)
			} else if !os.IsNotExist(err) {
				failures = append(failures, err)
			}
		}
	}
	return repos, errors.Join(failures...)
}

type repoInspection struct {
	storageScan bool
	repos       []discoveredRepo
	authorized  []string
	signals     func() ([]engine.WorktreeAgentSignal, error)
	signalErr   error
}

func (s *Server) prepareRepos(ctx context.Context, projects []store.Project, currentTopicID string) (repoInspection, error) {
	repos, err := discoverRepos(ctx, projects)
	var paths, authorized []string
	for _, p := range projects {
		if currentTopicID != "" {
			authorized = append(authorized, canonicalPath(p.Path))
		}
		paths = append(paths, p.Path)
	}
	for _, r := range repos {
		for _, w := range r.list {
			paths = append(paths, w.Path)
		}
	}
	inspection := repoInspection{repos: repos, authorized: authorized}
	if s.engine != nil && len(repos) > 0 {
		inspection.signals, inspection.signalErr = s.engine.PrepareWorktreeSignals(ctx, paths)
	}
	return inspection, err
}

func (s *Server) inspectRepos(ctx context.Context, projects []store.Project, currentTopicID string) []projectWorktreesView {
	inspection, _ := s.prepareRepos(ctx, projects, currentTopicID)
	return inspection.views(ctx, currentTopicID, nil)
}

func (inspection repoInspection) views(ctx context.Context, currentTopicID string, target *storage.Entry) []projectWorktreesView {
	var signals []engine.WorktreeAgentSignal
	signalErr := inspection.signalErr
	if inspection.signals != nil {
		signals, signalErr = inspection.signals()
	}
	views := make([]projectWorktreesView, 0, len(inspection.repos))
	for _, r := range inspection.repos {
		onlyPath := ""
		if target != nil {
			if target.ProjectID != r.project.ID || removalPathKey(target.RepoPath) != removalPathKey(r.path) {
				continue
			}
			onlyPath = removalPathKey(target.Path)
			_, fresh, err := listProjectGitWorktrees(ctx, r.path)
			if err != nil || len(fresh) == 0 || removalPathKey(fresh[0].Path) != removalPathKey(r.path) {
				continue
			}
			r.list = fresh
		}
		proj, rawList := r.project, r.list
		res := projectWorktreesView{ProjectID: proj.ID, ProjectName: proj.Name, ProjectPath: proj.Path, RepoPath: r.path, RepoName: filepath.Base(r.path), IsGitRepo: true}
		var mainWT parsedWorktree
		canonByIdx := make([]string, len(rawList))
		for i, w := range rawList {
			if w.IsMain {
				mainWT = w
			}
			canonByIdx[i] = canonicalPath(w.Path)
		}
		res.MainBranch = mainWT.Branch
		buckets := attributeWorktreeSignals(rawList, canonByIdx, mainWT, signals, currentTopicID)
		entries := make([]worktreeEntryView, len(rawList))
		var wg sync.WaitGroup
		slots := make(chan struct{}, 4)
		for i, w := range rawList {
			if onlyPath != "" && !w.IsMain && removalPathKey(w.Path) != onlyPath {
				continue
			}
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				e := buildWorktreeEntryView(ctx, w, mainWT, buckets[i], signalErr, inspection.storageScan)
				if currentTopicID != "" && !w.Prunable {
					e.Browsable = r.exact
					for _, root := range inspection.authorized {
						if isPathWithin(canonByIdx[i], root) {
							e.Browsable = true
							break
						}
					}
				}
				entries[i] = e
			})
		}
		wg.Wait()
		filtered := entries[:0]
		for _, e := range entries {
			if e.Path != "" {
				filtered = append(filtered, e)
			}
		}
		entries = filtered
		sortWorktreeEntries(entries)
		res.Worktrees = entries
		for _, wt := range entries {
			if (wt.Lifecycle == "unmerged" || inspection.storageScan && wt.Lifecycle == "dirty") && res.MainBranch != "" && !mainWT.Detached {
				res.owner = githubOrigin(ctx, r.path)
				res.GitHub = res.owner != ""
				break
			}
		}
		views = append(views, res)
	}
	return views
}
