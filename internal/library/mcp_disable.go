package library

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	// ErrExternalConflict reports that the external config changed since the
	// snapshot fingerprint was captured (or no longer contains the entry).
	ErrExternalConflict = errors.New("external MCP config changed; refresh and retry")
	// ErrExternalParseIncomplete reports that the external config could not be
	// completely parsed, so removal was aborted without writing.
	ErrExternalParseIncomplete = errors.New("external MCP config parse incomplete; nothing was modified")
	// ErrExternalBackupFailed reports that backing up one of the target files
	// failed before any config file was modified.
	ErrExternalBackupFailed = errors.New("failed to back up external MCP config; nothing was modified")
	// ErrExternalRemoveFailed reports that removal failed after backups completed;
	// earlier target files may already have been modified (see result details).
	ErrExternalRemoveFailed = errors.New("failed to remove external MCP entry after backup")
)

// DisableExternalMCP explicitly backs up and removes a single disabled
// library MCP server's entries from one client config group on disk.
// Built-in Clowder MCP names are rejected (use CleanupBuiltinMCPResidual).
// All target files are backed up before any file is modified so a backup
// failure leaves every config untouched.
func (m *Manager) DisableExternalMCP(name, agentID, expectedFingerprint string) (MCPDisableResult, error) {
	return m.disableExternalMCP(name, agentID, expectedFingerprint, backupConfigFileInto)
}

func (m *Manager) disableExternalMCP(
	name, agentID, expectedFingerprint string,
	backupFn func(backupRoot, agentID, path string) (string, error),
) (MCPDisableResult, error) {
	name = strings.TrimSpace(name)
	agentID = strings.TrimSpace(agentID)
	expectedFingerprint = strings.TrimSpace(expectedFingerprint)

	if err := validateServerName(name); err != nil {
		return MCPDisableResult{}, err
	}
	if isBuiltinMCPName(name) {
		return MCPDisableResult{}, fmt.Errorf("%q is a built-in Clowder MCP server; use built-in residual cleanup instead", name)
	}
	if agentID == "" {
		return MCPDisableResult{}, errors.New("agentId is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	lib, _, err := m.loadLocked()
	if err != nil {
		return MCPDisableResult{}, err
	}
	idx := slices.IndexFunc(lib.MCP, func(s MCPServer) bool { return s.Name == name })
	if idx < 0 {
		return MCPDisableResult{}, fmt.Errorf("MCP server %q is not registered in library", name)
	}
	if !lib.MCP[idx].Disabled {
		return MCPDisableResult{}, fmt.Errorf("MCP server %q must be disabled in library before removing external entries", name)
	}

	var matched *mcpFileGroup
	for _, g := range groupMCPTargets(m.targets()) {
		if g.primary.ID == agentID || slices.ContainsFunc(g.members, func(t *Target) bool { return t.ID == agentID }) {
			matched = g
			break
		}
	}
	if matched == nil {
		return MCPDisableResult{}, fmt.Errorf("unknown agent source %q", agentID)
	}

	t := matched.primary
	allPaths := dedupeConfigPaths(append([]string{t.MCPPath}, t.MCPAlso...))

	// Read directly from disk (bypassing mcpFileCache) to verify the snapshot fingerprint.
	entriesByPath := make(map[string][]parsedMCPServer, len(allPaths))
	var targetPaths []string
	for _, p := range allPaths {
		if _, serr := os.Stat(p); serr != nil {
			if os.IsNotExist(serr) {
				continue
			}
			return MCPDisableResult{}, fmt.Errorf("stat %s: %w", p, serr)
		}
		found := readAgentMCPServersParsed(p, t.MCPFormat)
		entriesByPath[procutil.PathKey(p)] = found
		if slices.ContainsFunc(found, func(item parsedMCPServer) bool { return item.Server.Name == name }) {
			targetPaths = append(targetPaths, p)
		}
	}

	actualFP, present, incomplete := computeMCPSourceFingerprint(name, allPaths, entriesByPath, m.bindContextBuiltin)
	if incomplete {
		return MCPDisableResult{}, fmt.Errorf("%w (%s)", ErrExternalParseIncomplete, t.ID)
	}
	if expectedFingerprint == "" || !present || actualFP != expectedFingerprint {
		return MCPDisableResult{}, fmt.Errorf("%w (%s)", ErrExternalConflict, t.ID)
	}

	res := MCPDisableResult{
		Name:              name,
		ConfigFingerprint: actualFP,
		Sync:              SyncResult{SyncedAt: time.Now().UTC()},
	}
	backupRoot := m.backupRootDir()
	touchedScopes := map[string]bool{t.ID: true}

	// Phase 1: Back up ALL target files before modifying any of them.
	for _, p := range targetPaths {
		bpath, berr := backupFn(backupRoot, t.ID, p)
		if berr != nil {
			err := fmt.Errorf("%w: %w", ErrExternalBackupFailed, berr)
			sort.Strings(res.BackupPaths)
			return m.recordDisableFailure(res, t, name, touchedScopes, err), err
		}
		if bpath != "" && !slices.Contains(res.BackupPaths, bpath) {
			res.BackupPaths = append(res.BackupPaths, bpath)
		}
	}
	sort.Strings(res.BackupPaths)

	// Phase 2: Remove entries and read back each file; report partial progress honestly.
	removedAny := false
	for _, p := range targetPaths {
		changed, rerr := m.removeExternalEntry(p, t.MCPFormat, name, t.ID == "claude")
		if rerr != nil {
			err := fmt.Errorf("%w: %w", ErrExternalRemoveFailed, rerr)
			if removedAny {
				res.Agents = []string{t.ID}
				res.Sync.Changed++
			}
			return m.recordDisableFailure(res, t, name, touchedScopes, err), err
		}
		if changed {
			removedAny = true
		}
		m.invalidateMCPFileCache(p, t.MCPFormat)

		after := readAgentMCPServersParsed(p, t.MCPFormat)
		stillPresent := slices.ContainsFunc(after, func(item parsedMCPServer) bool { return item.Server.Name == name })
		res.Verifications = append(res.Verifications, MCPDisableVerify{
			Agent:         t.ID,
			Kind:          string(t.MCPFormat),
			Path:          p,
			ObservedAfter: stillPresent,
		})
	}

	if removedAny {
		res.Agents = []string{t.ID}
		res.Sync.Changed++
	}
	m.problems = mergeScopedProblems(m.problems, touchedScopes, "mcp", name, nil)
	m.writeSeq++
	return res, nil
}

func (m *Manager) recordDisableFailure(res MCPDisableResult, t *Target, name string, touchedScopes map[string]bool, err error) MCPDisableResult {
	res.Failed = map[string]string{t.ID: err.Error()}
	res.Sync.Problems = append(res.Sync.Problems, Problem{
		Scope: t.ID,
		Kind:  "mcp",
		Item:  name,
		Path:  t.MCPPath,
		Error: err.Error(),
	})
	m.problems = mergeScopedProblems(m.problems, touchedScopes, "mcp", name, res.Sync.Problems)
	m.writeSeq++
	return res
}

func (m *Manager) removeExternalEntry(path string, format mcpFormat, name string, useClaudeLock bool) (bool, error) {
	if useClaudeLock {
		unlock, lerr := acquireMkdirLock(path, 5*time.Second)
		if lerr != nil {
			return false, lerr
		}
		defer unlock()
	}
	switch format {
	case fmtCodex, fmtGrok:
		return removeTOMLMCPServerEntry(path, name)
	case fmtDsh:
		return m.removeDshEntry(path, name, nil)
	default:
		return removeJSONMCPServerEntry(path, format, name)
	}
}
