package server

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func isWindowsDrivePath(p string) bool {
	return len(p) >= 2 &&
		((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) &&
		p[1] == ':'
}

// resolveTopicFileRemote strictly sandboxes remote tunnel file lookups inside the topic's
// own workspace, worktree, visual, and attachment roots, rejecting arbitrary absolute paths,
// parent-directory traversal, and symlinks escaping those roots.
func resolveTopicFileRemote(ownRoots, topicRoots []string, cleanPath string) (resolved, matchedRoot string, err error) {
	if filepath.IsAbs(cleanPath) || isWindowsDrivePath(cleanPath) {
		candAbs, absErr := filepath.Abs(cleanPath)
		if absErr != nil {
			return "", "", os.ErrPermission
		}
		matchedRootScope := false
		for _, root := range ownRoots {
			rootAbs, rErr := filepath.Abs(root)
			if rErr != nil {
				continue
			}
			rootEval, eErr := procutil.EvalPath(rootAbs)
			if eErr != nil {
				rootEval = filepath.Clean(rootAbs)
			}
			if !isPathWithin(candAbs, rootAbs) && !isPathWithin(candAbs, rootEval) {
				continue
			}
			res, wErr := resolveWithinRoot(candAbs, root)
			if wErr == nil {
				return res, root, nil
			}
			if errors.Is(wErr, os.ErrPermission) {
				return "", "", os.ErrPermission
			}
			if errors.Is(wErr, os.ErrNotExist) {
				matchedRootScope = true
			}
		}
		if matchedRootScope {
			return "", "", os.ErrNotExist
		}
		return "", "", os.ErrPermission
	}

	trimmed := strings.TrimPrefix(cleanPath, "./")
	if trimmed == ".." || strings.HasPrefix(trimmed, "../") || strings.HasPrefix(trimmed, `..\`) {
		return "", "", os.ErrPermission
	}

	var lastPermErr error
	for _, root := range ownRoots {
		joined := filepath.Join(root, trimmed)
		res, rErr := resolveWithinRoot(joined, root)
		if rErr == nil {
			return res, root, nil
		}
		if errors.Is(rErr, os.ErrPermission) {
			lastPermErr = os.ErrPermission
		}
	}
	if lastPermErr != nil {
		return "", "", lastPermErr
	}

	if len(topicRoots) > 0 {
		if res, root, fErr := findRelativePathInRoots(cleanPath, topicRoots); fErr == nil {
			if root == "" {
				return "", "", os.ErrPermission
			}
			verified, vErr := resolveWithinRoot(res, root)
			if vErr != nil {
				return "", "", os.ErrPermission
			}
			return verified, root, nil
		}
	}
	return "", "", os.ErrNotExist
}
