package companion

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	organizerTickEvery      = 2 * time.Minute
	organizerTimeout        = 8 * time.Minute
	maxDeltaMsgs            = 90
	backlogTriggerMsgs      = 30
	earlyOrganizeCooldown   = 30 * time.Minute
	loopSourceSettleWindow  = 8 * time.Minute
	loopSourceTopicMsgLimit = 2
	maxMsgSnippetRunes      = 420
	maxLessonRecurring      = 8
	maxLessonRecent         = 8
	maxLessonFieldRunes     = 140
)

// Start launches the background auto-organize ticker (stopped cleanly on handover drain / shutdown).
func (m *Manager) Start() {
	m.loopMu.Lock()
	if m.started {
		m.loopMu.Unlock()
		return
	}
	m.started = true
	m.stopCh = make(chan struct{})
	loopCtx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	stopCh := m.stopCh
	m.loopMu.Unlock()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		// Wait briefly after boot so local server HTTP/CLI endpoints are ready before checking.
		select {
		case <-stopCh:
			return
		case <-time.After(15 * time.Second):
		}
		m.tick(loopCtx)
		ticker := time.NewTicker(organizerTickEvery)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				m.tick(loopCtx)
			}
		}
	}()
}

// Stop halts the background auto-organize ticker.
func (m *Manager) Stop() {
	m.loopMu.Lock()
	if !m.started {
		m.loopMu.Unlock()
		return
	}
	m.started = false
	cancel := m.cancel
	m.cancel = nil
	close(m.stopCh)
	m.loopMu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.wg.Wait()
}

func (m *Manager) tick(ctx context.Context) {
	if m.store == nil || m.runners == nil {
		return
	}
	if _, err := m.EnsureReady(ctx); err != nil {
		return
	}
	now := m.nowFn()

	m.mu.Lock()
	cfg := m.cfg
	loops := append([]OpenLoop{}, m.loops...)
	startedAt := m.startedAt
	busy := m.organizing || now.Before(m.retryAfter)
	hasBacklog := m.hasPendingBacklog
	m.mu.Unlock()

	if busy || !cfg.AutoOrganize {
		return
	}
	// Skip background auto-organize quietly whenever the main cat is disabled or runtime-unavailable
	// so we neither trigger doomed LLM turns nor spam warnings/retries until it becomes ready again.
	if _, readyErr := m.CheckMainAgentReady(ctx); readyErr != nil {
		return
	}

	dueLoop := hasDuePendingLoop(loops, now)
	restarted := false
	intervalDue := true
	cooldownOK := true
	if cfg.LastOrganizedAt != "" {
		if prev, err := time.Parse(time.RFC3339, cfg.LastOrganizedAt); err == nil {
			interval := time.Duration(cfg.IntervalHours) * time.Hour
			if interval < time.Hour {
				interval = time.Hour
			}
			restarted = prev.Before(startedAt)
			elapsed := now.Sub(prev)
			intervalDue = elapsed >= interval
			cooldownOK = elapsed >= earlyOrganizeCooldown
		}
	}
	// Fast zero-DB skip when cadence has not arrived, cooldown has not elapsed,
	// and there is no unfinished backlog batch to resume.
	if !intervalDue && !cooldownOK && !hasBacklog {
		return
	}

	var since time.Time
	if cfg.LastScannedCreatedAt != "" {
		since, _ = time.Parse(time.RFC3339Nano, cfg.LastScannedCreatedAt)
	}
	pendingCount, err := m.store.CountCompletedPublicMessagesSince(ctx, since)
	if err != nil {
		return
	}
	if pendingCount == 0 && !dueLoop {
		if hasBacklog {
			m.mu.Lock()
			m.hasPendingBacklog = false
			m.mu.Unlock()
		}
		// Zero-cost skip when there is no newly finalized public message and no due open loop.
		return
	}
	if !intervalDue {
		dueTriggered := dueLoop && cooldownOK
		backlogTriggered := pendingCount >= backlogTriggerMsgs && cooldownOK
		continueBacklog := hasBacklog && pendingCount > 0
		restartTriggered := restarted && cooldownOK && pendingCount > 0 && slices.ContainsFunc(loops, func(lp OpenLoop) bool { return lp.Status != "done" })
		if !restartTriggered && !dueTriggered && !backlogTriggered && !continueBacklog {
			if !cooldownOK || pendingCount == 0 || !m.hasSettledLoopSourceTopic(ctx, loops, since, now) {
				return
			}
		}
	}

	_, _ = m.OrganizeNow(ctx, false)
}

func (m *Manager) hasSettledLoopSourceTopic(ctx context.Context, loops []OpenLoop, since, now time.Time) bool {
	topicIDs := make([]string, 0, len(loops))
	seen := make(map[string]struct{}, len(loops))
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		tid := strings.TrimSpace(lp.SourceTopicID)
		if tid == "" {
			continue
		}
		if _, ok := seen[tid]; ok {
			continue
		}
		seen[tid] = struct{}{}
		topicIDs = append(topicIDs, tid)
	}
	if len(topicIDs) == 0 {
		return false
	}
	activities, err := m.store.GetTopicPublicCompletionActivity(ctx, topicIDs)
	if err != nil {
		return false
	}
	for _, tid := range topicIDs {
		act, ok := activities[tid]
		if !ok || act.HasStreaming || act.LatestEffectiveAt.IsZero() {
			continue
		}
		if !since.IsZero() && !act.LatestEffectiveAt.After(since) {
			continue
		}
		if !now.Before(act.LatestEffectiveAt.Add(loopSourceSettleWindow)) {
			return true
		}
	}
	return false
}

func hasDuePendingLoop(loops []OpenLoop, now time.Time) bool {
	for _, lp := range loops {
		if lp.Status == "done" || strings.TrimSpace(lp.DueAt) == "" {
			continue
		}
		if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil && !due.After(now) {
			return true
		}
	}
	return false
}

type organizeRunState struct {
	start     time.Time
	version   string
	startedAt time.Time
	cfg       Config
	mems      []Memory
	loops     []OpenLoop
}

// OrganizeNow runs one delta-triggered (with full-history searchable) organize pass via the Main Cat.
func (m *Manager) OrganizeNow(ctx context.Context, manual bool) (res OrganizeResult, runErr error) {
	if m.store == nil || m.runners == nil {
		m.publishUpdated(context.Background())
		return OrganizeResult{}, errors.New("companion organizer dependencies are not configured")
	}
	if _, err := m.EnsureReady(ctx); err != nil {
		m.publishUpdated(context.Background())
		return OrganizeResult{}, err
	}
	mainAgent, readyErr := m.CheckMainAgentReady(ctx)
	if readyErr != nil {
		if !manual {
			return OrganizeResult{Skipped: true, SkipReason: readyErr.Error()}, nil
		}
		m.publishUpdated(context.Background())
		return OrganizeResult{}, readyErr
	}

	st, skipRes, ok := m.beginOrganizeRun(manual)
	if !ok {
		return skipRes, nil
	}
	loc := m.resolvedLocale(ctx)
	m.publishUpdated(ctx)

	var scannedAt string
	defer func() {
		m.finishOrganizeRun(ctx, manual, loc, st.start, scannedAt, &res, &runErr)
	}()

	deltaMsgs, since, usedManualFallback, err := m.loadOrganizeDelta(ctx, st.cfg, manual)
	if err != nil {
		runErr = err
		return OrganizeResult{}, err
	}
	if len(deltaMsgs) == 0 && !hasDuePendingLoop(st.loops, m.nowFn()) {
		res = OrganizeResult{Skipped: true, SkipReason: i18n.Pick(loc, "暂无新对话或到期挂念", "No new conversations or due follow-ups")}
		return res, nil
	}

	loopTopicMsgs := m.collectLoopTopicMessages(ctx, st.loops)
	scannedTopics, latestEffective := summarizeOrganizeInputs(deltaMsgs, loopTopicMsgs)
	res.Ran = true
	res.ScannedTopics = scannedTopics
	res.ScannedMsgs = len(deltaMsgs)

	if err := m.runOrganizerTurn(ctx, loc, st, mainAgent, deltaMsgs, loopTopicMsgs, since); err != nil {
		runErr = err
		return OrganizeResult{}, err
	}

	newWatermark := since
	if !latestEffective.IsZero() && latestEffective.After(since) {
		newWatermark = latestEffective
	}
	if !usedManualFallback && !since.IsZero() && len(deltaMsgs) >= maxDeltaMsgs && !newWatermark.IsZero() {
		if rem, rErr := m.store.CountCompletedPublicMessagesSince(ctx, newWatermark); rErr == nil && rem > 0 {
			res.HasMore = true
		}
	}
	if !newWatermark.IsZero() && newWatermark.After(since) {
		scannedAt = newWatermark.UTC().Format(time.RFC3339Nano)
	}
	return res, nil
}

func (m *Manager) beginOrganizeRun(manual bool) (organizeRunState, OrganizeResult, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.organizing {
		return organizeRunState{}, OrganizeResult{Skipped: true, SkipReason: "正在整理中，请稍候"}, false
	}
	if !manual && m.nowFn().Before(m.retryAfter) {
		return organizeRunState{}, OrganizeResult{Skipped: true}, false
	}
	m.organizing = true
	m.runUpdatedID = map[string]bool{}
	m.runUpdatedProfileID = map[string]bool{}
	m.runLoopsAdded = 0
	m.runLoopsUpdated = map[string]bool{}
	m.runLoopsClosed = map[string]bool{}
	m.runSentSay = false
	return organizeRunState{
		start:     m.nowFn(),
		version:   m.version,
		startedAt: m.startedAt,
		cfg:       m.cfg,
		mems:      append([]Memory{}, m.memories...),
		loops:     append([]OpenLoop{}, m.loops...),
	}, OrganizeResult{}, true
}

func (m *Manager) finishOrganizeRun(ctx context.Context, manual bool, loc i18n.Locale, start time.Time, scannedAt string, res *OrganizeResult, runErr *error) {
	now := m.nowFn()
	m.mu.Lock()
	updated := sortedMapKeys(m.runUpdatedID)
	updatedProfiles := sortedMapKeys(m.runUpdatedProfileID)
	loopsAdded := m.runLoopsAdded
	loopsUpdated := len(m.runLoopsUpdated)
	loopsClosed := len(m.runLoopsClosed)
	sentSay := m.runSentSay
	m.organizing = false
	m.runUpdatedID = nil
	m.runUpdatedProfileID = nil
	m.runLoopsAdded = 0
	m.runLoopsUpdated = nil
	m.runLoopsClosed = nil
	m.runSentSay = false
	interrupted := ctx.Err()
	var logDetail string
	switch {
	case interrupted != nil:
		if *runErr == nil {
			*runErr = interrupted
		}
	case *runErr != nil:
		friendlyMsg, detail := formatOrganizeFailure(loc, *runErr)
		m.cfg.LastOrganizeError = friendlyMsg
		m.cfg.LastOrganizeErrorDetail = detail
		m.retryAfter = now.Add(earlyOrganizeCooldown)
		logDetail = detail
		if logDetail == "" {
			logDetail = friendlyMsg
		}
		if manual {
			*runErr = errors.New(friendlyMsg)
		}
	case !res.Skipped:
		m.retryAfter = time.Time{}
		m.hasPendingBacklog = res.HasMore
		if scannedAt != "" {
			m.cfg.LastScannedCreatedAt = scannedAt
		}
		m.cfg.LastOrganizedAt = now.UTC().Format(time.RFC3339)
		m.cfg.LastOrganizeError = ""
		m.cfg.LastOrganizeErrorDetail = ""
		m.cfg.RecentlyUpdatedIDs = updated
		res.UpdatedIDs = updated
		res.UpdatedProfileIDs = updatedProfiles
		res.LoopsAdded = loopsAdded
		res.LoopsUpdated = loopsUpdated
		res.LoopsClosed = loopsClosed
		res.ProactiveSent = sentSay
		summary := formatOrganizeSummary(loc, res.ScannedTopics, len(updated), len(updatedProfiles), loopsAdded, loopsUpdated, loopsClosed, sentSay)
		m.cfg.LastOrganizeSummary = summary
		res.Summary = summary
	}
	if interrupted == nil && !res.Skipped {
		_ = m.saveConfigLocked()
	}
	m.mu.Unlock()
	if interrupted != nil {
		applog.Info("companion", "organize_interrupted", "elapsed", now.Sub(start), "err", interrupted)
	} else if *runErr != nil && !manual {
		applog.Warn("companion", "auto_organize_failed", "elapsed", now.Sub(start), "err", logDetail)
	}
	m.publishUpdated(context.Background())
}

func sortedMapKeys(src map[string]bool) []string {
	out := make([]string, 0, len(src))
	for id := range src {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func (m *Manager) loadOrganizeDelta(ctx context.Context, cfg Config, manual bool) ([]store.RecentCrossTopicMessage, time.Time, bool, error) {
	var since time.Time
	if cfg.LastScannedCreatedAt != "" {
		since, _ = time.Parse(time.RFC3339Nano, cfg.LastScannedCreatedAt)
	}
	deltaMsgs, err := m.store.ListRecentPublicMessagesSince(ctx, since, maxDeltaMsgs)
	if err != nil {
		return nil, since, false, err
	}
	// If manual run has zero delta since watermark, look back at the latest 25 messages across topics.
	if len(deltaMsgs) == 0 && manual {
		deltaMsgs, err = m.store.ListRecentPublicMessagesSince(ctx, time.Time{}, 25)
		if err != nil {
			return nil, since, false, err
		}
		return deltaMsgs, since, true, nil
	}
	return deltaMsgs, since, false, nil
}

func (m *Manager) collectLoopTopicMessages(ctx context.Context, loops []OpenLoop) map[string][]store.RecentCrossTopicMessage {
	// Targeted lookup: for every pending open loop bound to a source topic, always fetch
	// the latest 2 finalized public messages from that topic so completion signals never miss.
	loopTopicMsgs := map[string][]store.RecentCrossTopicMessage{}
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		tid := strings.TrimSpace(lp.SourceTopicID)
		if tid == "" {
			continue
		}
		if _, seen := loopTopicMsgs[tid]; seen {
			continue
		}
		if msgs, lErr := m.store.ListLatestPublicMessagesForTopic(ctx, tid, loopSourceTopicMsgLimit); lErr == nil && len(msgs) > 0 {
			loopTopicMsgs[tid] = msgs
		} else {
			loopTopicMsgs[tid] = nil
		}
	}
	return loopTopicMsgs
}

func recentClosedLoops(loops []OpenLoop, lastOrganizedAt string) []OpenLoop {
	since, _ := time.Parse(time.RFC3339, lastOrganizedAt)
	type closedLoop struct {
		loop OpenLoop
		at   time.Time
	}
	var closed []closedLoop
	for _, lp := range loops {
		if lp.Status != "done" {
			continue
		}
		if at, err := time.Parse(time.RFC3339, lp.UpdatedAt); err == nil && !at.Before(since) {
			closed = append(closed, closedLoop{lp, at})
		}
	}
	sort.SliceStable(closed, func(i, j int) bool { return closed[i].at.After(closed[j].at) })
	selected := make([]OpenLoop, 0, min(20, len(closed)))
	for _, item := range closed[:min(20, len(closed))] {
		selected = append(selected, item.loop)
	}
	return selected
}

// organizerLoopSelection mirrors the loops that organizerContext renders: every pending
// (non-done) loop plus the most recently closed ones after the last organize pass (≤20).
// Only those loops enter the organizer prompt, so only their source topics need a lookup.
func organizerLoopSelection(loops []OpenLoop, lastOrganizedAt string) []OpenLoop {
	selected := make([]OpenLoop, 0, len(loops))
	for _, lp := range loops {
		if lp.Status != "done" {
			selected = append(selected, lp)
		}
	}
	return append(selected, recentClosedLoops(loops, lastOrganizedAt)...)
}

// promptSafeLoops returns a copy of loops with source topic titles replaced by the live
// title of an ordinary local topic (friend/group/deleted topics and lookup failures clear
// any stored title). The copy is shared by organizerContext and buildOrganizerPrompts so a
// stored snapshot can never leak a title from a topic outside the allowed scope.
func (m *Manager) promptSafeLoops(ctx context.Context, loops []OpenLoop, lastOrganizedAt string) []OpenLoop {
	if len(loops) == 0 {
		return loops
	}
	selected := organizerLoopSelection(loops, lastOrganizedAt)
	ids := make([]string, 0, len(selected))
	seen := make(map[string]struct{}, len(selected))
	for _, lp := range selected {
		tid := strings.TrimSpace(lp.SourceTopicID)
		if tid == "" {
			continue
		}
		if _, ok := seen[tid]; ok {
			continue
		}
		seen[tid] = struct{}{}
		ids = append(ids, tid)
	}
	trusted, err := m.store.TopicTitlesByIDs(ctx, ids)
	out := make([]OpenLoop, len(loops))
	copy(out, loops)
	for i := range out {
		if strings.TrimSpace(out[i].SourceTopicTitle) == "" {
			continue
		}
		// Only a title proven by a successful batch read may render; on error clear all.
		title := ""
		if err == nil {
			title = trusted[strings.TrimSpace(out[i].SourceTopicID)]
		}
		out[i].SourceTopicTitle = title
	}
	return out
}

func summarizeOrganizeInputs(deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage) (int, time.Time) {
	topicSeen := map[string]bool{}
	var latestEffective time.Time
	for _, dm := range deltaMsgs {
		topicSeen[dm.TopicID] = true
		eff := effectiveMessageTime(dm)
		if eff.After(latestEffective) {
			latestEffective = eff
		}
	}
	for tid, msgs := range loopTopicMsgs {
		if len(msgs) > 0 {
			topicSeen[tid] = true
		}
	}
	return len(topicSeen), latestEffective
}

func (m *Manager) runOrganizerTurn(ctx context.Context, loc i18n.Locale, st organizeRunState, agent store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, since time.Time) error {
	if agent.ID == "" {
		var err error
		agent, err = m.store.GetAgent(ctx, st.cfg.MainAgentID)
		if err != nil {
			return fmt.Errorf("未找到主猫 %q: %w", st.cfg.MainAgentID, err)
		}
	}
	runner, rErr := m.runners.Get(agent.Adapter)
	if rErr != nil {
		return fmt.Errorf("主猫适配器 %q 不可用: %w", agent.Adapter, rErr)
	}

	allAgents, _ := m.store.ListResolvedAgents(ctx)
	lessonsSnap, _ := store.ReadCommonsLessonsSnapshot(ctx, m.store.Path(), maxLessonRecurring, maxLessonRecent)
	// Redact source titles that belong to friend/group topics before building prompts
	// (pending lists, closed-loop context and per-loop sections all render stored titles).
	promptLoops := m.promptSafeLoops(ctx, st.loops, st.cfg.LastOrganizedAt)
	sysPrompt, userPrompt := buildOrganizerPrompts(m.nowFn(), loc, st.cfg, st.mems, promptLoops, allAgents, deltaMsgs, loopTopicMsgs, lessonsSnap)
	m.mu.Lock()
	socialHook := m.socialPromptFn
	m.mu.Unlock()
	if socialHook != nil {
		if extra := strings.TrimSpace(socialHook(ctx, loc)); extra != "" {
			userPrompt += "\n\n" + extra
		}
	}
	userPrompt = organizerContext(loc, st.version, st.startedAt, st.cfg.LastOrganizedAt, promptLoops) + userPrompt

	runCtx, cancel := context.WithTimeout(ctx, organizerTimeout)
	defer cancel()

	var cliEnv map[string]string
	stripEnv := []string{engine.FriendThreadIDEnv, engine.FriendDeviceIDEnv, engine.DeviceThreadIDEnv, engine.DeviceIDEnv}
	var cleanup func()
	if m.engine != nil {
		cliEnv = m.engine.BuildCLISubprocessEnv(st.cfg.TopicID, agent.ID)
		binding, err := m.engine.ResolveTurnAccountBinding(runCtx, agent)
		if err != nil {
			return err
		}
		if binding != nil {
			if cliEnv == nil {
				cliEnv = map[string]string{}
			}
			for k, v := range binding.ExtraEnv {
				cliEnv[k] = v
			}
			stripEnv = append(stripEnv, binding.StripEnv...)
			cleanup = binding.Cleanup
		}
	}
	scopeMsgIDs := map[string]bool{}
	earliest := time.Time{}
	for _, dm := range deltaMsgs {
		if dm.MessageID != "" {
			scopeMsgIDs[dm.MessageID] = true
		}
		if eff := effectiveMessageTime(dm); !eff.IsZero() && (earliest.IsZero() || eff.Before(earliest)) {
			earliest = eff
		}
	}
	for _, msgs := range loopTopicMsgs {
		for _, dm := range msgs {
			if dm.MessageID != "" {
				scopeMsgIDs[dm.MessageID] = true
			}
			if eff := effectiveMessageTime(dm); !eff.IsZero() && (earliest.IsZero() || eff.Before(earliest)) {
				earliest = eff
			}
		}
	}
	evidenceSince := since
	if evidenceSince.IsZero() {
		evidenceSince = earliest
	}
	m.mu.Lock()
	m.organizeScopeMsgIDs = scopeMsgIDs
	m.organizeScopeSince = evidenceSince
	m.organizeScopeActive = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.organizeScopeActive = false
		m.organizeScopeMsgIDs = nil
		m.organizeScopeSince = time.Time{}
		m.mu.Unlock()
	}()
	if cleanup != nil {
		defer cleanup()
	}

	cwd := os.TempDir()
	if home, hErr := os.UserHomeDir(); hErr == nil && home != "" {
		cwd = home
	}
	handle, err := runner.Run(runCtx, runtime.RunRequest{
		AgentID:         agent.ID,
		Model:           agent.Model,
		ReasoningEffort: organizerReasoningEffort(agent.ReasoningEffort),
		SystemPrompt:    sysPrompt,
		Prompt:          userPrompt,
		Cwd:             cwd,
		Env:             cliEnv,
		StripEnv:        stripEnv,
	})
	if err != nil {
		m.reportOrganizerAuthFailure(agent, err)
		return err
	}
	if err := organizerResult(runCtx, handle.Events()); err != nil {
		m.reportOrganizerAuthFailure(agent, err)
		return err
	}
	if m.engine != nil {
		m.engine.ReportTurnSuccess(agent)
	}
	return nil
}

// organizerReasoningEffort caps background organizer runs at "medium" so a main cat
// configured with high/xhigh/max does not burn top-tier reasoning every periodic pass,
// while preserving lighter explicit settings (off/none/minimal/low).
func organizerReasoningEffort(configured string) string {
	switch strings.ToLower(strings.TrimSpace(configured)) {
	case "off", "none", "minimal", "low":
		return strings.ToLower(strings.TrimSpace(configured))
	default:
		return "medium"
	}
}

func (m *Manager) reportOrganizerAuthFailure(agent store.Agent, err error) {
	if m.engine == nil || err == nil {
		return
	}
	cls := engine.ClassifyRuntimeError(err, "")
	if cls.Kind == engine.ErrorKindAuth {
		m.engine.ReportAuthFailure(agent, cls.Summary)
	}
}

func effectiveMessageTime(dm store.RecentCrossTopicMessage) time.Time {
	if !dm.EffectiveAt.IsZero() {
		return dm.EffectiveAt
	}
	if !dm.UpdatedAt.IsZero() {
		return dm.UpdatedAt
	}
	return dm.CreatedAt
}

func pluralEn(n int, singular, plural string) string {
	if n == 1 {
		return singular
	}
	return plural
}

func formatOrganizeSummary(loc i18n.Locale, scannedTopics, updatedMemories, updatedProfiles, loopsAdded, loopsUpdated, loopsClosed int, proactiveSent bool) string {
	if i18n.IsEnglish(loc) {
		parts := []string{
			fmt.Sprintf("Scanned %d %s", scannedTopics, pluralEn(scannedTopics, "topic", "topics")),
			fmt.Sprintf("updated %d %s", updatedMemories, pluralEn(updatedMemories, "memory", "memories")),
		}
		if updatedProfiles > 0 {
			parts = append(parts, fmt.Sprintf("updated %d %s", updatedProfiles, pluralEn(updatedProfiles, "profile", "profiles")))
		}
		if loopsClosed > 0 {
			parts = append(parts, fmt.Sprintf("closed %d %s", loopsClosed, pluralEn(loopsClosed, "follow-up", "follow-ups")))
		}
		if loopsUpdated > 0 {
			parts = append(parts, fmt.Sprintf("updated %d %s", loopsUpdated, pluralEn(loopsUpdated, "follow-up", "follow-ups")))
		}
		if loopsAdded > 0 {
			parts = append(parts, fmt.Sprintf("added %d %s", loopsAdded, pluralEn(loopsAdded, "follow-up", "follow-ups")))
		}
		if proactiveSent {
			parts = append(parts, "1 proactive check-in")
		}
		return strings.Join(parts, " · ")
	}
	parts := []string{
		fmt.Sprintf("扫描 %d 个话题", scannedTopics),
		fmt.Sprintf("更新 %d 条记忆", updatedMemories),
	}
	if updatedProfiles > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 份画像", updatedProfiles))
	}
	if loopsClosed > 0 {
		parts = append(parts, fmt.Sprintf("闭环 %d 条挂念", loopsClosed))
	}
	if loopsUpdated > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 条挂念", loopsUpdated))
	}
	if loopsAdded > 0 {
		parts = append(parts, fmt.Sprintf("新增 %d 条挂念", loopsAdded))
	}
	if proactiveSent {
		parts = append(parts, "主动开口 1 次")
	}
	return strings.Join(parts, " · ")
}

func organizerSnippet(s string) string {
	s = strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
	n := utf8.RuneCountInString(s)
	if n <= maxMsgSnippetRunes {
		return s
	}
	const head = maxMsgSnippetRunes / 3
	var pos, end int
	for i := range s {
		if pos == head {
			end = i
		}
		if pos == n-(maxMsgSnippetRunes-head-1) {
			return strings.TrimSpace(s[:end]) + "…" + strings.TrimSpace(s[i:])
		}
		pos++
	}
	return s
}

func organizerContext(loc i18n.Locale, version string, startedAt time.Time, last string, loops []OpenLoop) string {
	var b strings.Builder
	label := func(zh, en string) string {
		if i18n.IsEnglish(loc) {
			return en
		}
		return zh
	}
	if version != "" {
		fmt.Fprintln(&b, label("本机版本", "Local version"), version)
	}
	if !startedAt.IsZero() {
		fmt.Fprintln(&b, label("服务启动时间（不代表已部署或验证）", "Service started (does not prove deployment or verification)"), startedAt.Format(time.RFC3339))
	}
	if closed := recentClosedLoops(loops, last); len(closed) > 0 {
		fmt.Fprintln(&b, label("近期已关闭，除非明确提出新要求，否则不要重建", "Recently closed. Do not recreate without an explicit new request."))
		for _, lp := range closed {
			fmt.Fprintf(&b, "- %s [%s %s] %s\n", lp.ID, lp.SourceTopicID, lp.SourceTopicTitle, lp.Title)
		}
	}
	return b.String()
}

func organizerResult(ctx context.Context, events <-chan runtime.Event) error {
	var runErr error
	for ev := range events {
		if ev.Kind == runtime.EventError && ev.Err != "" {
			runErr = errors.New(ev.Err)
		}
	}
	if err := ctx.Err(); err != nil {
		if runErr != nil {
			return fmt.Errorf("%s: %w", runErr.Error(), err)
		}
		return err
	}
	return runErr
}
