package server

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type gitRunnerFunc func(ctx context.Context, dir string, args ...string) ([]byte, error)

type gitNumstatPair struct{ add, del int }

type parsedGitStatus struct {
	ignoredBytes    int
	ignored         []string
	invalid         bool
	branch          string
	upstream        string
	ahead           int
	behind          int
	files           []gitChangeFile
	hasStagedDiff   bool
	hasUnstagedDiff bool
}

func runGit(ctx context.Context, dir string, args ...string) ([]byte, error) {
	tctx, cancel := context.WithTimeout(ctx, gitCmdTimeout)
	defer cancel()
	fullArgs := append([]string{"-C", dir, "-c", "core.quotepath=false", "-c", "core.fsmonitor=false"}, args...)
	cmd := procutil.CommandContext(tctx, "git", fullArgs...)
	cmd.Env = gitCommandEnv()
	// Prevent leaked background git helpers (e.g. fsmonitor/maintenance on Windows)
	// holding inherited stdout/stderr pipes from blocking cmd.Output indefinitely.
	cmd.WaitDelay = 2 * time.Second
	return cmd.Output()
}

// gitCommandEnv forces English git diagnostics without overriding LC_CTYPE UTF-8 handling.
func gitCommandEnv() []string {
	base := os.Environ()
	env := make([]string, 0, len(base)+2)
	for _, kv := range base {
		upper := strings.ToUpper(kv)
		if strings.HasPrefix(upper, "LC_ALL=") || strings.HasPrefix(upper, "LC_MESSAGES=") || strings.HasPrefix(upper, "LANGUAGE=") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "LC_MESSAGES=C", "LANGUAGE=C")
}

func isNotGitRepoError(err error) bool {
	if errors.Is(err, exec.ErrNotFound) {
		return true
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return false
	}
	msg := strings.ToLower(string(exitErr.Stderr))
	return strings.Contains(msg, "not a git repository") ||
		strings.Contains(msg, "must be run in a work tree") ||
		strings.Contains(msg, "bare repository") ||
		strings.Contains(msg, "cannot change to")
}

func inspectGitRepoStatus(ctx context.Context, proj store.Project) gitRepoStatus {
	return inspectGitRepoStatusWithRunner(ctx, proj, runGit)
}

func inspectGitRepoStatusWithRunner(ctx context.Context, proj store.Project, runner gitRunnerFunc) gitRepoStatus {
	res := gitRepoStatus{
		ProjectID:   proj.ID,
		ProjectName: proj.Name,
		ProjectPath: proj.Path,
		Files:       []gitChangeFile{},
	}
	if procutil.IsUNCOrDevicePath(proj.Path) {
		return res
	}
	porcelain, err := runner(ctx, proj.Path, "status", "--porcelain=v2", "--branch", "-uall", "-z")
	if err != nil {
		if isNotGitRepoError(err) {
			return res
		}
		res.IsGitRepo = true
		res.Error = "无法读取 Git 状态"
		return res
	}
	res.IsGitRepo = true

	parsed := parseGitPorcelainV2Z(proj.Path, porcelain)
	res.Branch = parsed.branch
	res.Upstream = parsed.upstream
	res.Ahead = parsed.ahead
	res.Behind = parsed.behind

	if len(parsed.files) == 0 {
		return res
	}
	stats := collectGitNumstatsWithRunner(ctx, proj.Path, parsed.hasUnstagedDiff, parsed.hasStagedDiff, runner)
	for i := range parsed.files {
		st := stats[parsed.files[i].RelPath]
		if parsed.files[i].Status == "U" && st.add == 0 {
			st.add = countSmallTextLines(parsed.files[i].Path)
		}
		parsed.files[i].Additions = st.add
		parsed.files[i].Deletions = st.del
	}
	res.Files = parsed.files
	return res
}

func countCommitsAheadWithRunner(ctx context.Context, repoPath, baseRef string, runner gitRunnerFunc) int {
	if strings.TrimSpace(baseRef) == "" || procutil.IsUNCOrDevicePath(repoPath) {
		return 0
	}
	out, err := runner(ctx, repoPath, "rev-list", "--count", baseRef+"..HEAD")
	if err != nil {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil || n < 0 {
		return 0
	}
	return n
}

func resolveMergeBaseWithRunner(ctx context.Context, repoPath, baseRef string, runner gitRunnerFunc) string {
	if strings.TrimSpace(baseRef) == "" || procutil.IsUNCOrDevicePath(repoPath) {
		return ""
	}
	out, err := runner(ctx, repoPath, "merge-base", baseRef, "HEAD")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

const maxGitBranchDiffFiles = 500

func inspectGitBranchStatusWithRunner(ctx context.Context, proj store.Project, baseRef string, runner gitRunnerFunc) gitRepoStatus {
	res := inspectGitRepoStatusWithRunner(ctx, proj, runner)
	if !res.IsGitRepo || res.Error != "" || strings.TrimSpace(baseRef) == "" {
		return res
	}
	mb := resolveMergeBaseWithRunner(ctx, proj.Path, baseRef, runner)
	if mb == "" {
		return res
	}
	nsOut, err := runner(ctx, proj.Path, "diff", "--name-status", "-z", mb)
	if err != nil {
		return res
	}
	files := parseGitDiffNameStatusZ(proj.Path, nsOut)
	seen := make(map[string]struct{}, len(files))
	for _, f := range files {
		seen[f.RelPath] = struct{}{}
	}
	// Preserve untracked files from working tree status (git diff <base> only covers tracked paths).
	for _, f := range res.Files {
		if f.Status == "U" {
			if _, ok := seen[f.RelPath]; !ok {
				files = append(files, f)
				seen[f.RelPath] = struct{}{}
			}
		}
	}
	sort.Slice(files, func(i, j int) bool {
		return strings.ToLower(files[i].RelPath) < strings.ToLower(files[j].RelPath)
	})

	totalFiles := len(files)
	if totalFiles > maxGitBranchDiffFiles {
		res.FilesTruncated = true
		res.TotalFiles = totalFiles
		res.Files = files[:maxGitBranchDiffFiles]
		return res
	}

	stats := map[string]gitNumstatPair{}
	if len(files) > 0 {
		if numOut, nErr := runner(ctx, proj.Path, "diff", "--numstat", "-z", mb); nErr == nil {
			parseGitNumstatZ(numOut, stats)
		}
	}
	for i := range files {
		if files[i].Status == "U" {
			continue
		}
		st := stats[files[i].RelPath]
		files[i].Additions = st.add
		files[i].Deletions = st.del
	}
	res.Files = files
	return res
}

func parseGitDiffNameStatusZ(repoPath string, raw []byte) []gitChangeFile {
	tokens := bytes.Split(raw, []byte{0})
	files := make([]gitChangeFile, 0, len(tokens)/2)
	for i := 0; i < len(tokens); i++ {
		if len(tokens[i]) == 0 {
			continue
		}
		code := string(tokens[i])
		if len(code) == 0 {
			continue
		}
		ch := code[0]
		if (ch == 'R' || ch == 'C') && i+2 < len(tokens) {
			origSlash := filepath.ToSlash(string(tokens[i+1]))
			relSlash := filepath.ToSlash(string(tokens[i+2]))
			i += 2
			if relSlash == "" {
				continue
			}
			files = append(files, gitChangeFile{
				Path:     filepath.Join(repoPath, filepath.FromSlash(relSlash)),
				RelPath:  relSlash,
				OrigPath: origSlash,
				Status:   string(ch),
			})
			continue
		}
		if i+1 >= len(tokens) {
			break
		}
		relSlash := filepath.ToSlash(string(tokens[i+1]))
		i++
		if relSlash == "" {
			continue
		}
		status := "M"
		switch ch {
		case 'A', 'D', 'R', 'C':
			status = string(ch)
		}
		files = append(files, gitChangeFile{
			Path:    filepath.Join(repoPath, filepath.FromSlash(relSlash)),
			RelPath: relSlash,
			Status:  status,
		})
	}
	return files
}

func (s *Server) inspectTopicGitRepos(ctx context.Context, tp store.Topic, scope string) []gitRepoStatus {
	if len(tp.Projects) == 0 {
		return []gitRepoStatus{}
	}
	inspection, _ := s.prepareRepos(ctx, tp.Projects, tp.ID)
	var signals []engine.WorktreeAgentSignal
	if inspection.signals != nil {
		signals, _ = inspection.signals()
	}

	exactByProj := make(map[string]discoveredRepo, len(inspection.repos))
	for _, dr := range inspection.repos {
		if dr.exact {
			exactByProj[canonicalPath(dr.project.Path)] = dr
		}
	}

	out := make([]gitRepoStatus, 0, len(tp.Projects))
	seenPath := map[string]bool{}
	for _, proj := range tp.Projects {
		projKey := canonicalPath(proj.Path)
		dr, ok := exactByProj[projKey]
		if !ok || len(dr.list) == 0 {
			if seenPath[projKey] {
				continue
			}
			seenPath[projKey] = true
			st := inspectGitRepoStatus(ctx, proj)
			st.DirName = filepath.Base(proj.Path)
			out = append(out, st)
			continue
		}

		var mainWT parsedWorktree
		canonByIdx := make([]string, len(dr.list))
		for i, w := range dr.list {
			if w.IsMain {
				mainWT = w
			}
			canonByIdx[i] = canonicalPath(w.Path)
		}
		mainBranch := ""
		if !mainWT.Detached {
			mainBranch = mainWT.Branch
		}
		buckets := attributeWorktreeSignals(dr.list, canonByIdx, mainWT, signals, tp.ID)

		activeIdxs := make([]int, 0, len(dr.list))
		for i, w := range dr.list {
			if w.Prunable || w.Path == "" || canonByIdx[i] == "" || seenPath[canonByIdx[i]] {
				continue
			}
			seenPath[canonByIdx[i]] = true
			activeIdxs = append(activeIdxs, i)
		}

		results := make([]gitRepoStatus, len(activeIdxs))
		var wg sync.WaitGroup
		slots := make(chan struct{}, 4)
		for pos, idx := range activeIdxs {
			w, b := dr.list[idx], buckets[idx]
			wtPath := w.Path
			if canonByIdx[idx] == projKey {
				wtPath = proj.Path
			}
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				wtProj := store.Project{ID: proj.ID, Name: proj.Name, Path: wtPath}
				aheadMain := 0
				if !w.IsMain && w.Head != "" && mainWT.Head != "" && w.Head != mainWT.Head {
					aheadMain = countCommitsAheadWithRunner(ctx, wtPath, mainWT.Head, runGit)
				}
				var st gitRepoStatus
				if scope == "branch" && !w.IsMain && aheadMain > 0 {
					st = inspectGitBranchStatusWithRunner(ctx, wtProj, mainWT.Head, runGit)
				} else {
					st = inspectGitRepoStatus(ctx, wtProj)
				}
				st.DirName, st.MainBranch = filepath.Base(wtPath), mainBranch
				st.IsMain, st.IsWorktree, st.AheadMain = w.IsMain, !w.IsMain, aheadMain
				st.TopicID, st.TopicTitle, st.IsCurrentTopic = b.topicID, b.topicTitle, b.isCurrent
				if len(b.agents) > 0 {
					agents := append([]worktreeAgentView(nil), b.agents...)
					sort.Slice(agents, func(a, c int) bool {
						if agents[a].Working != agents[c].Working {
							return agents[a].Working
						}
						return agents[a].DisplayName < agents[c].DisplayName
					})
					st.Agents = agents
				}
				results[pos] = st
			})
		}
		wg.Wait()
		out = append(out, results...)
	}
	return out
}

func resolveWorktreeBranchBase(ctx context.Context, repoPath string) string {
	isGit, list, err := listProjectGitWorktrees(ctx, repoPath)
	if !isGit || err != nil {
		return ""
	}
	targetKey := canonicalPath(repoPath)
	var mainHead string
	isLinked := false
	for _, w := range list {
		if w.IsMain {
			mainHead = w.Head
		} else if canonicalPath(w.Path) == targetKey {
			isLinked = true
		}
	}
	if !isLinked || mainHead == "" {
		return ""
	}
	return resolveMergeBaseWithRunner(ctx, repoPath, mainHead, runGit)
}

func collectGitNumstatsWithRunner(ctx context.Context, repoPath string, needUnstaged, needStaged bool, runner gitRunnerFunc) map[string]gitNumstatPair {
	stats := map[string]gitNumstatPair{}
	if needUnstaged {
		if out, err := runner(ctx, repoPath, "diff", "--numstat", "-z"); err == nil {
			parseGitNumstatZ(out, stats)
		}
	}
	if needStaged {
		if out, err := runner(ctx, repoPath, "diff", "--cached", "--numstat", "-z"); err == nil {
			parseGitNumstatZ(out, stats)
		}
	}
	return stats
}

func parseGitNumstatZ(raw []byte, stats map[string]gitNumstatPair) {
	tokens := bytes.Split(raw, []byte{0})
	for i := 0; i < len(tokens); i++ {
		if len(tokens[i]) == 0 {
			continue
		}
		parts := strings.SplitN(string(tokens[i]), "\t", 3)
		if len(parts) != 3 {
			continue
		}
		add, _ := strconv.Atoi(parts[0])
		del, _ := strconv.Atoi(parts[1])
		p := parts[2]
		if p == "" {
			// In `git diff --numstat -z`, renamed/copied paths follow as:
			// <add>\t<del>\t\0<origPath>\0<newPath>\0
			if i+2 >= len(tokens) {
				break
			}
			p = string(tokens[i+2])
			i += 2
		}
		relSlash := filepath.ToSlash(p)
		if relSlash == "" {
			continue
		}
		cur := stats[relSlash]
		cur.add += add
		cur.del += del
		stats[relSlash] = cur
	}
}

func parseGitPorcelainV2Z(repoPath string, raw []byte) parsedGitStatus {
	out := parsedGitStatus{files: []gitChangeFile{}}
	var branchOID, branchHead string

	tokens := bytes.Split(raw, []byte{0})
	out.invalid = len(tokens[len(tokens)-1]) != 0
	for i := 0; i < len(tokens); i++ {
		if len(tokens[i]) == 0 {
			if i != len(tokens)-1 {
				out.invalid = true
			}
			continue
		}
		rec := string(tokens[i])
		if len(rec) < 3 || rec[1] != ' ' {
			out.invalid = true
			continue
		}
		if out.ignoredBytes > 0 && rec[0] != '!' {
			out.invalid = true
		}
		before := len(out.files)
		switch rec[0] {
		case '#':
			parseGitBranchHeader(rec, &branchOID, &branchHead, &out)
			continue
		case '!':
			out.ignoredBytes += len(rec) + 1
			out.ignored = append(out.ignored, rec[2:])
			continue
		case '1':
			if f, ok := parseGitOrdinaryEntry(repoPath, rec); ok {
				out.files = append(out.files, f)
				out.hasStagedDiff = out.hasStagedDiff || f.Staged
				out.hasUnstagedDiff = out.hasUnstagedDiff || f.Unstaged
			}
		case '2':
			origPath := ""
			if i+1 < len(tokens) {
				origPath = filepath.ToSlash(string(tokens[i+1]))
				i++
			}
			if origPath == "" {
				out.invalid = true
			}
			if f, ok := parseGitRenameCopyEntry(repoPath, rec, origPath); ok {
				out.files = append(out.files, f)
				out.hasStagedDiff = out.hasStagedDiff || f.Staged
				out.hasUnstagedDiff = out.hasUnstagedDiff || f.Unstaged
			}
		case 'u':
			if f, ok := parseGitUnmergedEntry(repoPath, rec); ok {
				out.files = append(out.files, f)
				out.hasUnstagedDiff = true
				out.hasStagedDiff = true
			}
		case '?':
			if strings.HasPrefix(rec, "? ") {
				relSlash := filepath.ToSlash(rec[2:])
				if relSlash != "" {
					out.files = append(out.files, gitChangeFile{
						Path:     filepath.Join(repoPath, filepath.FromSlash(relSlash)),
						RelPath:  relSlash,
						Status:   "U",
						Unstaged: true,
					})
				}
			}
		}
		if len(out.files) == before {
			out.invalid = true
		}
	}

	out.branch = resolvePorcelainBranch(branchHead, branchOID)
	sort.Slice(out.files, func(i, j int) bool {
		return strings.ToLower(out.files[i].RelPath) < strings.ToLower(out.files[j].RelPath)
	})
	return out
}

func parseGitBranchHeader(rec string, branchOID, branchHead *string, out *parsedGitStatus) {
	switch {
	case strings.HasPrefix(rec, "# branch.oid "):
		*branchOID = strings.TrimSpace(rec[len("# branch.oid "):])
	case strings.HasPrefix(rec, "# branch.head "):
		*branchHead = strings.TrimSpace(rec[len("# branch.head "):])
	case strings.HasPrefix(rec, "# branch.upstream "):
		out.upstream = strings.TrimSpace(rec[len("# branch.upstream "):])
	case strings.HasPrefix(rec, "# branch.ab "):
		fields := strings.Fields(rec[len("# branch.ab "):])
		if len(fields) >= 2 {
			if v, err := strconv.Atoi(strings.TrimPrefix(fields[0], "+")); err == nil && v > 0 {
				out.ahead = v
			}
			if v, err := strconv.Atoi(strings.TrimPrefix(fields[1], "-")); err == nil && v > 0 {
				out.behind = v
			}
		}
	}
}

func resolvePorcelainBranch(branchHead, branchOID string) string {
	if branchHead == "(detached)" {
		if branchOID != "" && branchOID != "(initial)" {
			if len(branchOID) > 7 {
				return branchOID[:7]
			}
			return branchOID
		}
		return "HEAD"
	}
	return branchHead
}

func mapPorcelainXYStatus(x, y byte) string {
	switch {
	case x == 'D' || y == 'D':
		return "D"
	case x == 'R' || y == 'R':
		return "R"
	case x == 'C' || y == 'C':
		return "C"
	case x == 'A' || y == 'A':
		return "A"
	default:
		return "M"
	}
}

func parseGitOrdinaryEntry(repoPath, rec string) (gitChangeFile, bool) {
	// Format: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
	parts := strings.SplitN(rec, " ", 9)
	if len(parts) != 9 || len(parts[1]) < 2 {
		return gitChangeFile{}, false
	}
	relSlash := filepath.ToSlash(parts[8])
	if relSlash == "" {
		return gitChangeFile{}, false
	}
	x, y := parts[1][0], parts[1][1]
	return gitChangeFile{
		Path:     filepath.Join(repoPath, filepath.FromSlash(relSlash)),
		RelPath:  relSlash,
		Status:   mapPorcelainXYStatus(x, y),
		Staged:   x != '.',
		Unstaged: y != '.',
	}, true
}

func parseGitRenameCopyEntry(repoPath, rec, origPath string) (gitChangeFile, bool) {
	// Format: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>
	parts := strings.SplitN(rec, " ", 10)
	if len(parts) != 10 || len(parts[1]) < 2 {
		return gitChangeFile{}, false
	}
	relSlash := filepath.ToSlash(parts[9])
	if relSlash == "" {
		return gitChangeFile{}, false
	}
	x, y := parts[1][0], parts[1][1]
	return gitChangeFile{
		Path:     filepath.Join(repoPath, filepath.FromSlash(relSlash)),
		RelPath:  relSlash,
		OrigPath: origPath,
		Status:   mapPorcelainXYStatus(x, y),
		Staged:   x != '.',
		Unstaged: y != '.',
	}, true
}

func parseGitUnmergedEntry(repoPath, rec string) (gitChangeFile, bool) {
	// Format: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
	parts := strings.SplitN(rec, " ", 11)
	if len(parts) != 11 || len(parts[1]) < 2 {
		return gitChangeFile{}, false
	}
	relSlash := filepath.ToSlash(parts[10])
	if relSlash == "" {
		return gitChangeFile{}, false
	}
	x, y := parts[1][0], parts[1][1]
	return gitChangeFile{
		Path:       filepath.Join(repoPath, filepath.FromSlash(relSlash)),
		RelPath:    relSlash,
		Status:     mapPorcelainXYStatus(x, y),
		Staged:     x != '.',
		Unstaged:   y != '.',
		Conflicted: true,
	}, true
}
