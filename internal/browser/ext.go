package browser

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ExtensionID is the deterministic Chromium extension ID derived from the RSA
// public key embedded in ext/manifest.json. The WebSocket endpoint only accepts
// connections from ExtensionOrigin.
const ExtensionID = "khmhlolglcdjpenlhonoljjklphmfiil"

// ExtensionOrigin is the exact Origin header sent by the Chrome extension.
const ExtensionOrigin = "chrome-extension://" + ExtensionID

// ExtensionFolder is the user-visible directory created in the user's home folder.
const ExtensionFolder = "Clowder Browser Extension"

//go:embed ext
var extFiles embed.FS

//go:embed ext/settle.js
var settleModule string

func SettleScript() string { return strings.TrimPrefix(settleModule, "export default ") }

// ExtensionVersion returns the version string from ext/manifest.json.
func ExtensionVersion() string {
	b, err := extFiles.ReadFile("ext/manifest.json")
	if err != nil {
		return ""
	}
	var m struct {
		Version string `json:"version"`
	}
	if json.Unmarshal(b, &m) != nil {
		return ""
	}
	return m.Version
}

// ExtensionIDFromManifest computes Chromium's extension ID directly from the
// embedded manifest.json "key" field (used by tests to guard against mismatch).
func ExtensionIDFromManifest() (string, error) {
	b, err := extFiles.ReadFile("ext/manifest.json")
	if err != nil {
		return "", err
	}
	var m struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(b, &m); err != nil {
		return "", err
	}
	der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(m.Key))
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(der)
	var out strings.Builder
	out.Grow(32)
	for _, bt := range sum[:16] {
		out.WriteByte('a' + (bt >> 4))
		out.WriteByte('a' + (bt & 0x0f))
	}
	return out.String(), nil
}

// DefaultDir returns ~/Clowder Browser Extension.
func DefaultDir() string {
	home := procutil.HostHomeDir()
	if home == "" {
		return ExtensionFolder
	}
	return filepath.Join(home, ExtensionFolder)
}

func configJS(serverURL string) ([]byte, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	if trimmed == "" {
		trimmed = "http://127.0.0.1:3030"
	}
	var ws string
	switch {
	case strings.HasPrefix(trimmed, "https://"):
		ws = "wss://" + strings.TrimPrefix(trimmed, "https://")
	case strings.HasPrefix(trimmed, "http://"):
		ws = "ws://" + strings.TrimPrefix(trimmed, "http://")
	case strings.HasPrefix(trimmed, "ws://"), strings.HasPrefix(trimmed, "wss://"):
		ws = trimmed
	default:
		return nil, fmt.Errorf("invalid server URL %q", serverURL)
	}
	return fmt.Appendf(nil, "// Written by Clowder AI. Points the extension to the local Clowder server.\nexport const GATEWAY = %q;\n", ws), nil
}

// Write extracts the embedded Chrome MV3 extension into dir, pointing config.js
// at serverURL. Unchanged files are untouched so Chrome won't prompt unnecessarily.
func Write(dir, serverURL string) error {
	cfg, err := configJS(serverURL)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return fs.WalkDir(extFiles, "ext", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := extFiles.ReadFile(p)
		if err != nil {
			return err
		}
		name := strings.TrimPrefix(p, "ext/")
		if name == "config.js" {
			data = cfg
		}
		dst := filepath.Join(dir, filepath.FromSlash(name))
		if old, err := os.ReadFile(dst); err == nil && bytes.Equal(old, data) {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		tmp := dst + ".tmp"
		if err := os.WriteFile(tmp, data, 0o644); err != nil {
			return err
		}
		if err := procutil.RenameWithRetry(tmp, dst); err != nil {
			_ = procutil.Remove(tmp)
			return err
		}
		return nil
	})
}

// Refresh updates ~/Clowder Browser Extension in place if the user already installed it.
func Refresh(serverURL string) bool {
	dir := DefaultDir()
	if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
		return false
	}
	return Write(dir, serverURL) == nil
}
