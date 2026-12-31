package library

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/BurntSushi/toml"
)

// ============================================================================
// Surgical TOML MCP writer (Codex, Grok) — preserves all comments & formatting
// ============================================================================

type tomlSection struct {
	key   string // parsed dotted table key without brackets, e.g. mcp_servers.obscura
	start int    // inclusive line index
	end   int    // exclusive line index
}

func parseTOMLSections(lines []string) []tomlSection {
	var sections []tomlSection
	var scan tomlScanState
	for i, raw := range lines {
		line := raw
		if i == 0 {
			line = strings.TrimPrefix(line, "\xef\xbb\xbf")
		}
		if scan.multiQuote == 0 && scan.delimDepth == 0 {
			if key, isArray, ok := parseTOMLTableHeader(line); ok {
				if len(sections) > 0 && sections[len(sections)-1].end == len(lines) {
					sections[len(sections)-1].end = i
				}
				if !isArray {
					sections = append(sections, tomlSection{
						key:   key,
						start: i,
						end:   len(lines),
					})
				}
				continue
			}
		}
		scan.scanLine(line)
	}
	return sections
}

func parseTOMLTableHeader(raw string) (key string, isArray bool, ok bool) {
	trim := strings.TrimSpace(raw)
	if !strings.HasPrefix(trim, "[") {
		return "", false, false
	}
	hdr := stripTOMLComment(trim)
	if strings.HasPrefix(hdr, "[[") {
		if len(hdr) < 4 || !strings.HasSuffix(hdr, "]]") {
			return "", false, false
		}
		inner := strings.TrimSpace(hdr[2 : len(hdr)-2])
		if !isValidTOMLTableKey(inner) {
			return "", false, false
		}
		return inner, true, true
	}
	if len(hdr) < 2 || !strings.HasSuffix(hdr, "]") {
		return "", false, false
	}
	inner := strings.TrimSpace(hdr[1 : len(hdr)-1])
	if !isValidTOMLTableKey(inner) {
		return "", false, false
	}
	return inner, false, true
}

func isValidTOMLTableKey(s string) bool {
	if s == "" {
		return false
	}
	i := 0
	for {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= len(s) {
			return false
		}
		switch s[i] {
		case '"':
			i++
			closed := false
			for i < len(s) {
				if s[i] == '\\' {
					if i+1 >= len(s) {
						return false
					}
					i += 2
					continue
				}
				if s[i] == '"' {
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return false
			}
		case '\'':
			i++
			closed := false
			for i < len(s) {
				if s[i] == '\'' {
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return false
			}
		default:
			start := i
			for i < len(s) && isTOMLBareKeyChar(s[i]) {
				i++
			}
			if i == start {
				return false
			}
		}
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i == len(s) {
			return true
		}
		if s[i] != '.' {
			return false
		}
		i++
	}
}

func isTOMLBareKeyChar(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}

// tomlScanState tracks cross-line TOML lexical context (multiline strings and
// unclosed array/inline-table brackets) so table headers and blank lines inside
// multiline values are never misread or rewritten.
type tomlScanState struct {
	multiQuote byte // '"' inside """...""", '\'' inside '''...''', 0 outside
	delimDepth int  // unclosed '[' or '{' depth outside strings/comments
}

func (s *tomlScanState) scanLine(line string) {
	for i := 0; i < len(line); {
		if q := s.multiQuote; q != 0 {
			if q == '"' && line[i] == '\\' {
				i += 2
				continue
			}
			if hasTripleQuote(line, i, q) {
				i += 3
				for extra := 0; extra < 2 && i < len(line) && line[i] == q; extra++ {
					i++
				}
				s.multiQuote = 0
				continue
			}
			i++
			continue
		}
		switch c := line[i]; c {
		case '#':
			return
		case '"', '\'':
			if hasTripleQuote(line, i, c) {
				s.multiQuote = c
				i += 3
			} else {
				i = skipSingleLineTOMLString(line, i)
			}
		case '[', '{':
			s.delimDepth++
			i++
		case ']', '}':
			if s.delimDepth > 0 {
				s.delimDepth--
			}
			i++
		default:
			i++
		}
	}
}

func hasTripleQuote(s string, i int, q byte) bool {
	return i+2 < len(s) && s[i] == q && s[i+1] == q && s[i+2] == q
}

func skipSingleLineTOMLString(s string, i int) int {
	q := s[i]
	i++
	for i < len(s) {
		if q == '"' && s[i] == '\\' {
			i += 2
			continue
		}
		if s[i] == q {
			return i + 1
		}
		i++
	}
	return i
}

func stripTOMLComment(line string) string {
	for i := 0; i < len(line); {
		switch line[i] {
		case '#':
			return strings.TrimSpace(line[:i])
		case '"', '\'':
			i = skipSingleLineTOMLString(line, i)
		default:
			i++
		}
	}
	return strings.TrimSpace(line)
}

func tomlMCPServerName(tableKey string) (name string, isSubtable bool, ok bool) {
	rest, found := strings.CutPrefix(tableKey, "mcp_servers.")
	if !found || rest == "" {
		return "", false, false
	}
	if strings.HasPrefix(rest, `"`) {
		end := 1
		for end < len(rest) {
			if rest[end] == '\\' {
				end += 2
				continue
			}
			if rest[end] == '"' {
				break
			}
			end++
		}
		if end >= len(rest) {
			return "", false, false
		}
		unquoted, err := strconv.Unquote(rest[:end+1])
		if err != nil {
			return "", false, false
		}
		tail := strings.TrimSpace(rest[end+1:])
		if tail == "" {
			return unquoted, false, true
		}
		if strings.HasPrefix(tail, ".") {
			return unquoted, true, true
		}
		return "", false, false
	}
	if strings.HasPrefix(rest, "'") {
		end := strings.IndexByte(rest[1:], '\'')
		if end < 0 {
			return "", false, false
		}
		name = rest[1 : end+1]
		tail := strings.TrimSpace(rest[end+2:])
		if tail == "" {
			return name, false, true
		}
		if strings.HasPrefix(tail, ".") {
			return name, true, true
		}
		return "", false, false
	}
	parts := strings.Split(rest, ".")
	return strings.TrimSpace(parts[0]), len(parts) > 1, true
}

func formatTOMLKeyPart(k string) string {
	if regexp.MustCompile(`^[A-Za-z0-9_-]+$`).MatchString(k) {
		return k
	}
	return strconv.Quote(k)
}

func validateMCPForFormat(format mcpFormat, s MCPServer) error {
	switch format {
	case fmtCodex:
		if s.Transport == "sse" {
			return errors.New("Codex does not support SSE MCP servers (use http or stdio)")
		}
	case fmtDsh:
		if !dshNameRe.MatchString(s.Name) {
			return fmt.Errorf("DeepSeek Harness requires server name matching [A-Za-z0-9_-]{1,32}: %q", s.Name)
		}
		if s.Transport == "sse" {
			return errors.New("DeepSeek Harness does not support SSE MCP servers")
		}
	}
	return nil
}

func renderTOMLMCPBlock(format mcpFormat, s MCPServer) ([]string, error) {
	if err := validateMCPForFormat(format, s); err != nil {
		return nil, err
	}
	lines := []string{fmt.Sprintf("[mcp_servers.%s]", formatTOMLKeyPart(s.Name))}
	if s.Remote() {
		lines = append(lines, renderTOMLRemoteLines(format, s)...)
	} else {
		lines = append(lines, renderTOMLStdioLines(format, s)...)
	}
	if format == fmtCodex {
		if s.StartupTimeout > 0 {
			lines = append(lines, fmt.Sprintf("startup_timeout_sec = %d", s.StartupTimeout))
		}
		if s.CallTimeout > 0 {
			lines = append(lines, fmt.Sprintf("tool_timeout_sec = %d", s.CallTimeout))
		}
	}
	return lines, nil
}

func renderTOMLRemoteLines(format mcpFormat, s MCPServer) []string {
	lines := []string{fmt.Sprintf("url = %s", strconv.Quote(s.URL))}
	if format == fmtCodex {
		plain := map[string]string{}
		envHeaders := map[string]string{}
		var bearerVar string
		for k, v := range s.Headers {
			if strings.EqualFold(k, "Authorization") {
				if m := envRefBearer.FindStringSubmatch(v); m != nil {
					bearerVar = m[1]
					continue
				}
			}
			if m := envRefWhole.FindStringSubmatch(v); m != nil {
				envHeaders[k] = m[1]
				continue
			}
			plain[k] = v
		}
		if len(plain) > 0 {
			lines = append(lines, "http_headers = "+renderTOMLInlineTable(plain))
		}
		if bearerVar != "" {
			lines = append(lines, fmt.Sprintf("bearer_token_env_var = %s", strconv.Quote(bearerVar)))
		}
		if len(envHeaders) > 0 {
			lines = append(lines, "env_http_headers = "+renderTOMLInlineTable(envHeaders))
		}
	} else if len(s.Headers) > 0 {
		lines = append(lines, "headers = "+renderTOMLInlineTable(s.Headers))
	}
	return lines
}

func renderTOMLStdioLines(format mcpFormat, s MCPServer) []string {
	lines := []string{
		fmt.Sprintf("command = %s", strconv.Quote(s.Command)),
		"args = " + renderTOMLStringArray(s.Args),
	}
	if format == fmtCodex {
		plain := map[string]string{}
		var envVars []string
		for k, v := range s.Env {
			if m := envRefWhole.FindStringSubmatch(v); m != nil && m[1] == k {
				envVars = append(envVars, k)
				continue
			}
			plain[k] = v
		}
		if s.isContextBuiltin() {
			for key := range builtinAutoInjectedEnvKeys {
				delete(plain, key)
				if !slices.Contains(envVars, key) {
					envVars = append(envVars, key)
				}
			}
		}
		sort.Strings(envVars)
		if len(plain) > 0 {
			lines = append(lines, "env = "+renderTOMLInlineTable(plain))
		}
		if len(envVars) > 0 {
			lines = append(lines, "env_vars = "+renderTOMLStringArray(envVars))
		}
	} else if len(s.Env) > 0 {
		lines = append(lines, "env = "+renderTOMLInlineTable(s.Env))
	}
	return lines
}

func renderTOMLStringArray(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	quoted := make([]string, len(items))
	for i, it := range items {
		quoted[i] = strconv.Quote(it)
	}
	return "[" + strings.Join(quoted, ", ") + "]"
}

func renderTOMLInlineTable(m map[string]string) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s = %s", formatTOMLKeyPart(k), strconv.Quote(m[k])))
	}
	return "{ " + strings.Join(parts, ", ") + " }"
}

func (m *Manager) syncTOMLMCPFile(path string, format mcpFormat, desired map[string]MCPServer, owned map[string]bool, opts mcpSyncOpts) (mcpFileSyncResult, error) {
	raw, err := os.ReadFile(path)
	existed := err == nil
	if err != nil && !os.IsNotExist(err) {
		return mcpFileSyncResult{}, err
	}
	if !existed && len(desired) == 0 {
		return mcpFileSyncResult{}, nil
	}

	orig := string(raw)
	useCRLF := strings.Contains(orig, "\r\n")
	norm := strings.ReplaceAll(orig, "\r\n", "\n")

	var lines []string
	if strings.TrimSpace(norm) != "" {
		if _, err := toml.Decode(strings.TrimPrefix(norm, "\xef\xbb\xbf"), &struct{}{}); err != nil {
			return mcpFileSyncResult{}, fmt.Errorf("parse %s: %w", path, err)
		}
		lines = strings.Split(strings.TrimRight(norm, "\n"), "\n")
	}

	existingNames := map[string]bool{}
	for _, sec := range parseTOMLSections(lines) {
		if name, _, ok := tomlMCPServerName(sec.key); ok {
			existingNames[name] = true
		}
	}

	var parsedByName map[string]MCPServer
	isResidual := func(name string) func() bool {
		return func() bool {
			if parsedByName == nil {
				parsedByName = map[string]MCPServer{}
				for _, item := range readTOMLMCPServersParsed(norm) {
					parsedByName[item.Server.Name] = item.Server
				}
			}
			srv, ok := parsedByName[name]
			return ok && m.isBuiltinMCPResidual(srv)
		}
	}

	desiredBlocks := map[string][]string{}
	var written []string
	var conflicts []unmanagedMCPConflict
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		blk, rerr := renderTOMLMCPBlock(format, desired[name])
		if rerr != nil {
			continue
		}
		if existingNames[name] && m.isUnmanagedExistingMCP(name, owned, opts, isResidual(name)) {
			conflicts = append(conflicts, unmanagedMCPConflict{name: name, path: path})
			continue
		}
		desiredBlocks[name] = blk
		written = append(written, name)
	}

	outLines := mergeTOMLMCPLines(lines, desiredBlocks, written, owned)
	next := formatTOMLOutput(outLines, useCRLF)

	if next == orig {
		return mcpFileSyncResult{written: written, conflicts: conflicts}, nil
	}
	if existed {
		if err := m.runMCPBackup(path, opts); err != nil {
			return mcpFileSyncResult{}, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return mcpFileSyncResult{}, err
	}
	if err := atomicWriteFile(path, []byte(next), 0o600); err != nil {
		return mcpFileSyncResult{}, err
	}
	return mcpFileSyncResult{written: written, changed: true, conflicts: conflicts}, nil
}

func mergeTOMLMCPLines(lines []string, desiredBlocks map[string][]string, written []string, owned map[string]bool) []string {
	sections := parseTOMLSections(lines)
	removeLine := make([]bool, len(lines))
	insertAt := map[int][]string{}
	placed := map[string]bool{}

	for _, sec := range sections {
		name, isSub, ok := tomlMCPServerName(sec.key)
		if !ok {
			continue
		}
		_, isDesired := desiredBlocks[name]
		if !isDesired && !owned[name] {
			continue
		}
		for i := sec.start; i < sec.end; i++ {
			removeLine[i] = true
		}
		if isDesired && !isSub && !placed[name] {
			blk := append([]string(nil), desiredBlocks[name]...)
			if sec.end > sec.start && strings.TrimSpace(lines[sec.end-1]) == "" {
				blk = append(blk, "")
			}
			insertAt[sec.start] = blk
			placed[name] = true
		}
	}

	var outLines []string
	for i := 0; i < len(lines); i++ {
		if blk, ok := insertAt[i]; ok {
			outLines = append(outLines, blk...)
		}
		if !removeLine[i] {
			outLines = append(outLines, lines[i])
		}
	}
	for _, name := range written {
		if placed[name] {
			continue
		}
		if len(outLines) > 0 && strings.TrimSpace(outLines[len(outLines)-1]) != "" {
			outLines = append(outLines, "")
		}
		outLines = append(outLines, desiredBlocks[name]...)
	}
	return outLines
}

func formatTOMLOutput(outLines []string, useCRLF bool) string {
	next := strings.TrimRight(strings.Join(outLines, "\n"), "\n")
	if next != "" {
		next += "\n"
	}
	if useCRLF && next != "" {
		next = strings.ReplaceAll(next, "\n", "\r\n")
	}
	return next
}
