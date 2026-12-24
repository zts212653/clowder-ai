package handoff

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// DefaultDBPath returns CLOWDER_DATA_PATH when set in the environment,
// otherwise ~/.clowder-l/clowder.db (preferring CLOWDER_HOST_HOME when HOME is isolated).
func DefaultDBPath() string {
	if v := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH")); v != "" {
		return v
	}
	return filepath.Join(procutil.HostHomeDir(), ".clowder-l", "clowder.db")
}

// NormalizeLoopbackURL normalizes a listen address such as ":3030" or "0.0.0.0:3030"
// into a reachable loopback HTTP base URL.
func NormalizeLoopbackURL(addr string) string {
	addr = strings.TrimSpace(addr)
	if strings.HasPrefix(addr, ":") {
		return "http://127.0.0.1" + addr
	}
	if strings.HasPrefix(addr, "0.0.0.0:") {
		return "http://127.0.0.1:" + strings.TrimPrefix(addr, "0.0.0.0:")
	}
	if strings.HasPrefix(addr, "[::]:") {
		return "http://127.0.0.1:" + strings.TrimPrefix(addr, "[::]:")
	}
	if !strings.HasPrefix(addr, "http://") && !strings.HasPrefix(addr, "https://") {
		return "http://" + addr
	}
	return addr
}

// StatePath returns the path to server.json next to dataPath.
func StatePath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "server.json")
}

// LogPath returns the path to server.log next to dataPath.
func LogPath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "server.log")
}

// ReadState reads server.json next to dataPath.
func ReadState(dataPath string) (*State, error) {
	b, err := os.ReadFile(StatePath(dataPath))
	if err != nil {
		return nil, err
	}
	var st State
	if err := json.Unmarshal(b, &st); err != nil {
		return nil, err
	}
	return &st, nil
}

// WriteState atomically writes server.json next to dataPath.
func WriteState(dataPath string, st State) error {
	p := StatePath(dataPath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	if err := procutil.RenameWithRetry(tmp, p); err != nil {
		_ = procutil.Remove(tmp)
		return err
	}
	return nil
}

// RemoveStateIfOwner deletes server.json if it still belongs to pid.
func RemoveStateIfOwner(dataPath string, pid int) {
	st, err := ReadState(dataPath)
	if err != nil {
		return
	}
	if st.PID == pid {
		_ = procutil.Remove(StatePath(dataPath))
	}
}

// QueryHealth probes /api/v1/health on addr with a short timeout.
func QueryHealth(addr string) (HealthSnapshot, bool) {
	if strings.TrimSpace(addr) == "" {
		return HealthSnapshot{}, false
	}
	req, err := http.NewRequest(http.MethodGet, NormalizeLoopbackURL(addr)+"/api/v1/health", nil)
	if err != nil {
		return HealthSnapshot{}, false
	}
	// Avoid reusing stale pooled keep-alive connections across hot handover boundaries.
	req.Close = true
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return HealthSnapshot{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return HealthSnapshot{}, false
	}
	var h HealthSnapshot
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&h); err != nil {
		return HealthSnapshot{}, false
	}
	return h, h.Status == "ok"
}

// ResolveExecutablePath resolves symlinks on os.Executable when possible.
func ResolveExecutablePath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, err := procutil.EvalPath(exe); err == nil && resolved != "" {
		return resolved, nil
	}
	return exe, nil
}

// HasHandoverOffer reports whether a live predecessor is currently offering a hot handover
// socket for dataPath.
func HasHandoverOffer(dataPath string) bool {
	absData, err := filepath.Abs(dataPath)
	if err != nil {
		absData = dataPath
	}
	return HasOffer(filepath.Dir(absData), absData)
}
