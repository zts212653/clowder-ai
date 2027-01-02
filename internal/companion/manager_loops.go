package companion

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

var reRelativeDueOffset = regexp.MustCompile(`^\+?(\d+)([mhdw])$`)

type loopStore struct {
	mu     sync.Mutex
	path   string
	loaded bool
	items  []OpenLoop
}

func newLoopStore(path string) *loopStore {
	return &loopStore{path: path}
}

func (s *loopStore) loadLocked() {
	if s.loaded {
		return
	}
	s.items = loadJSONFile(s.path, []OpenLoop{})
	for i := range s.items {
		if s.items[i].Status != "done" {
			s.items[i].Status = "pending"
		}
	}
	s.loaded = true
}

func (s *loopStore) add(lp OpenLoop) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	next := append([]OpenLoop{lp}, s.items...)
	return commitJSON(s.path, &s.items, next)
}

func (s *loopStore) update(id string, in UpdateLoopInput, now time.Time, resolvedTopicTitle string, hasResolvedTopicTitle bool) (OpenLoop, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	idx := findLoopIndex(s.items, id)
	if idx < 0 {
		return OpenLoop{}, "", ErrLoopNotFound
	}
	lp := s.items[idx]
	prevStatus := lp.Status
	if err := applyLoopUpdate(&lp, in, now, resolvedTopicTitle, hasResolvedTopicTitle); err != nil {
		return OpenLoop{}, "", err
	}
	next := append([]OpenLoop{}, s.items...)
	next[idx] = lp
	if err := commitJSON(s.path, &s.items, next); err != nil {
		return OpenLoop{}, "", err
	}
	return lp, prevStatus, nil
}

func (s *loopStore) delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	idx := findLoopIndex(s.items, id)
	if idx < 0 {
		return ErrLoopNotFound
	}
	next := slices.Delete(append([]OpenLoop{}, s.items...), idx, idx+1)
	return commitJSON(s.path, &s.items, next)
}

func (s *loopStore) clone() []OpenLoop {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	return append([]OpenLoop{}, s.items...)
}

// CreateLoop adds a new open loop ("挂念").
// Scheduling time is strictly driven by structured DueAt (RFC3339 or relative offset like "2h", "3d", "1w"),
// never guessed from natural-language WhenLabel strings.
func (m *Manager) CreateLoop(ctx context.Context, in CreateLoopInput) (OpenLoop, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return OpenLoop{}, errors.New("挂念标题不能为空")
	}
	if err := store.CheckMaxRunes("title", title, store.MaxTitleRunes); err != nil {
		return OpenLoop{}, err
	}
	if err := store.CheckMaxRunes("desc", in.Desc, store.MaxSummaryRunes); err != nil {
		return OpenLoop{}, err
	}
	if err := store.CheckMaxRunes("whenLabel", in.WhenLabel, store.MaxTitleRunes); err != nil {
		return OpenLoop{}, err
	}
	if err := store.CheckMaxRunes("sourceTopicTitle", in.SourceTopicTitle, store.MaxTitleRunes); err != nil {
		return OpenLoop{}, err
	}
	now := m.nowFn()
	whenLabel := strings.TrimSpace(in.WhenLabel)
	rawDue := strings.TrimSpace(in.DueAt)
	dueTime := now.Add(24 * time.Hour)
	if rawDue != "" {
		parsed, err := ParseDueAt(now, rawDue)
		if err != nil {
			return OpenLoop{}, err
		}
		dueTime = parsed
	}
	dueAt := dueTime.UTC().Format(time.RFC3339)
	nowStr := now.UTC().Format(time.RFC3339)
	srcTopicID := strings.TrimSpace(in.SourceTopicID)
	srcTopicTitle := strings.TrimSpace(in.SourceTopicTitle)
	if srcTopicID != "" && srcTopicTitle == "" && m.store != nil {
		if tp, err := m.store.GetTopic(ctx, srcTopicID); err == nil {
			srcTopicTitle = strings.TrimSpace(tp.Title)
		}
	}
	lp := OpenLoop{
		ID:               shortID("loop_"),
		Title:            title,
		Desc:             strings.TrimSpace(in.Desc),
		WhenLabel:        whenLabel,
		DueAt:            dueAt,
		Status:           "pending",
		SourceMemoryID:   strings.TrimSpace(in.SourceMemoryID),
		SourceTopicID:    srcTopicID,
		SourceTopicTitle: srcTopicTitle,
		CreatedAt:        nowStr,
		UpdatedAt:        nowStr,
	}
	if err := m.loops.add(lp); err != nil {
		return OpenLoop{}, err
	}
	m.recordRunLoopAdded()
	m.publishUpdated(ctx)
	return lp, nil
}

func validateUpdateLoopInput(in UpdateLoopInput) error {
	if in.Title != nil {
		if err := store.CheckMaxRunes("title", *in.Title, store.MaxTitleRunes); err != nil {
			return err
		}
	}
	if in.Desc != nil {
		if err := store.CheckMaxRunes("desc", *in.Desc, store.MaxSummaryRunes); err != nil {
			return err
		}
	}
	if in.WhenLabel != nil {
		if err := store.CheckMaxRunes("whenLabel", *in.WhenLabel, store.MaxTitleRunes); err != nil {
			return err
		}
	}
	if in.SourceTopicTitle != nil {
		if err := store.CheckMaxRunes("sourceTopicTitle", *in.SourceTopicTitle, store.MaxTitleRunes); err != nil {
			return err
		}
	}
	return nil
}

// UpdateLoop modifies an open loop (mark done/pending, snooze, edit).
func (m *Manager) UpdateLoop(ctx context.Context, id string, in UpdateLoopInput) (OpenLoop, error) {
	if err := validateUpdateLoopInput(in); err != nil {
		return OpenLoop{}, err
	}
	id = strings.TrimSpace(id)
	resolvedTopicTitle, hasResolvedTopicTitle := m.resolveLoopSourceTopicTitle(ctx, in)

	lp, prevStatus, err := m.loops.update(id, in, m.nowFn(), resolvedTopicTitle, hasResolvedTopicTitle)
	if err != nil {
		return OpenLoop{}, err
	}
	m.recordLoopRunChange(lp, prevStatus)
	m.publishUpdated(ctx)
	return lp, nil
}

func (m *Manager) resolveLoopSourceTopicTitle(ctx context.Context, in UpdateLoopInput) (string, bool) {
	if in.SourceTopicID == nil || m.store == nil {
		return "", false
	}
	tid := strings.TrimSpace(*in.SourceTopicID)
	if tid == "" || (in.SourceTopicTitle != nil && strings.TrimSpace(*in.SourceTopicTitle) != "") {
		return "", false
	}
	if tp, err := m.store.GetTopic(ctx, tid); err == nil {
		return strings.TrimSpace(tp.Title), true
	}
	return "", false
}

func findLoopIndex(loops []OpenLoop, id string) int {
	for i := range loops {
		if loops[i].ID == id {
			return i
		}
	}
	return -1
}

func applyLoopUpdate(lp *OpenLoop, in UpdateLoopInput, now time.Time, resolvedTopicTitle string, hasResolvedTopicTitle bool) error {
	if in.Title != nil {
		if t := strings.TrimSpace(*in.Title); t != "" {
			lp.Title = t
		}
	}
	if in.Desc != nil {
		lp.Desc = strings.TrimSpace(*in.Desc)
	}
	if in.WhenLabel != nil {
		lp.WhenLabel = strings.TrimSpace(*in.WhenLabel)
	}
	if in.DueAt != nil {
		parsed, err := ParseDueAt(now, strings.TrimSpace(*in.DueAt))
		if err != nil {
			return err
		}
		lp.DueAt = parsed.UTC().Format(time.RFC3339)
	}
	if in.SourceTopicID != nil {
		tid := strings.TrimSpace(*in.SourceTopicID)
		lp.SourceTopicID = tid
		switch {
		case tid == "":
			lp.SourceTopicTitle = ""
		case in.SourceTopicTitle != nil:
			lp.SourceTopicTitle = strings.TrimSpace(*in.SourceTopicTitle)
		case hasResolvedTopicTitle:
			lp.SourceTopicTitle = resolvedTopicTitle
		default:
			lp.SourceTopicTitle = ""
		}
	} else if in.SourceTopicTitle != nil {
		lp.SourceTopicTitle = strings.TrimSpace(*in.SourceTopicTitle)
	}
	if in.Status != nil {
		if strings.TrimSpace(*in.Status) == "done" {
			lp.Status = "done"
		} else {
			lp.Status = "pending"
		}
	}
	lp.UpdatedAt = now.UTC().Format(time.RFC3339)
	return nil
}

// DeleteLoop removes an open loop.
func (m *Manager) DeleteLoop(ctx context.Context, id string) error {
	if err := m.loops.delete(strings.TrimSpace(id)); err != nil {
		return err
	}
	m.publishUpdated(ctx)
	return nil
}

func formatLoopDueForPrompt(lp OpenLoop) string {
	dueStr := ""
	if strings.TrimSpace(lp.DueAt) != "" {
		if t, err := time.Parse(time.RFC3339, lp.DueAt); err == nil {
			dueStr = t.In(time.Local).Format("2006-01-02 15:04")
		} else {
			dueStr = strings.TrimSpace(lp.DueAt)
		}
	}
	label := strings.TrimSpace(lp.WhenLabel)
	switch {
	case dueStr != "" && label != "":
		return dueStr + " · " + label
	case dueStr != "":
		return dueStr
	default:
		return label
	}
}

// ParseDueAt strictly parses a structured follow-up due time:
// either RFC3339 / RFC3339Nano timestamp, or a machine-readable relative offset
// such as "30m", "2h", "1d", "3d", "2w". Returns an error for any invalid input
// instead of silently falling back or guessing natural language.
func ParseDueAt(now time.Time, raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, errors.New("dueAt cannot be empty")
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t, nil
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, nil
	}
	if m := reRelativeDueOffset.FindStringSubmatch(strings.ToLower(s)); len(m) == 3 {
		n, err := strconv.Atoi(m[1])
		if err != nil || n <= 0 || n > 3650 {
			return time.Time{}, fmt.Errorf("invalid relative dueAt %q", raw)
		}
		switch m[2] {
		case "m":
			return now.Add(time.Duration(n) * time.Minute), nil
		case "h":
			return now.Add(time.Duration(n) * time.Hour), nil
		case "d":
			return now.Add(time.Duration(n) * 24 * time.Hour), nil
		case "w":
			return now.Add(time.Duration(n) * 7 * 24 * time.Hour), nil
		}
	}
	return time.Time{}, fmt.Errorf("invalid dueAt %q: expected RFC3339 timestamp or relative offset (e.g. 2h, 1d, 3d, 1w)", raw)
}
