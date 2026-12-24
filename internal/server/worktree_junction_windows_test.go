package server

import (
	"context"
	"encoding/binary"

	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"golang.org/x/sys/windows"
)

func junctionFixture(t *testing.T) (string, string, worktreeEntryView) {
	t.Helper()
	repo, tree := t.TempDir(), filepath.Join(t.TempDir(), "feature")
	mustRunGit(t, repo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("bin/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repo, "add", ".gitignore")
	mustRunGit(t, repo, "commit", "-m", "base")
	mustRunGit(t, repo, "worktree", "add", "-b", "feature", tree)
	_, list, err := listProjectGitWorktrees(t.Context(), repo)
	if err != nil || len(list) != 2 {
		t.Fatal(err, list)
	}
	return repo, tree, worktreeEntryView{Head: list[1].Head, Branch: "feature", Path: list[1].Path, Removable: true}
}
func makeJunction(t *testing.T, path, target string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", path, target).CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
}

// serial: t.Parallel() is invoked inside testJunctionRemoval
func TestWorktreeJunctionRemoval(t *testing.T) { testJunctionRemoval(t, false) }

// serial: t.Parallel() is invoked inside testJunctionRemoval
func TestWorktreeJunctionMixed(t *testing.T) {
	requireWindowsSymlinkPrivilege(t)
	testJunctionRemoval(t, true)
}
func testJunctionRemoval(t *testing.T, mixed bool) {
	t.Parallel()
	repo, tree, w := junctionFixture(t)
	shared := t.TempDir()
	sentinel := filepath.Join(shared, "sentinel")
	if err := os.WriteFile(sentinel, []byte("safe"), 0600); err != nil {
		t.Fatal(err)
	}
	makeJunction(t, filepath.Join(tree, "bin", "w3", "base", "web", "node_modules"), shared)
	dangling := filepath.Join(tree, "bin", "broken")
	dest := t.TempDir()
	makeJunction(t, dangling, dest)
	if err := procutil.Remove(dest); err != nil {
		t.Fatal(err)
	}
	p, err := windows.UTF16PtrFromString(dangling)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetFileAttributes(p, windows.FILE_ATTRIBUTE_READONLY); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Lstat(dangling)
	if err != nil || fi.Mode().Perm()&0200 != 0 {
		t.Fatal(err, fi)
	}
	if mixed {
		bin := filepath.Join(tree, "bin")
		deep := filepath.Join(bin, strings.Repeat("pnpm-package-", 10), strings.Repeat("dependency-", 12))
		if err := os.MkdirAll(deep, 0700); err != nil {
			t.Fatal(err)
		}
		rel, err := filepath.Rel(bin, shared)
		if err != nil {
			t.Fatal(err)
		}
		mustRunGit(t, repo, "config", "core.longpaths", "true")
		links := map[string]string{
			filepath.Join(bin, "relative"): rel,
			filepath.Join(bin, "file"):     sentinel,
			filepath.Join(bin, "dir"):      shared,
			filepath.Join(bin, "missing"):  "absent",
			filepath.Join(deep, "link"):    shared,
		}
		for path, target := range links {
			makeTestSymlink(t, target, path)
			if filepath.Dir(path) == bin {
				ptr, err := windows.UTF16PtrFromString(path)
				if err != nil {
					t.Fatal(err)
				}
				if err := windows.SetFileAttributes(ptr, windows.FILE_ATTRIBUTE_READONLY); err != nil {
					t.Fatal(err)
				}
				if fi, err := os.Lstat(path); err != nil || fi.Mode().Perm()&0200 != 0 {
					t.Fatal(err, fi)
				}
			}
		}
	}
	var branch storage.BranchResult
	if err := removeWorktree(t.Context(), repo, "main", w, &branch, nil); err != nil {
		t.Fatalf("%#v %v", err, err)
	}
	if _, err := os.Lstat(tree); !os.IsNotExist(err) || branch.BranchStatus != "deleted" {
		t.Fatal(err, branch)
	}
	data, err := os.ReadFile(sentinel)
	items, listErr := os.ReadDir(shared)
	if err != nil || string(data) != "safe" || listErr != nil || len(items) != 1 {
		t.Fatal(err, listErr, items)
	}
}
func TestWorktreeJunctionBlocked(t *testing.T) {
	t.Parallel()
	_, tree, _ := junctionFixture(t)
	first := filepath.Join(tree, "bin", "first")
	makeJunction(t, first, t.TempDir())
	makeJunction(t, filepath.Join(tree, "unignored"), t.TempDir())
	check := func() {
		changed, err := unlinkJunctions(t.Context(), tree, func() error { return nil })
		var failure *storage.WorktreeError
		if len(changed) > 0 || !errors.As(err, &failure) || failure.Reason != "junction_blocked" || failure.File == "" || strings.Contains(removalMessage(err), tree) {
			t.Fatal(changed, err)
		}
		if _, err := os.Lstat(first); err != nil {
			t.Fatal(err)
		}
	}
	check()
	if err := procutil.Remove(filepath.Join(tree, "unignored")); err != nil {
		t.Fatal(err)
	}
	makeJunction(t, filepath.Join(tree, "bin", "tracked"), t.TempDir())
	oid, err := runGit(t.Context(), tree, "rev-parse", "HEAD:.gitignore")
	if err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, tree, "update-index", "--add", "--cacheinfo", "100644,"+strings.TrimSpace(string(oid))+",bin/tracked")
	check()
}

func TestWorktreeJunctionTags(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		tag    uint32
		target string
		want   bool
	}{
		{windows.IO_REPARSE_TAG_MOUNT_POINT, "\\??\\Global\\E:\\shared", true},
		{windows.IO_REPARSE_TAG_MOUNT_POINT, "\\??\\GLOBAL\\E:\\shared", true},
		{windows.IO_REPARSE_TAG_MOUNT_POINT, "\\??\\Global\\Volume{12345678-1234-1234-1234-123456789012}\\", false},
		{windows.IO_REPARSE_TAG_MOUNT_POINT, "\\??\\Global\\UNC\\server\\share", false},
		{windows.IO_REPARSE_TAG_SYMLINK, "\\??\\C:\\shared", false},
		{windows.IO_REPARSE_TAG_MOUNT_POINT, "\\??\\Volume{12345678-1234-1234-1234-123456789012}\\", false},
		{windows.IO_REPARSE_TAG_MOUNT_POINT, "\\??\\UNC\\server\\share", false},
		{0x9000001a, "\\??\\C:\\cloud", false},
	} {
		name, err := windows.UTF16FromString(tc.target)
		if err != nil {
			t.Fatal(err)
		}
		data := make([]byte, 16+2*len(name))
		binary.LittleEndian.PutUint32(data, tc.tag)
		binary.LittleEndian.PutUint16(data[4:], uint16(len(data)-8))
		binary.LittleEndian.PutUint16(data[10:], uint16(len(data)-18))
		for i, u := range name {
			binary.LittleEndian.PutUint16(data[16+i*2:], u)
		}
		if removableLink(data) != tc.want {
			t.Fatal(tc)
		}
	}
}

func TestWorktreePartialRemoval(t *testing.T) {
	t.Parallel()
	repo, tree, w := junctionFixture(t)
	mustRunGit(t, repo, "worktree", "remove", tree)
	if err := os.Mkdir(tree, 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		cause  error
		reason string
	}{{nil, "partial_removed"}, {context.DeadlineExceeded, "remove_timeout"}} {
		var failure *storage.WorktreeError
		err := confirmRemoval(t.Context(), repo, "main", w, &storage.BranchResult{}, tc.cause)
		if !errors.As(err, &failure) || failure.Reason != tc.reason || removalMessage(err) == err.Error() {
			t.Fatal(err)
		}
		mustRunGit(t, repo, "show-ref", "--verify", "refs/heads/feature")
	}
}

func TestWorktreeRemovedAtDeadline(t *testing.T) {
	t.Parallel()
	repo, tree, w := junctionFixture(t)
	mustRunGit(t, repo, "worktree", "remove", tree)
	var b storage.BranchResult
	if err := confirmRemoval(t.Context(), repo, "main", w, &b, context.DeadlineExceeded); err != nil || b.BranchStatus != "deleted" {
		t.Fatal(err, b)
	}
}

func TestWorktreeJunctionSymlinkTags(t *testing.T) {
	t.Parallel()
	le := binary.LittleEndian
	for flags, target := range []string{"\\??\\C:\\shared", ".pnpm\\pkg\\node_modules\\pkg"} {
		name, err := windows.UTF16FromString(target)
		if err != nil {
			t.Fatal(err)
		}
		n := uint16(2 * (len(name) - 1))
		data := make([]byte, 20+2*n)
		le.PutUint32(data, windows.IO_REPARSE_TAG_SYMLINK)
		le.PutUint16(data[4:], uint16(len(data)-8))
		le.PutUint16(data[8:], n)
		le.PutUint16(data[10:], n)
		le.PutUint16(data[14:], n)
		le.PutUint32(data[16:], uint32(flags))
		for i, u := range name[:len(name)-1] {
			le.PutUint16(data[20+2*i:], u)
			le.PutUint16(data[20+int(n)+2*i:], u)
		}
		if !removableLink(data) || removableLink(data[:19]) {
			t.Fatal(target)
		}
		for _, bad := range [][2]uint16{{4, 0}, {8, 1}, {8, n + 2}, {10, 0}, {10, 1}, {10, n + 2}, {12, 1}, {12, 2 * n}, {14, 1}, {14, 2*n + 2}, {16, 2}, {20 + n + 2, 0}} {
			b := append([]byte(nil), data...)
			le.PutUint16(b[bad[0]:], bad[1])
			if removableLink(b) {
				t.Fatal(target, bad)
			}
		}
	}
}

// serial: measures process-wide Windows handle counts via GetProcessHandleCount
func TestWorktreeJunctionPNPM(t *testing.T) {
	requireWindowsSymlinkPrivilege(t)
	repo, tree, w := junctionFixture(t)
	dir := filepath.Join(tree, "bin", "node_modules")
	target := filepath.Join(".pnpm", "pkg@1", "node_modules", "pkg")
	if err := os.MkdirAll(filepath.Join(dir, target), 0700); err != nil {
		t.Fatal(err)
	}
	const linkCount = 1000
	for i := range linkCount {
		makeTestSymlink(t, target, filepath.Join(dir, "pkg"+strconv.Itoa(i)))
	}
	count := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetProcessHandleCount")
	handles := func() uint32 {
		var n uint32
		if ok, _, err := count.Call(uintptr(windows.CurrentProcess()), uintptr(unsafe.Pointer(&n))); ok == 0 {
			t.Fatal(err)
		}
		return n
	}
	before := handles()
	peak := before
	start := time.Now()
	err := removeWorktree(t.Context(), repo, "main", w, &storage.BranchResult{}, func(context.Context, map[string]bool) error {
		// The pre-unlink validation runs with all link handles pinned.
		peak = max(peak, handles())
		return nil
	})
	after := handles()
	t.Logf("1000 links elapsed=%s handles before=%d sampled peak=%d after=%d", time.Since(start), before, peak, after)
	// Allow small fluctuations in unrelated process handles.
	const slack = linkCount / 20
	if peak < before+linkCount-slack || after > before+slack {
		t.Errorf("unexpected handle counts: before=%d peak=%d after=%d", before, peak, after)
	}
	if err != nil {
		t.Fatalf("%#v %v", err, err)
	}
	if _, err := os.Lstat(tree); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if _, list, err := listProjectGitWorktrees(t.Context(), repo); err != nil || len(list) != 1 {
		t.Fatal(err, list)
	}
}

func requireWindowsSymlinkPrivilege(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	makeTestSymlink(t, target, filepath.Join(dir, "link"))
}

func makeTestSymlink(t *testing.T, target, path string) {
	t.Helper()
	if err := os.Symlink(target, path); err != nil {
		skipIfWindowsSymlinkPrivilegeErr(t, err)
		t.Fatal(err)
	}
}

func TestWorktreeJunctionLongPaths(t *testing.T) {
	t.Parallel()
	tail := strings.Repeat("deep\\", 60) + "link"
	for path, want := range map[string]string{
		"C:\\" + tail:                "\\\\?\\C:\\" + tail,
		"\\\\server\\share\\" + tail: "\\\\?\\UNC\\server\\share\\" + tail,
		"\\\\?\\C:\\" + tail:         "\\\\?\\C:\\" + tail,
		"C:\\short":                  "C:\\short",
	} {
		if got := linkOpenPath(path); got != want {
			t.Fatalf("%q => %q, want %q", path, got, want)
		}
	}
}
