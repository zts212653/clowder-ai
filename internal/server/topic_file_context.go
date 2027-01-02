package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxTopicPathContextMessages   = 40
	maxTopicPathContextOutputSize = 16 * 1024
	maxTopicPathContextDirs       = 24
	maxTopicPathJSONDepth         = 3
)

var (
	reContextBacktick   = regexp.MustCompile("`([^`\r\n]{2,512})`")
	reContextDoubleQuot = regexp.MustCompile(`"([^"\r\n]{2,512})"`)
	reContextSingleQuot = regexp.MustCompile(`'([^'\r\n]{2,512})'`)
	reContextMDLink     = regexp.MustCompile(`\]\(([^)\r\n]{2,512})\)`)
	reContextBareAbs    = regexp.MustCompile(`(?:file://[^\s"'` + "`" + `<>)]+|[A-Za-z]:[\\/][^\s"'` + "`" + `<>|;*?]+|~[\\/][^\s"'` + "`" + `<>|;*?]+|/(?:[^\s"'` + "`" + `<>|;*?]+/)*[^\s"'` + "`" + `<>|;*?]+)`)
)

// isUnresolvedRelativePath reports whether cleanPath (after parseFileRefSpec expanded
// file:// and ~/ prefixes) is still a bare filename or relative path rather than an
// explicit absolute path.
func isUnresolvedRelativePath(cleanPath string) bool {
	trimmed := strings.TrimSpace(cleanPath)
	if trimmed == "" {
		return false
	}
	return !filepath.IsAbs(trimmed) && !isWindowsDrivePath(trimmed)
}

func normalizeRelativeLookupPath(cleanPath string) (string, bool) {
	if cleanPath == "" || filepath.IsAbs(cleanPath) || isWindowsDrivePath(cleanPath) {
		return "", false
	}
	want := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(cleanPath)), "./")
	if want == "" || want == "." || want == ".." || strings.HasPrefix(want, "../") {
		return "", false
	}
	return want, true
}

type topicPathMatcher struct {
	want         string
	wantLower    string
	seenPaths    map[string]bool
	seenDirs     map[string]bool
	fallbackDirs []string
	ciFallback   string
}

func newTopicPathMatcher(want string) *topicPathMatcher {
	return &topicPathMatcher{
		want:      want,
		wantLower: strings.ToLower(want),
		seenPaths: make(map[string]bool, 32),
		seenDirs:  make(map[string]bool, 8),
	}
}

// findRelativePathInTopicContext matches a bare filename or partial relative path
// (e.g. "runtime.py" or "pkg/runtime.py") against explicit absolute file paths and
// working directories referenced in recent non-DM messages of the same topic.
// Most-recent tool calls take priority over earlier messages and workspace scans.
func findRelativePathInTopicContext(
	ctx context.Context,
	st *store.Store,
	tp store.Topic,
	cleanPath string,
	ownRoots []string,
) (resolved, matchedRoot string, ok bool) {
	want, valid := normalizeRelativeLookupPath(cleanPath)
	if !valid {
		return "", "", false
	}
	page, err := st.ListMessagesPage(ctx, tp.ID, store.MessagePageOptions{
		Limit:     maxTopicPathContextMessages,
		ExcludeDM: true,
	})
	if err != nil || len(page.Messages) == 0 {
		return "", "", false
	}

	m := newTopicPathMatcher(want)
	for i := len(page.Messages) - 1; i >= 0; i-- {
		if hit := m.scanMessage(page.Messages[i]); hit != "" {
			return hit, matchRootForPath(hit, ownRoots), true
		}
	}
	if m.ciFallback != "" {
		return m.ciFallback, matchRootForPath(m.ciFallback, ownRoots), true
	}
	for _, dir := range m.fallbackDirs {
		joined := filepath.Join(dir, filepath.FromSlash(want))
		if procutil.IsUNCOrDevicePath(joined) {
			continue
		}
		if evaled, statErr := procutil.EvalPath(joined); statErr == nil && !procutil.IsUNCOrDevicePath(evaled) {
			return evaled, matchRootForPath(evaled, ownRoots), true
		}
	}
	return "", "", false
}

func (m *topicPathMatcher) scanMessage(msg store.Message) string {
	// 1. Tool execution traces (most recent first): firsthand evidence of read/edited/executed files.
	for i := len(msg.ToolEvents) - 1; i >= 0; i-- {
		if hit := m.scanToolEvent(msg.ToolEvents[i]); hit != "" {
			return hit
		}
	}
	// 2. Message attachments carrying local paths.
	for i := len(msg.Attachments) - 1; i >= 0; i-- {
		if hit := m.considerRawPath(msg.Attachments[i].Path, false); hit != "" {
			return hit
		}
	}
	// 3. Explicit absolute paths written in message prose (e.g. user prompt or earlier summary).
	if strings.TrimSpace(msg.Content) != "" {
		if hit := m.scanTextForPaths(msg.Content); hit != "" {
			return hit
		}
	}
	return ""
}

func (m *topicPathMatcher) scanToolEvent(ev store.ToolEvent) string {
	if rawInput := strings.TrimSpace(ev.Input); rawInput != "" {
		if strings.HasPrefix(rawInput, "{") || strings.HasPrefix(rawInput, "[") {
			var parsed any
			if err := json.Unmarshal([]byte(rawInput), &parsed); err == nil {
				if hit := m.scanJSONValue(parsed, "", 0); hit != "" {
					return hit
				}
			} else if hit := m.scanTextForPaths(rawInput); hit != "" {
				return hit
			}
		} else if hit := m.scanTextForPaths(rawInput); hit != "" {
			return hit
		}
	}
	for i := len(ev.Images) - 1; i >= 0; i-- {
		if hit := m.considerRawPath(ev.Images[i].Path, false); hit != "" {
			return hit
		}
	}
	if out := strings.TrimSpace(ev.Output); out != "" {
		if len(out) > maxTopicPathContextOutputSize {
			out = out[:maxTopicPathContextOutputSize]
		}
		if hit := m.scanTextForPaths(out); hit != "" {
			return hit
		}
	}
	return ""
}

func (m *topicPathMatcher) scanJSONValue(v any, key string, depth int) string {
	if depth > maxTopicPathJSONDepth || v == nil {
		return ""
	}
	switch val := v.(type) {
	case string:
		s := strings.TrimSpace(val)
		if s == "" {
			return ""
		}
		if isDirKeyName(key) {
			m.addCandidateDir(s)
			return m.considerRawPath(s, true)
		}
		if isPathKeyName(key) {
			if hit := m.considerRawPath(s, true); hit != "" {
				return hit
			}
			m.addCandidateDir(s)
			return ""
		}
		if isCommandKeyName(key) || strings.ContainsAny(s, `/\`) {
			return m.scanTextForPaths(s)
		}
	case []any:
		for i := len(val) - 1; i >= 0; i-- {
			if hit := m.scanJSONValue(val[i], key, depth+1); hit != "" {
				return hit
			}
		}
	case map[string]any:
		// Check explicit path keys before command/other fields for deterministic priority.
		for _, k := range priorityPathJSONKeys {
			if sub, exists := val[k]; exists {
				if hit := m.scanJSONValue(sub, k, depth+1); hit != "" {
					return hit
				}
			}
		}
		for k, sub := range val {
			if isPriorityPathJSONKey(k) {
				continue
			}
			if hit := m.scanJSONValue(sub, k, depth+1); hit != "" {
				return hit
			}
		}
	}
	return ""
}

var priorityPathJSONKeys = []string{
	"file_path", "filepath", "filePath", "path", "Path",
	"target_file", "TargetFile", "absolute_path", "AbsolutePath",
	"file", "File", "notebook_path",
	"cwd", "Cwd", "workdir", "Workdir", "directory", "Directory",
	"dir", "Dir", "SearchDirectory", "search_directory",
}

func isPriorityPathJSONKey(k string) bool {
	for _, pk := range priorityPathJSONKeys {
		if k == pk {
			return true
		}
	}
	return false
}

func isPathKeyName(k string) bool {
	switch strings.ToLower(strings.TrimSpace(k)) {
	case "file_path", "filepath", "path", "target_file", "targetfile",
		"absolute_path", "absolutepath", "file", "files", "paths",
		"source", "src", "destination", "dest", "target_path", "targetpath",
		"notebook_path", "notebookpath":
		return true
	default:
		return false
	}
}

func isDirKeyName(k string) bool {
	switch strings.ToLower(strings.TrimSpace(k)) {
	case "cwd", "workdir", "work_dir", "working_dir", "working_directory",
		"directory", "dir", "root", "search_directory", "searchdirectory",
		"search_path", "searchpath":
		return true
	default:
		return false
	}
}

func isCommandKeyName(k string) bool {
	switch strings.ToLower(strings.TrimSpace(k)) {
	case "command", "cmd", "commandline", "command_line", "script":
		return true
	default:
		return false
	}
}

func (m *topicPathMatcher) scanTextForPaths(text string) string {
	if !strings.ContainsAny(text, `/\`) {
		return ""
	}
	for _, re := range []*regexp.Regexp{reContextBacktick, reContextMDLink, reContextDoubleQuot, reContextSingleQuot} {
		matches := re.FindAllStringSubmatch(text, -1)
		for i := len(matches) - 1; i >= 0; i-- {
			if len(matches[i]) >= 2 {
				if hit := m.considerRawPath(matches[i][1], false); hit != "" {
					return hit
				}
			}
		}
	}
	rawMatches := reContextBareAbs.FindAllString(text, -1)
	for i := len(rawMatches) - 1; i >= 0; i-- {
		if hit := m.considerRawPath(rawMatches[i], false); hit != "" {
			return hit
		}
	}
	return ""
}

func cleanCandidateAbsPath(raw string, exactField bool) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsRune(s, 0) {
		return "", false
	}
	if !exactField {
		s = strings.TrimRight(s, ",.;:!?)]}>。，、；：！？")
	}
	if s == "" || procutil.IsUNCOrDevicePath(s) {
		return "", false
	}
	clean, _, _ := parseFileRefSpec(s)
	if clean == "" || procutil.IsUNCOrDevicePath(clean) {
		return "", false
	}
	if !filepath.IsAbs(clean) {
		return "", false
	}
	return clean, true
}

func (m *topicPathMatcher) addCandidateDir(raw string) {
	if len(m.fallbackDirs) >= maxTopicPathContextDirs {
		return
	}
	clean, ok := cleanCandidateAbsPath(raw, true)
	if !ok {
		return
	}
	key := procutil.PathKey(clean)
	if m.seenDirs[key] {
		return
	}
	m.seenDirs[key] = true
	info, err := os.Stat(clean)
	if err != nil || !info.IsDir() {
		return
	}
	m.fallbackDirs = append(m.fallbackDirs, clean)
}

func (m *topicPathMatcher) considerRawPath(raw string, exactField bool) string {
	clean, ok := cleanCandidateAbsPath(raw, exactField)
	if !ok {
		return ""
	}
	candSlash := filepath.ToSlash(clean)
	exactCase := candSlash == m.want || strings.HasSuffix(candSlash, "/"+m.want)
	if !exactCase {
		candLower := strings.ToLower(candSlash)
		if candLower != m.wantLower && !strings.HasSuffix(candLower, "/"+m.wantLower) {
			return ""
		}
	}
	key := procutil.PathKey(clean)
	if m.seenPaths[key] {
		return ""
	}
	m.seenPaths[key] = true

	evaled, err := procutil.EvalPath(clean)
	if err != nil || procutil.IsUNCOrDevicePath(evaled) {
		return ""
	}
	if exactCase {
		return evaled
	}
	if m.ciFallback == "" {
		m.ciFallback = evaled
	}
	return ""
}
