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

var ErrCaptureNotFound = errors.New("capture not found")

// AddCapture persists an external reading/selection/note material into captures.json
// without fabricating a local public chat message. Duplicate pending captures with the
// same URL, selection, and note within a short window return the existing entry.
func (m *Manager) AddCapture(ctx context.Context, in CreateCaptureInput) (Capture, bool, error) {
	capItem, err := buildValidatedCapture(m.nowFn(), in)
	if err != nil {
		return Capture{}, false, err
	}

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Capture{}, false, err
	}
	now := m.nowFn()
	for _, existing := range m.captures {
		if existing.Status != "pending" {
			continue
		}
		if existing.URL == capItem.URL && existing.Selection == capItem.Selection && existing.Note == capItem.Note && existing.Title == capItem.Title {
			if prevAt, pErr := time.Parse(time.RFC3339, existing.CreatedAt); pErr == nil && now.Sub(prevAt) <= captureDedupeWindow {
				m.mu.Unlock()
				return existing, true, nil
			}
		}
	}
	m.captures = append([]Capture{capItem}, m.captures...)
	trimCapturesLocked(&m.captures, MaxCaptureCount)
	err = m.saveCapturesLocked()
	m.mu.Unlock()
	if err != nil {
		return Capture{}, false, err
	}
	m.publishUpdated(ctx)
	return capItem, false, nil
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
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return nil, err
	}
	out := make([]Capture, 0, min(limit, len(m.captures)))
	for _, c := range m.captures {
		if status != "" && c.Status != status {
			continue
		}
		out = append(out, clipCaptureForView(c))
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

// DeleteCapture removes one stored external capture by ID.
func (m *Manager) DeleteCapture(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return err
	}
	idx := slices.IndexFunc(m.captures, func(c Capture) bool { return c.ID == id })
	if idx < 0 {
		m.mu.Unlock()
		return ErrCaptureNotFound
	}
	m.captures = slices.Delete(m.captures, idx, idx+1)
	err := m.saveCapturesLocked()
	m.mu.Unlock()
	if err != nil {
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
		return Capture{}, errors.New("投喂内容不能为空，请提供链接、选中片段或一句附言")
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

	kind := normalizeCaptureKind(in.Kind, rawURL, selection)
	source := normalizeCaptureSource(in.Source)
	return Capture{
		ID:        shortID("cap_"),
		Kind:      kind,
		Source:    source,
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

func trimCapturesLocked(items *[]Capture, maxCount int) {
	if maxCount <= 0 || len(*items) <= maxCount {
		return
	}
	// Drop oldest digested captures first so pending items are preserved whenever possible.
	for len(*items) > maxCount {
		dropIdx := -1
		for i := len(*items) - 1; i >= 0; i-- {
			if (*items)[i].Status == "digested" {
				dropIdx = i
				break
			}
		}
		if dropIdx < 0 {
			dropIdx = len(*items) - 1
		}
		*items = slices.Delete(*items, dropIdx, dropIdx+1)
	}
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

func (m *Manager) markCapturesDigestedLocked(ids []string, digestedAt time.Time) int {
	if len(ids) == 0 {
		return 0
	}
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	ts := digestedAt.UTC().Format(time.RFC3339)
	changed := 0
	for i := range m.captures {
		if want[m.captures[i].ID] && m.captures[i].Status != "digested" {
			m.captures[i].Status = "digested"
			m.captures[i].DigestedAt = ts
			changed++
		}
	}
	return changed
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

func snapshotCapturesLocked(items []Capture) ([]Capture, int) {
	pendingCount := countPendingCaptures(items)
	if len(items) == 0 {
		return []Capture{}, 0
	}
	out := make([]Capture, 0, min(SnapshotCaptureLimit, len(items)))
	for _, c := range items {
		if c.Status != "digested" {
			out = append(out, clipCaptureForView(c))
			if len(out) >= SnapshotCaptureLimit {
				return out, pendingCount
			}
		}
	}
	for _, c := range items {
		if c.Status == "digested" {
			out = append(out, clipCaptureForView(c))
			if len(out) >= SnapshotCaptureLimit {
				return out, pendingCount
			}
		}
	}
	return out, pendingCount
}
