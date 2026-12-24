package library

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func validateInstrSetID(id string) error {
	if id == "" || id == DefaultSetID {
		return nil
	}
	if err := procutil.ValidateFSSegment(id); err != nil {
		return fmt.Errorf("invalid instruction set id %q: %w", id, err)
	}
	if err := procutil.ValidateFSSegment(id + ".md"); err != nil {
		return fmt.Errorf("invalid instruction set id %q: %w", id, err)
	}
	return nil
}

func (m *Manager) setFilePath(id string) string {
	if id == "" || id == DefaultSetID {
		return filepath.Join(m.dir, "instructions.md")
	}
	return filepath.Join(m.dir, "instruction-sets", id+".md")
}

func (m *Manager) resolveSetFilePath(id string) (string, error) {
	if err := validateInstrSetID(id); err != nil {
		return "", err
	}
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return "", err
	}
	if id == "" || id == DefaultSetID {
		return procutil.ResolveWithinRoot(m.dir, "instructions.md")
	}
	setsDir := filepath.Join(m.dir, "instruction-sets")
	if err := os.MkdirAll(setsDir, 0o755); err != nil {
		return "", err
	}
	return procutil.ResolveWithinRoot(setsDir, id+".md")
}

func (m *Manager) readSetText(id string) string {
	return m.readSetTextForState(id, false)
}

func (m *Manager) readSetTextForState(id string, allowBuiltinFallback bool) string {
	return m.readSetTextCachedForState(id, allowBuiltinFallback, m.resolvedLocale())
}

func (m *Manager) readSetTextCachedForState(id string, allowBuiltinFallback bool, loc i18n.Locale) string {
	path := m.setFilePath(id)
	if m.instrFileCache != nil {
		key := "set\x00" + filepath.Clean(path)
		if text, ok := m.instrFileCache.getOrLoad(key, path, func() (string, bool) {
			b, err := os.ReadFile(path)
			if err != nil {
				return "", false
			}
			return strings.TrimSpace(strings.ReplaceAll(string(b), "\r\n", "\n")), true
		}); ok {
			return text
		}
		if allowBuiltinFallback {
			if _, err := os.Stat(path); os.IsNotExist(err) {
				if tpl, ok := LookupBuiltinInstructionTemplate(id); ok {
					return strings.TrimSpace(strings.ReplaceAll(tpl.ForLocale(loc).DefaultText, "\r\n", "\n"))
				}
			}
		}
		return ""
	}
	b, err := os.ReadFile(path)
	if err != nil {
		if allowBuiltinFallback && os.IsNotExist(err) {
			if tpl, ok := LookupBuiltinInstructionTemplate(id); ok {
				return strings.TrimSpace(strings.ReplaceAll(tpl.ForLocale(loc).DefaultText, "\r\n", "\n"))
			}
		}
		return ""
	}
	return strings.TrimSpace(strings.ReplaceAll(string(b), "\r\n", "\n"))
}

func (m *Manager) readTargetInstrTextCached(t *Target) (string, error) {
	if m.instrFileCache == nil || t.InstructionsPath == "" {
		return readTargetInstrText(t)
	}
	key := "target\x00" + filepath.Clean(t.InstructionsPath) + "\x00" + t.InstructionsJSON
	text, ok := m.instrFileCache.getOrLoad(key, t.InstructionsPath, func() (string, bool) {
		raw, err := readTargetInstrText(t)
		if err != nil {
			return "", false
		}
		return raw, true
	})
	if !ok {
		return "", os.ErrNotExist
	}
	return text, nil
}

func (m *Manager) writeSetText(id, text string) error {
	p, err := m.resolveSetFilePath(id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	if normalized != "" && !strings.HasSuffix(normalized, "\n") {
		normalized += "\n"
	}
	if err := atomicWriteFile(p, []byte(normalized), 0o644); err != nil {
		return err
	}
	if m.instrFileCache != nil {
		m.instrFileCache.delete("set\x00" + filepath.Clean(p))
	}
	return nil
}

func ensureDefaultSet(lib *Library) {
	hasDefault := false
	for _, s := range lib.Instructions.Sets {
		if s.ID == DefaultSetID {
			hasDefault = true
			break
		}
	}
	if !hasDefault {
		lib.Instructions.Sets = append([]InstrSet{{
			ID:   DefaultSetID,
			Name: "默认全局指令",
			On:   true,
		}}, lib.Instructions.Sets...)
	}
}

func twinTargetIDs(targetID string) []string {
	switch targetID {
	case "antigravity":
		return []string{"antigravity", "agy"}
	case "agy":
		return []string{"agy", "antigravity"}
	default:
		return []string{targetID}
	}
}

func instrSetAppliesToAny(s InstrSet, targetIDs []string) bool {
	for _, id := range targetIDs {
		if s.Gives(id) {
			return true
		}
	}
	return false
}

// FallbackInstructionsForRuntime returns the composed active library instructions for a
// runtime adapter ONLY when the library has not already synced instructions into that CLI's
// native global file. This lets fresh Clowder installations work out of the box without
// silently modifying external CLI config files or double-injecting instructions once synced.
func (m *Manager) FallbackInstructionsForRuntime(adapterID string) string {
	targetID := TargetIDForRuntimeSpec(adapterID)
	if targetID == "" {
		return ""
	}
	loc := m.resolvedLocale()
	m.mu.RLock()
	lib, isFresh, err := m.loadReadOnlyLocked(loc)
	m.mu.RUnlock()
	if err != nil {
		return ""
	}

	candidates := twinTargetIDs(targetID)
	for _, id := range candidates {
		if ap := lib.Applied[id]; ap.Instructions {
			return ""
		}
	}

	var parts []string
	for _, s := range lib.Instructions.Sets {
		if !instrSetAppliesToAny(s, candidates) {
			continue
		}
		if text := m.readSetTextCachedForState(s.ID, isFresh, loc); text != "" {
			parts = append(parts, text)
		}
	}
	for _, id := range candidates {
		if extra := strings.TrimSpace(lib.Instructions.Extras[id]); extra != "" {
			parts = append(parts, extra)
			break
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

func (m *Manager) composeAgentInstructions(lib *Library, agentID string) string {
	if !slices.Contains(lib.Instructions.Agents, agentID) {
		return ""
	}
	var parts []string
	for _, s := range lib.Instructions.Sets {
		if !s.Gives(agentID) {
			continue
		}
		if text := m.readSetText(s.ID); text != "" {
			parts = append(parts, text)
		}
	}
	if extra := strings.TrimSpace(lib.Instructions.Extras[agentID]); extra != "" {
		parts = append(parts, extra)
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

func hashText(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}

func countNonEmptyLines(s string) int {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	return len(strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n"))
}

// findManagedSpan locates either a clowder block or a legacy magpie block in text.
// Returns start byte offset, end byte offset (exclusive), and found.
func findManagedSpan(text string) (int, int, bool) {
	if start := strings.Index(text, BlockBegin); start >= 0 {
		if relEnd := strings.Index(text[start:], BlockEnd); relEnd >= 0 {
			return start, start + relEnd + len(BlockEnd), true
		}
	}
	if start := strings.Index(text, magpieBlockBeginPrefix); start >= 0 {
		// Ensure the opening comment closes on the same line
		lineEnd := strings.Index(text[start:], "-->")
		if lineEnd >= 0 {
			if relEnd := strings.Index(text[start+lineEnd:], magpieBlockEnd); relEnd >= 0 {
				return start, start + lineEnd + relEnd + len(magpieBlockEnd), true
			}
		}
	}
	return 0, 0, false
}

// splitManagedBlock splits text into user-owned outside content and managed inner body.
func splitManagedBlock(text string) (own string, managed string) {
	norm := strings.ReplaceAll(text, "\r\n", "\n")
	start, end, ok := findManagedSpan(norm)
	if !ok {
		return strings.TrimSpace(norm), ""
	}
	before := strings.TrimRight(norm[:start], "\n")
	after := strings.TrimLeft(norm[end:], "\n")
	switch {
	case before != "" && after != "":
		own = before + "\n\n" + after
	case before != "":
		own = before
	default:
		own = after
	}
	block := norm[start:end]
	// Strip first line (begin marker) and last line (end marker)
	lines := strings.Split(block, "\n")
	if len(lines) >= 2 {
		managed = strings.TrimSpace(strings.Join(lines[1:len(lines)-1], "\n"))
	}
	return strings.TrimSpace(own), managed
}

// applyManagedBlock inserts, replaces, or removes the managed block while preserving all user text and EOL style.
func applyManagedBlock(existing, body, frontmatter string) (next string, changed bool) {
	useCRLF := strings.Contains(existing, "\r\n")
	norm := strings.ReplaceAll(existing, "\r\n", "\n")
	body = strings.TrimSpace(strings.ReplaceAll(body, "\r\n", "\n"))
	if body != "" {
		// Prevent embedded marker strings from breaking block boundaries.
		body = strings.ReplaceAll(body, "<!-- clowder:", "<!-- clowder :")
	}

	var block string
	if body != "" {
		block = BlockBegin + "\n" + body + "\n" + BlockEnd
	}

	start, end, found := findManagedSpan(norm)
	var out string
	if found {
		if block == "" {
			before := strings.TrimRight(norm[:start], "\n")
			after := strings.TrimLeft(norm[end:], "\n")
			switch {
			case before != "" && after != "":
				out = before + "\n\n" + after + "\n"
			case before != "":
				out = before + "\n"
			case after != "":
				out = after
				if !strings.HasSuffix(out, "\n") {
					out += "\n"
				}
			default:
				out = ""
			}
		} else {
			out = norm[:start] + block + norm[end:]
			if !strings.HasSuffix(out, "\n") {
				out += "\n"
			}
		}
	} else {
		if block == "" {
			return existing, false
		}
		trimmed := strings.TrimRight(norm, "\n")
		if trimmed == "" {
			if frontmatter != "" {
				out = frontmatter + block + "\n"
			} else {
				out = block + "\n"
			}
		} else {
			out = trimmed + "\n\n" + block + "\n"
		}
	}

	if useCRLF && out != "" {
		out = strings.ReplaceAll(out, "\n", "\r\n")
	}
	return out, out != existing
}

func readTargetInstrText(t *Target) (string, error) {
	if t == nil || strings.TrimSpace(t.InstructionsPath) == "" || procutil.IsUNCOrDevicePath(t.InstructionsPath) {
		return "", os.ErrPermission
	}
	raw, err := os.ReadFile(t.InstructionsPath)
	if err != nil {
		return "", err
	}
	if t.InstructionsJSON == "" {
		return string(raw), nil
	}
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return "", err
	}
	return getJSONStringPath(root, t.InstructionsJSON), nil
}

func (m *Manager) syncInstructions(lib *Library, targets []*Target, res *SyncResult) {
	if lib.Applied == nil {
		lib.Applied = map[string]Applied{}
	}

	// Group installed targets by canonical instructions file path so twins (agy + antigravity) write once.
	type fileGroup struct {
		path    string
		primary *Target
		members []*Target
	}
	var groups []*fileGroup
	byPath := map[string]*fileGroup{}
	for _, t := range targets {
		if !t.Installed || t.InstructionsPath == "" {
			continue
		}
		key := filepath.Clean(t.InstructionsPath) + "::" + t.InstructionsJSON
		g, ok := byPath[key]
		if !ok {
			g = &fileGroup{path: t.InstructionsPath, primary: t}
			byPath[key] = g
			groups = append(groups, g)
		}
		g.members = append(g.members, t)
	}

	for _, g := range groups {
		// Pick the first member that has non-empty composed instructions (twins usually share the same sets;
		// if only one twin is enabled, honor it).
		var desired string
		var anyWasApplied bool
		var anyMadeFile bool
		for _, t := range g.members {
			if ap := lib.Applied[t.ID]; ap.Instructions {
				anyWasApplied = true
				if ap.InstructionsMade {
					anyMadeFile = true
				}
			}
			if desired == "" {
				desired = m.composeAgentInstructions(lib, t.ID)
			}
		}

		// Also check if an existing file has a legacy Magpie block when desired != ""
		t := g.primary
		if desired == "" && !anyWasApplied {
			continue
		}

		changed, madeFile, err := m.writeTargetInstructions(t, desired, anyMadeFile)
		if err != nil {
			res.Problems = append(res.Problems, Problem{
				Scope: t.ID,
				Kind:  "instructions",
				Item:  t.InstructionsPath,
				Error: err.Error(),
			})
			continue
		}
		if changed {
			res.Changed++
		}
		for _, member := range g.members {
			ap := lib.Applied[member.ID]
			if desired != "" {
				ap.Instructions = true
				ap.InstructionsPath = t.InstructionsPath
				ap.InstructionsHash = hashText(desired)
				if madeFile {
					ap.InstructionsMade = true
				}
			} else {
				ap.Instructions = false
				ap.InstructionsPath = ""
				ap.InstructionsMade = false
				ap.InstructionsHash = ""
			}
			lib.Applied[member.ID] = ap
		}
	}
}

func (m *Manager) writeTargetInstructions(t *Target, body string, previouslyMade bool) (changed bool, madeFile bool, err error) {
	if t.InstructionsJSON != "" {
		c, e := m.writeJSONFieldInstructions(t.InstructionsPath, t.InstructionsJSON, body)
		return c, false, e
	}

	existingBytes, readErr := os.ReadFile(t.InstructionsPath)
	existed := readErr == nil
	if readErr != nil && !os.IsNotExist(readErr) {
		return false, false, readErr
	}
	existing := string(existingBytes)

	next, didChange := applyManagedBlock(existing, body, t.Frontmatter)
	if !didChange {
		return false, false, nil
	}

	// If removing managed block leaves only empty/frontmatter-only file that we created, remove file.
	if body == "" && strings.TrimSpace(next) == "" && previouslyMade {
		_ = m.backupFile(t.InstructionsPath)
		if err := procutil.Remove(t.InstructionsPath); err != nil && !os.IsNotExist(err) {
			return false, false, err
		}
		return true, false, nil
	}
	if body == "" && t.Frontmatter != "" && strings.TrimSpace(next) == strings.TrimSpace(t.Frontmatter) && previouslyMade {
		_ = m.backupFile(t.InstructionsPath)
		if err := procutil.Remove(t.InstructionsPath); err != nil && !os.IsNotExist(err) {
			return false, false, err
		}
		return true, false, nil
	}

	if existed {
		_ = m.backupFile(t.InstructionsPath)
	}
	if err := os.MkdirAll(filepath.Dir(t.InstructionsPath), 0o755); err != nil {
		return false, false, err
	}
	if err := atomicWriteFile(t.InstructionsPath, []byte(next), 0o644); err != nil {
		return false, false, err
	}
	return true, !existed, nil
}

func (m *Manager) writeJSONFieldInstructions(path, dotPath, body string) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) && body == "" {
			return false, nil
		}
		if os.IsNotExist(err) {
			raw = []byte("{}")
		} else {
			return false, err
		}
	}
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return false, fmt.Errorf("parse %s: %w", path, err)
	}
	if root == nil {
		root = map[string]any{}
	}
	existing := getJSONStringPath(root, dotPath)
	next, changed := applyManagedBlock(existing, body, "")
	if !changed {
		return false, nil
	}
	_ = m.backupFile(path)
	setJSONStringPath(root, dotPath, strings.TrimSpace(next))
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return false, err
	}
	out = append(out, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return false, err
	}
	if err := atomicWriteFile(path, out, 0o600); err != nil {
		return false, err
	}
	return true, nil
}

func getJSONStringPath(root map[string]any, dotPath string) string {
	parts := strings.Split(dotPath, ".")
	var cur any = root
	for _, p := range parts {
		mp, ok := cur.(map[string]any)
		if !ok {
			return ""
		}
		cur = mp[p]
	}
	s, _ := cur.(string)
	return s
}

func setJSONStringPath(root map[string]any, dotPath, val string) {
	parts := strings.Split(dotPath, ".")
	cur := root
	for i := 0; i < len(parts)-1; i++ {
		next, ok := cur[parts[i]].(map[string]any)
		if !ok {
			next = map[string]any{}
			cur[parts[i]] = next
		}
		cur = next
	}
	cur[parts[len(parts)-1]] = val
}
