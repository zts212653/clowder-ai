package engine

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ScratchRoots orders project-volume locations before the instance fallback.
// Separate instances must never classify each other's topics as orphans.
func ScratchRoots(data string, projects []store.Project) []string {
	if data == "" {
		return []string{procutil.ResolveParent(filepath.Join(os.TempDir(), "clowder-scratch"))}
	}
	db, err := filepath.Abs(data)
	if err != nil {
		return nil
	}
	db = procutil.ResolveParent(db)
	local := db + ".scratch"
	key := fmt.Sprintf("%.8x", sha256.Sum256([]byte(procutil.PathKey(db))))
	var roots []string
	seen := map[string]bool{}
	for _, p := range projects {
		if procutil.IsUNCOrDevicePath(p.Path) || !filepath.IsAbs(p.Path) {
			continue
		}
		proj := procutil.ResolveParent(p.Path)
		vol := filepath.VolumeName(proj)
		if vol == "" || strings.EqualFold(vol, filepath.VolumeName(local)) {
			continue
		}
		for _, base := range []string{vol + string(os.PathSeparator), filepath.Dir(proj)} {
			path := filepath.Join(base, ".clowder-scratch", key)
			if k := procutil.PathKey(path); !seen[k] {
				roots = append(roots, path)
				seen[k] = true
			}
		}
	}
	return append(roots, local)
}

// SafeScratchRoot rejects links at the managed root and its container.
func SafeScratchRoot(root string) bool {
	parent := filepath.Dir(root)
	if strings.EqualFold(filepath.Base(parent), ".clowder-scratch") && procutil.IsLink(parent) {
		return false
	}
	fi, err := os.Lstat(root)
	return os.IsNotExist(err) || err == nil && fi.IsDir() && !procutil.IsLink(root)
}

func TopicScratchDir(data, project, id string) (string, error) {
	if !isSafeSingleSegment(id) {
		return "", errors.New("invalid topic id")
	}
	err := errors.New("invalid scratch root")
	for _, root := range ScratchRoots(data, []store.Project{{Path: project}}) {
		dir := filepath.Join(root, id)
		if !SafeScratchRoot(root) || !SafeScratchRoot(dir) {
			err = fmt.Errorf("unsafe scratch path %s", dir)
		} else if err = os.MkdirAll(dir, 0700); err == nil {
			return dir, nil
		}
		applog.Warn("engine", "scratch.create_failed", "path", dir, "err", err)
	}
	return "", err
}

// TopicVisualDir returns the per-topic scratch directory used for inline HTML visuals
// and local chat media (stored alongside the instance DB as <data>.visuals/<topicID>).
func TopicVisualDir(dataPath, topicID string) (string, error) {
	dataPath = strings.TrimSpace(dataPath)
	if dataPath == "" {
		return "", errors.New("missing instance data path")
	}
	if !isSafeSingleSegment(topicID) {
		return "", errors.New("invalid topic id")
	}
	root, err := filepath.Abs(dataPath + ".visuals")
	if err != nil {
		return "", err
	}
	return filepath.Join(root, topicID), nil
}

// TopicVisualDir resolves the scratch visual directory for a topic on this Engine instance.
func (e *Engine) TopicVisualDir(topicID string) (string, error) {
	_, _, dataPath := e.getCLIEnv()
	return TopicVisualDir(dataPath, topicID)
}

func isSafeSingleSegment(s string) bool {
	if s == "" || s == "." || s == ".." {
		return false
	}
	if strings.HasPrefix(s, ".") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}
