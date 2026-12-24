package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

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
	Lifecycle      string              `json:"lifecycle"` // main | working | dirty | unmerged | merged | locked | check_failed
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
	out, gErr := worktreeGitRunner(ctx, projectPath, "rev-parse", "--is-inside-work-tree")
	if gErr != nil {
		if _, err := worktreeLstat(filepath.Join(projectPath, ".git")); !os.IsNotExist(err) {
			return false, nil, gErr
		}
	}
	if gErr != nil || strings.TrimSpace(string(out)) != "true" {
		return false, nil, nil
	}
	out, gErr = worktreeGitRunner(ctx, projectPath, "worktree", "list", "--porcelain")
	if gErr != nil {
		return true, nil, gErr
	}
	return true, parseGitWorktreePorcelain(string(out)), nil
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
	workingActs     []string
}

func attributeWorktreeSignals(
	rawList []parsedWorktree,
	canonByIdx []string,
	mainWT parsedWorktree,
	signals []engine.WorktreeAgentSignal,
	currentTopicID string,
) []worktreeAttrBucket {
	buckets := make([]worktreeAttrBucket, len(rawList))
	for i := range buckets {
		buckets[i].seenAgent = map[string]int{}
	}
	mainDirName := filepath.Base(mainWT.Path)

	for _, sig := range signals {
		targetIdx := matchSignalToWorktree(rawList, canonByIdx, mainWT.Branch, mainDirName, sig)
		if targetIdx < 0 {
			continue
		}
		mergeSignalIntoWorktreeBucket(&buckets[targetIdx], sig, currentTopicID)
	}
	return buckets
}

func matchSignalToWorktree(
	rawList []parsedWorktree,
	canonByIdx []string,
	mainBranch, mainDirName string,
	sig engine.WorktreeAgentSignal,
) int {
	matchPath := func(candidate string, allowMain bool) int {
		c := canonicalPath(candidate)
		if c == "" {
			return -1
		}
		bestIdx, bestLen := -1, -1
		for i, wtCanon := range canonByIdx {
			if (!allowMain && rawList[i].IsMain) || wtCanon == "" {
				continue
			}
			if isPathWithin(c, wtCanon) && len(wtCanon) > bestLen {
				bestIdx, bestLen = i, len(wtCanon)
			}
		}
		return bestIdx
	}

	// 1. Prefer most recent path matching any derived worktree.
	for p := len(sig.Paths) - 1; p >= 0; p-- {
		if idx := matchPath(sig.Paths[p], false); idx >= 0 {
			return idx
		}
	}
	// 2. Secondary fallback: explicit dir name or branch name mentioned in agent output.
	for h := len(sig.TextHints) - 1; h >= 0; h-- {
		txt := sig.TextHints[h]
		if txt == "" {
			continue
		}
		for i, w := range rawList {
			if w.IsMain {
				continue
			}
			dirBase := filepath.Base(w.Path)
			if dirBase != "" && dirBase != mainDirName && len(dirBase) >= 4 && strings.Contains(txt, dirBase) {
				return i
			}
			if !w.Detached && w.Branch != "" && len(w.Branch) >= 4 && w.Branch != mainBranch && strings.Contains(txt, w.Branch) {
				return i
			}
		}
	}
	// 3. If actively working and no derived worktree matched, attribute to main worktree.
	if sig.Working {
		for p := len(sig.Paths) - 1; p >= 0; p-- {
			if idx := matchPath(sig.Paths[p], true); idx >= 0 {
				return idx
			}
		}
	}
	return -1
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
	b worktreeAttrBucket,
	signalErr error, storageScan bool,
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

	hasWorking := len(b.workingActs) > 0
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

	var status *storage.WorktreeStatus
	if storageScan {
		status = &storage.WorktreeStatus{}
	}
	lifecycle, removable := classifyWorktreeLifecycle(ctx, w, mainWT, hasWorking, signalErr, status)
	return worktreeEntryView{
		Path:    w.Path,
		DirName: filepath.Base(w.Path),
		Branch:  w.Branch,
		Head:    w.Head, Detached: w.Detached,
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
	hasWorking bool,
	signalErr error, status *storage.WorktreeStatus,
) (string, bool) {
	if w.IsMain {
		return "main", false
	}
	if signalErr != nil {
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
	base := mainWT.Branch
	if mainWT.Detached {
		base = ""
	}
	mergeErr := mainAncestor(ctx, mainWT.Path, w.Head, mainWT.Head, base)
	var exitErr *exec.ExitError
	if mergeErr == nil {
		return "merged", true
	}
	if errors.As(mergeErr, &exitErr) && exitErr.ExitCode() == 1 {
		return "unmerged", false
	}
	return "check_failed", false
}

func sortWorktreeEntries(entries []worktreeEntryView) {
	// Order: derived worktrees (current topic -> working -> pending -> merged -> branch name), then main at bottom.
	lifecycleRank := func(lc string) int {
		switch lc {
		case "working":
			return 0
		case "pending", "dirty", "unmerged":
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

	repos := s.inspectRepos(r.Context(), tp.Projects, tp.ID)
	writeJSON(w, http.StatusOK, map[string]any{"repos": repos})
}

func (s *Server) handleRemoveTopicWorktrees(w http.ResponseWriter, r *http.Request) {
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
	var current projectWorktreesView
	inspection, _ := s.prepareRepos(r.Context(), []store.Project{*targetProj}, tp.ID)
	for _, repo := range inspection.views(r.Context(), tp.ID, nil) {
		for _, wt := range repo.Worktrees {
			if removalPathKey(wt.Path) == requested {
				current = repo
				break
			}
		}
	}
	if !current.IsGitRepo {
		writeErr(w, http.StatusBadRequest, errors.New("project is not a git repository"))
		return
	}
	if len(body.VerifiedHeads) > 0 && !localStorageRequest(r) {
		writeErr(w, 403, errors.New("仅本机支持核验"))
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

func (inspection repoInspection) removeTopicWorktreeBatch(ctx, runCtx context.Context, current projectWorktreesView, reqPaths []string, heads map[string]string, verify func(context.Context, []storage.PRKey) storage.Verification) ([]string, []worktreeRemoveFailure, []topicRemoval) {
	mainPath := current.RepoPath
	results := []topicRemoval{}
	byCanon := map[string]worktreeEntryView{}
	for _, wt := range current.Worktrees {
		if wt.IsMain {
			mainPath = wt.Path
		}
		byCanon[removalPathKey(wt.Path)] = wt
	}

	removed := []string{}
	failed := []worktreeRemoveFailure{}
	var keys []storage.PRKey
	for _, path := range reqPaths {
		wt := byCanon[removalPathKey(path)]
		if head := heads[wt.Path]; head != "" && head == wt.Head {
			keys = append(keys, current.prKey(wt))
		}
	}
	started := time.Now()
	proofs := verify(ctx, keys).Proofs
	if len(keys) > 0 {
		log.Printf("topic verify targets=%d elapsed=%s", len(keys), time.Since(started))
	}
	pruned := false
	for _, rawPath := range reqPaths {
		if ctx.Err() != nil || runCtx.Err() != nil {
			break
		}
		wt, ok := byCanon[removalPathKey(rawPath)]
		if !ok {
			failed = append(failed, worktreeRemoveFailure{Path: rawPath, Error: "未找到该 worktree"})
			continue
		}
		if wt.IsMain {
			failed = append(failed, worktreeRemoveFailure{Path: wt.Path, Error: "不能移除主仓"})
			continue
		}
		if wt.Prunable && pruned {
			removed = append(removed, wt.Path)
			continue
		}
		target := storage.Entry{RepoPath: current.RepoPath, ProjectID: current.ProjectID, Path: wt.Path}
		expected := heads[wt.Path]
		k := current.prKey(wt)
		wt.Removable = false
		for _, fresh := range inspection.views(ctx, "", &target) {
			if fresh.MainBranch != current.MainBranch {
				continue
			}
			for _, candidate := range fresh.Worktrees {
				if removalPathKey(candidate.Path) != removalPathKey(wt.Path) || candidate.Branch != wt.Branch || candidate.Head != wt.Head || candidate.Prunable != wt.Prunable {
					continue
				}
				if expected != "" && (expected != wt.Head || !applyProof(ctx, fresh, &candidate, k, proofs[k])) {
					continue
				}
				wt = candidate
			}
		}
		if !wt.Removable {
			failed = append(failed, worktreeRemoveFailure{Path: rawPath, Error: "无法确认工位空闲且已合入，请刷新后重试"})
			continue
		}
		result := topicRemoval{Path: wt.Path}
		if err := removeWorktree(runCtx, mainPath, current.MainBranch, wt, &result.BranchResult, inspection.recheck(target, wt, current.MainBranch, k, proofs[k])); err != nil {
			failed = append(failed, worktreeRemoveFailure{Path: wt.Path, Error: removalMessage(err)})
			continue
		}
		results = append(results, result)
		pruned = pruned || wt.Prunable
		removed = append(removed, wt.Path)
	}
	return removed, failed, results
}
