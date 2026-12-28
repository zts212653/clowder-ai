package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxSearchVisitedPerRepo = 8000
	maxSearchResults        = 80
	maxGitDiffBytes         = 256 * 1024
	gitCmdTimeout           = 15 * time.Second
)

type fsSearchHit struct {
	RepoID   string `json:"repoId"`
	RepoName string `json:"repoName"`
	Name     string `json:"name"`
	Path     string `json:"path"`
	RelPath  string `json:"relPath"`
	IsDir    bool   `json:"isDir"`
	Hidden   bool   `json:"hidden,omitempty"`
	score    int
}

type gitChangeFile struct {
	Path       string `json:"path"`
	RelPath    string `json:"relPath"`
	OrigPath   string `json:"origPath,omitempty"`
	Status     string `json:"status"` // M, A, D, R, C, U
	Staged     bool   `json:"staged"`
	Unstaged   bool   `json:"unstaged"`
	Conflicted bool   `json:"conflicted,omitempty"`
	Additions  int    `json:"additions"`
	Deletions  int    `json:"deletions"`
}

type gitRepoStatus struct {
	ProjectID      string              `json:"projectId"`
	ProjectName    string              `json:"projectName"`
	ProjectPath    string              `json:"projectPath"`
	DirName        string              `json:"dirName,omitempty"`
	MainBranch     string              `json:"mainBranch,omitempty"`
	IsGitRepo      bool                `json:"isGitRepo"`
	IsWorktree     bool                `json:"isWorktree,omitempty"`
	IsMain         bool                `json:"isMain,omitempty"`
	IsSubmodule    bool                `json:"isSubmodule,omitempty"`
	Branch         string              `json:"branch,omitempty"`
	Upstream       string              `json:"upstream,omitempty"`
	Ahead          int                 `json:"ahead,omitempty"`
	Behind         int                 `json:"behind,omitempty"`
	AheadMain      int                 `json:"aheadMain,omitempty"`
	TopicID        string              `json:"topicId,omitempty"`
	TopicTitle     string              `json:"topicTitle,omitempty"`
	IsCurrentTopic bool                `json:"isCurrentTopic,omitempty"`
	Agents         []worktreeAgentView `json:"agents,omitempty"`
	Files          []gitChangeFile     `json:"files"`
	FilesTruncated bool                `json:"filesTruncated,omitempty"`
	TotalFiles     int                 `json:"totalFiles,omitempty"`
	Error          string              `json:"error,omitempty"`
	ErrorCode      string              `json:"errorCode,omitempty"`
}

func (s *Server) handleCreateTopicFS(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	if len(tp.Projects) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("topic has no attached project"))
		return
	}

	var body struct {
		ParentPath string `json:"parentPath"`
		Name       string `json:"name"`
		IsDir      bool   `json:"isDir"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	segments, err := parseRelativeFSSegments(body.Name)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	matchedRoot, resolvedParent, status, err := s.resolveTopicFSParent(r.Context(), tp, body.ParentPath)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	rootEval, err := procutil.EvalPath(matchedRoot)
	if err != nil {
		writeErr(w, http.StatusForbidden, errors.New("workspace root unavailable"))
		return
	}
	baseDir, relSegments, status, err := resolveCreateTargetWithinRoot(resolvedParent, rootEval, segments)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	target, status, err := createFSEntryInRoot(baseDir, rootEval, relSegments, body.IsDir)
	if err != nil {
		writeErr(w, status, err)
		return
	}

	info, _ := os.Stat(target)
	var modMs int64
	if info != nil {
		modMs = info.ModTime().UnixMilli()
	}
	rel, _ := filepath.Rel(rootEval, target)
	baseName := filepath.Base(target)
	writeJSON(w, http.StatusCreated, map[string]any{
		"entry": treeEntry{
			Name: baseName, Path: target, IsDir: body.IsDir,
			Hidden: isHiddenTreeEntry(baseName), ModTime: modMs,
		},
		"relPath": filepath.ToSlash(rel),
	})
}

func isWindowsDriveAbsPath(p string) bool {
	return len(p) >= 3 && isWindowsDrivePath(p) && (p[2] == '/' || p[2] == '\\')
}

func parseRelativeFSSegments(raw string) ([]string, error) {
	return parseRelativeFSSegmentsForOS(raw, goruntime.GOOS)
}

func parseRelativeFSSegmentsForOS(raw, goos string) ([]string, error) {
	if strings.ContainsRune(raw, 0) || strings.TrimSpace(raw) == "" {
		return nil, errors.New("invalid file or folder name")
	}

	isWin := goos == "windows"
	var candidate string
	if isWin {
		// On Windows, do not TrimSpace the whole input: trailing spaces/dots on any
		// segment must be rejected rather than silently stripped so API responses
		// never diverge from the on-disk Win32 name.
		if filepath.IsAbs(raw) || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "\\") ||
			isWindowsDriveAbsPath(raw) {
			return nil, errors.New("name must be relative")
		}
		candidate = strings.TrimRight(raw, "/\\")
	} else {
		trimmedSpace := strings.TrimSpace(raw)
		if filepath.IsAbs(raw) || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "\\") ||
			strings.HasPrefix(trimmedSpace, "/") || strings.HasPrefix(trimmedSpace, "\\") {
			return nil, errors.New("name must be relative")
		}
		candidate = strings.Trim(trimmedSpace, "/\\")
	}

	if candidate == "" {
		return nil, errors.New("invalid file or folder name")
	}
	segments := strings.FieldsFunc(candidate, func(r rune) bool { return r == '/' || r == '\\' })
	if len(segments) == 0 {
		return nil, errors.New("invalid file or folder name")
	}
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			return nil, errors.New("name cannot contain . or ..")
		}
		if isWin {
			if err := validateWindowsFSSegment(seg); err != nil {
				return nil, err
			}
		}
	}
	return segments, nil
}

func (s *Server) resolveTopicFSParent(ctx context.Context, tp store.Topic, parentReq string) (string, string, int, error) {
	parentReq = strings.TrimSpace(parentReq)
	if parentReq == "" {
		parentReq = tp.Projects[0].Path
	}
	if procutil.IsUNCOrDevicePath(parentReq) {
		return "", "", http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported")
	}
	var matchedRoot, resolvedParent string
	for _, proj := range tp.Projects {
		if res, rErr := resolveWithinRoot(parentReq, proj.Path); rErr == nil {
			matchedRoot, resolvedParent = proj.Path, res
			break
		}
	}
	if resolvedParent == "" {
		for _, wtRoot := range s.topicWorktreeRoots(ctx, tp) {
			if res, rErr := resolveWithinRoot(parentReq, wtRoot); rErr == nil {
				matchedRoot, resolvedParent = wtRoot, res
				break
			}
		}
	}
	if resolvedParent == "" {
		return "", "", http.StatusForbidden, errors.New("parent path is outside attached workspace roots")
	}
	pInfo, err := os.Stat(resolvedParent)
	if err != nil || !pInfo.IsDir() {
		return "", "", http.StatusBadRequest, errors.New("parent path is not a directory")
	}
	return matchedRoot, resolvedParent, 0, nil
}

// resolveCreateTargetWithinRoot walks any already-existing prefix segments under
// resolvedParent and ensures every existing component (including symlinks and
// Windows directory junctions) resolves inside rootEval before returning the
// deepest verified real directory and the remaining non-existent segments.
func resolveCreateTargetWithinRoot(resolvedParent, rootEval string, segments []string) (string, []string, int, error) {
	cur := resolvedParent
	for i, seg := range segments {
		next := filepath.Join(cur, seg)
		_, lerr := os.Lstat(next)
		if errors.Is(lerr, os.ErrNotExist) {
			return cur, segments[i:], 0, nil
		}
		if lerr != nil {
			if errors.Is(lerr, os.ErrPermission) {
				return "", nil, http.StatusForbidden, errors.New("target path escapes workspace root")
			}
			status, safeErr := classifyFSCreateError(lerr, false)
			return "", nil, status, safeErr
		}

		evalNext, eErr := procutil.EvalPath(next)
		if eErr != nil || !isPathWithin(evalNext, rootEval) {
			return "", nil, http.StatusForbidden, errors.New("target path escapes workspace root")
		}
		if i == len(segments)-1 {
			return "", nil, http.StatusConflict, errors.New("file or folder already exists")
		}
		info, sErr := os.Stat(evalNext)
		if sErr != nil || !info.IsDir() {
			return "", nil, http.StatusBadRequest, errors.New("parent path is not a directory")
		}
		cur = evalNext
	}
	return "", nil, http.StatusConflict, errors.New("file or folder already exists")
}

func classifyFSCreateError(err error, isDir bool) (int, error) {
	if err == nil {
		return 0, nil
	}
	if errors.Is(err, os.ErrExist) {
		if isDir {
			return http.StatusConflict, errors.New("file or folder already exists")
		}
		return http.StatusConflict, errors.New("file already exists")
	}
	if errors.Is(err, os.ErrPermission) {
		return http.StatusForbidden, errors.New("permission denied")
	}
	if isOSInvalidFileNameErr(err) {
		return http.StatusBadRequest, errors.New("invalid file or folder name")
	}
	if errors.Is(err, syscall.ENOTDIR) {
		return http.StatusBadRequest, errors.New("parent path is not a directory")
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "escapes from parent") {
		return http.StatusForbidden, errors.New("target path escapes workspace root")
	}
	if strings.Contains(msg, "invalid") {
		return http.StatusBadRequest, errors.New("invalid file or folder name")
	}
	if isDir {
		return http.StatusInternalServerError, errors.New("failed to create folder")
	}
	return http.StatusInternalServerError, errors.New("failed to create file")
}

// createFSEntryInRoot creates relSegments beneath baseDir using a handle-pinned
// os.Root so concurrent symlink/junction swaps cannot escape baseDir, then
// re-verifies the resulting entry resolves within rootEval.
func createFSEntryInRoot(baseDir, rootEval string, relSegments []string, isDir bool) (string, int, error) {
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		status, safeErr := classifyFSCreateError(err, isDir)
		return "", status, safeErr
	}
	defer root.Close()

	relTarget := filepath.Join(relSegments...)
	if _, statErr := root.Lstat(relTarget); statErr == nil {
		return "", http.StatusConflict, errors.New("file or folder already exists")
	}

	if isDir {
		if err := root.MkdirAll(relTarget, 0o755); err != nil {
			status, safeErr := classifyFSCreateError(err, true)
			return "", status, safeErr
		}
	} else {
		if len(relSegments) > 1 {
			parentRel := filepath.Join(relSegments[:len(relSegments)-1]...)
			if err := root.MkdirAll(parentRel, 0o755); err != nil {
				status, safeErr := classifyFSCreateError(err, false)
				return "", status, safeErr
			}
		}
		f, err := root.OpenFile(relTarget, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			status, safeErr := classifyFSCreateError(err, false)
			return "", status, safeErr
		}
		_ = f.Close()
	}

	target := filepath.Join(append([]string{baseDir}, relSegments...)...)
	finalTarget, err := procutil.EvalPath(target)
	if err != nil || !isPathWithin(finalTarget, rootEval) {
		_ = root.Remove(relTarget)
		return "", http.StatusForbidden, errors.New("target path escapes workspace root")
	}
	return finalTarget, 0, nil
}

func (s *Server) handleSearchTopicFS(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"

	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	if q == "" || len(tp.Projects) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"results": []fsSearchHit{}, "truncated": false})
		return
	}

	searchRoots := s.resolveTopicFSSearchRoots(r.Context(), tp, strings.TrimSpace(r.URL.Query().Get("root")))
	qLower := strings.ToLower(q)
	hits := make([]fsSearchHit, 0, 32)
	truncated := false
	for _, proj := range searchRoots {
		projHits, projTrunc := searchRepoFS(proj, qLower, includeHidden)
		hits = append(hits, projHits...)
		truncated = truncated || projTrunc
	}

	sortFSSearchHits(hits)
	if len(hits) > maxSearchResults {
		hits = hits[:maxSearchResults]
		truncated = true
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": hits, "truncated": truncated})
}

func (s *Server) resolveTopicFSSearchRoots(ctx context.Context, tp store.Topic, reqRoot string) []store.Project {
	if reqRoot != "" {
		reqCanon := canonicalPath(reqRoot)
		for _, wtRoot := range s.topicWorktreeRoots(ctx, tp) {
			if canonicalPath(wtRoot) == reqCanon {
				return []store.Project{{ID: "wt:" + reqCanon, Name: filepath.Base(wtRoot), Path: wtRoot}}
			}
		}
	}
	return tp.Projects
}

func searchRepoFS(proj store.Project, qLower string, includeHidden bool) ([]fsSearchHit, bool) {
	if procutil.IsUNCOrDevicePath(proj.Path) {
		return nil, false
	}
	root := filepath.Clean(proj.Path)
	visited := 0
	truncated := false
	var hits []fsSearchHit
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || p == root {
			return nil
		}
		visited++
		if visited > maxSearchVisitedPerRepo {
			truncated = true
			return fs.SkipAll
		}
		name := d.Name()
		if alwaysIgnoredTreeEntries[name] {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		hidden := isHiddenTreeEntry(name)
		if !includeHidden && hidden {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if info, infoErr := d.Info(); infoErr == nil && procutil.IsLinkInfo(info) {
				return filepath.SkipDir
			}
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if score := scoreFSSearchMatch(name, relSlash, qLower); score >= 0 {
			hits = append(hits, fsSearchHit{
				RepoID: proj.ID, RepoName: proj.Name, Name: name,
				Path: p, RelPath: relSlash, IsDir: procutil.DirEntryIsDir(filepath.Dir(p), d), Hidden: hidden, score: score,
			})
		}
		// Never recurse into gigantic VCS/dependency internals during filename search.
		if d.IsDir() && (name == ".git" || name == "node_modules") {
			return filepath.SkipDir
		}
		return nil
	})
	return hits, truncated
}

func scoreFSSearchMatch(name, relSlash, qLower string) int {
	nameLower := strings.ToLower(name)
	switch {
	case nameLower == qLower:
		return 0
	case strings.HasPrefix(nameLower, qLower):
		return 1
	case strings.Contains(nameLower, qLower):
		return 2
	case strings.Contains(strings.ToLower(relSlash), qLower):
		return 3
	default:
		return -1
	}
}

func sortFSSearchHits(hits []fsSearchHit) {
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score < hits[j].score
		}
		if hits[i].IsDir != hits[j].IsDir {
			return !hits[i].IsDir // prefer files when searching
		}
		if len(hits[i].RelPath) != len(hits[j].RelPath) {
			return len(hits[i].RelPath) < len(hits[j].RelPath)
		}
		return strings.ToLower(hits[i].RelPath) < strings.ToLower(hits[j].RelPath)
	})
}

func (s *Server) handleTopicGitStatus(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope != "branch" {
		scope = "working"
	}
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"repos": s.inspectTopicGitRepos(r.Context(), tp, scope)})
}

func countSmallTextLines(path string) int {
	if strings.TrimSpace(path) == "" || procutil.IsUNCOrDevicePath(path) {
		return 0
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > 128*1024 {
		return 0
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return 0
	}
	sample := len(data)
	if sample > 4096 {
		sample = 4096
	}
	if bytes.IndexByte(data[:sample], 0) >= 0 {
		return 0
	}
	n := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		n++
	}
	return n
}

func (s *Server) handleTopicGitDiff(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	repoPath := strings.TrimSpace(r.URL.Query().Get("repo"))
	relPath := strings.TrimSpace(r.URL.Query().Get("path"))
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope != "branch" {
		scope = "working"
	}
	if relPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	var matchedRoot, matchedName string
	cleanRepo := filepath.Clean(repoPath)
	cleanCanon := canonicalPath(cleanRepo)
	for i := range tp.Projects {
		if repoPath == "" && i == 0 {
			matchedRoot, matchedName = tp.Projects[i].Path, tp.Projects[i].Name
			break
		}
		if procutil.SamePath(tp.Projects[i].Path, cleanRepo) || (cleanCanon != "" && canonicalPath(tp.Projects[i].Path) == cleanCanon) {
			matchedRoot, matchedName = tp.Projects[i].Path, tp.Projects[i].Name
			break
		}
	}
	if matchedRoot == "" && repoPath != "" && !procutil.IsUNCOrDevicePath(repoPath) {
		for _, proj := range tp.Projects {
			if root, name, ok := resolveNestedGitRoot(cleanRepo, proj.Path); ok {
				matchedRoot, matchedName = root, name
				break
			}
		}
	}
	if matchedRoot == "" && repoPath != "" && !procutil.IsUNCOrDevicePath(repoPath) {
		for _, wtRoot := range s.topicWorktreeRoots(r.Context(), tp) {
			if procutil.SamePath(wtRoot, cleanRepo) || (cleanCanon != "" && canonicalPath(wtRoot) == cleanCanon) {
				matchedRoot, matchedName = wtRoot, filepath.Base(wtRoot)
				break
			}
			if root, name, ok := resolveNestedGitRoot(cleanRepo, wtRoot); ok {
				matchedRoot, matchedName = root, name
				break
			}
		}
	}
	if matchedRoot == "" {
		writeErr(w, http.StatusForbidden, errors.New("repo is not attached to this topic"))
		return
	}
	if procutil.IsUNCOrDevicePath(matchedRoot) {
		writeErr(w, http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported"))
		return
	}

	cleanRel := filepath.Clean(filepath.FromSlash(relPath))
	if filepath.IsAbs(cleanRel) || cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid relative path"))
		return
	}
	target, resErr := procutil.ResolveWithinRoot(matchedRoot, cleanRel, procutil.ResolveRootOptions{
		AllowOSSegments: true,
	})
	if resErr != nil {
		if errors.Is(resErr, procutil.ErrPathOutsideRoot) || errors.Is(resErr, os.ErrPermission) {
			writeErr(w, http.StatusForbidden, errors.New("path escapes repository root"))
			return
		}
		writeErr(w, http.StatusBadRequest, resErr)
		return
	}
	_, existsErr := os.Lstat(target)
	targetExists := existsErr == nil
	relSlash := filepath.ToSlash(cleanRel)

	// Check if file is untracked.
	porcelain, _ := runGit(r.Context(), matchedRoot, "status", "--porcelain=v1", "--", relSlash)
	isUntracked := strings.HasPrefix(string(porcelain), "??")

	var diffText string
	var truncated bool
	var isBinary bool

	if isUntracked && targetExists {
		diffText, truncated, isBinary = buildUntrackedDiff(target, relSlash)
	} else if !isUntracked {
		var out []byte
		var diffErr error
		if scope == "branch" {
			if baseRef := resolveWorktreeBranchBase(r.Context(), matchedRoot); baseRef != "" {
				out, diffErr = runGit(r.Context(), matchedRoot, "diff", "--no-color", baseRef, "--", relSlash)
			} else {
				diffErr = errors.New("no branch base")
			}
		}
		if scope != "branch" || diffErr != nil {
			// Compare working tree + index against HEAD; fallback for unborn HEAD.
			out, diffErr = runGit(r.Context(), matchedRoot, "diff", "--no-color", "HEAD", "--", relSlash)
			if diffErr != nil {
				stagedOut, _ := runGit(r.Context(), matchedRoot, "diff", "--no-color", "--cached", "--", relSlash)
				unstagedOut, _ := runGit(r.Context(), matchedRoot, "diff", "--no-color", "--", relSlash)
				out = append(stagedOut, unstagedOut...)
			}
		}
		if len(out) > maxGitDiffBytes {
			out = out[:maxGitDiffBytes]
			truncated = true
		}
		if bytes.Contains(out, []byte("\nBinary files ")) || bytes.HasPrefix(out, []byte("Binary files ")) {
			isBinary = true
		}
		diffText = string(out)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"repoPath":  matchedRoot,
		"repoName":  matchedName,
		"relPath":   relSlash,
		"fullPath":  target,
		"diff":      diffText,
		"truncated": truncated,
		"isBinary":  isBinary,
		"untracked": isUntracked,
		"scope":     scope,
	})
}

func buildUntrackedDiff(fullPath, relSlash string) (diffText string, truncated bool, isBinary bool) {
	f, err := os.Open(fullPath)
	if err != nil {
		return "", false, false
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, maxGitDiffBytes+1))
	if err != nil {
		return "", false, false
	}
	if len(data) > maxGitDiffBytes {
		data = data[:maxGitDiffBytes]
		truncated = true
	}
	sample := len(data)
	if sample > 8192 {
		sample = 8192
	}
	if bytes.IndexByte(data[:sample], 0) >= 0 {
		return "", truncated, true
	}

	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	var b strings.Builder
	fmt.Fprintf(&b, "--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", relSlash, len(lines))
	for _, line := range lines {
		b.WriteByte('+')
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return b.String(), truncated, false
}
