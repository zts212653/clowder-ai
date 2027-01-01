package library

import (
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	excludeBlockBeginPrefix = "# >>> clowder: library items placed in "
	excludeBlockBeginSuffix = " (managed by clowder) >>>"
	excludeBlockEnd         = "# <<< clowder <<<"
)

func excludeBlockBegin(projectDir string) string {
	return excludeBlockBeginPrefix + filepath.Clean(projectDir) + excludeBlockBeginSuffix
}

type textRange struct {
	start int
	end   int
}

func findExcludeBlockRanges(norm, projectDir string, samePath func(a, b string) bool) []textRange {
	var ranges []textRange
	for offset := 0; offset < len(norm); {
		rel := strings.Index(norm[offset:], excludeBlockBeginPrefix)
		if rel < 0 {
			break
		}
		start := offset + rel
		if start > 0 && norm[start-1] != '\n' {
			offset = start + len(excludeBlockBeginPrefix)
			continue
		}
		lineEnd := strings.IndexByte(norm[start:], '\n')
		var line string
		if lineEnd < 0 {
			line = norm[start:]
		} else {
			line = norm[start : start+lineEnd]
		}
		if !strings.HasSuffix(line, excludeBlockBeginSuffix) {
			offset = start + len(excludeBlockBeginPrefix)
			continue
		}
		dirPart := strings.TrimSuffix(strings.TrimPrefix(line, excludeBlockBeginPrefix), excludeBlockBeginSuffix)
		if !samePath(dirPart, projectDir) {
			offset = start + len(line)
			continue
		}
		relEnd := strings.Index(norm[start+len(line):], excludeBlockEnd)
		if relEnd < 0 {
			offset = start + len(line)
			continue
		}
		end := start + len(line) + relEnd + len(excludeBlockEnd)
		ranges = append(ranges, textRange{start: start, end: end})
		offset = end
	}
	return ranges
}

func removeTextRange(norm string, r textRange) string {
	before := strings.TrimRight(norm[:r.start], "\n")
	after := strings.TrimLeft(norm[r.end:], "\n")
	switch {
	case before != "" && after != "":
		res := before + "\n\n" + after
		if !strings.HasSuffix(res, "\n") {
			res += "\n"
		}
		return res
	case before != "":
		return before + "\n"
	case after != "":
		return after
	default:
		return ""
	}
}

func replaceGitExcludeBlocks(norm, projectDir, block string, samePath func(a, b string) bool) (string, bool) {
	ranges := findExcludeBlockRanges(norm, projectDir, samePath)
	if len(ranges) == 0 {
		if block == "" {
			return norm, false
		}
		trimmed := strings.TrimRight(norm, "\n")
		if trimmed == "" {
			return block + "\n", true
		}
		return trimmed + "\n\n" + block + "\n", true
	}

	next := norm
	// Remove duplicate trailing blocks from back to front so earlier offsets stay valid.
	stopIdx := 0
	if block != "" {
		stopIdx = 1
	}
	for i := len(ranges) - 1; i >= stopIdx; i-- {
		next = removeTextRange(next, ranges[i])
	}
	if block != "" {
		first := ranges[0]
		next = next[:first.start] + block + next[first.end:]
		if !strings.HasSuffix(next, "\n") {
			next += "\n"
		}
	}
	return next, true
}

type gitRepoInfo struct {
	Top    string
	Common string
}

// gitOf walks up from dir looking for a .git directory or worktree .git file.
func gitOf(dir string) (gitRepoInfo, bool) {
	if strings.TrimSpace(dir) == "" || procutil.IsUNCOrDevicePath(dir) {
		return gitRepoInfo{}, false
	}
	for cur := filepath.Clean(dir); ; {
		g := filepath.Join(cur, ".git")
		if fi, err := os.Stat(g); err == nil {
			if fi.IsDir() {
				return gitRepoInfo{Top: cur, Common: g}, true
			}
			if own, ok := readGitDirFile(g); ok {
				common := own
				if b, err := os.ReadFile(filepath.Join(own, "commondir")); err == nil {
					c := strings.TrimSpace(string(b))
					if c != "" {
						if !filepath.IsAbs(c) {
							c = filepath.Join(own, c)
						}
						common = filepath.Clean(c)
					}
				}
				return gitRepoInfo{Top: cur, Common: common}, true
			}
		}
		up := filepath.Dir(cur)
		if up == cur {
			return gitRepoInfo{}, false
		}
		cur = up
	}
}

func readGitDirFile(file string) (string, bool) {
	b, err := os.ReadFile(file)
	if err != nil {
		return "", false
	}
	line, _, _ := strings.Cut(string(b), "\n")
	raw, ok := strings.CutPrefix(strings.TrimSpace(line), "gitdir:")
	if !ok {
		return "", false
	}
	g := strings.TrimSpace(raw)
	if g == "" {
		return "", false
	}
	if !filepath.IsAbs(g) {
		g = filepath.Join(filepath.Dir(file), g)
	}
	return filepath.Clean(g), true
}

// writeProjectGitExclude updates <gitCommon>/info/exclude without touching .gitignore.
func writeProjectGitExclude(projectDir string, relPaths []string) error {
	repo, ok := gitOf(projectDir)
	if !ok {
		return nil
	}
	excludeFile := filepath.Join(repo.Common, "info", "exclude")
	raw, err := os.ReadFile(excludeFile)
	if err != nil && !os.IsNotExist(err) {
		return err
	}

	prefixRel, err := filepath.Rel(repo.Top, filepath.Clean(projectDir))
	if err != nil || strings.HasPrefix(prefixRel, "..") {
		return nil
	}
	var patterns []string
	seen := map[string]bool{}
	for _, rp := range relPaths {
		rp = filepath.ToSlash(filepath.Clean(rp))
		if rp == "" || rp == "." || strings.HasPrefix(rp, "..") {
			continue
		}
		var pat string
		if prefixRel == "." {
			pat = "/" + rp
		} else {
			pat = "/" + filepath.ToSlash(prefixRel) + "/" + rp
		}
		if !seen[pat] {
			seen[pat] = true
			patterns = append(patterns, pat)
		}
	}
	sort.Strings(patterns)

	orig := string(raw)
	useCRLF := strings.Contains(orig, "\r\n")
	norm := strings.ReplaceAll(orig, "\r\n", "\n")

	begin := excludeBlockBegin(projectDir)
	var block string
	if len(patterns) > 0 {
		block = begin + "\n" + strings.Join(patterns, "\n") + "\n" + excludeBlockEnd
	}

	next, changed := replaceGitExcludeBlocks(norm, projectDir, block, sameCanonicalProjectPath)
	if !changed {
		return nil
	}

	if useCRLF && next != "" {
		next = strings.ReplaceAll(next, "\n", "\r\n")
	}
	if next == orig {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(excludeFile), 0o755); err != nil {
		return err
	}
	return atomicWriteFile(excludeFile, []byte(next), 0o644)
}

func insideProject(projectDir, target string) bool {
	if strings.TrimSpace(projectDir) == "" || strings.TrimSpace(target) == "" ||
		procutil.IsUNCOrDevicePath(projectDir) || procutil.IsUNCOrDevicePath(target) {
		return false
	}
	baseAbs, err := filepath.Abs(projectDir)
	if err != nil {
		return false
	}
	targetAbs, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(baseAbs, targetAbs)
	if err != nil || rel == "" || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	_, err = procutil.ResolveWithinRoot(baseAbs, rel, procutil.ResolveRootOptions{
		PreserveLeafSymlink: true,
		AllowOSSegments:     true,
	})
	return err == nil
}
