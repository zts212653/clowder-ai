package updater

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	quietRestartFileName = "quiet-restart.json"
	quietRestartMaxAge   = 3 * time.Minute
)

type quietRestartMarker struct {
	At     time.Time `json:"at"`
	Hidden bool      `json:"hidden"`
}

// MarkQuietRestart records a short-lived one-shot marker right before an automatic
// idle-triggered desktop relaunch so the successor starts quietly (e.g. hidden in tray
// if the window was hidden before restart) instead of popping up and stealing focus.
func MarkQuietRestart(dataDir string, hidden bool) error {
	dir := strings.TrimSpace(dataDir)
	if dir == "" {
		return nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(quietRestartMarker{
		At:     time.Now().UTC(),
		Hidden: hidden,
	})
	if err != nil {
		return err
	}
	dst := filepath.Join(dir, quietRestartFileName)
	return procutil.WriteFileAtomic(dst, raw, 0o600)
}

// TakeQuietRestart atomically reads and removes any fresh quiet-restart marker in dataDir.
// Returns quiet=true only when a valid marker within quietRestartMaxAge was consumed.
func TakeQuietRestart(dataDir string) (quiet bool, hidden bool) {
	dir := strings.TrimSpace(dataDir)
	if dir == "" {
		return false, false
	}
	p := filepath.Join(dir, quietRestartFileName)
	raw, err := os.ReadFile(p)
	if err != nil {
		return false, false
	}
	_ = procutil.Remove(p)

	var m quietRestartMarker
	if err := json.Unmarshal(raw, &m); err != nil {
		return false, false
	}
	if m.At.IsZero() || time.Since(m.At) > quietRestartMaxAge || time.Since(m.At) < -time.Minute {
		return false, false
	}
	return true, m.Hidden
}
