//go:build windows

package server

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func removeUntrackedLinkShell(ctx context.Context, path string, fi os.FileInfo) error {
	if storage.IsLink(fi) {
		h, err := junctionHandle(path)
		if err != nil {
			return removalFailure("junction_blocked", filepath.Base(path), err)
		}
		defer windows.CloseHandle(h)
		return deletePinnedLink(h, filepath.Base(path))
	}
	if !fi.IsDir() {
		return storage.ErrUnsafe
	}
	return removeLinkShellDirWindows(ctx, path)
}

func deletePinnedLink(h windows.Handle, rel string) error {
	del := byte(1)
	err := windows.SetFileInformationByHandle(h, windows.FileDispositionInfo, &del, 1)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		flag := uint32(windows.FILE_DISPOSITION_DELETE) | windows.FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE | windows.FILE_DISPOSITION_POSIX_SEMANTICS
		err = windows.SetFileInformationByHandle(h, windows.FileDispositionInfoEx, (*byte)(unsafe.Pointer(&flag)), 4)
	}
	if err != nil {
		return removalFailure("junction_blocked", rel, err)
	}
	return nil
}

// removeLinkShellDirWindows removes only a strictly verified link shell:
// either <root>/node_modules (link) or <root>/web/node_modules (link),
// with zero other files or directories at any level.
func removeLinkShellDirWindows(ctx context.Context, root string) error {
	var pins []windows.Handle
	defer func() {
		for _, h := range pins {
			windows.CloseHandle(h)
		}
	}()
	hRoot, err := pinDirectory(root)
	if err != nil {
		return removalFailure("junction_blocked", ".", err)
	}
	pins = append(pins, hRoot)
	items, err := os.ReadDir(root)
	if err != nil || len(items) != 1 {
		return removalFailure("junction_blocked", ".", storage.ErrUnsafe)
	}
	var linkPath string
	var rel string
	var emptyDirs []string
	name := items[0].Name()
	if name == "node_modules" {
		linkPath = filepath.Join(root, "node_modules")
		rel = "node_modules"
		emptyDirs = []string{root}
	} else if name == "web" {
		webDir := filepath.Join(root, "web")
		hWeb, err := pinDirectory(webDir)
		if err != nil {
			return removalFailure("junction_blocked", "web", err)
		}
		pins = append(pins, hWeb)
		webItems, err := os.ReadDir(webDir)
		if err != nil || len(webItems) != 1 || webItems[0].Name() != "node_modules" {
			return removalFailure("junction_blocked", "web", storage.ErrUnsafe)
		}
		linkPath = filepath.Join(webDir, "node_modules")
		rel = filepath.Join("web", "node_modules")
		emptyDirs = []string{webDir, root}
	} else {
		return removalFailure("junction_blocked", name, storage.ErrUnsafe)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	lfi, err := os.Lstat(linkPath)
	if err != nil || !storage.IsLink(lfi) {
		return removalFailure("junction_blocked", rel, storage.ErrUnsafe)
	}
	hLink, err := junctionHandle(linkPath)
	if err != nil {
		return removalFailure("junction_blocked", rel, err)
	}
	for _, h := range pins {
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(h, &info); err != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			windows.CloseHandle(hLink)
			return removalFailure("junction_blocked", rel, storage.ErrUnsafe)
		}
	}
	err = deletePinnedLink(hLink, rel)
	windows.CloseHandle(hLink)
	if err != nil {
		return err
	}
	// Release parent pins before removing the empty directories non-recursively.
	for _, h := range pins {
		windows.CloseHandle(h)
	}
	pins = nil
	for _, dir := range emptyDirs {
		if err := procutil.Remove(dir); err != nil {
			return err
		}
	}
	return nil
}
