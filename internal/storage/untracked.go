package storage

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
)

// readAtMost reads up to max directory entries without enumerating large trees.
// Only nil and io.EOF count as successful reads; any other error returns ok=false.
func readAtMost(path string, max int) ([]os.DirEntry, bool) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	items, err := f.ReadDir(max)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, false
	}
	return items, true
}

// ClassifyUntracked inspects an untracked entry strictly by its filesystem
// structure without following links or guessing from names or ages.
func ClassifyUntracked(path string, fi os.FileInfo) string {
	return ClassifyUntrackedCtx(context.Background(), path, fi)
}

// ClassifyUntrackedCtx is the cancellation-aware variant used during scans.
// It reads at most 2 entries per directory level to stay bounded under budget.
func ClassifyUntrackedCtx(ctx context.Context, path string, fi os.FileInfo) string {
	if fi == nil || ctx.Err() != nil {
		return UntrackedNormal
	}
	if link(fi) {
		return UntrackedLinkShell
	}
	if !fi.IsDir() {
		return UntrackedNormal
	}
	items, ok := readAtMost(path, 2)
	if !ok {
		return UntrackedNormal
	}
	if len(items) == 0 {
		return UntrackedEmptyDir
	}
	if len(items) != 1 || ctx.Err() != nil {
		return UntrackedNormal
	}
	name := items[0].Name()
	childPath := filepath.Join(path, name)
	childInfo, err := os.Lstat(childPath)
	if err != nil {
		return UntrackedNormal
	}
	if name == "node_modules" {
		if link(childInfo) {
			return UntrackedLinkShell
		}
		if childInfo.IsDir() {
			return UntrackedDepsResidue
		}
		return UntrackedNormal
	}
	if name == "web" && childInfo.IsDir() && !link(childInfo) {
		if ctx.Err() != nil {
			return UntrackedNormal
		}
		webItems, ok := readAtMost(childPath, 2)
		if !ok || len(webItems) != 1 || webItems[0].Name() != "node_modules" {
			return UntrackedNormal
		}
		nmInfo, err := os.Lstat(filepath.Join(childPath, "node_modules"))
		if err != nil {
			return UntrackedNormal
		}
		if link(nmInfo) {
			return UntrackedLinkShell
		}
		if nmInfo.IsDir() {
			return UntrackedDepsResidue
		}
	}
	return UntrackedNormal
}

// SameFileIdentity verifies that the entry's path still points to the same
// filesystem object (including links) observed at scan time.
func SameFileIdentity(e Entry) bool {
	if e.original == nil {
		return false
	}
	fi, err := os.Lstat(e.Path)
	if err != nil {
		return false
	}
	if link(e.original) {
		return link(fi) && os.SameFile(e.original, fi)
	}
	return !link(fi) && os.SameFile(e.original, fi)
}
