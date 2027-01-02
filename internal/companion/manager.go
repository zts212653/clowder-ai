package companion

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// LibrarySyncer bridges managed companion memory blocks into the external CLI library
// without coupling companion directly to internal/library.
type LibrarySyncer struct {
	Upsert func(id, name, text string, agents []string, on bool) error
	Remove func(id string) error
}

const (
	managedLibraryPrefix = "companion-mem-"
)

var (
	ErrMemoryNotFound = errors.New("memory not found")
	ErrMemoryLocked   = errors.New("memory is locked for manual editing only")
	ErrMemoryTooLong  = errors.New("memory content exceeds character limit")
	ErrLoopNotFound   = errors.New("open loop not found")
)

// Manager owns persistent living memories, open loops ("挂念"), the dedicated main-cat
// daily companion topic, and the background delta organizer loop.
type Manager struct {
	dir            string
	store          *store.Store
	engine         *engine.Engine
	runners        *runtime.Registry
	librarySyncer  LibrarySyncer
	readinessFn    func(ctx context.Context, agents []store.Agent) []store.Agent
	socialPromptFn func(ctx context.Context, loc i18n.Locale) string
	nowFn          func() time.Time

	mu                  sync.Mutex
	loaded              bool
	cfg                 Config
	memories            []Memory
	loops               []OpenLoop
	captures            []Capture
	organizeRuns        []OrganizeRun
	sessionDirs         *runtime.SessionScanDirs
	organizing          bool
	organizeScopeMsgIDs map[string]bool
	organizeScopeSince  time.Time
	organizeScopeActive bool
	runUpdatedID        map[string]bool
	runUpdatedProfileID map[string]bool
	runLoopsAdded       int
	runLoopsUpdated     map[string]bool
	runLoopsClosed      map[string]bool
	runSentSay          bool
	hasPendingBacklog   bool
	version             string
	startedAt           time.Time
	retryAfter          time.Time
	consecutiveFailures int

	loopMu  sync.Mutex
	started bool
	stopCh  chan struct{}
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewManager(dir string, st *store.Store, eng *engine.Engine, runners *runtime.Registry) *Manager {
	return &Manager{
		dir:     filepath.Clean(dir),
		store:   st,
		engine:  eng,
		runners: runners,
		nowFn:   time.Now,
	}
}

func (m *Manager) SetLibrarySyncer(syncer LibrarySyncer) {
	m.mu.Lock()
	m.librarySyncer = syncer
	m.mu.Unlock()
}

func (m *Manager) getLibrarySyncer() LibrarySyncer {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.librarySyncer
}

// SetSocialPromptHook injects optional proactive Cat Social profile drafting instructions
// into background organizer passes without coupling companion directly to internal/friends.
func (m *Manager) SetSocialPromptHook(fn func(ctx context.Context, loc i18n.Locale) string) {
	m.mu.Lock()
	m.socialPromptFn = fn
	m.mu.Unlock()
}

func (m *Manager) socialPromptHook() func(ctx context.Context, loc i18n.Locale) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.socialPromptFn
}

// SetSessionScanDirs overrides native CLI session directories (primarily for tests).
func (m *Manager) SetSessionScanDirs(dirs runtime.SessionScanDirs) {
	m.mu.Lock()
	cp := dirs
	m.sessionDirs = &cp
	m.mu.Unlock()
}

func (m *Manager) resolveExternalCLIScanDirs() (runtime.SessionScanDirs, bool) {
	m.mu.Lock()
	override := m.sessionDirs
	m.mu.Unlock()
	if override == nil {
		return runtime.SessionScanDirs{}, false
	}
	return *override, true
}

// SetAgentReadinessResolver registers a runtime readiness evaluator (e.g. Server.EvaluateAgentsReadiness)
// so companion auto-organize and manual organize can check whether the main cat is callable without
// importing internal/server.
func (m *Manager) SetAgentReadinessResolver(fn func(ctx context.Context, agents []store.Agent) []store.Agent) {
	m.mu.Lock()
	m.readinessFn = fn
	m.mu.Unlock()
}

func (m *Manager) evaluateAgentsReadiness(ctx context.Context, agents []store.Agent) []store.Agent {
	if len(agents) == 0 {
		return agents
	}
	m.mu.Lock()
	fn := m.readinessFn
	m.mu.Unlock()
	if fn != nil {
		return fn(ctx, agents)
	}
	if m.engine != nil {
		return m.engine.EvaluateAgentsReadiness(ctx, agents)
	}
	return agents
}

// CheckMainAgentReady verifies that the configured companion main cat exists, is enabled,
// and passes runtime readiness checks (installed CLI, valid login/API key, no recorded auth failure).
func (m *Manager) CheckMainAgentReady(ctx context.Context) (store.Agent, error) {
	if m.store == nil {
		return store.Agent{}, nil
	}
	loc := m.resolvedLocale(ctx)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return store.Agent{}, err
	}
	mainID := strings.TrimSpace(m.cfg.MainAgentID)
	m.mu.Unlock()
	if mainID == "" {
		return store.Agent{}, buildMainAgentNotReadyError(loc, store.Agent{}, false)
	}
	agent, err := m.store.GetResolvedAgent(ctx, mainID)
	if err != nil {
		return store.Agent{}, buildMainAgentNotReadyError(loc, store.Agent{ID: mainID}, false)
	}
	if evaluated := m.evaluateAgentsReadiness(ctx, []store.Agent{agent}); len(evaluated) == 1 {
		agent = evaluated[0]
	}
	if !isAgentReady(agent) {
		return agent, buildMainAgentNotReadyError(loc, agent, true)
	}
	return agent, nil
}

// MainAgentID returns the currently configured main companion agent ID, if available.
func (m *Manager) MainAgentID(ctx context.Context) string {
	if m == nil {
		return ""
	}
	if a, err := m.CheckMainAgentReady(ctx); err == nil {
		return a.ID
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg.MainAgentID
}

func (m *Manager) Dir() string { return m.dir }

func (m *Manager) configPath() string   { return filepath.Join(m.dir, "config.json") }
func (m *Manager) memoriesPath() string { return filepath.Join(m.dir, "memories.json") }
func (m *Manager) loopsPath() string    { return filepath.Join(m.dir, "loops.json") }
func (m *Manager) capturesPath() string { return filepath.Join(m.dir, "captures.json") }

func (m *Manager) loadLocked() error {
	if m.loaded {
		return nil
	}
	m.cfg = loadConfigFile(m.configPath(), Config{
		AutoOrganize:           true,
		IntervalHours:          DefaultIntervalHours,
		MaxProactivePerDay:     DefaultMaxProactivePerDay,
		ProactiveCooldownHours: DefaultCooldownHours,
		RecentlyUpdatedIDs:     []string{},
	})
	m.normalizeConfigLocked()

	seeded, backfilled, err := m.loadMemoriesLocked(m.cfg.MainAgentID, m.cfg.SeededPresetIDs)
	if err != nil {
		return err
	}
	m.cfg.SeededPresetIDs = seeded
	if backfilled {
		_ = m.saveMemoriesLocked()
		_ = m.saveConfigLocked()
	}

	m.loadLoopsLocked()
	m.loadCapturesLocked()
	m.loadOrganizeRunsLocked()
	m.loaded = true
	return nil
}

func (m *Manager) saveAllLocked() error {
	if err := m.saveConfigLocked(); err != nil {
		return err
	}
	if err := m.saveMemoriesLocked(); err != nil {
		return err
	}
	return m.saveLoopsLocked()
}

func (m *Manager) saveConfigLocked() error {
	return atomicWriteJSON(m.configPath(), m.cfg)
}

func (m *Manager) normalizeConfigLocked() {
	if m.cfg.IntervalHours <= 0 {
		m.cfg.IntervalHours = DefaultIntervalHours
	}
	if m.cfg.MaxProactivePerDay < 0 {
		m.cfg.MaxProactivePerDay = DefaultMaxProactivePerDay
	}
	if m.cfg.ProactiveCooldownHours < 0 {
		m.cfg.ProactiveCooldownHours = DefaultCooldownHours
	}
	if m.cfg.RecentlyUpdatedIDs == nil {
		m.cfg.RecentlyUpdatedIDs = []string{}
	}
	m.cfg.SeededPresetIDs = dedupeStrings(m.cfg.SeededPresetIDs)
}

func (m *Manager) topicAndMainAgentLocked() (string, string) {
	return m.cfg.TopicID, m.cfg.MainAgentID
}

func (m *Manager) markPresetSeededLocked(presetID string) error {
	m.cfg.SeededPresetIDs = dedupeStrings(append(m.cfg.SeededPresetIDs, presetID))
	return m.saveConfigLocked()
}

func (m *Manager) runtimeInfoLocked() (string, time.Time) {
	return m.version, m.startedAt
}

func (m *Manager) snapshotPromptState() (Config, []Memory, []OpenLoop, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return Config{}, nil, nil, false
	}
	return m.cfg, m.cloneMemoriesLocked(), m.cloneLoopsLocked(), true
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

func (m *Manager) publishUpdated(ctx context.Context) {
	if m.engine == nil {
		return
	}
	snap, err := m.Snapshot(ctx)
	if err != nil {
		return
	}
	m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "companion_updated",
		Data: snap,
	})
}

func pickDefaultMainAgent(agents []store.Agent) (store.Agent, bool) {
	if len(agents) == 0 {
		return store.Agent{}, false
	}
	// Prefer a runtime-ready antigravity, then any runtime-ready agent,
	// then any enabled agent, then the first configured agent.
	for _, a := range agents {
		if isAgentReady(a) && (a.ID == "antigravity" || a.Adapter == "antigravity") {
			return a, true
		}
	}
	for _, a := range agents {
		if isAgentReady(a) {
			return a, true
		}
	}
	for _, a := range agents {
		if a.Available {
			return a, true
		}
	}
	return agents[0], true
}

func (m *Manager) resolvedLocale(ctx context.Context) i18n.Locale {
	if m.store == nil {
		return i18n.LocaleZhCN
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return m.store.GetResolvedLocale(ctx)
}

func dailyTopicTitleForLocale(loc i18n.Locale) string {
	return i18n.Pick(loc, "伙伴", "Companion")
}

// normalizeLegacyDailyTopicTitle migrates historical default titles ("<name> · 日常",
// "<name> · Daily", "日常", "Daily") to pure "伙伴" / "Companion" in their original
// language. It is idempotent and preserves user-customized titles verbatim.
func normalizeLegacyDailyTopicTitle(title string) (string, bool) {
	trimmed := strings.TrimSpace(title)
	if trimmed == "" {
		return title, false
	}
	if trimmed == "日常" {
		return "伙伴", true
	}
	if trimmed == "Daily" {
		return "Companion", true
	}
	if strings.HasSuffix(trimmed, " · 日常") {
		if strings.TrimSpace(strings.TrimSuffix(trimmed, " · 日常")) != "" {
			return "伙伴", true
		}
	}
	if strings.HasSuffix(trimmed, " · Daily") {
		if strings.TrimSpace(strings.TrimSuffix(trimmed, " · Daily")) != "" {
			return "Companion", true
		}
	}
	return title, false
}

// EnsureReady ensures MainAgentID is valid and the dedicated daily companion topic exists in store.
func (m *Manager) EnsureReady(ctx context.Context) (Snapshot, error) {
	var agents []store.Agent
	if m.store != nil {
		var err error
		agents, err = m.store.ListResolvedAgents(ctx)
		if err != nil {
			return Snapshot{}, err
		}
		agents = m.evaluateAgentsReadiness(ctx, agents)
	}
	loc := m.resolvedLocale(ctx)

	mainAgent, foundMain, topicID, changed, err := m.ensureMainAgentLocked(agents)
	if err != nil {
		return Snapshot{}, err
	}
	if err := m.ensureDailyTopic(ctx, loc, mainAgent, foundMain, topicID, changed); err != nil {
		return Snapshot{}, err
	}
	return m.Snapshot(ctx)
}

func (m *Manager) ensureMainAgentLocked(agents []store.Agent) (store.Agent, bool, string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return store.Agent{}, false, "", false, err
	}
	oldMain := m.cfg.MainAgentID
	var mainAgent store.Agent
	foundMain := false
	for _, a := range agents {
		if a.ID == m.cfg.MainAgentID {
			mainAgent = a
			foundMain = true
			break
		}
	}
	changed := false
	if !foundMain && len(agents) > 0 {
		if picked, ok := pickDefaultMainAgent(agents); ok {
			mainAgent = picked
			foundMain = true
			m.cfg.MainAgentID = picked.ID
			changed = true
			// Populate main-only preset visibility if initialized before agent list existed.
			m.rebindMainMemoryVisibilityLocked(oldMain, picked.ID, oldMain == "")
		}
	} else if !foundMain && len(agents) == 0 && oldMain != "" {
		m.cfg.MainAgentID = ""
		m.clearOrganizeErrorLocked()
		changed = true
		m.removeAgentFromMemoriesLocked(oldMain, "", false)
	}
	return mainAgent, foundMain, m.cfg.TopicID, changed, nil
}

func (m *Manager) ensureDailyTopic(ctx context.Context, loc i18n.Locale, mainAgent store.Agent, foundMain bool, topicID string, changed bool) error {
	if m.store == nil {
		if changed {
			m.mu.Lock()
			_ = m.saveAllLocked()
			m.mu.Unlock()
		}
		return nil
	}
	var topic store.Topic
	var tErr error
	if topicID != "" {
		topic, tErr = m.store.GetTopic(ctx, topicID)
	}
	if topicID == "" || tErr != nil {
		if existing, eErr := m.store.GetTopicByExternalKey(ctx, store.CompanionTopicExternalKey); eErr == nil && existing.ID != "" {
			topic = existing
			tErr = nil
		}
	}
	if tErr != nil || topic.ID == "" {
		title := dailyTopicTitleForLocale(loc)
		leadID := ""
		var pref []string
		if foundMain {
			leadID = mainAgent.ID
			pref = []string{mainAgent.ID}
		}
		created, cErr := m.store.CreateTopic(ctx, store.Topic{
			Title:             title,
			TitleSource:       "user",
			Status:            store.TopicIdle,
			Pinned:            true,
			LeadAgentID:       leadID,
			PreferredAgentIDs: pref,
			ExternalKey:       store.CompanionTopicExternalKey,
		}, nil)
		if cErr != nil {
			if existing, eErr := m.store.GetTopicByExternalKey(ctx, store.CompanionTopicExternalKey); eErr == nil && existing.ID != "" {
				topic = existing
			} else {
				return cErr
			}
		} else {
			topic = created
			changed = true
		}
	} else {
		needsUpdate := false
		// Idempotently normalize legacy "<name> · 日常" / "<name> · Daily" titles in their
		// original language, while never rewriting manually renamed topics or switching locales.
		if topic.TitleSource != store.TitleSourceManual {
			if normalized, ok := normalizeLegacyDailyTopicTitle(topic.Title); ok {
				topic.Title = normalized
				needsUpdate = true
			}
		}
		if foundMain && (topic.LeadAgentID != mainAgent.ID || topic.ArchivedAt != nil) {
			topic.LeadAgentID = mainAgent.ID
			topic.PreferredAgentIDs = []string{mainAgent.ID}
			topic.ArchivedAt = nil
			needsUpdate = true
		}
		if needsUpdate {
			if updated, uErr := m.store.UpdateTopic(ctx, topic); uErr == nil {
				topic = updated
			}
		}
	}

	m.mu.Lock()
	if m.cfg.TopicID != topic.ID {
		m.cfg.TopicID = topic.ID
		changed = true
	}
	if changed {
		_ = m.saveAllLocked()
	}
	m.mu.Unlock()
	return nil
}

// CompanionTopicID returns the current companion daily topic ID if initialized.
func (m *Manager) CompanionTopicID() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	_ = m.loadLocked()
	return m.cfg.TopicID
}

// Snapshot returns the full UI view of companion config, memories, and open loops.
func (m *Manager) Snapshot(ctx context.Context) (Snapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return Snapshot{}, err
	}
	loc := m.resolvedLocale(ctx)
	cfg := m.cfg
	cfg.LastOrganizeError, cfg.LastOrganizeErrorDetail = normalizeStoredOrganizeError(loc, cfg.LastOrganizeError, cfg.LastOrganizeErrorDetail)
	cfg.RecentlyUpdatedIDs = append([]string{}, m.cfg.RecentlyUpdatedIDs...)
	cfg.Greeting = activeGreetingAt(m.cfg.Greeting, m.nowFn())
	rawMems := m.cloneMemoriesLocked()
	mems := make([]Memory, len(rawMems))
	for i, item := range rawMems {
		item = publicMemory(item)
		item.Title, item.Prompt = LocalizedMemoryDisplay(item, loc)
		if v, ok := store.ClipRunes(item.Title, store.MaxTitleRunes); ok {
			item.Title = v
			item.Truncated = true
		}
		if v, ok := store.ClipRunes(item.Prompt, store.MaxPromptRunes); ok {
			item.Prompt = v
			item.Truncated = true
		}
		if v, ok := store.ClipRunes(item.Content, MaxMaxChars); ok {
			item.Content = v
			item.Truncated = true
		}
		mems[i] = item
	}
	sort.SliceStable(mems, func(i, j int) bool {
		return mems[i].SortOrder < mems[j].SortOrder
	})
	rawLoops := m.cloneLoopsLocked()
	loops := make([]OpenLoop, len(rawLoops))
	for i, lp := range rawLoops {
		if v, ok := store.ClipRunes(lp.Title, store.MaxTitleRunes); ok {
			lp.Title = v
			lp.Truncated = true
		}
		if v, ok := store.ClipRunes(lp.Desc, store.MaxSummaryRunes); ok {
			lp.Desc = v
			lp.Truncated = true
		}
		if v, ok := store.ClipRunes(lp.WhenLabel, store.MaxTitleRunes); ok {
			lp.WhenLabel = v
			lp.Truncated = true
		}
		if v, ok := store.ClipRunes(lp.SourceTopicTitle, store.MaxTitleRunes); ok {
			lp.SourceTopicTitle = v
			lp.Truncated = true
		}
		loops[i] = lp
	}
	return Snapshot{
		Config:          cfg,
		Organizing:      m.isOrganizingLocked(),
		Memories:        mems,
		Loops:           loops,
		PendingCaptures: m.pendingCaptureCountLocked(),
	}, nil
}

// UpdateConfig updates main cat, auto-organize toggle, interval, and proactive caps.
func (m *Manager) UpdateConfig(ctx context.Context, in UpdateConfigInput) (Snapshot, error) {
	if _, err := m.EnsureReady(ctx); err != nil {
		return Snapshot{}, err
	}
	var newMainAgent store.Agent
	mainChanged := false
	oldMainID := ""
	topicID := ""

	if in.MainAgentID != nil {
		targetID := strings.TrimSpace(*in.MainAgentID)
		if targetID == "" {
			return Snapshot{}, errors.New("mainAgentId cannot be empty")
		}
		if m.store != nil {
			a, err := m.store.GetResolvedAgent(ctx, targetID)
			if err != nil {
				return Snapshot{}, fmt.Errorf("agent %q not found: %w", targetID, err)
			}
			newMainAgent = a
		} else {
			newMainAgent = store.Agent{ID: targetID, DisplayName: targetID}
		}
	}

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	if in.MainAgentID != nil && m.cfg.MainAgentID != newMainAgent.ID {
		oldMainID = m.cfg.MainAgentID
		m.cfg.MainAgentID = newMainAgent.ID
		m.clearOrganizeErrorLocked()
		mainChanged = true
		m.rebindMainMemoryVisibilityLocked(oldMainID, newMainAgent.ID, false)
	}
	if in.AutoOrganize != nil {
		m.cfg.AutoOrganize = *in.AutoOrganize
	}
	if in.ScanExternalCLI != nil {
		v := *in.ScanExternalCLI
		m.cfg.ScanExternalCLI = &v
	}
	if in.IntervalHours != nil {
		v := *in.IntervalHours
		if v < 1 {
			v = 1
		}
		if v > 168 {
			v = 168
		}
		m.cfg.IntervalHours = v
	}
	if in.MaxProactivePerDay != nil {
		v := *in.MaxProactivePerDay
		if v < 0 {
			v = 0
		}
		if v > 20 {
			v = 20
		}
		m.cfg.MaxProactivePerDay = v
	}
	if in.ProactiveCooldownHours != nil {
		v := *in.ProactiveCooldownHours
		if v < 0 {
			v = 0
		}
		if v > 48 {
			v = 48
		}
		m.cfg.ProactiveCooldownHours = v
	}
	topicID = m.cfg.TopicID
	err := m.saveAllLocked()
	m.mu.Unlock()
	if err != nil {
		return Snapshot{}, err
	}

	if mainChanged && m.store != nil && topicID != "" {
		if tp, gErr := m.store.GetTopic(ctx, topicID); gErr == nil {
			tp.LeadAgentID = newMainAgent.ID
			tp.PreferredAgentIDs = []string{newMainAgent.ID}
			if tp.TitleSource != store.TitleSourceManual {
				if normalized, ok := normalizeLegacyDailyTopicTitle(tp.Title); ok {
					tp.Title = normalized
				} else if strings.TrimSpace(tp.Title) == "" {
					tp.Title = dailyTopicTitleForLocale(m.resolvedLocale(ctx))
				}
				if strings.TrimSpace(tp.TitleSource) == "" {
					tp.TitleSource = "user"
				}
			}
			if updated, uErr := m.store.UpdateTopic(ctx, tp); uErr == nil && m.engine != nil {
				m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
				m.engine.Broker().Publish(updated.ID, engine.SSEEvent{Type: "topic_updated", Data: updated})
			}
		}
	}

	m.publishUpdated(ctx)
	return m.Snapshot(ctx)
}

func (m *Manager) SetRuntimeInfo(version string, startedAt time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.version = strings.TrimSpace(version)
	m.startedAt = startedAt.UTC().Truncate(time.Second)
}

func (m *Manager) withLocked(fn func() error) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return fn()
}

func (m *Manager) withLoadedLocked(fn func() error) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return err
	}
	return fn()
}
