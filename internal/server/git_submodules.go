package server

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	maxSubmoduleDepth = 4
	maxSubmoduleCount = 64
)

type discoveredSubmodule struct {
	relPath       string
	absPath       string
	hasSubmodules bool
}

func parseGitmodulesPaths(data []byte) []string {
	var paths []string
	inSubmodule := false
	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		if line[0] == '[' {
			end := strings.IndexByte(line, ']')
			if end > 0 {
				header := strings.TrimSpace(line[1:end])
				inSubmodule = len(header) >= len("submodule") &&
					strings.EqualFold(header[:len("submodule")], "submodule") &&
					(len(header) == len("submodule") || header[len("submodule")] == ' ' || header[len("submodule")] == '\t' || header[len("submodule")] == '"')
			} else {
				inSubmodule = false
			}
			continue
		}
		if !inSubmodule {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || !strings.EqualFold(strings.TrimSpace(k), "path") {
			continue
		}
		val := strings.TrimSpace(v)
		if len(val) >= 2 && val[0] == '"' {
			if end := strings.IndexByte(val[1:], '"'); end >= 0 {
				if uq, uErr := strconv.Unquote(val[:end+2]); uErr == nil {
					val = uq
				} else {
					val = val[1 : 1+end]
				}
			}
		} else if idx := strings.IndexAny(val, "#;"); idx >= 0 {
			val = strings.TrimSpace(val[:idx])
		}
		if val != "" {
			paths = append(paths, val)
		}
	}
	return paths
}

func discoverGitSubmodules(repoPath string) []discoveredSubmodule {
	if strings.TrimSpace(repoPath) == "" || procutil.IsUNCOrDevicePath(repoPath) {
		return nil
	}
	type queueItem struct {
		absDir    string
		relPrefix string
		depth     int
		parentIdx int
	}
	seen := map[string]bool{canonicalPath(repoPath): true}
	var out []discoveredSubmodule
	queue := []queueItem{{absDir: repoPath, relPrefix: "", depth: 0, parentIdx: -1}}

	for len(queue) > 0 && len(out) < maxSubmoduleCount {
		cur := queue[0]
		queue = queue[1:]
		gmPath := filepath.Join(cur.absDir, ".gitmodules")
		info, err := os.Stat(gmPath)
		if err != nil || info.IsDir() || info.Size() <= 0 || info.Size() > 256*1024 {
			continue
		}
		data, err := os.ReadFile(gmPath)
		if err != nil {
			continue
		}
		for _, rawRel := range parseGitmodulesPaths(data) {
			if len(out) >= maxSubmoduleCount {
				break
			}
			cleanRel := filepath.Clean(filepath.FromSlash(rawRel))
			if filepath.IsAbs(cleanRel) || cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
				continue
			}
			fullRel := cleanRel
			if cur.relPrefix != "" {
				fullRel = filepath.Join(cur.relPrefix, cleanRel)
			}
			absPath, resErr := procutil.ResolveWithinRoot(repoPath, fullRel, procutil.ResolveRootOptions{
				AllowOSSegments: true,
			})
			if resErr != nil {
				continue
			}
			if _, gitErr := os.Lstat(filepath.Join(absPath, ".git")); gitErr != nil {
				continue
			}
			canon := canonicalPath(absPath)
			if canon == "" || seen[canon] {
				continue
			}
			seen[canon] = true
			if cur.parentIdx >= 0 {
				out[cur.parentIdx].hasSubmodules = true
			}
			idx := len(out)
			out = append(out, discoveredSubmodule{
				relPath: filepath.ToSlash(fullRel),
				absPath: absPath,
			})
			if cur.depth+1 < maxSubmoduleDepth {
				queue = append(queue, queueItem{
					absDir:    absPath,
					relPrefix: fullRel,
					depth:     cur.depth + 1,
					parentIdx: idx,
				})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].relPath) < strings.ToLower(out[j].relPath)
	})
	return out
}

func resolveNestedGitRoot(cleanRepo, parentRoot string) (string, string, bool) {
	resolved, err := resolveWithinRoot(cleanRepo, parentRoot)
	if err != nil {
		return "", "", false
	}
	if _, err := os.Lstat(filepath.Join(resolved, ".git")); err != nil {
		return "", "", false
	}
	name := filepath.Base(resolved)
	if parentEval, err := procutil.EvalPath(parentRoot); err == nil {
		if rel, rErr := filepath.Rel(parentEval, resolved); rErr == nil && rel != "." && rel != "" {
			name = filepath.ToSlash(rel)
		}
	}
	return resolved, name, true
}
