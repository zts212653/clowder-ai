package runtime

import (
	"bytes"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func discoverSessionFiles(dirs SessionScanDirs, source string, since time.Time, exclude map[string]string) []sessionFile {
	var out []sessionFile
	want := func(name string) bool {
		return source == "all" || source == name
	}
	seenKey := map[string]bool{}

	if want("claude") {
		out = append(out, discoverClaudeSessionFiles(collectUniqueSessionDirs(dirs.ClaudeDir, dirs.ExtraClaudeDirs), since, exclude, seenKey)...)
	}
	if want("codex") {
		out = append(out, discoverCodexSessionFiles(collectUniqueSessionDirs(dirs.CodexDir, dirs.ExtraCodexDirs), since, exclude, seenKey)...)
	}
	if want("antigravity") {
		out = append(out, discoverAntigravitySessionFiles(collectUniqueSessionDirs(dirs.AntigravityDir, dirs.ExtraAntigravityDirs), since, exclude, seenKey)...)
	}
	if want("gemini") {
		out = append(out, discoverGeminiSessionFiles(collectUniqueSessionDirs(dirs.GeminiDir, dirs.ExtraGeminiDirs), since, exclude, seenKey)...)
	}

	sort.Slice(out, func(i, j int) bool {
		return out[i].ModTime.After(out[j].ModTime)
	})
	return out
}

func collectUniqueSessionDirs(primary string, extras []string) []string {
	var res []string
	add := func(d string) {
		d = strings.TrimSpace(d)
		if d == "" {
			return
		}
		clean := filepath.Clean(d)
		for _, ex := range res {
			if procutil.SamePath(ex, clean) {
				return
			}
		}
		res = append(res, clean)
	}
	add(primary)
	for _, e := range extras {
		add(e)
	}
	return res
}

func discoverClaudeSessionFiles(dirs []string, since time.Time, exclude map[string]string, seenKey map[string]bool) []sessionFile {
	var out []sessionFile
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() {
				if d.Name() == "subagents" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			info, err := d.Info()
			if err != nil || info.Size() == 0 {
				return nil
			}
			if !since.IsZero() && info.ModTime().Before(since) {
				return nil
			}
			sid := strings.TrimSuffix(d.Name(), ".jsonl")
			if _, skip := exclude[sid]; skip || seenKey["claude:"+sid] {
				return nil
			}
			seenKey["claude:"+sid] = true
			out = append(out, sessionFile{
				Source:    "claude",
				SessionID: sid,
				Path:      path,
				ModTime:   info.ModTime(),
			})
			return nil
		})
	}
	return out
}

func discoverCodexSessionFiles(dirs []string, since time.Time, exclude map[string]string, seenKey map[string]bool) []sessionFile {
	var out []sessionFile
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			info, err := d.Info()
			if err != nil || info.Size() == 0 {
				return nil
			}
			if !since.IsZero() && info.ModTime().Before(since) {
				return nil
			}
			sid := extractCodexSessionIDFromFilename(d.Name())
			if _, skip := exclude[sid]; skip || seenKey["codex:"+sid] {
				return nil
			}
			seenKey["codex:"+sid] = true
			out = append(out, sessionFile{
				Source:    "codex",
				SessionID: sid,
				Path:      path,
				ModTime:   info.ModTime(),
			})
			return nil
		})
	}
	return out
}

func discoverAntigravitySessionFiles(dirs []string, since time.Time, exclude map[string]string, seenKey map[string]bool) []sessionFile {
	var out []sessionFile
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			convID := ent.Name()
			if _, skip := exclude[convID]; skip || seenKey["antigravity:"+convID] {
				continue
			}
			p := filepath.Join(dir, convID, ".system_generated", "logs", "transcript.jsonl")
			info, err := os.Stat(p)
			if err != nil || info.IsDir() || info.Size() == 0 {
				continue
			}
			if !since.IsZero() && info.ModTime().Before(since) {
				continue
			}
			seenKey["antigravity:"+convID] = true
			out = append(out, sessionFile{
				Source:    "antigravity",
				SessionID: convID,
				Path:      p,
				ModTime:   info.ModTime(),
			})
		}
	}
	return out
}

func discoverGeminiSessionFiles(dirs []string, since time.Time, exclude map[string]string, seenKey map[string]bool) []sessionFile {
	var out []sessionFile
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			if !strings.HasSuffix(d.Name(), ".json") || !strings.Contains(filepath.ToSlash(path), "/chats/") {
				return nil
			}
			info, err := d.Info()
			if err != nil || info.Size() == 0 {
				return nil
			}
			if !since.IsZero() && info.ModTime().Before(since) {
				return nil
			}
			sid := strings.TrimSuffix(d.Name(), ".json")
			if _, skip := exclude[sid]; skip || seenKey["gemini:"+sid] {
				return nil
			}
			seenKey["gemini:"+sid] = true
			out = append(out, sessionFile{
				Source:    "gemini",
				SessionID: sid,
				Path:      path,
				ModTime:   info.ModTime(),
			})
			return nil
		})
	}
	return out
}

func extractCodexSessionIDFromFilename(name string) string {
	base := strings.TrimSuffix(name, ".jsonl")
	// Typical name: rollout-2026-12-14T18-11-45-01a27409-723c-7c10-aa72-8e4bd4d3634c
	// Last 36 chars are the UUID if present.
	if len(base) > 37 && base[len(base)-37] == '-' {
		cand := base[len(base)-36:]
		if strings.Count(cand, "-") == 4 {
			return cand
		}
	}
	return base
}

func scanSingleSessionFile(
	sf sessionFile,
	terms []string,
	lowerTerms [][]byte,
	projectFilter string,
	since time.Time,
	includeTools bool,
) []SessionHit {
	// Fast byte pre-filter when query terms are present.
	if len(lowerTerms) > 0 {
		raw, err := os.ReadFile(sf.Path)
		if err != nil || len(raw) == 0 {
			return nil
		}
		lowerRaw := bytes.ToLower(raw)
		for _, lt := range lowerTerms {
			if !bytes.Contains(lowerRaw, lt) {
				return nil
			}
		}
	}

	parsed, err := parseSessionFile(sf, includeTools)
	if err != nil || len(parsed.Turns) == 0 {
		return nil
	}
	if projectFilter != "" && !matchesProjectPath(parsed.Cwd, projectFilter) {
		return nil
	}

	// No query => return latest turn summary as a single session listing hit.
	if len(terms) == 0 {
		last := parsed.Turns[len(parsed.Turns)-1]
		ts := turnOrFileTime(last.Timestamp, sf.ModTime)
		if !since.IsZero() && ts.Before(since) {
			return nil
		}
		return []SessionHit{buildSessionHit(parsed, last, nil, 120, ts)}
	}

	// Keep at most 2 best matching turns per session so one noisy session does not drown results.
	var hits []SessionHit
	for i := len(parsed.Turns) - 1; i >= 0; i-- {
		turn := parsed.Turns[i]
		ts := turnOrFileTime(turn.Timestamp, sf.ModTime)
		if !since.IsZero() && ts.Before(since) {
			continue
		}
		if matchesAllTerms(turn.Text, terms) {
			hits = append(hits, buildSessionHit(parsed, turn, terms, 140, ts))
			if len(hits) >= 2 {
				break
			}
		}
	}

	// If multi-term query matched across different turns of the same session rather than one turn,
	// emit a session-level hit on the latest turn containing the first term.
	if len(hits) == 0 && len(terms) > 1 {
		if hit, ok := matchCrossTurnSessionHit(parsed, sf.ModTime, terms, since); ok {
			hits = append(hits, hit)
		}
	}
	return hits
}

func turnOrFileTime(turnTS, fallback time.Time) time.Time {
	if !turnTS.IsZero() {
		return turnTS
	}
	return fallback
}

func buildSessionHit(parsed parsedSession, turn SessionTurn, terms []string, maxRunes int, ts time.Time) SessionHit {
	return SessionHit{
		Source:    parsed.Source,
		SessionID: parsed.SessionID,
		Ref:       parsed.Source + ":" + parsed.SessionID,
		Cwd:       parsed.Cwd,
		TurnIndex: turn.Index,
		Role:      turn.Role,
		Snippet:   makeSessionSnippet(turn.Text, terms, maxRunes),
		Timestamp: ts,
	}
}

func matchCrossTurnSessionHit(parsed parsedSession, modTime time.Time, terms []string, since time.Time) (SessionHit, bool) {
	for _, term := range terms {
		lowerTerm := strings.ToLower(term)
		matched := false
		for _, turn := range parsed.Turns {
			if strings.Contains(strings.ToLower(turn.Text), lowerTerm) {
				matched = true
				break
			}
		}
		if !matched {
			return SessionHit{}, false
		}
	}
	firstLower := strings.ToLower(terms[0])
	for i := len(parsed.Turns) - 1; i >= 0; i-- {
		turn := parsed.Turns[i]
		if !strings.Contains(strings.ToLower(turn.Text), firstLower) {
			continue
		}
		ts := turnOrFileTime(turn.Timestamp, modTime)
		if !since.IsZero() && ts.Before(since) {
			continue
		}
		return buildSessionHit(parsed, turn, terms, 140, ts), true
	}
	return SessionHit{}, false
}

func matchesProjectPath(cwd, filter string) bool {
	if filter == "" {
		return true
	}
	return procutil.HasPathPrefix(cwd, filter)
}

func splitTerms(q string) []string {
	fields := strings.Fields(strings.TrimSpace(q))
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

func matchesAllTerms(text string, terms []string) bool {
	lower := strings.ToLower(text)
	for _, t := range terms {
		if !strings.Contains(lower, strings.ToLower(t)) {
			return false
		}
	}
	return true
}

func makeSessionSnippet(content string, terms []string, maxRunes int) string {
	normalized := strings.Join(strings.Fields(content), " ")
	runes := []rune(normalized)
	if len(runes) <= maxRunes {
		return normalized
	}
	lower := strings.ToLower(normalized)
	matchByteIdx := -1
	for _, term := range terms {
		if idx := strings.Index(lower, strings.ToLower(term)); idx >= 0 {
			if matchByteIdx < 0 || idx < matchByteIdx {
				matchByteIdx = idx
			}
		}
	}
	start := 0
	if matchByteIdx > 0 {
		matchRuneIdx := utf8.RuneCountInString(lower[:matchByteIdx])
		before := maxRunes / 3
		if matchRuneIdx > before {
			start = matchRuneIdx - before
		}
	}
	end := start + maxRunes
	if end > len(runes) {
		end = len(runes)
		if end-maxRunes > 0 {
			start = end - maxRunes
		} else {
			start = 0
		}
	}
	var b strings.Builder
	if start > 0 {
		b.WriteString("…")
	}
	b.WriteString(string(runes[start:end]))
	if end < len(runes) {
		b.WriteString("…")
	}
	return b.String()
}
