package companion

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const captureDedupeWindow = 2 * time.Minute

var (
	ErrCaptureNotFound  = errors.New("capture not found")
	ErrCaptureQueueFull = fmt.Errorf("待消化见闻队列已满（%d 条），请先整理或清理后再添加", MaxCaptureCount)
)

// AddCapture persists an external reading/selection/note material into captures.json
// without fabricating a local public chat message. Memory state is mutated only after
// disk persistence succeeds so failed writes never create phantom duplicates.
func (m *Manager) AddCapture(ctx context.Context, in CreateCaptureInput) (Capture, bool, error) {
	capItem, err := buildValidatedCapture(m.nowFn(), in)
	if err != nil {
		return Capture{}, false, err
	}

	var (
		result Capture
		dedup  bool
	)
	if err := m.withLoadedLocked(func() error {
		now := m.nowFn()
		for _, existing := range m.captures {
			if existing.Status != "pending" {
				continue
			}
			if existing.URL == capItem.URL && existing.Title == capItem.Title &&
				existing.Selection == capItem.Selection && existing.Excerpt == capItem.Excerpt &&
				existing.Note == capItem.Note {
				if prevAt, pErr := time.Parse(time.RFC3339, existing.CreatedAt); pErr == nil && now.Sub(prevAt) <= captureDedupeWindow {
					result = existing
					dedup = true
					return nil
				}
			}
		}

		next := make([]Capture, 0, len(m.captures)+1)
		next = append(next, capItem)
		next = append(next, m.captures...)
		if err := trimCapturesDigestedOnly(&next, MaxCaptureCount); err != nil {
			return err
		}
		if err := atomicWriteJSON(m.capturesPath(), next); err != nil {
			return err
		}
		m.captures = next
		result = capItem
		return nil
	}); err != nil {
		return Capture{}, false, err
	}
	if !dedup {
		m.publishUpdated(ctx)
	}
	return result, dedup, nil
}

// ListCaptures returns stored external captures filtered by optional status ("pending"|"digested").
func (m *Manager) ListCaptures(ctx context.Context, status string, limit int) ([]Capture, error) {
	status = strings.ToLower(strings.TrimSpace(status))
	if status != "" && status != "pending" && status != "digested" {
		return nil, fmt.Errorf("invalid capture status %q", status)
	}
	if limit <= 0 || limit > MaxCaptureCount {
		limit = SnapshotCaptureLimit
	}
	var out []Capture
	if err := m.withLoadedLocked(func() error {
		out = make([]Capture, 0, min(limit, len(m.captures)))
		for _, c := range m.captures {
			if status != "" && c.Status != status {
				continue
			}
			out = append(out, clipCaptureForView(c))
			if len(out) >= limit {
				break
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// DeleteCapture removes one stored external capture by ID, committing memory only after disk write succeeds.
func (m *Manager) DeleteCapture(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if err := m.withLoadedLocked(func() error {
		idx := slices.IndexFunc(m.captures, func(c Capture) bool { return c.ID == id })
		if idx < 0 {
			return ErrCaptureNotFound
		}
		next := make([]Capture, 0, len(m.captures)-1)
		next = append(next, m.captures[:idx]...)
		next = append(next, m.captures[idx+1:]...)
		if err := atomicWriteJSON(m.capturesPath(), next); err != nil {
			return err
		}
		m.captures = next
		return nil
	}); err != nil {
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

func (m *Manager) loadCapturesLocked() {
	m.captures = loadCapturesFile(m.capturesPath())
	for i := range m.captures {
		if m.captures[i].Status != "digested" {
			m.captures[i].Status = "pending"
		}
	}
}

func (m *Manager) pendingCaptureCountLocked() int {
	return countPendingCaptures(m.captures)
}

func (m *Manager) cloneCapturesLocked() []Capture {
	return append([]Capture{}, m.captures...)
}

// stageDigestedCapturesLocked writes matching pending captures as digested to disk
// without mutating m.captures until commit is called, and returns a rollback closure
// in case a subsequent config write fails.
func (m *Manager) stageDigestedCapturesLocked(ids []string, digestedAt time.Time) (int, func(), func(), error) {
	if len(ids) == 0 {
		return 0, func() {}, func() {}, nil
	}
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	ts := digestedAt.UTC().Format(time.RFC3339)
	next := make([]Capture, len(m.captures))
	copy(next, m.captures)
	changed := 0
	for i := range next {
		if want[next[i].ID] && next[i].Status != "digested" {
			next[i].Status = "digested"
			next[i].DigestedAt = ts
			changed++
		}
	}
	if changed == 0 {
		return 0, func() {}, func() {}, nil
	}
	if err := atomicWriteJSON(m.capturesPath(), next); err != nil {
		return 0, nil, nil, err
	}
	return changed, func() { m.captures = next }, func() { _ = atomicWriteJSON(m.capturesPath(), m.captures) }, nil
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
