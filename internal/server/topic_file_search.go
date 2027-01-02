package server

import (
	"io/fs"
	"net/http"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxFileSearchVisited = 8000
	defaultFileSearchCap = 20
	maxFileSearchCap     = 50
)

var fileSearchSkipDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"dist":         true,
	"build":        true,
	"target":       true,
	"vendor":       true,
	".next":        true,
	".nuxt":        true,
	".venv":        true,
	"venv":         true,
	"__pycache__":  true,
	".cache":       true,
	"coverage":     true,
	".idea":        true,
	".vscode":      true,
}

type topicFileSearchHit struct {
	ProjectName string `json:"projectName"`
	RelPath     string `json:"relPath"`
	Path        string `json:"path"`
	IsDir       bool   `json:"isDir"`
	score       int
}

func handleSearchTopicFiles(st *store.Store) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		topicID := strings.TrimSpace(r.PathValue("id"))
		tp, err := st.GetTopic(r.Context(), topicID)
		if err != nil {
			writeErrOrNotFound(w, http.StatusInternalServerError, err)
			return
		}

		q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
		limit := defaultFileSearchCap
		if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
			if n, convErr := strconv.Atoi(raw); convErr == nil && n > 0 {
				limit = n
			}
		}
		if limit > maxFileSearchCap {
			limit = maxFileSearchCap
		}
		if len(tp.Projects) == 0 {
			writeJSON(w, http.StatusOK, map[string]any{"files": []topicFileSearchHit{}})
			return
		}

		hits := searchTopicProjectFiles(tp.Projects, q, limit)
		writeJSON(w, http.StatusOK, map[string]any{"files": hits})
	}
}

func searchTopicProjectFiles(projects []store.Project, q string, limit int) []topicFileSearchHit {
	visited := 0
	var hits []topicFileSearchHit
	for projIdx, proj := range projects {
		root := strings.TrimSpace(proj.Path)
		if root == "" {
			continue
		}
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil || p == root {
				return nil
			}
			name := d.Name()
			if d.IsDir() && (fileSearchSkipDirs[name] || strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			visited++
			if visited > maxFileSearchVisited {
				return fs.SkipAll
			}
			if d.IsDir() || (strings.HasPrefix(name, ".") && q == "") || procutil.DirEntryIsDir(filepath.Dir(p), d) {
				return nil
			}
			rel, rErr := filepath.Rel(root, p)
			if rErr != nil {
				return nil
			}
			rel = filepath.ToSlash(rel)
			score, ok := scoreFileMatch(q, proj.Name, rel, name)
			if !ok {
				return nil
			}
			if projIdx == 0 {
				score += 4 // Slightly prefer primary project files on ties.
			}
			hits = append(hits, topicFileSearchHit{
				ProjectName: proj.Name, RelPath: rel, Path: p, IsDir: false, score: score,
			})
			return nil
		})
		if visited > maxFileSearchVisited {
			break
		}
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		if len(hits[i].RelPath) != len(hits[j].RelPath) {
			return len(hits[i].RelPath) < len(hits[j].RelPath)
		}
		return hits[i].RelPath < hits[j].RelPath
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	if hits == nil {
		return []topicFileSearchHit{}
	}
	return hits
}

func scoreFileMatch(q, projectName, relPath, baseName string) (int, bool) {
	depth := strings.Count(relPath, "/")
	if q == "" {
		return 100 - depth*10, true
	}
	baseLower := strings.ToLower(baseName)
	relLower := strings.ToLower(relPath)
	fullLower := strings.ToLower(projectName) + "/" + relLower

	switch {
	case baseLower == q:
		return 500 - depth*2, true
	case strings.HasPrefix(baseLower, q):
		return 400 - depth*2, true
	case strings.Contains(baseLower, q):
		return 300 - depth*2, true
	case strings.Contains(relLower, q) || strings.Contains(fullLower, q):
		return 200 - depth*2, true
	case isSubsequence(q, baseLower):
		return 120 - depth*2, true
	case isSubsequence(q, relLower):
		return 80 - depth*2, true
	default:
		return 0, false
	}
}

func isSubsequence(needle, haystack string) bool {
	if needle == "" {
		return true
	}
	nr := []rune(needle)
	idx := 0
	for _, r := range haystack {
		if r == nr[idx] {
			idx++
			if idx == len(nr) {
				return true
			}
		}
	}
	return false
}
