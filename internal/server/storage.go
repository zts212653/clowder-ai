package server

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) storageSources() storage.Sources {
	return storage.Sources{
		Verify: verifyPRs,
		BuildRoots: func(ctx context.Context) []storage.Entry {
			projects, err := s.store.ListProjects(ctx)
			if err != nil {
				return nil
			}
			var containers []string
			for _, p := range projects {
				if !filepath.IsAbs(p.Path) || procutil.IsFilesystemRoot(p.Path) || procutil.IsUNCOrDevicePath(p.Path) {
					continue
				}
				if _, err := os.Lstat(filepath.Join(p.Path, ".git")); os.IsNotExist(err) {
					containers = append(containers, p.Path)
				}
			}
			return storage.BuildCaches(ctx, containers)
		},
		DataPath: s.commonsH.DataPath(),
		ScratchRoots: func(ctx context.Context) []string {
			projects, err := s.store.ListProjects(ctx)
			if err != nil {
				return nil
			}
			roots := engine.ScratchRoots(s.commonsH.DataPath(), projects)
			return slices.DeleteFunc(roots, func(p string) bool { return !engine.SafeScratchRoot(p) })
		},
		Worktrees:            s.storageWorktrees,
		RemoveWorktree:       s.storageRemover(),
		RemoveUntrackedShell: s.storageRemoveUntrackedShell,
		Orphan: func(ctx context.Context, cat, id string) bool {
			if s.engine == nil || s.engine.IsTopicBusy(id) {
				return false
			}
			if cat == "works" {
				_, err := s.store.GetWork(ctx, id)
				return errors.Is(err, store.ErrNotFound)
			}
			_, err := s.store.GetTopic(ctx, id)
			return errors.Is(err, store.ErrNotFound)
		},
		DSHIdle: func(ctx context.Context) bool {
			if s.engine == nil {
				return false
			}
			for _, slot := range s.engine.ActiveSlots() {
				a, err := s.store.GetAgent(ctx, slot.AgentID)
				if err != nil || a.Adapter == "deepseek" {
					return false
				}
			}
			return true
		},
	}
}

func (s *Server) storageWorktrees(ctx context.Context) ([]storage.Entry, error) {
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return nil, err
	}
	var entries []storage.Entry
	inspection, err := s.prepareRepos(ctx, projects, "")
	inspection.storageScan = true
	for _, view := range inspection.views(ctx, "", nil) {
		for _, wt := range view.Worktrees {
			e := storage.Entry{
				MainBranch: view.MainBranch, Head: wt.Head, Detached: wt.Detached, Status: wt.status, PRKey: view.prKey(wt),
				Path: wt.Path, Name: wt.Branch, RepoName: view.RepoName, RepoPath: view.RepoPath,
				Group: "worktrees", ProjectID: view.ProjectID, Lifecycle: wt.Lifecycle, TopicID: wt.TopicID,
			}
			for _, ag := range wt.Agents {
				if ag.Working {
					e.AgentIDs = append(e.AgentIDs, ag.AgentID)
				}
			}
			e.Unreferenced = wt.unreferenced
			if !wt.IsMain && wt.Removable && !wt.Prunable {
				e.CleanKind = "merged_worktree"
			} else if !wt.IsMain && !wt.Prunable && gitOID.MatchString(wt.Head) {
				switch wt.Lifecycle {
				case "unmerged":
					if wt.Detached {
						e.CleanKind = storage.ForceWorktree
					} else if wt.Branch != "" {
						e.CleanKind = storage.KeepBranchWorktree
					}
				case "dirty":
					e.CleanKind = storage.ForceWorktree
				}
			}
			entries = append(entries, e)
		}
	}
	return append(entries, untrackedEntries(inspection.repos, projects)...), err
}

func untrackedEntries(repos []discoveredRepo, projects []store.Project) (out []storage.Entry) {
	containers := map[string]bool{}
	worktrees := map[string]bool{}
	registered := map[string]bool{}
	for _, p := range projects {
		registered[removalPathKey(p.Path)] = true
	}
	for _, r := range repos {
		worktrees[removalPathKey(r.path)+"-worktrees"] = true
		if r.container != "" {
			containers[r.container] = true
			registered[removalPathKey(r.container)] = true
		}
		for _, w := range r.list {
			registered[removalPathKey(w.Path)] = true
		}
	}
	for _, r := range repos {
		if r.container == "" && r.exact && procutil.SamePath(procutil.ResolveParent(r.project.Path), procutil.ResolveParent(r.path)) {
			out = append(out, storage.Derived(filepath.Dir(r.path), filepath.Base(r.path)+"-", registered, worktrees)...)
		}
	}
	for parent := range containers {
		out = append(out, storage.Derived(parent, "", registered, worktrees)...)
		out = append(out, storage.Untracked(parent, registered)...)
	}
	return out
}

// Each Sources instance belongs to one request. Prepare only after the first
// validated worktree target reaches the removal callback.
func (s *Server) storageRemover() func(context.Context, storage.Entry, *storage.BranchResult) error {
	var batch *repoInspection
	return func(ctx context.Context, e storage.Entry, branch *storage.BranchResult) error {
		if batch == nil {
			projects, err := s.store.ListProjects(ctx)
			if err != nil {
				return err
			}
			inspection, _ := s.prepareRepos(ctx, projects, "")
			inspection.storageScan = true
			batch = &inspection
		}
		return batch.removeEntry(ctx, e, branch)
	}
}

func (batch repoInspection) removeEntry(ctx context.Context, e storage.Entry, branch *storage.BranchResult) error {
	for _, v := range batch.views(ctx, "", &e) {
		if v.MainBranch != e.MainBranch {
			continue
		}
		for _, wt := range v.Worktrees {
			if wt.IsMain || wt.Prunable != e.Prunable || removalPathKey(wt.Path) != removalPathKey(e.Path) {
				continue
			}
			if (!wt.Prunable && !gitOID.MatchString(e.Head)) || wt.Head != e.Head || wt.Branch != e.Name || wt.Detached != e.Detached {
				return storage.ErrUnsafe
			}
			if batch.storageScan && (e.Status == nil || wt.status == nil || !slices.Equal(e.Status.Ignored, wt.status.Ignored)) {
				return removalFailure("changed", "", storage.ErrUnsafe)
			}
			if e.PRNumber > 0 && !applyProof(ctx, v, &wt, e.PRKey, storage.Proof{Number: e.PRNumber, MergeOID: e.MergeOID}) {
				return storage.ErrUnsafe
			}
			if e.CleanKind == storage.KeepBranchWorktree || e.CleanKind == storage.ForceWorktree {
				if !matchesRemoval(e, wt) {
					return removalFailure("changed", "", storage.ErrUnsafe)
				}
				wt.Removable = true
				wt.keepBranch = true
			}
			if !wt.Removable {
				r := storage.WorktreeResult{Reason: wt.Lifecycle, TopicID: wt.TopicID}
				for _, a := range wt.Agents {
					if a.Working {
						r.AgentIDs = append(r.AgentIDs, a.AgentID)
					}
				}
				return &storage.WorktreeError{WorktreeResult: r, Err: storage.ErrUnsafe}
			}
			return removeWorktree(ctx, v.RepoPath, v.MainBranch, wt, branch)
		}
	}
	return storage.ErrUnsafe
}

func (s *Server) registerStorage() {
	runScan := func(ctx context.Context, opts storage.ScanOptions, local bool, progress func(storage.Snapshot)) (storage.Snapshot, error) {
		src := s.storageSources()
		src.PriorityPath = opts.PriorityPath
		src.Scope = opts.Scope
		src.Full = opts.Full
		if !local {
			src.Verify = nil
		}
		return src.Scan(ctx, progress)
	}
	s.storage = storage.New(runScan, func(v storage.Snapshot) {
		if s.engine != nil {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "storage_scan_updated", Data: v})
		}
	})
	s.storage.SetCachePath(func() string { return s.commonsH.DataPath() })
	s.mux.HandleFunc("GET /api/v1/storage/snapshot", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, s.storage.Snapshot()) })
	s.mux.HandleFunc("POST /api/v1/storage/scan", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			PriorityPath string `json:"priorityPath"`
			Auto         bool   `json:"auto"`
			Scope        string `json:"scope"`
			Full         bool   `json:"full"`
		}
		if err := decodeOptionalJSONWithLimit(r, &req, 64<<10); err != nil {
			writeErr(w, 400, err)
			return
		}
		if !storage.ValidScope(req.Scope) {
			writeErr(w, 400, errors.New("invalid scan scope"))
			return
		}
		if req.Auto && (req.Scope != "" || req.Full) {
			writeErr(w, 400, errors.New("auto scan only supports default fast scan"))
			return
		}
		opts := storage.ScanOptions{
			PriorityPath: req.PriorityPath,
			Scope:        req.Scope,
			Full:         req.Full,
			Auto:         req.Auto,
		}
		snap := s.storage.StartScanWithOptions(opts, localStorageRequest(r))
		status := http.StatusAccepted
		if snap.Status != "scanning" {
			status = http.StatusOK
		}
		writeJSON(w, status, snap)
	})
	s.mux.HandleFunc("POST /api/v1/storage/scan/cancel", func(w http.ResponseWriter, r *http.Request) {
		s.storage.CancelScan()
		writeJSON(w, 200, s.storage.Snapshot())
	})
	s.mux.HandleFunc("POST /api/v1/storage/clean/cancel", func(w http.ResponseWriter, r *http.Request) {
		if !localStorageRequest(r) {
			writeErr(w, 403, storage.ErrUnsafe)
			return
		}
		s.storage.StopCleaning()
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	s.mux.HandleFunc("POST /api/v1/storage/reveal", s.storageAction)
	s.mux.HandleFunc("POST /api/v1/storage/clean-worktrees", s.storageAction)
	s.mux.HandleFunc("POST /api/v1/storage/clean", s.storageAction)
}

// isOwnerControlRequest reports whether the caller is either the local host loopback UI
// or a mutually-paired same-sovereignty computer (OwnedNode) over an E2EE tunnel.
func isOwnerControlRequest(r *http.Request) bool {
	return isLoopbackRequest(r) || relay.IsOwnedNodeTunnel(r.Context())
}

func localStorageRequest(r *http.Request) bool {
	return isOwnerControlRequest(r)
}

func (s *Server) storageAction(w http.ResponseWriter, r *http.Request) {
	if !localStorageRequest(r) {
		writeErr(w, 403, storage.ErrUnsafe)
		return
	}
	if r.URL.Path == "/api/v1/storage/reveal" && !isLoopbackRequest(r) {
		writeErr(w, 403, storage.ErrUnsafe)
		return
	}
	if r.URL.Path != "/api/v1/storage/reveal" && s.rejectNonHumanRequest(w, r, "仅限人类直接清理，Agent 请提交审批") {
		return
	}
	if r.URL.Path == "/api/v1/storage/clean-worktrees" {
		var req struct {
			Confirmed bool             `json:"confirmed"`
			Targets   []storage.Target `json:"targets"`
		}
		if err := decodeStrictJSONWithLimit(r, &req, largeJSONBodyLimitBytes); err != nil {
			writeErr(w, 400, err)
			return
		}
		result, err := s.storage.CleanWorktrees(r.Context(), s.storageSources(), req.Targets, req.Confirmed)
		if errors.Is(err, storage.ErrInvalidTargets) {
			writeErr(w, 400, err)
		} else if err != nil {
			storageConflict(w, err)
		} else {
			writeJSON(w, 200, result)
		}
		return
	}
	var freed int64
	var err error
	if r.URL.Path == "/api/v1/storage/reveal" {
		var req struct {
			Path       string
			OpenFolder bool
		}
		if err = decodeJSON(r, &req); err != nil {
			writeErr(w, 400, err)
			return
		}
		fn := s.osHooks.revealFile
		if fn == nil {
			fn = opener.RevealPath
		}
		if req.OpenFolder {
			fn = func(path string) error {
				info, err := os.Lstat(path)
				if err != nil {
					return err
				}
				if !info.IsDir() {
					return storage.ErrUnsafe
				}
				if s.osHooks.openFile != nil {
					return s.osHooks.openFile(path)
				}
				return opener.OpenFile(path)
			}
		}
		err = s.storage.Reveal(req.Path, fn)
	} else {
		var req storage.Target
		if err = decodeJSON(r, &req); err != nil {
			writeErr(w, 400, err)
			return
		}
		freed, err = s.storage.Clean(r.Context(), s.storageSources(), req)
	}
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, storage.ErrUnsafe) || errors.Is(err, storage.ErrBusy) || errors.Is(err, storage.ErrScanning) {
			storageConflict(w, err)
			return
		}
		writeErr(w, status, err)
		return
	}
	writeJSON(w, 200, map[string]int64{"freedBytes": freed})
}

func storageConflict(w http.ResponseWriter, err error) {
	code, msg := "stale_target", "清理目标已失效，请重新扫描"
	if errors.Is(err, storage.ErrBusy) {
		code, msg = "cleaning_busy", "正在清理，请稍后再试"
	}
	if errors.Is(err, storage.ErrScanning) {
		code, msg = "scanning_busy", "正在扫描，请稍后再试"
	}
	writeJSON(w, 409, map[string]string{"code": code, "error": msg})
}

func summarizeWorktreeStatus(ctx context.Context, path string, raw []byte, status *storage.WorktreeStatus) string {
	parsed := parseGitPorcelainV2Z(path, raw)
	if parsed.invalid || len(raw) > 0 && len(parsed.files)+len(parsed.ignored) == 0 {
		return "check_failed"
	}
	status.Digest = sha256.Sum256(raw[:len(raw)-parsed.ignoredBytes])
	status.Ignored = parsed.ignored
	status.Count = len(parsed.files)
	if status.Count > 0 {
		onlyModified := true
		for _, conflict := range []bool{true, false} {
			for _, f := range parsed.files {
				if f.Conflicted != conflict {
					continue
				}
				onlyModified = onlyModified && !f.Staged && f.Unstaged && f.Status == "M" && !conflict
				if len(status.Changes) < 8 {
					kind := f.Status
					if conflict {
						kind = "conflict"
					}
					status.Changes = append(status.Changes, storage.Change{Path: f.RelPath, Kind: kind})
				}
			}
		}
		if onlyModified {
			_, err := runGit(ctx, path, "--no-optional-locks", "diff", "--quiet", "--no-ext-diff")
			status.NoDiff = err == nil
		}
		return "dirty"
	}
	return ""
}

type storageApproval struct{ s *Server }
type storageProposal struct {
	ScannedAt time.Time        `json:"snapshotScannedAt"`
	Targets   []storage.Target `json:"targets"`
}

func (storageApproval) ActionType() string                          { return "storage.clean" }
func (storageApproval) ActionLabel() string                         { return "永久清理" }
func (storageApproval) DefaultWakePolicy() store.ApprovalWakePolicy { return store.ApprovalWakeNever }

func (h storageApproval) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (v engine.ApprovalValidation, err error) {
	var p storageProposal
	if err = json.Unmarshal(raw, &p); err != nil {
		return v, err
	}
	if len(p.Targets) == 0 || len(p.Targets) > 100 {
		return v, storage.ErrInvalidTargets
	}
	snap := h.s.storage.Snapshot()
	if !snap.MatchesScan(p.ScannedAt) {
		return v, errors.New("扫描已更新或不可用，请重新研判")
	}
	entries := map[storage.Target]storage.Entry{}
	for _, e := range snap.Entries {
		if e.NeedsReview() && e.SizeState == storage.SizeComplete {
			entries[storage.Target{Kind: e.CleanKind, Path: e.Path, ProjectID: e.ProjectID}] = e
		}
	}
	var total int64
	for _, t := range p.Targets {
		e, ok := entries[t]
		if !ok {
			return v, storage.ErrUnsafe
		}
		delete(entries, t)
		total += e.Bytes
		label := cmp.Or(map[string]string{storage.Directory: "未登记目录", "shared_go_cache": "共享构建缓存", storage.ForceWorktree: "强制移除工作树", storage.KeepBranchWorktree: "保留分支"}[t.Kind], "工作树")
		if e.Detached {
			label += " · 分离提交 " + e.Unreferenced
		}
		if e.Status != nil {
			label += fmt.Sprintf(" · %d 项改动 / %d 项忽略", e.Status.Count, len(e.Status.Ignored))
		}
		if e.PR != nil && e.PR.State == "OPEN" {
			label += " · PR 进行中"
		}
		v.Preview = append(v.Preview, store.ApprovalPreviewRow{Label: label, Value: fmt.Sprintf("%s · %.2f MiB", t.Path, float64(e.Bytes)/(1<<20))})
	}
	v.Title = fmt.Sprintf("永久清理 %d 项（%.2f MiB）", len(p.Targets), float64(total)/(1<<20))
	v.Summary = fmt.Sprintf("扫描时间 %s。未提交改动、忽略文件和未登记目录内容将永久删除，分离提交可能丢失。", p.ScannedAt.Local().Format(time.DateTime))
	v.OverrideMetadata = true
	v.NormalizedPayload, err = json.Marshal(p)
	return v, err
}

func (h storageApproval) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	var p storageProposal
	if err := json.Unmarshal([]byte(a.PayloadJSON), &p); err != nil {
		return nil, "", err
	}
	src := h.s.storageSources()
	src.SnapshotScannedAt = &p.ScannedAt
	result, err := h.s.storage.CleanWorktrees(context.WithoutCancel(ctx), src, p.Targets, true)
	if err != nil {
		return nil, "", fmt.Errorf("清理未执行，请重新扫描研判: %w", err)
	}
	n := 0
	for _, r := range result.Results {
		if r.Removed {
			n++
		}
	}
	var summary strings.Builder
	fmt.Fprintf(&summary, "已清理 %d 项，跳过 %d 项", n, len(p.Targets)-n)
	for vol, delta := range result.FreeDelta {
		fmt.Fprintf(&summary, " · %s 可用空间 %+.2f MiB", vol, float64(delta)/(1<<20))
	}
	return result, summary.String(), nil
}
