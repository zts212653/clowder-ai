package server

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

func removalMessage(failure storage.WorktreeResult) string {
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
	return "无法安全移除工位，请刷新并检查工位状态"
}

func removalFailure(reason, file string, err error) error {
	return &storage.WorktreeError{WorktreeResult: storage.WorktreeResult{Reason: reason, File: file}, Err: err}
}

func removeWorktree(ctx context.Context, main, base string, wt worktreeEntryView, branch *storage.BranchResult) error {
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
	if !root.IsDir() || procutil.IsLinkInfo(root) {
		return storage.ErrUnsafe
	}
	if runtime.GOOS == "windows" {
		if err := unlinkJunctions(ctx, wt.Path); err != nil {
			return err
		}
		if live, err := os.Lstat(wt.Path); err != nil || !os.SameFile(root, live) {
			return errors.Join(storage.ErrUnsafe, err)
		}
	}
	start := time.Now()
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

func unlinkJunctions(ctx context.Context, path string) error { return unlinkTree(ctx, path, true) }
func unlinkTree(ctx context.Context, path string, git bool) error {
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer root.Close()
	var links []string
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return removalFailure("junction_blocked", name, err)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		fi, err := d.Info()
		if err != nil {
			return removalFailure("junction_blocked", name, err)
		}
		if !git && storage.ProtectedName(d.Name()) {
			return storage.ErrUnsafe
		}
		if procutil.IsLinkInfo(fi) {
			if target, ok := procutil.ReadLink(filepath.Join(path, name)); !ok || target == "" || procutil.IsUNCOrDevicePath(target) {
				return removalFailure("junction_blocked", name, storage.ErrUnsafe)
			}
			links = append(links, name)
			if d.IsDir() {
				return fs.SkipDir
			}
		}
		return nil
	})
	if err != nil || len(links) == 0 {
		return err
	}
	if git {
		if err := checkIgnored(ctx, path, links); err != nil {
			return err
		}
	}
	for _, name := range links {
		if err := removeLink(ctx, root, name); err != nil {
			return err
		}
	}
	return nil
}

func removeLink(ctx context.Context, root *os.Root, name string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	fi, err := root.Lstat(name)
	if err != nil {
		return removalFailure("junction_blocked", name, err)
	}
	if target, ok := procutil.ReadLink(filepath.Join(root.Name(), name)); !procutil.IsLinkInfo(fi) || !ok || target == "" || procutil.IsUNCOrDevicePath(target) {
		return removalFailure("junction_blocked", name, storage.ErrUnsafe)
	}
	if err := root.Remove(name); err != nil {
		return removalFailure("remove_failed", name, err)
	}
	return nil
}

func checkIgnored(ctx context.Context, root string, plan []string) error {
	index, err := runGit(ctx, root, "ls-files", "-z")
	if err != nil {
		return removalFailure("junction_blocked", plan[0], err)
	}
	links := map[string]string{}
	for _, j := range plan {
		links[procutil.PathKey(j)] = j
	}
	for _, name := range strings.Split(string(index), "\x00") {
		for p := filepath.Clean(name); p != "." && p != filepath.Dir(p); p = filepath.Dir(p) {
			if rel, ok := links[procutil.PathKey(p)]; ok {
				return removalFailure("junction_blocked", rel, storage.ErrUnsafe)
			}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, gitCmdTimeout)
	defer cancel()
	cmd := procutil.CommandContext(ctx, "git", "-C", root, "-c", "core.fsmonitor=false", "check-ignore", "--stdin", "-z")
	cmd.Env = gitCommandEnv()
	cmd.WaitDelay = 2 * time.Second
	cmd.Stdin = strings.NewReader(strings.Join(plan, "\x00") + "\x00")
	out, err := cmd.Output()
	if err != nil {
		return removalFailure("junction_blocked", plan[0], err)
	}
	ignored := map[string]bool{}
	for _, name := range strings.Split(string(out), "\x00") {
		ignored[procutil.PathKey(name)] = true
	}
	for _, j := range plan {
		if !ignored[procutil.PathKey(j)] {
			return removalFailure("junction_blocked", j, storage.ErrUnsafe)
		}
	}
	return nil
}
