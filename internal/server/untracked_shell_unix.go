//go:build !windows

package server

import (
	"context"
	"os"
	"path/filepath"

	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func removeUntrackedLinkShell(ctx context.Context, path string, fi os.FileInfo) error {
	if storage.IsLink(fi) {
		return os.Remove(path)
	}
	if !fi.IsDir() {
		return storage.ErrUnsafe
	}
	items, err := os.ReadDir(path)
	if err != nil || len(items) != 1 {
		return removalFailure("junction_blocked", ".", storage.ErrUnsafe)
	}
	var linkPath string
	var emptyDirs []string
	switch items[0].Name() {
	case "node_modules":
		linkPath = filepath.Join(path, "node_modules")
		emptyDirs = []string{path}
	case "web":
		webDir := filepath.Join(path, "web")
		wfi, err := os.Lstat(webDir)
		if err != nil || storage.IsLink(wfi) || !wfi.IsDir() {
			return removalFailure("junction_blocked", "web", storage.ErrUnsafe)
		}
		webItems, err := os.ReadDir(webDir)
		if err != nil || len(webItems) != 1 || webItems[0].Name() != "node_modules" {
			return removalFailure("junction_blocked", "web", storage.ErrUnsafe)
		}
		linkPath = filepath.Join(webDir, "node_modules")
		emptyDirs = []string{webDir, path}
	default:
		return removalFailure("junction_blocked", items[0].Name(), storage.ErrUnsafe)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	lfi, err := os.Lstat(linkPath)
	if err != nil || !storage.IsLink(lfi) {
		return removalFailure("junction_blocked", linkPath, storage.ErrUnsafe)
	}
	if err := os.Remove(linkPath); err != nil {
		return err
	}
	for _, dir := range emptyDirs {
		if err := os.Remove(dir); err != nil {
			return err
		}
	}
	return nil
}
