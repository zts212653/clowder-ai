package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func matchesRemoval(e storage.Entry, w worktreeEntryView) bool {
	if e.Status == nil || w.status == nil || e.Status.Digest != w.status.Digest || w.Detached != e.Detached || w.Lifecycle != e.Lifecycle {
		return false
	}
	if e.CleanKind == storage.KeepBranchWorktree {
		return !w.Detached && w.Lifecycle == "unmerged"
	}
	return e.CleanKind == storage.ForceWorktree && (w.Lifecycle == "dirty" || w.Detached && w.Lifecycle == "unmerged")
}

func sameIgnored(before, after []string, removed map[string]bool) bool {
	if len(removed) > 0 {
		before = slices.DeleteFunc(slices.Clone(before), func(path string) bool { return removed[strings.TrimSuffix(path, "/")] })
	}
	return slices.Equal(before, after)
}

func (in repoInspection) recheck(target storage.Entry, old worktreeEntryView, base string, key storage.PRKey, proof storage.Proof) func(context.Context, map[string]bool) error {
	return func(ctx context.Context, removed map[string]bool) error {
		start := time.Now()
		defer func() { log.Printf("worktree recheck elapsed=%s", time.Since(start)) }()
		for _, v := range in.views(ctx, "", &target) {
			if v.MainBranch != base {
				continue
			}
			for _, w := range v.Worktrees {
				if w.IsMain || w.Prunable || w.Head != old.Head || w.Branch != old.Branch || removalPathKey(w.Path) != removalPathKey(old.Path) {
					continue
				}
				if in.storageScan && (target.Status == nil || w.status == nil || !sameIgnored(target.Status.Ignored, w.status.Ignored, removed)) {
					return removalFailure("changed", "", storage.ErrUnsafe)
				}
				if old.keepBranch {
					if !storage.SameFileIdentity(target) || !matchesRemoval(target, w) {
						return removalFailure("changed", "", storage.ErrUnsafe)
					}
					return nil
				}
				if old.PRNumber > 0 && !applyProof(ctx, v, &w, key, proof) {
					return storage.ErrUnsafe
				}
				if w.Removable {
					return nil
				}
			}
		}
		return storage.ErrUnsafe
	}
}

func removalMessage(err error) string {
	var failure *storage.WorktreeError
	if errors.As(err, &failure) {
		switch failure.Reason {
		case "partial_removed":
			return "Git 登记已移除，目录仍有残留，未删除任何本地分支"
		case "remove_timeout":
			return "移除超时，请刷新确认结果"
		case "junction_blocked":
			return "无法安全解除链接，已停止清理：" + failure.File
		case "in_use":
			return "文件被占用：" + failure.File
		}
	}
	return "无法安全移除工位，请刷新并检查工位状态"
}

func removalFailure(reason, file string, err error) error {
	return &storage.WorktreeError{WorktreeResult: storage.WorktreeResult{Reason: reason, File: file}, Err: err}
}

func removeWorktree(ctx context.Context, main, base string, wt worktreeEntryView, branch *storage.BranchResult, check func(context.Context, map[string]bool) error) error {
	if wt.IsMain || !wt.Removable || ctx.Err() != nil || procutil.IsUNCOrDevicePath(wt.Path) {
		return storage.ErrUnsafe
	}
	if wt.Prunable {
		_, err := runGit(ctx, main, "worktree", "prune")
		return err
	}
	runCtx := ctx
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	root, err := os.Lstat(wt.Path)
	if err != nil {
		return err
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return storage.ErrUnsafe
	}
	var removed map[string]bool
	validate := func() error {
		fi, err := os.Lstat(wt.Path)
		if err != nil {
			return err
		}
		if !os.SameFile(root, fi) {
			return storage.ErrUnsafe
		}
		head, err := runGit(ctx, wt.Path, "rev-parse", "HEAD")
		if err != nil {
			return err
		}
		if strings.TrimSpace(string(head)) != wt.Head {
			return storage.ErrUnsafe
		}
		if check != nil {
			return check(ctx, removed)
		}
		return nil
	}
	start := time.Now()
	removed, err = unlinkJunctions(ctx, wt.Path, validate)
	changed := len(removed) > 0
	log.Printf("worktree junctions elapsed=%s changed=%t", time.Since(start), changed)
	if err == nil {
		err = validate()
	}
	if err != nil {
		if changed {
			file := ""
			var failure *storage.WorktreeError
			if errors.As(err, &failure) {
				file = failure.File
			}
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return removalFailure("remove_timeout", file, errors.Join(err, ctx.Err()))
			}
			return removalFailure("remove_failed", file, err)
		}
		return err
	}
	start = time.Now()
	args := []string{"-C", main, "-c", "core.fsmonitor=false", "worktree", "remove"}
	if wt.keepBranch && wt.Lifecycle == "dirty" {
		args = append(args, "--force")
	}
	cmd := procutil.CommandContextTree(ctx, "git", append(args, wt.Path)...)
	cmd.Env = gitCommandEnv()
	cmd.WaitDelay = 2 * time.Second
	err = cmd.Run()
	if ctx.Err() != nil {
		err = errors.Join(ctx.Err(), err)
	}
	log.Printf("worktree remove elapsed=%s err=%v", time.Since(start), err)
	return confirmRemoval(runCtx, main, base, wt, branch, err)
}

func confirmRemoval(ctx context.Context, main, base string, wt worktreeEntryView, branch *storage.BranchResult, cause error) error {
	if procutil.IsUNCOrDevicePath(wt.Path) {
		return storage.ErrUnsafe
	}
	_, diskErr := os.Lstat(wt.Path)
	git, list, err := listProjectGitWorktrees(ctx, main)
	registered := !git || len(list) == 0
	for _, w := range list {
		if procutil.SamePath(w.Path, wt.Path) || removalPathKey(w.Path) == removalPathKey(wt.Path) {
			registered = true
			break
		}
	}
	if err == nil && !registered && os.IsNotExist(diskErr) {
		if wt.keepBranch {
			if !wt.Detached {
				branch.BranchStatus = "kept"
				branch.BranchReason = "keep_branch"
			}
		} else {
			finishBranch(ctx, main, base, wt, branch)
		}
		return nil
	}
	if errors.Is(cause, context.DeadlineExceeded) {
		return removalFailure("remove_timeout", "", cause)
	}
	cause = fmt.Errorf("git worktree remove: %w", errors.Join(cause, err, diskErr, storage.ErrUnsafe))
	if err == nil && !registered && diskErr == nil {
		return removalFailure("partial_removed", "", cause)
	}
	return storage.DiagnoseRemoval(ctx, wt.Path, cause)
}

func finishBranch(ctx context.Context, mainPath, mainBranch string, wt worktreeEntryView, branch *storage.BranchResult) {
	if wt.Detached || wt.Branch == "" {
		return
	}
	branch.BranchStatus = "kept"
	branch.BranchReason = "protected"
	if wt.Branch == mainBranch || !gitOID.MatchString(wt.Head) {
		return
	}
	if _, err := runGit(ctx, mainPath, "check-ref-format", "--branch", wt.Branch); err != nil {
		return
	}
	_, list, err := listProjectGitWorktrees(ctx, mainPath)
	if err != nil || len(list) == 0 {
		return
	}
	for _, other := range list {
		if !other.Detached && other.Branch == wt.Branch {
			branch.BranchReason = "in_use"
			return
		}
	}
	ref := "refs/heads/" + wt.Branch
	if wt.PRNumber > 0 {
		if !ancestor(ctx, storage.PRKey{Repo: mainPath, Base: mainBranch}, wt.mergeOID) {
			branch.BranchReason = "changed_or_failed"
			return
		}
		_, err = runGit(ctx, mainPath, "update-ref", "-d", ref, wt.Head)
	} else {
		// Align deletion with the local or origin ancestry check used for removability.
		// `git branch -d` consults the branch upstream and wrongly refuses branches
		// already merged into local main but not yet pushed to their remote.
		// A detached main worktree has its MainBranch filled with a short SHA by
		// parseGitWorktreePorcelain, so only trust it when the main worktree is
		// actually on a branch; otherwise compare against its detached HEAD.
		mainDetached := false
		for _, other := range list {
			if other.IsMain {
				mainDetached = other.Detached
				break
			}
		}
		mainTarget := "HEAD"
		if mainBranch != "" && !mainDetached {
			mainTarget = "refs/heads/" + mainBranch
		}
		err = mainAncestor(ctx, mainPath, wt.Head, mainTarget, mainBranch)
		if err == nil {
			_, err = runGit(ctx, mainPath, "update-ref", "-d", ref, wt.Head)
		}
		if err == nil {
			// `git branch -d` also drops branch.<name>.* config; keep that side
			// effect after CAS ref deletion. Most branches have no config section.
			if _, cfgErr := runGit(ctx, mainPath, "config", "--remove-section", "branch."+wt.Branch); cfgErr != nil {
				if stderr := gitErrorStderr(cfgErr); !strings.Contains(strings.ToLower(stderr), "no such section") {
					log.Printf("worktree finish branch config cleanup branch=%s err=%v stderr=%s", wt.Branch, cfgErr, stderr)
				}
			}
		}
	}
	if err != nil {
		branch.BranchReason = "changed_or_failed"
		return
	}
	branch.BranchStatus = "deleted"
	branch.BranchReason = ""
}

// gitErrorStderr extracts git's diagnostic output from a failed runGit call.
func gitErrorStderr(err error) string {
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return ""
	}
	return strings.TrimSpace(string(exitErr.Stderr))
}
