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
	if len(in.Sources) > 0 {
		if err := store.CheckMaxRuneList("sources", in.Sources, store.MaxTitleRunes); err != nil {
			return Memory{}, err
		}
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
	sources := dedupeStrings(in.Sources)
	if sources == nil {
		sources = []string{}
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
		Version:       1,
		Content:       trimmedContent,
		Sources:       sources,
		UpdatedAt:     nowStr,
		SortOrder:     maxOrder + 1,
	}
	normalizeMemory(&mem, maxOrder+1)
	next := cloneMemoriesSlice(m.memories)
	next = append(next, mem)
	if err := commitJSON(m.memoriesPath(), &m.memories, next); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	m.mu.Unlock()
	if mem.SyncCLI {
		m.syncMemoryToLibrary(ctx, mem)
	}
	m.publishUpdated(ctx)
	return publicMemory(mem), nil
}

func validateUpdateMemoryInput(in UpdateMemoryInput) error {
	if in.Title != nil {
		if err := store.CheckMaxRunes("title", *in.Title, store.MaxTitleRunes); err != nil {
			return fmt.Errorf("%w: %v", ErrMemoryBadRequest, err)
		}
	}
	if in.Prompt != nil {
		if err := store.CheckMaxRunes("prompt", *in.Prompt, store.MaxPromptRunes); err != nil {
			return fmt.Errorf("%w: %v", ErrMemoryBadRequest, err)
		}
	}
	if in.Content != nil {
		if err := store.CheckMaxBytes("content", *in.Content, store.MaxSchedulePromptBytes); err != nil {
			return fmt.Errorf("%w: %v", ErrMemoryBadRequest, err)
		}
	}
	if in.Sources != nil {
		if err := store.CheckMaxRuneList("sources", *in.Sources, store.MaxTitleRunes); err != nil {
			return fmt.Errorf("%w: %v", ErrMemoryBadRequest, err)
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
	idx, cur, err := m.findMemoryCheckedLocked(loc, id, in.ExpectedVersion)
	if err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	if in.ByAgent {
		if !cur.AutoUpdate || cur.Pinned || in.AutoUpdate != nil || in.Pinned != nil ||
			in.VisibleAgents != nil || in.Title != nil || in.Prompt != nil || in.MaxChars != nil || in.SyncCLI != nil {
			m.mu.Unlock()
			return Memory{}, ErrMemoryLocked
		}
		if in.Sources != nil {
			merged := dedupeStrings(append(append([]string{}, cur.Sources...), *in.Sources...))
			in.Sources = &merged
		}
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
	now := m.nowFn()
	prev := cloneMemory(cur)
	contentChanged, configChanged := applyMemoryUpdate(&cur, in, now)
	if !contentChanged && !configChanged {
		m.mu.Unlock()
		return publicMemory(cur), nil
	}
	if contentChanged {
		reason := "manual"
		if in.ByAgent {
			reason = "agent"
		}
		cur.Content = prev.Content
		cur.Sources = prev.Sources
		cur.UpdatedAt = prev.UpdatedAt
		appendMemorySnapshot(&cur, reason, now)
		if in.Content != nil {
			cur.Content = strings.TrimSpace(*in.Content)
		}
		if in.Sources != nil {
			cur.Sources = dedupeStrings(*in.Sources)
		}
		cur.UpdatedAt = now.UTC().Format(time.RFC3339)
		cur.Source = ""
		if in.ByAgent {
			cur.Source = memorySourceAuto
		}
		cur.Version++
	} else if configChanged {
		cur.Version++
	}
	normalizeMemory(&cur, idx+1)
	next := cloneMemoriesSlice(m.memories)
	next[idx] = cur
	if err := commitJSON(m.memoriesPath(), &m.memories, next); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	if in.ByAgent && contentChanged {
		m.recordRunMemoryUpdatedLocked(cur.ID)
	}
	m.mu.Unlock()
	if cur.SyncCLI {
		m.syncMemoryToLibrary(ctx, cur)
	} else if prevSync {
		m.removeMemoryFromLibrary(cur.ID)
	}
	m.publishUpdated(ctx)
	return publicMemory(cur), nil
}

func applyMemoryUpdate(cur *Memory, in UpdateMemoryInput, now time.Time) (contentChanged bool, configChanged bool) {
	if in.Title != nil {
		if t := strings.TrimSpace(*in.Title); t != "" && t != cur.Title {
			cur.Title = t
			configChanged = true
		}
	}
	if in.Prompt != nil {
		if p := strings.TrimSpace(*in.Prompt); p != cur.Prompt {
			cur.Prompt = p
			configChanged = true
		}
	}
	if in.MaxChars != nil {
		if mc := clampMaxChars(*in.MaxChars); mc != cur.MaxChars {
			cur.MaxChars = mc
			configChanged = true
		}
	}
	if in.VisibleAgents != nil {
		if vis := dedupeStrings(*in.VisibleAgents); !slices.Equal(vis, cur.VisibleAgents) {
			cur.VisibleAgents = vis
			configChanged = true
		}
	}
	if in.AutoUpdate != nil && *in.AutoUpdate != cur.AutoUpdate {
		cur.AutoUpdate = *in.AutoUpdate
		configChanged = true
	}
	if in.SyncCLI != nil && *in.SyncCLI != cur.SyncCLI {
		cur.SyncCLI = *in.SyncCLI
		configChanged = true
	}
	if in.Pinned != nil && *in.Pinned != cur.Pinned {
		cur.Pinned = *in.Pinned
		configChanged = true
	}
	if in.Content != nil {
		trimmed := strings.TrimSpace(*in.Content)
		if trimmed != cur.Content {
			contentChanged = true
			cur.Content = trimmed
			cur.UpdatedAt = now.UTC().Format(time.RFC3339)
		}
	}
	if in.Sources != nil {
		if srcs := dedupeStrings(*in.Sources); !slices.Equal(srcs, cur.Sources) {
			cur.Sources = srcs
			configChanged = true
		}
	}
	return contentChanged, configChanged
}

// DeleteMemory deletes a living memory item and removes any synced Library block.
func (m *Manager) DeleteMemory(ctx context.Context, id string) error {
	return m.DeleteMemoryByActor(ctx, id, false)
}

func (m *Manager) DeleteMemoryByActor(ctx context.Context, id string, byAgent bool) error {
	return m.DeleteMemoryChecked(ctx, id, nil, byAgent)
}

// DeleteMemoryChecked deletes a memory only when expectedVersion matches inside the
// same manager lock used for the write, keeping the entry and history on conflict.
func (m *Manager) DeleteMemoryChecked(ctx context.Context, id string, expectedVersion *int64, byAgent bool) error {
	loc := m.resolvedLocale(ctx)
	id = strings.TrimSpace(id)
	m.mu.Lock()
	idx, removed, err := m.findMemoryCheckedLocked(loc, id, expectedVersion)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	if byAgent && (!removed.AutoUpdate || removed.Pinned) {
		m.mu.Unlock()
		return ErrMemoryLocked
	}
	next := cloneMemoriesSlice(m.memories)
	next = slices.Delete(next, idx, idx+1)
	if err := commitJSON(m.memoriesPath(), &m.memories, next); err != nil {
		m.mu.Unlock()
		return err
	}
	var seedErr error
	if slices.Contains(backfillPresetIDs, removed.ID) {
		seedErr = m.markPresetSeededLocked(removed.ID)
	}
	m.mu.Unlock()
	if seedErr != nil {
		return seedErr
	}
	if removed.SyncCLI {
		m.removeMemoryFromLibrary(removed.ID)
	}
	m.publishUpdated(ctx)
	return nil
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
	if err := commitJSON(m.memoriesPath(), &m.memories, next); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	m.mu.Unlock()

	if cur.SyncCLI {
		m.syncMemoryToLibrary(ctx, cur)
	}
	m.publishUpdated(ctx)
	return publicMemory(cur), nil
}

func (m *Manager) syncMemoryToLibrary(ctx context.Context, mem Memory) {
	syncer := m.getLibrarySyncer()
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
	syncer := m.getLibrarySyncer()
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

func (m *Manager) loadMemoriesLocked(mainAgentID string, seededPresetIDs []string) ([]string, bool, error) {
	parsedMemories, hasMemoriesFile, err := loadMemoriesFile(m.memoriesPath())
	if err != nil {
		return seededPresetIDs, false, err
	}
	if hasMemoriesFile {
		m.memories = parsedMemories
	} else {
		m.memories = defaultPresetMemories(mainAgentID)
		seededPresetIDs = dedupeStrings(append(seededPresetIDs, backfillPresetIDs...))
	}
	for i := range m.memories {
		normalizeMemory(&m.memories[i], i+1)
	}
	backfilled := false
	if hasMemoriesFile {
		seededPresetIDs, backfilled = m.backfillNewPresetsLocked(mainAgentID, seededPresetIDs)
	}
	return seededPresetIDs, backfilled, nil
}

func (m *Manager) saveMemoriesLocked() error {
	return atomicWriteJSON(m.memoriesPath(), m.memories)
}

func (m *Manager) cloneMemoriesLocked() []Memory {
	return append([]Memory{}, m.memories...)
}

func (m *Manager) backfillNewPresetsLocked(mainAgentID string, seededPresetIDs []string) ([]string, bool) {
	changed := false
	for _, pid := range backfillPresetIDs {
		if slices.Contains(seededPresetIDs, pid) {
			continue
		}
		if !slices.ContainsFunc(m.memories, func(item Memory) bool { return item.ID == pid }) {
			if preset, ok := presetMemoryByID(pid, mainAgentID); ok {
				m.insertBackfillPresetLocked(preset)
			}
		}
		seededPresetIDs = dedupeStrings(append(seededPresetIDs, pid))
		changed = true
	}
	return seededPresetIDs, changed
}

func (m *Manager) insertBackfillPresetLocked(preset Memory) {
	anchorIdx := -1
	if preset.ID == "decisions" {
		for _, anchorID := range []string{"projects", "persona"} {
			if idx := slices.IndexFunc(m.memories, func(item Memory) bool { return item.ID == anchorID }); idx >= 0 {
				anchorIdx = idx
				break
			}
		}
	}
	if anchorIdx >= 0 {
		anchorOrder := m.memories[anchorIdx].SortOrder
		for i := range m.memories {
			if m.memories[i].SortOrder > anchorOrder {
				m.memories[i].SortOrder++
			}
		}
		preset.SortOrder = anchorOrder + 1
		normalizeMemory(&preset, preset.SortOrder)
		m.memories = slices.Insert(m.memories, anchorIdx+1, preset)
		return
	}
	maxOrder := 0
	for _, existing := range m.memories {
		if existing.SortOrder > maxOrder {
			maxOrder = existing.SortOrder
		}
	}
	preset.SortOrder = maxOrder + 1
	normalizeMemory(&preset, preset.SortOrder)
	m.memories = append(m.memories, preset)
}

func removeAgentFromVisibility(vis []string, targetID string) ([]string, bool) {
	if len(vis) == 0 {
		return vis, false
	}
	changed := false
	out := make([]string, 0, len(vis))
	for _, id := range vis {
		if strings.TrimSpace(id) == targetID {
			changed = true
			continue
		}
		out = append(out, id)
	}
	return out, changed
}

func (m *Manager) rebindMainMemoryVisibilityLocked(oldMain, newMain string, fillEmpty bool) {
	for i := range m.memories {
		if fillEmpty && len(m.memories[i].VisibleAgents) == 0 {
			m.memories[i].VisibleAgents = []string{newMain}
		} else if oldMain != "" && len(m.memories[i].VisibleAgents) == 1 && m.memories[i].VisibleAgents[0] == oldMain {
			m.memories[i].VisibleAgents = []string{newMain}
		}
	}
}

func (m *Manager) removeAgentFromMemoriesLocked(targetID, replaceSingleWith string, skipAllToken bool) (bool, []Memory) {
	changed := false
	var resync []Memory
	for i := range m.memories {
		vis := m.memories[i].VisibleAgents
		if len(vis) == 0 {
			continue
		}
		if skipAllToken && slices.Contains(vis, AllAgentsToken) {
			continue
		}
		memChanged := false
		if replaceSingleWith != "" && len(vis) == 1 && vis[0] == targetID {
			m.memories[i].VisibleAgents = []string{replaceSingleWith}
			memChanged = true
		} else if nextVis, removed := removeAgentFromVisibility(vis, targetID); removed {
			m.memories[i].VisibleAgents = nextVis
			memChanged = true
		}
		if memChanged {
			changed = true
			if m.memories[i].SyncCLI {
				memCopy := m.memories[i]
				memCopy.VisibleAgents = append([]string{}, memCopy.VisibleAgents...)
				resync = append(resync, memCopy)
			}
		}
	}
	return changed, resync
}
