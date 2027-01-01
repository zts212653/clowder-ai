package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// codexIsolatedStateTopEntries lists top-level entries inside CODEX_HOME that hold
// per-account credentials, config, session logs, caches, or SQLite state and must
// NEVER be linked/copied from hostHome into an isolated profileDir even if a
// string value (or symlink alias) in config.toml resolves to them.
var codexIsolatedStateTopEntries = map[string]bool{
	"auth.json":                  true,
	".env":                       true,
	"auth.json.lock":             true,
	"auth.lock":                  true,
	"config.toml":                true,
	"config.toml.bak":            true,
	"sessions":                   true,
	"archived_sessions":          true,
	"history.jsonl":              true,
	"session_index.jsonl":        true,
	"session_index.jsonl.lock":   true,
	"log":                        true,
	"cache":                      true,
	".tmp":                       true,
	"sqlite":                     true,
	"memories":                   true,
	"memories.lock":              true,
	"shell_snapshots":            true,
	"thread-writer-locks":        true,
	"app-server-control":         true,
	"app-server-daemon":          true,
	"mcp-oauth-locks":            true,
	"models_cache.json":          true,
	"installation_id":            true,
	".codex-global-state.json":   true,
	".codex-global-state.sqlite": true,
	".sandbox_migration":         true,
	".sqlite-maintenance.lock":   true,
}

var codexHostSharedItems = []string{
	"AGENTS.md",
	"AGENTS.override.md",
	"instructions.md",
	"hooks.json",
	"skills",
	"rules",
	"prompts",
}

func prepareCodexProfileDir(hostHome, profileDir string, rawAuth []byte, concurrent bool) (string, error) {
	return prepareCodexProfileDirWithSymlink(hostHome, profileDir, rawAuth, concurrent, procutil.LinkPath)
}

func prepareCodexProfileDirWithSymlink(
	hostHome, profileDir string,
	rawAuth []byte,
	concurrent bool,
	symlinkFn func(oldname, newname string) error,
) (string, error) {
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return "", err
	}
	syncCodexHostSharedItems(hostHome, profileDir, symlinkFn)

	var rawHostCfg string
	if hostHome != "" {
		if raw, err := os.ReadFile(filepath.Join(hostHome, "config.toml")); err == nil {
			rawHostCfg = string(raw)
		}
	}
	// Copy host config.toml forcing file-backed credential storage so macOS Keychain never intercepts CODEX_HOME.
	if err := writeCodexFileStoreConfigText(rawHostCfg, filepath.Join(profileDir, "config.toml")); err != nil {
		return "", err
	}
	// Sync regular files referenced via relative paths inside host config.toml (e.g. model_catalog_json).
	syncCodexConfigRelativeRefs(hostHome, profileDir, rawHostCfg, symlinkFn)

	authPath := filepath.Join(profileDir, "auth.json")
	if len(rawAuth) > 0 {
		if !concurrent {
			if err := writeFileAtomic(authPath, append(rawAuth, '\n'), 0o600); err != nil {
				return "", err
			}
		} else if existing, ok := readFileTrimmed(authPath); !ok || len(existing) == 0 {
			if err := writeFileAtomic(authPath, append(rawAuth, '\n'), 0o600); err != nil {
				return "", err
			}
		}
	} else {
		_ = procutil.Remove(authPath)
	}
	return authPath, nil
}

func syncCodexHostSharedItems(hostHome, profileDir string, symlinkFn func(oldname, newname string) error) {
	if hostHome == "" || profileDir == "" || procutil.SamePath(hostHome, profileDir) {
		return
	}
	for _, name := range codexHostSharedItems {
		src := filepath.Join(hostHome, name)
		dst := filepath.Join(profileDir, name)
		err := linkOrCopyIfMissing(src, dst, symlinkFn)
		if errors.Is(err, os.ErrNotExist) {
			// Clean up stale copied/hardlinked file or dangling symlink/junction when the host removed
			// the item (keeps copy-fallback parity with live symlinks, e.g. deleting hooks.json).
			if linfo, lerr := os.Lstat(dst); lerr == nil && (!linfo.IsDir() || procutil.IsLink(dst)) {
				_ = procutil.Remove(dst)
			}
		}
	}
}

func writeCodexFileStoreConfigText(text, dstCfgPath string) error {
	out := clowderruntime.ForceCodexFileCredStore(text)
	return writeFileAtomic(dstCfgPath, []byte(out), 0o600)
}

func syncCodexConfigRelativeRefs(
	hostHome, profileDir, tomlText string,
	symlinkFn func(oldname, newname string) error,
) {
	if hostHome == "" || profileDir == "" || procutil.SamePath(hostHome, profileDir) || strings.TrimSpace(tomlText) == "" {
		return
	}
	cleanHost := filepath.Clean(hostHome)
	cleanProfile := filepath.Clean(profileDir)
	canonHost := resolveCanonicalPath(cleanHost)
	canonProfile := resolveCanonicalPath(cleanProfile)

	refs := clowderruntime.ExtractCodexConfigStringRefs(tomlText)
	seen := make(map[string]bool, len(refs))
	for _, ref := range refs {
		relClean, ok := clowderruntime.NormalizeCodexRelativePath(ref.Value)
		if !ok || isCodexIsolatedStatePath(relClean) {
			continue
		}
		key := procutil.PathKey(relClean)
		if seen[key] {
			continue
		}
		seen[key] = true

		relOS := filepath.FromSlash(relClean)
		src := filepath.Clean(filepath.Join(cleanHost, relOS))
		dst := filepath.Clean(filepath.Join(cleanProfile, relOS))
		if !procutil.HasPathPrefix(src, cleanHost) || !procutil.HasPathPrefix(dst, cleanProfile) {
			continue
		}
		info, err := os.Stat(src)
		if err != nil || info.IsDir() {
			// Limit generic config.toml syncing strictly to regular files; native Codex
			// directories (skills/rules/prompts) are already handled by codexHostSharedItems.
			continue
		}
		// Resolve the real target of src so symlink aliases pointing outside hostHome or
		// pointing to isolated host files (e.g. alias.json -> auth.json) are rejected.
		canonSrc := resolveCanonicalPath(src)
		if canonHost == "" || !procutil.HasPathPrefix(canonSrc, canonHost) {
			continue
		}
		canonRel, rerr := filepath.Rel(canonHost, canonSrc)
		if rerr != nil {
			continue
		}
		if isCodexIsolatedStatePath(filepath.ToSlash(canonRel)) {
			continue
		}
		// Skip if dst already resolves to src (e.g. inside a shared host symlink like skills/).
		if procutil.SamePath(canonSrc, resolveCanonicalPath(dst)) {
			continue
		}
		// Validate the destination PARENT directory (not leaf dst, which may be a stale symlink
		// pointing at a previous hostHome that linkOrCopyIfMissing should replace).
		canonDstParent := resolveCanonicalPath(filepath.Dir(dst))
		if canonProfile != "" && !procutil.SamePath(canonDstParent, canonProfile) && !procutil.HasPathPrefix(canonDstParent, canonProfile) {
			continue
		}
		_ = linkOrCopyIfMissing(src, dst, symlinkFn)
	}
}

func isCodexIsolatedStatePath(relClean string) bool {
	top := relClean
	if idx := strings.IndexByte(relClean, '/'); idx >= 0 {
		top = relClean[:idx]
	}
	topLower := strings.ToLower(top)
	if codexIsolatedStateTopEntries[topLower] {
		return true
	}
	if strings.HasPrefix(topLower, "config.toml.") || strings.HasPrefix(topLower, ".codex-global-state.") {
		return true
	}
	lower := strings.ToLower(relClean)
	if strings.HasSuffix(lower, "/.env") {
		return true
	}
	for _, ext := range []string{".sqlite", ".sqlite-wal", ".sqlite-shm", ".db", ".lock"} {
		if strings.HasSuffix(lower, ext) {
			return true
		}
	}
	return false
}

func codexProfileEnv(home, dir string) map[string]string {
	env := map[string]string{"CODEX_HOME": dir}
	if p, ok := clowderruntime.CodexProviderAt(dir); ok && !strings.EqualFold(p.EnvKey, "CODEX_HOME") {
		if value := p.DotEnvValue(home); value != "" {
			env[p.EnvKey] = value
		}
	}
	return env
}

func (codexDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Codex 凭证")
	}
	authPath, err := prepareCodexProfileDir(m.codexHomeFn(), profileDir, rawAuth, m.isProfileTurnConcurrent(profileDir))
	if err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || jsonRawEqual(latest, origAuth) {
			return nil, nil, false
		}
		if _, _, valid := parseCodexAuth(latest); !valid {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"CODEX_HOME": profileDir},
		[]string{"OPENAI_API_KEY", "CODEX_API_KEY"},
		syncBack,
		nil
}
