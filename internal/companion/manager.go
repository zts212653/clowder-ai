package companion

import (
	"context"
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

	loops    *loopStore
	captures *captureStore
	runs     *organizeRunStore

	mu                  sync.Mutex
	loaded              bool
	cfg                 Config
	memories            []Memory
	sessionDirs         *runtime.SessionScanDirs
	activeRun           *organizeRunState
	hasPendingBacklog   bool
	version             string
	startedAt           time.Time
	retryAfter          time.Time
	consecutiveFailures int

	proactiveMu sync.Mutex

	loopMu  sync.Mutex
	started bool
	stopCh  chan struct{}
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewManager(dir string, st *store.Store, eng *engine.Engine, runners *runtime.Registry) *Manager {
	cleanDir := filepath.Clean(dir)
	return &Manager{
		dir:      cleanDir,
		store:    st,
		engine:   eng,
		runners:  runners,
		nowFn:    time.Now,
		loops:    newLoopStore(filepath.Join(cleanDir, "loops.json")),
		captures: newCaptureStore(filepath.Join(cleanDir, "captures.json")),
		runs:     newOrganizeRunStore(filepath.Join(cleanDir, "organize_runs.json")),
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

func (m *Manager) loadLocked() error {
	if m.loaded {
		return nil
	}
	m.cfg = loadJSONFile(m.configPath(), Config{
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

	m.loaded = true
	return nil
}

func (m *Manager) saveConfigAndMemoriesLocked() error {
	if err := m.saveConfigLocked(); err != nil {
		return err
	}
	return m.saveMemoriesLocked()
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
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Config{}, nil, nil, false
	}
	cfg := m.cfg
	mems := m.cloneMemoriesLocked()
	m.mu.Unlock()
	return cfg, mems, m.loops.clone(), true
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

func (m *Manager) resolvedLocale(ctx context.Context) i18n.Locale {
	if m.store == nil {
		return i18n.LocaleZhCN
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return m.store.GetResolvedLocale(ctx)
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
			_ = m.saveConfigAndMemoriesLocked()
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
		_ = m.saveConfigAndMemoriesLocked()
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
	loc := m.resolvedLocale(ctx)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	cfg := m.cfg
	cfg.RecentlyUpdatedIDs = append([]string{}, m.cfg.RecentlyUpdatedIDs...)
	rawMems := m.cloneMemoriesLocked()
	organizing := m.activeRun != nil
	m.mu.Unlock()

	cfg.LastOrganizeError, cfg.LastOrganizeErrorDetail = normalizeStoredOrganizeError(loc, cfg.LastOrganizeError, cfg.LastOrganizeErrorDetail)
	cfg.Greeting = activeGreetingAt(cfg.Greeting, m.nowFn())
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
	rawLoops := m.loops.clone()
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
		Organizing:      organizing,
		Memories:        mems,
		Loops:           loops,
		PendingCaptures: m.captures.pendingCount(),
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
	err := m.saveConfigLocked()
	if err == nil && mainChanged {
		err = m.saveMemoriesLocked()
	}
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

type agentDeleteResult struct {
	wasMain        bool
	newMainID      string
	topicID        string
	changed        bool
	resyncMemories []Memory
}

func (m *Manager) reconcileAgentDeleted(deletedID string, agents []store.Agent) (agentDeleteResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return agentDeleteResult{}, err
	}
	res := agentDeleteResult{wasMain: m.cfg.MainAgentID == deletedID}
	if res.wasMain {
		m.clearOrganizeErrorLocked()
		if picked, ok := pickDefaultMainAgent(agents); ok {
			res.newMainID = picked.ID
		}
		m.cfg.MainAgentID = res.newMainID
		res.changed = true
	}
	if m.cfg.Greeting != nil && m.cfg.Greeting.AgentID == deletedID {
		m.cfg.Greeting.AgentID = ""
		res.changed = true
	}
	replaceSingleWith := ""
	if res.wasMain {
		replaceSingleWith = res.newMainID
	}
	if memChanged, resync := m.removeAgentFromMemoriesLocked(deletedID, replaceSingleWith, true); memChanged {
		res.changed = true
		res.resyncMemories = resync
	}
	res.topicID, _ = m.topicAndMainAgentLocked()
	if res.changed {
		if err := m.saveConfigAndMemoriesLocked(); err != nil {
			return agentDeleteResult{}, err
		}
	}
	return res, nil
}

func (m *Manager) storeGreeting(greeting *DraftGreeting) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return err
	}
	m.cfg.Greeting = greeting
	return m.saveConfigLocked()
}

func (m *Manager) clearStoredGreeting() (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return false, err
	}
	if m.cfg.Greeting == nil {
		return false, nil
	}
	m.cfg.Greeting = nil
	return true, m.saveConfigLocked()
}

type proactiveGate struct {
	topicID  string
	mainID   string
	today    string
	memories []Memory
	gated    bool
	reason   string
}

func (m *Manager) checkProactiveGate(now time.Time) (proactiveGate, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return proactiveGate{}, err
	}
	topicID, mainID := m.topicAndMainAgentLocked()
	if m.store == nil || topicID == "" {
		return proactiveGate{}, errors.New("companion topic is not ready")
	}
	today := now.In(time.Local).Format("2006-01-02")
	sentToday := m.cfg.ProactiveSentToday
	if m.cfg.ProactiveDay != today {
		sentToday = 0
	}
	if m.cfg.MaxProactivePerDay > 0 && sentToday >= m.cfg.MaxProactivePerDay {
		return proactiveGate{
			gated:  true,
			reason: fmt.Sprintf("今日主动开口已达上限（%d/%d）", sentToday, m.cfg.MaxProactivePerDay),
		}, nil
	}
	if m.cfg.ProactiveCooldownHours > 0 && m.cfg.LastProactiveAt != "" {
		if prev, err := time.Parse(time.RFC3339, m.cfg.LastProactiveAt); err == nil {
			cooldown := time.Duration(m.cfg.ProactiveCooldownHours) * time.Hour
			if now.Sub(prev) < cooldown {
				rem := cooldown - now.Sub(prev)
				return proactiveGate{
					gated:  true,
					reason: fmt.Sprintf("距上次主动开口冷却中（剩余约 %d 分钟）", int(rem.Minutes())+1),
				}, nil
			}
		}
	}
	return proactiveGate{
		topicID:  topicID,
		mainID:   mainID,
		today:    today,
		memories: m.cloneMemoriesLocked(),
	}, nil
}

func (m *Manager) recordProactiveSent(today string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cfg.ProactiveDay != today {
		m.cfg.ProactiveSentToday = 0
	}
	m.cfg.ProactiveDay = today
	m.cfg.ProactiveSentToday++
	m.cfg.LastProactiveAt = now.UTC().Format(time.RFC3339)
	m.recordRunProactiveSentLocked()
	return m.saveConfigLocked()
}
