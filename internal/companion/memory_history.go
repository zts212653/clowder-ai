package companion

import (
	"crypto/rand"
	"encoding/hex"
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

// commitJSON publishes the staged value only after the atomic write succeeds.
// The caller holds the owning mutex and keeps the previous value intact until commit.
func commitJSON[T any](path string, current *T, next T) error {
	if err := atomicWriteJSON(path, next); err != nil {
		return err
	}
	*current = next
	return nil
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

func normalizeMemory(mem *Memory, fallbackOrder int) {
	mem.Title = strings.TrimSpace(mem.Title)
	mem.Prompt = strings.TrimSpace(mem.Prompt)
	if mem.MaxChars < MinMaxChars {
		mem.MaxChars = DefaultMaxChars
	}
	if mem.MaxChars > MaxMaxChars {
		mem.MaxChars = MaxMaxChars
	}
	if mem.VisibleAgents == nil {
		mem.VisibleAgents = []string{}
	}
	mem.VisibleAgents = dedupeStrings(mem.VisibleAgents)
	if mem.Sources == nil {
		mem.Sources = []string{}
	}
	mem.Sources = dedupeStrings(mem.Sources)
	mem.Source = normalizeMemorySource(mem.Source)
	if mem.SortOrder <= 0 {
		mem.SortOrder = fallbackOrder
	}
	normalizeMemoryHistory(mem)
}

func dedupeStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func shortID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return prefix + hex.EncodeToString(b[:])
}
