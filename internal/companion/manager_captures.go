package companion

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const captureDedupeWindow = 2 * time.Minute

var (
	ErrCaptureNotFound  = errors.New("capture not found")
	ErrCaptureQueueFull = fmt.Errorf("待消化见闻队列已满（%d 条），请先整理或清理后再添加", MaxCaptureCount)
)

type captureStore struct {
	mu     sync.Mutex
	path   string
	loaded bool
	items  []Capture
}

func newCaptureStore(path string) *captureStore {
	return &captureStore{path: path}
}

func (s *captureStore) loadLocked() {
	if s.loaded {
		return
	}
	s.items = loadJSONFile(s.path, []Capture{})
	for i := range s.items {
		if s.items[i].Status != "digested" {
			s.items[i].Status = "pending"
		}
	}
	s.loaded = true
}

func (s *captureStore) add(capItem Capture, now time.Time) (Capture, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	for _, existing := range s.items {
		if existing.Status != "pending" {
			continue
		}
		if existing.URL == capItem.URL && existing.Title == capItem.Title &&
			existing.Selection == capItem.Selection && existing.Excerpt == capItem.Excerpt &&
			existing.Note == capItem.Note {
			if prevAt, pErr := time.Parse(time.RFC3339, existing.CreatedAt); pErr == nil && now.Sub(prevAt) <= captureDedupeWindow {
				return existing, true, nil
			}
		}
	}

	next := make([]Capture, 0, len(s.items)+1)
	next = append(next, capItem)
	next = append(next, s.items...)
	if err := trimCapturesDigestedOnly(&next, MaxCaptureCount); err != nil {
		return Capture{}, false, err
	}
	if err := commitJSON(s.path, &s.items, next); err != nil {
		return Capture{}, false, err
	}
	return capItem, false, nil
}

func (s *captureStore) list(status string, limit int) []Capture {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	out := make([]Capture, 0, min(limit, len(s.items)))
	for _, c := range s.items {
		if status != "" && c.Status != status {
			continue
		}
		out = append(out, clipCaptureForView(c))
		if len(out) >= limit {
			break
		}
	}
	return out
}

func (s *captureStore) delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	idx := slices.IndexFunc(s.items, func(c Capture) bool { return c.ID == id })
	if idx < 0 {
		return ErrCaptureNotFound
	}
	next := make([]Capture, 0, len(s.items)-1)
	next = append(next, s.items[:idx]...)
	next = append(next, s.items[idx+1:]...)
	return commitJSON(s.path, &s.items, next)
}

func (s *captureStore) pendingCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	return countPendingCaptures(s.items)
}

func (s *captureStore) clone() []Capture {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	return append([]Capture{}, s.items...)
}

// markDigested persists matching pending captures as digested and returns the IDs
// transitioned by this call so commitOrganizeRunLocked can revert them if config.json fails.
// Lock ordering: callers holding Manager.mu may call markDigested/revertDigested;
// captureStore.mu never acquires Manager.mu.
func (s *captureStore) markDigested(ids []string, digestedAt time.Time) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	ts := digestedAt.UTC().Format(time.RFC3339)
	next := make([]Capture, len(s.items))
	copy(next, s.items)
	var changedIDs []string
	for i := range next {
		if want[next[i].ID] && next[i].Status != "digested" {
			next[i].Status = "digested"
			next[i].DigestedAt = ts
			changedIDs = append(changedIDs, next[i].ID)
		}
	}
	if len(changedIDs) == 0 {
		return nil, nil
	}
	if err := commitJSON(s.path, &s.items, next); err != nil {
		return nil, err
	}
	return changedIDs, nil
}

// revertDigested rolls back captures transitioned by markDigested while preserving any
// concurrent AddCapture/DeleteCapture writes that arrived in the meantime.
func (s *captureStore) revertDigested(ids []string) {
	if len(ids) == 0 {
		return
	}
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	next := make([]Capture, len(s.items))
	copy(next, s.items)
	reverted := false
	for i := range next {
		if want[next[i].ID] && next[i].Status == "digested" {
			next[i].Status = "pending"
			next[i].DigestedAt = ""
			reverted = true
		}
	}
	if reverted {
		_ = commitJSON(s.path, &s.items, next)
	}
}

// AddCapture persists an external reading/selection/note material into captures.json
// without fabricating a local public chat message. Memory state is mutated only after
// disk persistence succeeds so failed writes never create phantom duplicates.
func (m *Manager) AddCapture(ctx context.Context, in CreateCaptureInput) (Capture, bool, error) {
	capItem, err := buildValidatedCapture(m.nowFn(), in)
	if err != nil {
		return Capture{}, false, err
	}
	added, deduped, err := m.captures.add(capItem, m.nowFn())
	if err != nil || deduped {
		return added, deduped, err
	}
	m.publishUpdated(ctx)
	return added, false, nil
}

// ListCaptures returns stored external captures filtered by optional status ("pending"|"digested").
func (m *Manager) ListCaptures(_ context.Context, status string, limit int) ([]Capture, error) {
	status = strings.ToLower(strings.TrimSpace(status))
	if status != "" && status != "pending" && status != "digested" {
		return nil, fmt.Errorf("invalid capture status %q", status)
	}
	if limit <= 0 || limit > MaxCaptureCount {
		limit = SnapshotCaptureLimit
	}
	return m.captures.list(status, limit), nil
}

// DeleteCapture removes one stored external capture by ID, committing memory only after disk write succeeds.
func (m *Manager) DeleteCapture(ctx context.Context, id string) error {
	if err := m.captures.delete(strings.TrimSpace(id)); err != nil {
		return err
	}
	m.publishUpdated(ctx)
	return nil
}

func buildValidatedCapture(now time.Time, in CreateCaptureInput) (Capture, error) {
	rawURL := strings.TrimSpace(in.URL)
	title := strings.TrimSpace(in.Title)
	selection := strings.TrimSpace(in.Selection)
	excerpt := strings.TrimSpace(in.Excerpt)
	note := strings.TrimSpace(in.Note)

	if rawURL == "" && title == "" && selection == "" && excerpt == "" && note == "" {
		return Capture{}, errors.New("见闻内容不能为空，请提供链接、选中片段或一句附言")
	}
	if rawURL != "" {
		if len(rawURL) > MaxCaptureURLBytes {
			return Capture{}, fmt.Errorf("url exceeds %d bytes", MaxCaptureURLBytes)
		}
		parsed, err := url.Parse(rawURL)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			return Capture{}, errors.New("仅支持 http:// 或 https:// 链接")
		}
	}
	if err := store.CheckMaxRunes("title", title, store.MaxTitleRunes); err != nil {
		return Capture{}, err
	}
	if err := store.CheckMaxRunes("note", note, store.MaxSummaryRunes); err != nil {
		return Capture{}, err
	}
	if err := store.CheckMaxRunes("selection", selection, MaxCaptureSelectionRunes); err != nil {
		return Capture{}, err
	}
	truncated := false
	if clipped, ok := store.ClipRunes(excerpt, MaxCaptureExcerptRunes); ok {
		excerpt = clipped
		truncated = true
	}

	return Capture{
		ID:        shortID("cap_"),
		Kind:      normalizeCaptureKind(in.Kind, rawURL, selection),
		Source:    normalizeCaptureSource(in.Source),
		URL:       rawURL,
		Title:     title,
		Selection: selection,
		Excerpt:   excerpt,
		Note:      note,
		Status:    "pending",
		CreatedAt: now.UTC().Format(time.RFC3339),
		Truncated: truncated,
	}, nil
}

func normalizeCaptureKind(raw, rawURL, selection string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "page", "selection", "note":
		return strings.ToLower(strings.TrimSpace(raw))
	}
	if selection != "" {
		return "selection"
	}
	if rawURL != "" {
		return "page"
	}
	return "note"
}

func normalizeCaptureSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "browser-ext", "browser-embedded", "cli", "api":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "api"
	}
}

// trimCapturesDigestedOnly evicts oldest digested captures to fit maxCount.
// It never silently drops pending captures; when all slots are pending it rejects new writes.
func trimCapturesDigestedOnly(items *[]Capture, maxCount int) error {
	if maxCount <= 0 || len(*items) <= maxCount {
		return nil
	}
	for len(*items) > maxCount {
		dropIdx := -1
		for i := len(*items) - 1; i >= 0; i-- {
			if (*items)[i].Status == "digested" {
				dropIdx = i
				break
			}
		}
		if dropIdx < 0 {
			return ErrCaptureQueueFull
		}
		*items = slices.Delete(*items, dropIdx, dropIdx+1)
	}
	return nil
}

func countPendingCaptures(items []Capture) int {
	n := 0
	for _, c := range items {
		if c.Status != "digested" {
			n++
		}
	}
	return n
}

// selectPendingCaptureBatch picks up to limit pending captures oldest-first so FIFO
// digestion preserves reading chronology, and reports whether more pending captures remain.
func selectPendingCaptureBatch(items []Capture, limit int) ([]Capture, bool) {
	var pending []Capture
	for i := len(items) - 1; i >= 0; i-- {
		if items[i].Status != "digested" {
			pending = append(pending, items[i])
		}
	}
	if limit > 0 && len(pending) > limit {
		return pending[:limit], true
	}
	return pending, false
}

func clipCaptureForView(c Capture) Capture {
	if v, ok := store.ClipRunes(c.Title, store.MaxTitleRunes); ok {
		c.Title = v
		c.Truncated = true
	}
	if v, ok := store.ClipRunes(c.Note, store.MaxSummaryRunes); ok {
		c.Note = v
		c.Truncated = true
	}
	if v, ok := store.ClipRunes(c.Selection, MaxCaptureSelectionRunes); ok {
		c.Selection = v
		c.Truncated = true
	}
	if v, ok := store.ClipRunes(c.Excerpt, MaxCaptureExcerptRunes); ok {
		c.Excerpt = v
		c.Truncated = true
	}
	return c
}
