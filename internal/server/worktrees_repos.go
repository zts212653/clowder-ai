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

const worktreeStatusConcurrency = 8

func runWorktreeWorkers(ctx context.Context, n int, fn func(i int)) {
	var wg sync.WaitGroup
	slots := make(chan struct{}, worktreeStatusConcurrency)
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			break
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			return
		}
		wg.Go(func() {
			defer func() { <-slots }()
			if ctx.Err() != nil {
				return
			}
			fn(i)
		})
	}
	wg.Wait()
}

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
		if ctx.Err() != nil {
			break
		}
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
			if ctx.Err() != nil {
				break
			}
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
	summary     bool
	repos       []discoveredRepo
	authorized  []string
	signals     func() ([]engine.WorktreeAgentSignal, error)
	signalErr   error
}

func hasDerivedWorktree(repos []discoveredRepo) bool {
	for _, r := range repos {
		for _, w := range r.list {
			if !w.IsMain {
				return true
			}
		}
	}
	return false
}

func (s *Server) collectWorktreeSignals(ctx context.Context, projects []store.Project, repos []discoveredRepo, includeHistory bool) (func() ([]engine.WorktreeAgentSignal, error), error) {
	if s.engine == nil || len(repos) == 0 {
		return nil, nil
	}
	paths := make([]string, 0, len(projects)+len(repos)*2)
	for _, p := range projects {
		paths = append(paths, p.Path)
	}
	for _, r := range repos {
		for _, w := range r.list {
			paths = append(paths, w.Path)
		}
	}
	return s.engine.PrepareWorktreeSignals(ctx, paths, includeHistory)
}

func (s *Server) prepareRepos(ctx context.Context, projects []store.Project, currentTopicID string) (repoInspection, error) {
	repos, err := discoverRepos(ctx, projects)
	var authorized []string
	if currentTopicID != "" {
		authorized = make([]string, 0, len(projects))
		for _, p := range projects {
			authorized = append(authorized, canonicalPath(p.Path))
		}
	}
	inspection := repoInspection{repos: repos, authorized: authorized}
	inspection.signals, inspection.signalErr = s.collectWorktreeSignals(ctx, projects, repos, hasDerivedWorktree(repos))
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
	canonCache := map[string]string{}
	views := make([]projectWorktreesView, 0, len(inspection.repos))
	for _, r := range inspection.repos {
		if ctx.Err() != nil {
			break
		}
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
			canonByIdx[i] = canonicalPathCached(w.Path, canonCache)
		}
		res.MainBranch = mainWT.Branch
		remoteBase, remoteBaseHead := "", ""
		if !inspection.summary && !mainWT.Detached && mainWT.Branch != "" {
			remoteBase = mainWT.Branch
			if len(rawList) > 2 && onlyPath == "" && ctx.Err() == nil {
				if out, rErr := runGit(ctx, mainWT.Path, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/"+mainWT.Branch+"^{commit}"); rErr == nil {
					remoteBaseHead = strings.TrimSpace(string(out))
				}
				if remoteBaseHead == "" || remoteBaseHead == mainWT.Head {
					remoteBase = ""
				}
			}
		}
		buckets := attributeWorktreeSignals(rawList, canonByIdx, mainWT, signals, currentTopicID, canonCache)
		entries := make([]worktreeEntryView, len(rawList))
		runWorktreeWorkers(ctx, len(rawList), func(i int) {
			w := rawList[i]
			if onlyPath != "" && !w.IsMain && removalPathKey(w.Path) != onlyPath {
				return
			}
			e := buildWorktreeEntryView(ctx, w, mainWT, remoteBase, remoteBaseHead, buckets[i], signalErr, inspection.storageScan, inspection.summary)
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
		if ctx.Err() != nil {
			break
		}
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
