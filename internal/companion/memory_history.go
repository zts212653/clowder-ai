package companion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	ErrMemoryVersionConflict  = errors.New("memory version conflict")
	ErrMemoryConflict         = ErrMemoryVersionConflict
	ErrMemorySnapshotNotFound = errors.New("memory snapshot not found")
	ErrMemoryBadRequest       = errors.New("invalid memory request")
)

// MemoryConflictError reports an optimistic concurrency mismatch on a living memory item.
type MemoryConflictError struct {
	MemoryID        string
	ExpectedVersion int64
	CurrentVersion  int64
	CurrentContent  string
	Message         string
}

func (e *MemoryConflictError) Error() string {
	if e == nil {
		return ErrMemoryVersionConflict.Error()
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return ErrMemoryVersionConflict.Error()
}

func (e *MemoryConflictError) Is(target error) bool {
	return target == ErrMemoryVersionConflict
}

func newMemoryConflictError(loc i18n.Locale, cur Memory, expected int64) *MemoryConflictError {
	msg := i18n.Pick(
		loc,
		fmt.Sprintf("记忆已被更新（期望版本 v%d，当前版本 v%d），请刷新后再试", expected, cur.Version),
		fmt.Sprintf("memory was modified concurrently (expected v%d, current v%d); please reload and retry", expected, cur.Version),
	)
	return &MemoryConflictError{
		MemoryID:        cur.ID,
		ExpectedVersion: expected,
		CurrentVersion:  cur.Version,
		CurrentContent:  cur.Content,
		Message:         msg,
	}
}

func atomicWriteJSON(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	return procutil.WriteFileAtomic(path, b, 0o644)
}

func (m *Manager) saveAllLocked() error {
	if err := atomicWriteJSON(m.configPath(), m.cfg); err != nil {
		return err
	}
	if err := atomicWriteJSON(m.memoriesPath(), m.memories); err != nil {
		return err
	}
	return atomicWriteJSON(m.loopsPath(), m.loops)
}

func (m *Manager) saveConfigLocked() error {
	return atomicWriteJSON(m.configPath(), m.cfg)
}

func (m *Manager) saveMemoriesLocked() error {
	return atomicWriteJSON(m.memoriesPath(), m.memories)
}

func (m *Manager) saveLoopsLocked() error {
	return atomicWriteJSON(m.loopsPath(), m.loops)
}

func (m *Manager) saveCapturesLocked() error {
	return atomicWriteJSON(m.capturesPath(), m.captures)
}

func loadJSONFile[T any](path string, fallback T) T {
	raw, err := os.ReadFile(path)
	if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
		return fallback
	}
	var parsed T
	if json.Unmarshal(raw, &parsed) != nil {
		return fallback
	}
	return parsed
}

func loadConfigFile(path string, fallback Config) Config {
	return loadJSONFile(path, fallback)
}

func loadLoopsFile(path string) []OpenLoop {
	loops := loadJSONFile[[]OpenLoop](path, nil)
	if loops == nil {
		return []OpenLoop{}
	}
	return loops
}

func loadCapturesFile(path string) []Capture {
	captures := loadJSONFile[[]Capture](path, nil)
	if captures == nil {
		return []Capture{}
	}
	return captures
}

// loadMemoriesFile returns (memories, exists, err).
// It ONLY reports exists=false when the file is absent on disk; corrupted JSON
// or other read errors return an error so callers never overwrite the file with defaults.
func loadMemoriesFile(path string) ([]Memory, bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, true, fmt.Errorf("read companion memories: %w", err)
	}
	var parsed []Memory
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, true, fmt.Errorf("corrupted companion memories file %s: %w", path, err)
	}
	if parsed == nil {
		return nil, true, fmt.Errorf("corrupted companion memories file %s: expected JSON array", path)
	}
	return parsed, true, nil
}

func cloneMemory(src Memory) Memory {
	dst := src
	dst.VisibleAgents = append([]string{}, src.VisibleAgents...)
	dst.Sources = append([]string{}, src.Sources...)
	if len(src.History) > 0 {
		dst.History = make([]MemorySnapshot, len(src.History))
		for i, snap := range src.History {
			snap.Sources = append([]string{}, snap.Sources...)
			dst.History[i] = snap
		}
	} else {
		dst.History = nil
	}
	return dst
}

func publicMemory(src Memory) Memory {
	dst := src
	dst.VisibleAgents = append([]string{}, src.VisibleAgents...)
	dst.Sources = append([]string{}, src.Sources...)
	dst.History = nil
	return dst
}

func cloneMemoriesSlice(in []Memory) []Memory {
	out := make([]Memory, len(in))
	for i := range in {
		out[i] = cloneMemory(in[i])
	}
	return out
}

func appendMemorySnapshot(mem *Memory, reason string, now time.Time) {
	savedAt := strings.TrimSpace(mem.UpdatedAt)
	if savedAt == "" {
		savedAt = now.UTC().Format(time.RFC3339)
	}
	snap := MemorySnapshot{
		Version: mem.Version,
		SavedAt: savedAt,
		Reason:  reason,
		Source:  memoryContentSource(*mem),
		Content: mem.Content,
		Sources: dedupeStrings(mem.Sources),
	}
	mem.History = append(mem.History, snap)
	mem.History = trimMemoryHistory(mem.History, MaxMemoryHistory)
}

const (
	memorySourceManual = "manual"
	memorySourceAuto   = "auto"
)

func memoryContentSource(mem Memory) string {
	if mem.Source == memorySourceAuto {
		return memorySourceAuto
	}
	return ""
}

func trimMemoryHistory(hist []MemorySnapshot, limit int) []MemorySnapshot {
	if len(hist) <= limit {
		return hist
	}
	out := append([]MemorySnapshot(nil), hist...)
	for len(out) > limit {
		keep, drop := -1, -1
		for i := range out {
			if out[i].Source != memorySourceAuto {
				keep = i
			}
		}
		for i := range out {
			if i != keep && i != len(out)-1 {
				drop = i
				break
			}
		}
		if drop < 0 {
			drop = 0
		}
		out = append(out[:drop], out[drop+1:]...)
	}
	return out
}

func normalizeMemoryHistory(mem *Memory) {
	if len(mem.History) == 0 {
		mem.History = nil
		return
	}
	mem.History = trimMemoryHistory(mem.History, MaxMemoryHistory)
	for i := range mem.History {
		mem.History[i].Source = normalizeMemorySource(mem.History[i].Source)
		if mem.History[i].Sources != nil {
			mem.History[i].Sources = dedupeStrings(mem.History[i].Sources)
		}
	}
}

func normalizeMemorySource(source string) string {
	if source == memorySourceAuto {
		return memorySourceAuto
	}
	return ""
}

// GetMemoryHistory returns the persisted content snapshots for one living memory item.
func (m *Manager) GetMemoryHistory(ctx context.Context, id string) (MemoryHistoryView, error) {
	_ = ctx
	id = strings.TrimSpace(id)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return MemoryHistoryView{}, err
	}
	for i := range m.memories {
		if m.memories[i].ID == id {
			cloned := cloneMemory(m.memories[i])
			hist := cloned.History
			if hist == nil {
				hist = []MemorySnapshot{}
			}
			return MemoryHistoryView{
				ID:      cloned.ID,
				Version: cloned.Version,
				Pinned:  cloned.Pinned,
				History: hist,
			}, nil
		}
	}
	return MemoryHistoryView{}, ErrMemoryNotFound
}

func (m *Manager) findMemoryCheckedLocked(loc i18n.Locale, id string, expectedVersion *int64) (int, Memory, error) {
	if err := m.loadLocked(); err != nil {
		return -1, Memory{}, err
	}
	for i := range m.memories {
		if m.memories[i].ID != id {
			continue
		}
		cur := cloneMemory(m.memories[i])
		if expectedVersion != nil && *expectedVersion != cur.Version {
			return -1, Memory{}, newMemoryConflictError(loc, cur, *expectedVersion)
		}
		return i, cur, nil
	}
	return -1, Memory{}, ErrMemoryNotFound
}

// RestoreMemory restores a living memory's content and sources from a saved snapshot version.
// It preserves lock/pin/sync/visibility settings, pushes the current content as a snapshot first,
// and persists to disk before updating in-memory state.
func (m *Manager) RestoreMemory(ctx context.Context, id string, in RestoreMemoryInput) (Memory, error) {
	if in.ByAgent {
		return Memory{}, ErrMemoryLocked
	}
	if in.SnapshotVersion == nil || in.ExpectedVersion == nil {
		return Memory{}, fmt.Errorf("%w: snapshotVersion and expectedVersion are required", ErrMemoryBadRequest)
	}
	loc := m.resolvedLocale(ctx)
	id = strings.TrimSpace(id)

	m.mu.Lock()
	idx, cur, err := m.findMemoryCheckedLocked(loc, id, in.ExpectedVersion)
	if err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	var target *MemorySnapshot
	for i := range cur.History {
		if cur.History[i].Version == *in.SnapshotVersion {
			s := cur.History[i]
			target = &s
			break
		}
	}
	if target == nil {
		m.mu.Unlock()
		return Memory{}, ErrMemorySnapshotNotFound
	}
	trimmed := strings.TrimSpace(target.Content)
	if err := checkMemoryContentLimit(loc, cur.ID, trimmed, clampMaxChars(cur.MaxChars)); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	now := m.nowFn()
	appendMemorySnapshot(&cur, "before_restore", now)
	cur.Content = trimmed
	cur.Sources = dedupeStrings(target.Sources)
	cur.Source = normalizeMemorySource(target.Source)
	cur.UpdatedAt = now.UTC().Format(time.RFC3339)
	cur.Version++
	normalizeMemory(&cur, idx+1)

	next := cloneMemoriesSlice(m.memories)
	next[idx] = cur
	if err := atomicWriteJSON(m.memoriesPath(), next); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	m.memories = next
	m.mu.Unlock()

	if cur.SyncCLI {
		m.syncMemoryToLibrary(ctx, cur)
	}
	m.publishUpdated(ctx)
	return publicMemory(cur), nil
}
