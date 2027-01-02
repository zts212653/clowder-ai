package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type worktreeAgentView struct {
	AgentID     string `json:"agentId"`
	DisplayName string `json:"displayName"`
	Adapter     string `json:"adapter"`
	Working     bool   `json:"working"`
	Activity    string `json:"activity,omitempty"`
}

type worktreeEntryView struct {
	unreferenced   string
	keepBranch     bool
	mergeOID       string
	status         *storage.WorktreeStatus
	Detached       bool                `json:"-"`
	PRNumber       int                 `json:"prNumber,omitempty"`
	Browsable      bool                `json:"browsable"`
	Path           string              `json:"path"`
	DirName        string              `json:"dirName"`
	Branch         string              `json:"branch"`
	Head           string              `json:"head,omitempty"`
	IsMain         bool                `json:"isMain"`
	Lifecycle      string              `json:"lifecycle"` // "" (summary) | main | working | dirty | unmerged | merged | no_commits | locked | check_failed
	Removable      bool                `json:"removable"`
	Prunable       bool                `json:"prunable,omitempty"`
	TopicID        string              `json:"topicId,omitempty"`
	TopicTitle     string              `json:"topicTitle,omitempty"`
	IsCurrentTopic bool                `json:"isCurrentTopic,omitempty"`
	Activity       string              `json:"activity,omitempty"`
	Agents         []worktreeAgentView `json:"agents"`
}

type projectWorktreesView struct {
	GitHub      bool `json:"github,omitempty"`
	owner       string
	RepoName    string              `json:"repoName"`
	RepoPath    string              `json:"repoPath"`
	ProjectID   string              `json:"projectId"`
	ProjectName string              `json:"projectName"`
	ProjectPath string              `json:"projectPath"`
	IsGitRepo   bool                `json:"isGitRepo"`
	MainBranch  string              `json:"mainBranch,omitempty"`
	Worktrees   []worktreeEntryView `json:"worktrees"`
	Error       string              `json:"error,omitempty"`
}

type parsedWorktree struct {
	Path     string
	Head     string
	Branch   string
	Locked   bool
	Detached bool
	Bare     bool
	Prunable bool
	IsMain   bool
}

var (
	worktreeGitRunner = runGit
	worktreeLstat     = os.Lstat
	worktreeReadDir   = os.ReadDir
)

func canonicalPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	clean := filepath.Clean(p)
	// Never invoke EvalSymlinks on UNC/device/network paths (//host/share, \\host\share, \??\...):
	// on Windows it triggers blocking SMB/MUP resolution (~21s per attempt).
	if procutil.IsUNCOrDevicePath(p) || procutil.IsUNCOrDevicePath(clean) {
		return procutil.PathKey(clean)
	}
	if eval, err := procutil.EvalPath(clean); err == nil && eval != "" {
		return procutil.PathKey(eval)
	}
	// If leaf doesn't exist (e.g., prunable or just removed), resolve parent symlinks so macOS /var -> /private/var still matches.
	parent := filepath.Dir(clean)
	if parent != clean {
		if evalParent, err := procutil.EvalPath(parent); err == nil && evalParent != "" {
			return procutil.PathKey(filepath.Join(evalParent, filepath.Base(clean)))
		}
	}
	return procutil.PathKey(clean)
}

func canonicalPathCached(p string, cache map[string]string) string {
	if cache != nil {
		if c, ok := cache[p]; ok {
			return c
		}
	}
	c := canonicalPath(p)
	if cache != nil {
		cache[p] = c
	}
	return c
}

func parseGitWorktreePorcelain(raw string) []parsedWorktree {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var list []parsedWorktree
	var cur *parsedWorktree
	flush := func() {
		if cur == nil || cur.Path == "" {
			cur = nil
			return
		}
		if !cur.Bare {
			if cur.Branch == "" {
				if len(cur.Head) >= 7 {
					cur.Branch = cur.Head[:7]
				} else if cur.Head != "" {
					cur.Branch = cur.Head
				} else {
					cur.Branch = "HEAD"
				}
			}
			list = append(list, *cur)
		}
		cur = nil
	}

	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(line, "worktree "):
			flush()
			p := strings.TrimSpace(strings.TrimPrefix(line, "worktree "))
			cur = &parsedWorktree{Path: filepath.Clean(p)}
		case cur == nil:
			continue
		case strings.HasPrefix(line, "HEAD "):
			cur.Head = strings.TrimSpace(strings.TrimPrefix(line, "HEAD "))
		case strings.HasPrefix(line, "branch "):
			b := strings.TrimSpace(strings.TrimPrefix(line, "branch "))
			cur.Branch = strings.TrimPrefix(b, "refs/heads/")
			cur.Detached = !strings.HasPrefix(b, "refs/heads/")
		case line == "detached":
			cur.Detached = true
		case line == "bare":
			cur.Bare = true
		case line == "locked" || strings.HasPrefix(line, "locked "):
			cur.Locked = true
		case line == "prunable" || strings.HasPrefix(line, "prunable "):
			cur.Prunable = true
		}
	}
	flush()

	// Identify main worktree: `.git` is a directory (linked worktrees have a `.git` file).
	foundMain := false
	for i := range list {
		if procutil.IsUNCOrDevicePath(list[i].Path) {
			continue
		}
		if info, err := os.Stat(filepath.Join(list[i].Path, ".git")); err == nil && info.IsDir() {
			list[i].IsMain = true
			foundMain = true
			break
		}
	}
	if !foundMain && len(list) > 0 {
		list[0].IsMain = true
	}
	return list
}

func listProjectGitWorktrees(ctx context.Context, projectPath string) (isGit bool, entries []parsedWorktree, err error) {
	if procutil.IsUNCOrDevicePath(projectPath) {
		return false, nil, nil
	}
	if ctx.Err() != nil {
		return false, nil, ctx.Err()
	}
	out, gErr := worktreeGitRunner(ctx, projectPath, "worktree", "list", "--porcelain")
	if gErr != nil {
		if _, err := worktreeLstat(filepath.Join(projectPath, ".git")); !os.IsNotExist(err) {
			return false, nil, gErr
		}
		return false, nil, nil
	}
	list := parseGitWorktreePorcelain(string(out))
	if len(list) == 0 {
		return false, nil, nil
	}
	return true, list, nil
}

func formatAgentWorktreeActivity(displayName, rawActivity string) string {
	act := strings.TrimSpace(rawActivity)
	act = strings.TrimPrefix(act, "调用 ")
	if act == "" || act == "启动中" {
		return fmt.Sprintf("%s 正在处理", displayName)
	}
	if strings.HasPrefix(act, "正在") {
		return fmt.Sprintf("%s %s", displayName, act)
	}
	return fmt.Sprintf("%s · %s", displayName, act)
}

type worktreeAttrBucket struct {
	agents          []worktreeAgentView
	seenAgent       map[string]int
	topicID         string
	topicTitle      string
	topicHasWorking bool
	isCurrent       bool
	inUse           bool // A live agent is mounted on it or touched it this turn, whoever owns it.
	workingActs     []string
}

// A glance (reading a diff, listing a folder) takes a call or two; working in a worktree takes more.
// Creating one counts as work right away.
const minWorktreeUses = 3

func attributeWorktreeSignals(
	rawList []parsedWorktree,
	canonByIdx []string,
	signals []engine.WorktreeAgentSignal,
	currentTopicID string,
	canonCache map[string]string,
) []worktreeAttrBucket {
	buckets := make([]worktreeAttrBucket, len(rawList))
	for i := range buckets {
		buckets[i].seenAgent = map[string]int{}
	}
	matched := map[string]int{}
	// match returns the innermost worktree holding path, or -1.
	match := func(path string) int {
		if idx, ok := matched[path]; ok {
			return idx
		}
		best := -1
		if c := canonicalPathCached(path, canonCache); c != "" {
			for i, root := range canonByIdx {
				if root != "" && isPathWithin(c, root) && (best < 0 || len(root) > len(canonByIdx[best])) {
					best = i
				}
			}
		}
		matched[path] = best
		return best
	}
	// Uses add up per topic, so a teammate's single look lands where the topic already works.
	topicUses := map[string][]int{}
	lastUse := make([][]int, len(signals))
	for n, sig := range signals {
		if sig.Working {
			for _, p := range slices.Concat(sig.Roots, sig.Paths) {
				if i := match(p); i >= 0 {
					buckets[i].inUse = true
				}
			}
		}
		if topicUses[sig.TopicID] == nil {
			topicUses[sig.TopicID] = make([]int, len(rawList))
		}
		lastUse[n] = make([]int, len(rawList))
		for at, use := range sig.Uses {
			hits := map[int]int{}
			for _, p := range use.Paths {
				hits[match(p)] = 1
			}
			for _, p := range use.Created {
				hits[match(p)] = minWorktreeUses
			}
			for i, weight := range hits {
				if i >= 0 && !rawList[i].IsMain {
					topicUses[sig.TopicID][i] += weight
					lastUse[n][i] = at + 1
				}
			}
		}
	}
	for n, sig := range signals {
		// Home is the worktree this agent last used, among those its topic really works in.
		home := -1
		for i, at := range lastUse[n] {
			if at > 0 && topicUses[sig.TopicID][i] >= minWorktreeUses && (home < 0 || at > lastUse[n][home]) {
				home = i
			}
		}
		if home < 0 && sig.Working {
			for _, root := range sig.Roots {
				if home = match(root); home >= 0 {
					break
				}
			}
		}
		if home >= 0 {
			mergeSignalIntoWorktreeBucket(&buckets[home], sig, currentTopicID)
		}
	}
	return buckets
}

func mergeSignalIntoWorktreeBucket(b *worktreeAttrBucket, sig engine.WorktreeAgentSignal, currentTopicID string) {
	if existingIdx, exists := b.seenAgent[sig.AgentID]; exists {
		if sig.Working && !b.agents[existingIdx].Working {
			b.agents[existingIdx].Working = true
			b.agents[existingIdx].Activity = sig.Activity
		}
	} else {
		b.seenAgent[sig.AgentID] = len(b.agents)
		b.agents = append(b.agents, worktreeAgentView{
			AgentID:     sig.AgentID,
			DisplayName: sig.DisplayName,
			Adapter:     sig.Adapter,
			Working:     sig.Working,
			Activity:    sig.Activity,
		})
	}
	if sig.Working {
		b.workingActs = append(b.workingActs, formatAgentWorktreeActivity(sig.DisplayName, sig.Activity))
	}

	// Choose topic ownership: working current topic > working peer topic > idle current topic > newest idle topic.
	isCur := currentTopicID != "" && sig.TopicID == currentTopicID
	shouldReplaceTopic := false
	switch {
	case b.topicID == "":
		shouldReplaceTopic = true
	case sig.Working && !b.topicHasWorking:
		shouldReplaceTopic = true
	case sig.Working && b.topicHasWorking && isCur && !b.isCurrent:
		shouldReplaceTopic = true
	case !b.topicHasWorking && !sig.Working && isCur && !b.isCurrent:
		shouldReplaceTopic = true
	}
	if shouldReplaceTopic {
		b.topicID = sig.TopicID
		b.topicTitle = sig.TopicTitle
		b.topicHasWorking = sig.Working
		b.isCurrent = isCur
	}
}

func buildWorktreeEntryView(
	ctx context.Context,
	w parsedWorktree,
	mainWT parsedWorktree,
	remoteBase, remoteBaseHead string,
	b worktreeAttrBucket,
	signalErr error, storageScan, summary bool,
) worktreeEntryView {
	agents := b.agents
	if agents == nil {
		agents = []worktreeAgentView{}
	}
	// Keep working agents first.
	sort.Slice(agents, func(a, c int) bool {
		if agents[a].Working != agents[c].Working {
			return agents[a].Working
		}
		return agents[a].DisplayName < agents[c].DisplayName
	})

	hasWorking := len(b.workingActs) > 0 || b.inUse
	activity := ""
	if len(b.workingActs) == 1 {
		activity = b.workingActs[0]
	} else if len(b.workingActs) > 1 {
		names := make([]string, 0, len(agents))
		for _, ag := range agents {
			if ag.Working {
				names = append(names, ag.DisplayName)
			}
		}
		activity = fmt.Sprintf("%s 正在并行处理", strings.Join(names, " · "))
	}

	var (
		lifecycle, unreferenced string
		removable               bool
		status                  *storage.WorktreeStatus
	)
	if summary && hasWorking {
		lifecycle = "working" // Lets an open popover drop its stale removable state.
	}
	if !summary || w.IsMain {
		if storageScan {
			status = &storage.WorktreeStatus{}
		}
		lifecycle, removable = classifyWorktreeLifecycle(ctx, w, mainWT, remoteBase, remoteBaseHead, hasWorking, signalErr, status)
		if storageScan && w.Detached && !w.IsMain && gitOID.MatchString(w.Head) && lifecycle != "working" {
			if raw, err := runGit(ctx, w.Path, "rev-list", "--count", w.Head, "--not", "--branches", "--tags", "--remotes"); err == nil {
				unreferenced = strings.TrimSpace(string(raw))
			}
		}
	}
	return worktreeEntryView{
		unreferenced: unreferenced,
		Path:         w.Path,
		DirName:      filepath.Base(w.Path),
		Branch:       w.Branch,
		Head:         w.Head, Detached: w.Detached,
		IsMain:         w.IsMain,
		Lifecycle:      lifecycle,
		status:         status,
		Removable:      removable,
		Prunable:       w.Prunable,
		TopicID:        b.topicID,
		TopicTitle:     b.topicTitle,
		IsCurrentTopic: b.isCurrent,
		Activity:       activity,
		Agents:         agents,
	}
}

func classifyWorktreeLifecycle(
	ctx context.Context,
	w parsedWorktree,
	mainWT parsedWorktree,
	remoteBase, remoteBaseHead string,
	hasWorking bool,
	signalErr error, status *storage.WorktreeStatus,
) (string, bool) {
	if w.IsMain {
		return "main", false
	}
	if signalErr != nil || ctx.Err() != nil {
		return "check_failed", false
	}
	if w.Locked {
		return "locked", false
	}
	if w.Prunable {
		return "merged", !hasWorking
	}
	if hasWorking {
		return "working", false
	}
	args := []string{"--no-optional-locks", "status", "--porcelain=v2", "-z"}
	if status != nil {
		args = append(args, "--untracked-files=all", "--ignored=matching")
	} else {
		args = append(args, "--untracked-files=normal")
	}
	raw, err := runGit(ctx, w.Path, args...)
	if err != nil {
		return "check_failed", false
	}
	if status == nil {
		if len(raw) > 0 {
			return "dirty", false
		}
	} else {
		if state := summarizeWorktreeStatus(ctx, w.Path, raw, status); state != "" {
			return state, false
		}
	}
	if w.Head == "" || strings.Trim(w.Head, "0") == "" || (w.Head != mainWT.Head && (remoteBaseHead == "" || w.Head != remoteBaseHead)) {
		mergeErr := mainAncestor(ctx, mainWT.Path, w.Head, mainWT.Head, remoteBase)
		var exitErr *exec.ExitError
		if errors.As(mergeErr, &exitErr) && exitErr.ExitCode() == 1 {
			return "unmerged", false
		}
		if mergeErr != nil {
			return "check_failed", false
		}
	}
	if neverCommitted(ctx, w) {
		return "no_commits", true
	}
	return "merged", true
}

// Reflog entries that move a ref without creating a commit on it.
var reRefMove = regexp.MustCompile(`^(reset: |rebase|checkout: |Branch: renamed |(merge|pull)\b.*: Fast-forward$)`)

// neverCommitted tells a worktree that only ever followed other refs from one whose work landed in
// main; both are ancestors of main. The reflog must reach back to creation, else the answer is no.
func neverCommitted(ctx context.Context, w parsedWorktree) bool {
	ref := "refs/heads/" + w.Branch
	if w.Detached {
		ref = "HEAD"
	}
	raw, err := runGit(ctx, w.Path, "log", "-g", "--format=%gs", ref, "--")
	if err != nil || len(raw) == 0 {
		return false
	}
	moves := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	first := moves[len(moves)-1]
	if w.Detached && first != "" || !w.Detached && !strings.HasPrefix(first, "branch: Created from ") {
		return false
	}
	return !slices.ContainsFunc(moves[:len(moves)-1], func(m string) bool { return !reRefMove.MatchString(m) })
}

func sortWorktreeEntries(entries []worktreeEntryView) {
	// Order: derived worktrees (current topic -> working -> pending -> merged -> branch name), then main at bottom.
	lifecycleRank := func(lc string) int {
		switch lc {
		case "working":
			return 0
		case "pending", "dirty", "unmerged", "no_commits":
			return 1
		case "merged":
			return 2
		default:
			return 3
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsMain != entries[j].IsMain {
			return !entries[i].IsMain
		}
		if entries[i].IsCurrentTopic != entries[j].IsCurrentTopic {
			return entries[i].IsCurrentTopic
		}
		ri, rj := lifecycleRank(entries[i].Lifecycle), lifecycleRank(entries[j].Lifecycle)
		if ri != rj {
			return ri < rj
		}
		return strings.ToLower(entries[i].Branch) < strings.ToLower(entries[j].Branch)
	})
}

func (s *Server) topicWorktreeRoots(ctx context.Context, tp store.Topic) []string {
	var roots []string
	seen := map[string]bool{}
	for _, proj := range tp.Projects {
		isGit, list, err := listProjectGitWorktrees(ctx, proj.Path)
		if !isGit || err != nil {
			continue
		}
		// Only inherit sibling worktrees when proj.Path itself is a git worktree root.
		// Otherwise a non-git subfolder nested under an unrelated ancestor .git (e.g. ~/.git)
		// would widen file-access roots to the entire ancestor directory.
		projCanon := canonicalPath(proj.Path)
		isWorktreeRoot := false
		for _, w := range list {
			if !w.Prunable && w.Path != "" && canonicalPath(w.Path) == projCanon {
				isWorktreeRoot = true
				break
			}
		}
		if !isWorktreeRoot {
			continue
		}
		for _, w := range list {
			if w.Prunable || w.Path == "" {
				continue
			}
			c := canonicalPath(w.Path)
			if c != "" && !seen[c] {
				seen[c] = true
				roots = append(roots, w.Path)
			}
		}
	}
	return roots
}

func (s *Server) handleTopicWorktrees(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	inspection, _ := s.prepareRepos(r.Context(), tp.Projects, tp.ID)
	inspection.summary = r.URL.Query().Get("summary") == "1"
	writeJSON(w, http.StatusOK, map[string]any{"repos": inspection.views(r.Context(), tp.ID, nil)})
}

func (s *Server) handleRemoveTopicWorktrees(w http.ResponseWriter, r *http.Request) {
	if !localStorageRequest(r) {
		writeErr(w, 403, storage.ErrUnsafe)
		return
	}
	topicID := strings.TrimSpace(r.PathValue("id"))
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	var body struct {
		ProjectID     string            `json:"projectId"`
		Path          string            `json:"path"`
		Paths         []string          `json:"paths"`
		VerifiedHeads map[string]string `json:"verifiedHeads"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	reqPaths := collectNonEmptyPaths(body.Path, body.Paths)
	if len(reqPaths) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("path or paths is required"))
		return
	}
	targetProj := findTopicProject(tp.Projects, body.ProjectID)
	if targetProj == nil {
		writeErr(w, http.StatusForbidden, errors.New("project is not attached to this topic"))
		return
	}

	// Re-inspect live state on server before removing anything.
	requested := removalPathKey(reqPaths[0])
	var current discoveredRepo
	inspection, _ := s.prepareRepos(r.Context(), []store.Project{*targetProj}, tp.ID)
	for _, repo := range inspection.repos {
		if slices.ContainsFunc(repo.list, func(w parsedWorktree) bool { return removalPathKey(w.Path) == requested }) {
			current = repo
			break
		}
	}
	if current.path == "" {
		writeErr(w, http.StatusBadRequest, errors.New("project is not a git repository"))
		return
	}
	runCtx := context.Background()
	if s.storage != nil {
		var end func()
		var beginErr error
		runCtx, end, beginErr = s.storage.BeginRemoval()
		if beginErr != nil {
			storageConflict(w, beginErr)
			return
		}
		defer end()
	}
	requestCtx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(runCtx, cancel)
	defer stop()
	removed, failed, results := inspection.removeTopicWorktreeBatch(requestCtx, runCtx, current, reqPaths, body.VerifiedHeads, verifyPRs)

	if runCtx.Err() != nil || r.Context().Err() != nil {
		return
	}
	// Return fresh worktree list for all attached projects.
	repos := s.inspectRepos(requestCtx, tp.Projects, tp.ID)
	if s.engine != nil && len(removed) > 0 && len(failed) == 0 && len(repos) > 0 && !slices.ContainsFunc(repos, func(repo projectWorktreesView) bool {
		return repo.Error != "" || slices.ContainsFunc(repo.Worktrees, func(w worktreeEntryView) bool { return !w.IsMain })
	}) {
		s.engine.CleanupTopicScratch(requestCtx, tp)
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": removed, "failed": failed, "results": results, "repos": repos})
}

type worktreeRemoveFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

func collectNonEmptyPaths(single string, many []string) []string {
	out := make([]string, 0, len(many)+1)
	if p := strings.TrimSpace(single); p != "" {
		out = append(out, p)
	}
	for _, p := range many {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func findTopicProject(projects []store.Project, projectID string) *store.Project {
	for i := range projects {
		if projectID == "" || projects[i].ID == projectID {
			return &projects[i]
		}
	}
	return nil
}

// Missing (prunable) worktrees still need parent-based matching.
func removalPathKey(path string) string {
	if key := storage.RootKey(path); key != "" {
		return key
	}
	return canonicalPath(path)
}

type topicRemoval struct {
	Path string `json:"path"`
	storage.BranchResult
}

func (inspection repoInspection) removeTopicWorktreeBatch(ctx, runCtx context.Context, current discoveredRepo, reqPaths []string, heads map[string]string, verify func(context.Context, []storage.PRKey) storage.Verification) ([]string, []worktreeRemoveFailure, []topicRemoval) {
	byPath := map[string]parsedWorktree{}
	var base, owner string
	if len(heads) > 0 {
		owner = githubOrigin(ctx, current.path)
	}
	for _, wt := range current.list {
		if wt.IsMain {
			base = wt.Branch
		}
		byPath[removalPathKey(wt.Path)] = wt
	}
	removed, failed, results := []string{}, []worktreeRemoveFailure{}, []topicRemoval{}
	var items []storage.Entry
	for _, path := range reqPaths {
		wt, ok := byPath[removalPathKey(path)]
		expected := heads[wt.Path]
		if !ok || wt.IsMain || expected != "" && expected != wt.Head {
			failed = append(failed, worktreeRemoveFailure{path, removalMessage(storage.WorktreeResult{})})
			continue
		}
		e := storage.Entry{RepoPath: current.path, ProjectID: current.project.ID, MainBranch: base,
			Path: wt.Path, Name: wt.Branch, Head: wt.Head, Detached: wt.Detached, Prunable: wt.Prunable}
		if expected != "" {
			e.RequireProof = true
			e.PRKey = storage.PRKey{Repo: current.path, Owner: owner, Base: base, Head: wt.Head, Branch: wt.Branch}
			if wt.Detached {
				e.PRKey.Branch = ""
			}
		}
		items = append(items, e)
	}
	src := storage.Sources{Verify: verify}
	batch, _ := src.RemoveBatch(ctx, runCtx, items, inspection.removeEntry, nil)
	for _, r := range batch.Results {
		if !r.Removed {
			failed = append(failed, worktreeRemoveFailure{r.Path, removalMessage(r)})
			continue
		}
		results = append(results, topicRemoval{r.Path, r.BranchResult})
		removed = append(removed, r.Path)
	}
	return removed, failed, results
}
