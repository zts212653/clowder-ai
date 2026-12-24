package companion

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// MemoryTooLongError reports a rejected living memory write whose content exceeds its rune limit.
type MemoryTooLongError struct {
	MemoryID string
	Length   int
	Limit    int
	Message  string
}

func (e *MemoryTooLongError) Error() string {
	if e == nil {
		return ErrMemoryTooLong.Error()
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return ErrMemoryTooLong.Error()
}

func (e *MemoryTooLongError) Is(target error) bool {
	return target == ErrMemoryTooLong
}

func checkMemoryContentLimit(loc i18n.Locale, id, trimmedContent string, limit int) error {
	n := utf8.RuneCountInString(trimmedContent)
	if n <= limit {
		return nil
	}
	msg := i18n.Pick(
		loc,
		fmt.Sprintf("记忆内容超出字数上限（当前 %d 字，上限 %d 字），请压紧精简后重写", n, limit),
		fmt.Sprintf("memory content exceeds character limit (%d / %d chars); please tighten and rewrite", n, limit),
	)
	return &MemoryTooLongError{
		MemoryID: id,
		Length:   n,
		Limit:    limit,
		Message:  msg,
	}
}

// CreateMemory appends a new custom living memory definition.
func (m *Manager) CreateMemory(ctx context.Context, in CreateMemoryInput) (Memory, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return Memory{}, errors.New("记忆名称不能为空")
	}
	if err := store.CheckMaxRunes("title", title, store.MaxTitleRunes); err != nil {
		return Memory{}, err
	}
	if err := store.CheckMaxRunes("prompt", in.Prompt, store.MaxPromptRunes); err != nil {
		return Memory{}, err
	}
	if err := store.CheckMaxBytes("content", in.Content, store.MaxSchedulePromptBytes); err != nil {
		return Memory{}, err
	}
	maxChars := clampMaxChars(in.MaxChars)
	trimmedContent := strings.TrimSpace(in.Content)
	if err := checkMemoryContentLimit(m.resolvedLocale(ctx), "", trimmedContent, maxChars); err != nil {
		return Memory{}, err
	}
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	maxOrder := 0
	for _, existing := range m.memories {
		if existing.SortOrder > maxOrder {
			maxOrder = existing.SortOrder
		}
	}
	autoUpd := true
	if in.AutoUpdate != nil {
		autoUpd = *in.AutoUpdate
	}
	syncCLI := false
	if in.SyncCLI != nil {
		syncCLI = *in.SyncCLI
	}
	vis := dedupeStrings(in.VisibleAgents)
	if vis == nil {
		vis = []string{}
	}
	prompt := strings.TrimSpace(in.Prompt)
	if prompt == "" {
		prompt = "从平时聊天中自然提炼关键规律，无依据时保持留空。"
	}
	nowStr := m.nowFn().UTC().Format(time.RFC3339)
	mem := Memory{
		ID:            shortID("mem_"),
		Title:         title,
		Prompt:        prompt,
		MaxChars:      maxChars,
		VisibleAgents: vis,
		AutoUpdate:    autoUpd,
		SyncCLI:       syncCLI,
		Content:       trimmedContent,
		Sources:       []string{},
		UpdatedAt:     nowStr,
		SortOrder:     maxOrder + 1,
	}
	normalizeMemory(&mem, maxOrder+1)
	m.memories = append(m.memories, mem)
	err := m.saveMemoriesLocked()
	m.mu.Unlock()
	if err != nil {
		return Memory{}, err
	}
	if mem.SyncCLI {
		m.syncMemoryToLibrary(ctx, mem)
	}
	m.publishUpdated(ctx)
	return mem, nil
}

func validateUpdateMemoryInput(in UpdateMemoryInput) error {
	if in.Title != nil {
		if err := store.CheckMaxRunes("title", *in.Title, store.MaxTitleRunes); err != nil {
			return err
		}
	}
	if in.Prompt != nil {
		if err := store.CheckMaxRunes("prompt", *in.Prompt, store.MaxPromptRunes); err != nil {
			return err
		}
	}
	if in.Content != nil {
		if err := store.CheckMaxBytes("content", *in.Content, store.MaxSchedulePromptBytes); err != nil {
			return err
		}
	}
	if in.Sources != nil {
		if err := store.CheckMaxRuneList("sources", *in.Sources, store.MaxTitleRunes); err != nil {
			return err
		}
	}
	return nil
}

// UpdateMemory updates a living memory item (from UI or agent CLI).
func (m *Manager) UpdateMemory(ctx context.Context, id string, in UpdateMemoryInput) (Memory, error) {
	if err := validateUpdateMemoryInput(in); err != nil {
		return Memory{}, err
	}
	loc := m.resolvedLocale(ctx)
	id = strings.TrimSpace(id)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	idx := -1
	for i := range m.memories {
		if m.memories[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return Memory{}, ErrMemoryNotFound
	}
	cur := m.memories[idx]
	if in.ByAgent && !cur.AutoUpdate {
		m.mu.Unlock()
		return Memory{}, ErrMemoryLocked
	}
	effectiveMaxChars := clampMaxChars(cur.MaxChars)
	if in.MaxChars != nil {
		effectiveMaxChars = clampMaxChars(*in.MaxChars)
	}
	if in.Content != nil {
		trimmedContent := strings.TrimSpace(*in.Content)
		if err := checkMemoryContentLimit(loc, cur.ID, trimmedContent, effectiveMaxChars); err != nil {
			m.mu.Unlock()
			return Memory{}, err
		}
	}
	prevSync := cur.SyncCLI
	contentChanged := applyMemoryUpdate(&cur, in, m.nowFn())
	normalizeMemory(&cur, idx+1)
	m.memories[idx] = cur
	if in.ByAgent && contentChanged && m.organizing {
		if m.runUpdatedID == nil {
			m.runUpdatedID = map[string]bool{}
		}
		m.runUpdatedID[cur.ID] = true
	}
	err := m.saveMemoriesLocked()
	m.mu.Unlock()
	if err != nil {
		return Memory{}, err
	}
	if cur.SyncCLI {
		m.syncMemoryToLibrary(ctx, cur)
	} else if prevSync {
		m.removeMemoryFromLibrary(cur.ID)
	}
	m.publishUpdated(ctx)
	return cur, nil
}

func applyMemoryUpdate(cur *Memory, in UpdateMemoryInput, now time.Time) bool {
	if in.Title != nil {
		if t := strings.TrimSpace(*in.Title); t != "" {
			cur.Title = t
		}
	}
	if in.Prompt != nil {
		cur.Prompt = strings.TrimSpace(*in.Prompt)
	}
	if in.MaxChars != nil {
		cur.MaxChars = clampMaxChars(*in.MaxChars)
	}
	if in.VisibleAgents != nil {
		cur.VisibleAgents = dedupeStrings(*in.VisibleAgents)
	}
	if in.AutoUpdate != nil {
		cur.AutoUpdate = *in.AutoUpdate
	}
	if in.SyncCLI != nil {
		cur.SyncCLI = *in.SyncCLI
	}
	contentChanged := false
	if in.Content != nil {
		trimmed := strings.TrimSpace(*in.Content)
		if trimmed != cur.Content {
			contentChanged = true
		}
		cur.Content = trimmed
		cur.UpdatedAt = now.UTC().Format(time.RFC3339)
	}
	if in.Sources != nil {
		cur.Sources = dedupeStrings(*in.Sources)
	}
	return contentChanged
}

// DeleteMemory deletes a living memory item and removes any synced Library block.
func (m *Manager) DeleteMemory(ctx context.Context, id string) error {
	return m.DeleteMemoryByActor(ctx, id, false)
}

func (m *Manager) DeleteMemoryByActor(ctx context.Context, id string, byAgent bool) error {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return err
	}
	idx := -1
	var removed Memory
	for i := range m.memories {
		if m.memories[i].ID == id {
			idx = i
			removed = m.memories[i]
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return ErrMemoryNotFound
	}
	if byAgent && !removed.AutoUpdate {
		m.mu.Unlock()
		return ErrMemoryLocked
	}
	m.memories = slices.Delete(m.memories, idx, idx+1)
	err := m.saveMemoriesLocked()
	if err == nil && slices.Contains(backfillPresetIDs, removed.ID) {
		m.cfg.SeededPresetIDs = dedupeStrings(append(m.cfg.SeededPresetIDs, removed.ID))
		err = m.saveConfigLocked()
	}
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if removed.SyncCLI {
		m.removeMemoryFromLibrary(removed.ID)
	}
	m.publishUpdated(ctx)
	return nil
}

func (m *Manager) syncMemoryToLibrary(ctx context.Context, mem Memory) {
	m.mu.Lock()
	syncer := m.librarySyncer
	m.mu.Unlock()
	setID := managedLibraryPrefix + mem.ID
	if strings.TrimSpace(mem.Content) == "" {
		if syncer.Remove != nil {
			_ = syncer.Remove(setID)
		}
		return
	}
	if syncer.Upsert == nil {
		return
	}
	var adapters []string
	if !slices.Contains(mem.VisibleAgents, AllAgentsToken) && m.store != nil {
		if agents, err := m.store.ListAgents(ctx); err == nil {
			byID := map[string]string{}
			for _, a := range agents {
				byID[a.ID] = a.Adapter
			}
			for _, aid := range mem.VisibleAgents {
				if ad := strings.TrimSpace(byID[aid]); ad != "" {
					adapters = append(adapters, ad)
				}
			}
		}
	}
	title, _ := LocalizedMemoryDisplay(mem, m.resolvedLocale(ctx))
	body := fmt.Sprintf("## %s\n\n%s\n", title, strings.TrimSpace(mem.Content))
	syncTitle, _ := store.ClipRunes("主猫记忆 · "+title, store.MaxTitleRunes)
	_ = syncer.Upsert(setID, syncTitle, body, adapters, true)
}

func (m *Manager) removeMemoryFromLibrary(memID string) {
	m.mu.Lock()
	syncer := m.librarySyncer
	m.mu.Unlock()
	if syncer.Remove == nil {
		return
	}
	_ = syncer.Remove(managedLibraryPrefix + memID)
}

// MemoryVisibleTo reports whether agentID is allowed to read mem.
func MemoryVisibleTo(mem Memory, agentID string) bool {
	if slices.Contains(mem.VisibleAgents, AllAgentsToken) {
		return true
	}
	return agentID != "" && slices.Contains(mem.VisibleAgents, agentID)
}

func clampMaxChars(v int) int {
	if v < MinMaxChars {
		return DefaultMaxChars
	}
	if v > MaxMaxChars {
		return MaxMaxChars
	}
	return v
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}
