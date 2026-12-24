//go:build windows

package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsJunctionUnprivilegedFallbackAndUnicodePaths(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "测试 空间", "源 目录")
	srcDir := filepath.Join(root, "技能 中心")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(srcDir, "说明 文档.txt")
	if err := os.WriteFile(sentinel, []byte("alpha"), 0o644); err != nil {
		t.Fatal(err)
	}

	linkDir := filepath.Join(t.TempDir(), "目标 空间", "技能 链接")
	if err := os.MkdirAll(filepath.Dir(linkDir), 0o755); err != nil {
		t.Fatal(err)
	}

	denied := func(string, string) error { return errors.New("ERROR_PRIVILEGE_NOT_HELD") }
	if err := linkDirWithSymlink(srcDir, linkDir, denied); err != nil {
		t.Fatalf("linkDirWithSymlink junction fallback failed: %v", err)
	}

	target, ok := ReadLink(linkDir)
	if !ok {
		t.Fatalf("ReadLink(%q) returned ok=false for NTFS junction", linkDir)
	}
	if strings.HasPrefix(target, `\??\`) || strings.HasPrefix(target, `\\?\`) {
		t.Fatalf("ReadLink(%q) leaked raw NT prefix: %q", linkDir, target)
	}
	// Flip drive letter case to exercise Windows case-insensitive path matching.
	flippedSrc := strings.ToLower(srcDir[:1]) + srcDir[1:]
	if !SamePath(target, flippedSrc) {
		t.Fatalf("ReadLink(%q) = %q, want SamePath(%q)", linkDir, target, flippedSrc)
	}
	if !IsLink(linkDir) {
		t.Fatalf("IsLink(%q) = false, want true", linkDir)
	}

	// Verify live visibility through the junction.
	if err := os.WriteFile(sentinel, []byte("beta"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(linkDir, "说明 文档.txt"))
	if err != nil || string(got) != "beta" {
		t.Fatalf("read via junction: err=%v body=%q, want beta", err, string(got))
	}

	// Removing the junction must never damage the target directory.
	if err := os.Remove(linkDir); err != nil {
		t.Fatalf("os.Remove(junction): %v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "beta" {
		t.Fatalf("removing junction damaged source file: err=%v body=%q", err, string(got))
	}
}

func TestWindowsHardlinkUnprivilegedFallback(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "测试 文件")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(dir, "config 源.toml")
	dst := filepath.Join(dir, "config 链.toml")
	if err := os.WriteFile(src, []byte("v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	denied := func(string, string) error { return errors.New("ERROR_PRIVILEGE_NOT_HELD") }
	if err := linkFileWithSymlink(src, dst, denied); err != nil {
		t.Fatalf("linkFileWithSymlink hardlink fallback failed: %v", err)
	}

	srcInfo, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	dstInfo, err := os.Stat(dst)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(srcInfo, dstInfo) {
		t.Fatalf("expected hardlink fallback to share underlying file identity")
	}

	// In-place update on source is immediately visible through the hardlink.
	f, err := os.OpenFile(src, os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("v2\n")
	_ = f.Close()

	got, err := os.ReadFile(dst)
	if err != nil || string(got) != "v2\n" {
		t.Fatalf("read via hardlink: err=%v body=%q", err, string(got))
	}

	if err := os.Remove(dst); err != nil {
		t.Fatalf("remove hardlink: %v", err)
	}
	if got, err := os.ReadFile(src); err != nil || string(got) != "v2\n" {
		t.Fatalf("removing hardlink damaged source: err=%v body=%q", err, string(got))
	}
}

func TestWindowsDanglingJunctionDetectedAndRemovedSafely(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	src := filepath.Join(base, "ephemeral target")
	link := filepath.Join(base, "dangling link")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := CreateWindowsJunction(src, link); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}
	if err := os.RemoveAll(src); err != nil {
		t.Fatal(err)
	}

	target, ok := ReadLink(link)
	if !ok || !SamePath(target, src) {
		t.Fatalf("dangling ReadLink = (%q, %v), want SamePath(%q)", target, ok, src)
	}
	if err := os.Remove(link); err != nil {
		t.Fatalf("remove dangling junction: %v", err)
	}
	if _, err := os.Lstat(link); !os.IsNotExist(err) {
		t.Fatalf("expected dangling junction removed, lstat err=%v", err)
	}
}

func TestWindowsJunctionRejectsNonLocalAndNonDirTargets(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	regFile := filepath.Join(base, "file.txt")
	if err := os.WriteFile(regFile, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	badLink := filepath.Join(base, "bad-link")
	if err := CreateWindowsJunction(regFile, badLink); err == nil {
		t.Fatalf("expected CreateWindowsJunction on regular file to fail")
	}
	if _, err := os.Lstat(badLink); !os.IsNotExist(err) {
		t.Fatalf("expected failed junction to leave no leftover dir, err=%v", err)
	}

	uncLink := filepath.Join(base, "unc-link")
	if err := CreateWindowsJunction(`\\nonexistent-server\share\dir`, uncLink); err == nil {
		t.Fatalf("expected CreateWindowsJunction on UNC target to fail")
	}
	if _, err := os.Lstat(uncLink); !os.IsNotExist(err) {
		t.Fatalf("expected failed UNC junction to leave no leftover dir, err=%v", err)
	}
}

func TestIsWindowsSymlinkPrivilegeErr(t *testing.T) {
	t.Parallel()
	privErr := &os.LinkError{Op: "symlink", Old: "a", New: "b", Err: windows.ERROR_PRIVILEGE_NOT_HELD}
	if !IsWindowsSymlinkPrivilegeErr(privErr) {
		t.Fatalf("expected IsWindowsSymlinkPrivilegeErr=true for ERROR_PRIVILEGE_NOT_HELD")
	}
	deniedErr := &os.LinkError{Op: "symlink", Old: "a", New: "b", Err: windows.ERROR_ACCESS_DENIED}
	if IsWindowsSymlinkPrivilegeErr(deniedErr) {
		t.Fatalf("expected IsWindowsSymlinkPrivilegeErr=false for ERROR_ACCESS_DENIED")
	}
	if IsWindowsSymlinkPrivilegeErr(nil) {
		t.Fatalf("expected IsWindowsSymlinkPrivilegeErr=false for nil")
	}
}
