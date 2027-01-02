package companion

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	organizerTickEvery        = 2 * time.Minute
	organizerTimeout          = 12 * time.Minute
	maxDeltaMsgs              = 40
	backlogTriggerMsgs        = 30
	earlyOrganizeCooldown     = 30 * time.Minute
	maxOrganizeFailureBackoff = 4 * time.Hour
	loopSourceSettleWindow    = 8 * time.Minute
	loopSourceTopicMsgLimit   = 2
	maxMsgSnippetRunes        = 420
	maxLessonRecurring        = 8
	maxLessonRecent           = 8
	maxLessonFieldRunes       = 140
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
	_, startedAt := m.runtimeInfoLocked()
	busy := m.activeRun != nil || now.Before(m.retryAfter)
	hasBacklog := m.hasPendingBacklog
	m.mu.Unlock()

	if busy || !cfg.AutoOrganize {
		return
	}
	loops := m.loops.clone()
	pendingCaptures := m.captures.pendingCount()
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
	hasExternalCLI := false
	if pendingCount == 0 && !dueLoop && pendingCaptures == 0 && (intervalDue || hasBacklog) && cfg.ScanExternalCLIEnabled() {
		hasExternalCLI = m.hasNewExternalCLISessions(ctx, cfg, now)
	}
	if pendingCount == 0 && !dueLoop && pendingCaptures == 0 && !hasExternalCLI {
		if hasBacklog {
			m.mu.Lock()
			m.hasPendingBacklog = false
			m.mu.Unlock()
		}
		// Zero-cost skip when there is no new public message, no due open loop, and no pending external input.
		return
	}
	if !intervalDue {
		dueTriggered := dueLoop && cooldownOK
		captureTriggered := pendingCaptures > 0 && cooldownOK
		backlogTriggered := pendingCount >= backlogTriggerMsgs && cooldownOK
		continueBacklog := hasBacklog && (pendingCount > 0 || pendingCaptures > 0 || hasExternalCLI)
		restartTriggered := restarted && cooldownOK && pendingCount > 0 && slices.ContainsFunc(loops, func(lp OpenLoop) bool { return lp.Status != "done" })
		if !restartTriggered && !dueTriggered && !captureTriggered && !backlogTriggered && !continueBacklog {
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

// A pass owns its inputs, progress and result. Manager publishes it only during
// OrganizeNow so CLI writes and evidence checks can join the pass under m.mu.
type organizeRunState struct {
	start                      time.Time
	version                    string
	startedAt                  time.Time
	cfg                        Config
	mems                       []Memory
	loops                      []OpenLoop
	captures                   []Capture
	scannedAt, extCLIScannedAt string
	digestedCaptureIDs         []string
	stats                      organizerTurnStats

	// Also accessed by CLI handlers under m.mu. A non-nil, even empty,
	// evidence set restricts writes to the current runner's sampled inputs.
	scopeIDs                  map[string]bool
	scopeSince                time.Time
	memoryIDs, profileIDs     map[string]bool
	loopsAdded                int
	loopsUpdated, loopsClosed map[string]bool
	sentSay                   bool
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

	st, skipRes := m.beginOrganizeRun(manual)
	if st == nil {
		return skipRes, nil
	}
	loc := m.resolvedLocale(ctx)
	defer m.finishOrganizeRun(ctx, manual, loc, st, &res, &runErr)
	m.publishUpdated(ctx)

	deltaMsgs, since, usedManualFallback, err := m.loadOrganizeDelta(ctx, st.cfg, manual)
	if err != nil {
		return OrganizeResult{}, err
	}
	pendingCaptures, hasMoreCaptures := selectPendingCaptureBatch(st.captures, CaptureBatchLimit)
	extSessions, latestExtAt, hasMoreExtCLI := m.collectExternalCLISessions(ctx, st.cfg, st.start, MaxExternalCLISessionsPerRun)
	if len(deltaMsgs) == 0 && !hasDuePendingLoop(st.loops, m.nowFn()) && len(pendingCaptures) == 0 && len(extSessions) == 0 {
		res = OrganizeResult{Skipped: true, SkipReason: i18n.Pick(loc, "暂无新对话、到期挂念或待消化线索", "No new conversations, due follow-ups, or pending inputs")}
		return res, nil
	}

	loopTopicMsgs := m.collectLoopTopicMessages(ctx, st.loops)
	scannedTopics, latestDelta := summarizeOrganizeInputs(deltaMsgs, loopTopicMsgs)
	res.Ran = true
	res.ScannedTopics = scannedTopics
	res.ScannedMsgs = len(deltaMsgs)
	res.ScannedExternalCLI = len(extSessions)

	st.stats, err = m.runOrganizerTurn(ctx, loc, st, mainAgent, deltaMsgs, loopTopicMsgs, pendingCaptures, extSessions, since)
	if err != nil {
		return OrganizeResult{}, err
	}

	if len(pendingCaptures) > 0 {
		st.digestedCaptureIDs = make([]string, len(pendingCaptures))
		for i, c := range pendingCaptures {
			st.digestedCaptureIDs[i] = c.ID
		}
	}
	if !latestExtAt.IsZero() {
		st.extCLIScannedAt = latestExtAt.UTC().Format(time.RFC3339Nano)
	}
	if hasMoreCaptures || hasMoreExtCLI {
		res.HasMore = true
	}

	newWatermark := since
	if len(deltaMsgs) > 0 && !latestDelta.IsZero() && latestDelta.After(since) {
		newWatermark = latestDelta
	}
	if !usedManualFallback && !since.IsZero() && len(deltaMsgs) >= maxDeltaMsgs && !newWatermark.IsZero() {
		if rem, rErr := m.store.CountCompletedPublicMessagesSince(ctx, newWatermark); rErr == nil && rem > 0 {
			res.HasMore = true
		}
	}
	if len(deltaMsgs) > 0 && !newWatermark.IsZero() && newWatermark.After(since) {
		st.scannedAt = newWatermark.UTC().Format(time.RFC3339Nano)
	}
	return res, nil
}

func (m *Manager) beginOrganizeRun(manual bool) (*organizeRunState, OrganizeResult) {
	m.mu.Lock()
	if m.activeRun != nil {
		m.mu.Unlock()
		return nil, OrganizeResult{Skipped: true, SkipReason: "正在整理中，请稍候"}
	}
	if !manual && m.nowFn().Before(m.retryAfter) {
		m.mu.Unlock()
		return nil, OrganizeResult{Skipped: true}
	}
	version, startedAt := m.runtimeInfoLocked()
	st := &organizeRunState{
		memoryIDs:    map[string]bool{},
		profileIDs:   map[string]bool{},
		loopsUpdated: map[string]bool{},
		loopsClosed:  map[string]bool{},
		start:        m.nowFn(),
		version:      version,
		startedAt:    startedAt,
		cfg:          m.cfg,
		mems:         m.cloneMemoriesLocked(),
	}
	m.activeRun = st
	m.mu.Unlock()

	st.loops = m.loops.clone()
	st.captures = m.captures.clone()
	return st, OrganizeResult{}
}

func (m *Manager) resetRetryBackoffLocked() {
	m.retryAfter = time.Time{}
	m.consecutiveFailures = 0
}

func (m *Manager) clearOrganizeErrorLocked() {
	m.cfg.LastOrganizeError = ""
	m.cfg.LastOrganizeErrorDetail = ""
	m.resetRetryBackoffLocked()
}

func (m *Manager) recordRunMemoryUpdatedLocked(id string) {
	if run := m.activeRun; run != nil {
		run.memoryIDs[id] = true
	}
}

func (m *Manager) recordRunLoopAdded() {
	m.mu.Lock()
	if run := m.activeRun; run != nil {
		run.loopsAdded++
	}
	m.mu.Unlock()
}

func (m *Manager) recordLoopRunChange(lp OpenLoop, prevStatus string) {
	m.mu.Lock()
	if run := m.activeRun; run != nil {
		if lp.Status == "done" && prevStatus != "done" {
			run.loopsClosed[lp.ID] = true
			delete(run.loopsUpdated, lp.ID)
		} else if !run.loopsClosed[lp.ID] {
			run.loopsUpdated[lp.ID] = true
		}
	}
	m.mu.Unlock()
}

func (m *Manager) recordRunProactiveSentLocked() {
	if run := m.activeRun; run != nil {
		run.sentSay = true
	}
}

// RecordAgentProfileUpdated records a member profile update during the active pass.
func (m *Manager) RecordAgentProfileUpdated(agentID string) {
	agentID = strings.TrimSpace(agentID)
	m.mu.Lock()
	if run := m.activeRun; run != nil && agentID != "" {
		run.profileIDs[agentID] = true
	}
	m.mu.Unlock()
}

func (m *Manager) scheduleRetryBackoffLocked(now time.Time, manual bool) (time.Duration, int) {
	if manual {
		m.consecutiveFailures = 1
	} else {
		m.consecutiveFailures++
	}
	backoff := earlyOrganizeCooldown
	for i := 1; i < m.consecutiveFailures && backoff < maxOrganizeFailureBackoff; i++ {
		backoff *= 2
	}
	if backoff > maxOrganizeFailureBackoff {
		backoff = maxOrganizeFailureBackoff
	}
	m.retryAfter = now.Add(backoff)
	return backoff, m.consecutiveFailures
}

func (m *Manager) recordOrganizeFailureLocked(loc i18n.Locale, now time.Time, manual bool, err error) (friendlyMsg, logDetail string, backoff time.Duration, failures int) {
	friendlyMsg, detail := formatOrganizeFailure(loc, err)
	m.cfg.LastOrganizeError = friendlyMsg
	m.cfg.LastOrganizeErrorDetail = detail
	backoff, failures = m.scheduleRetryBackoffLocked(now, manual)
	logDetail = detail
	if logDetail == "" {
		logDetail = friendlyMsg
	}
	return friendlyMsg, logDetail, backoff, failures
}

func (m *Manager) finishOrganizeRun(ctx context.Context, manual bool, loc i18n.Locale, st *organizeRunState, res *OrganizeResult, runErr *error) {
	now := m.nowFn()
	turnStats := st.stats
	m.mu.Lock()
	m.activeRun = nil
	if turnStats.SessionID != "" {
		m.cfg.IgnoredExternalCLISessionIDs = recordIgnoredExternalSessionID(m.cfg.IgnoredExternalCLISessionIDs, turnStats.SessionID)
	}
	interrupted := ctx.Err()
	var (
		logDetail   string
		backoff     time.Duration
		failures    int
		recordRun   *OrganizeRun
		recordForce bool
	)
	switch {
	case interrupted != nil:
		if *runErr == nil {
			*runErr = interrupted
		}
	case *runErr != nil:
		var friendlyMsg string
		friendlyMsg, logDetail, backoff, failures = m.recordOrganizeFailureLocked(loc, now, manual, *runErr)
		if manual {
			*runErr = errors.New(friendlyMsg)
		}
	case !res.Skipped:
		if err := m.commitOrganizeRunLocked(loc, st, res, now); err != nil {
			_, logDetail, backoff, failures = m.recordOrganizeFailureLocked(loc, now, manual, err)
			*runErr = err
			*res = OrganizeResult{}
			break
		}
		m.resetRetryBackoffLocked()
		m.hasPendingBacklog = res.HasMore
		run := newOrganizeRun(now, *res)
		recordRun = &run
		recordForce = manual
	case manual: // nothing to go through, but the user asked for it
		run := newOrganizeRun(now, *res)
		recordRun = &run
		recordForce = true
	}
	if interrupted == nil && (*runErr != nil || (res.Skipped && turnStats.SessionID != "")) {
		_ = m.saveConfigLocked()
	}
	m.mu.Unlock()
	if recordRun != nil {
		m.runs.record(*recordRun, recordForce)
	}
	if interrupted != nil {
		applog.Info("companion", "organize_interrupted", "elapsed", now.Sub(st.start), "err", interrupted)
	} else if *runErr != nil && !manual {
		applog.Warn("companion", "auto_organize_failed",
			"elapsed", now.Sub(st.start),
			"session", applog.ShortID(turnStats.SessionID),
			"toolCalls", turnStats.ToolCalls,
			"scannedMsgs", res.ScannedMsgs,
			"promptRunes", turnStats.PromptRunes,
			"inTok", turnStats.InputTokens,
			"outTok", turnStats.OutputTokens,
			"failures", failures,
			"backoff", backoff,
			"err", logDetail,
		)
	}
	m.publishUpdated(context.Background())
}

func (m *Manager) commitOrganizeRunLocked(loc i18n.Locale, st *organizeRunState, res *OrganizeResult, now time.Time) error {
	digestedIDs, err := m.captures.markDigested(st.digestedCaptureIDs, now)
	if err != nil {
		return fmt.Errorf("保存见闻消化状态失败: %w", err)
	}
	res.DigestedCaptures = len(digestedIDs)
	res.UpdatedIDs = sortedMapKeys(st.memoryIDs)
	res.UpdatedProfileIDs = sortedMapKeys(st.profileIDs)
	res.LoopsAdded = st.loopsAdded
	res.LoopsUpdated = len(st.loopsUpdated)
	res.LoopsClosed = len(st.loopsClosed)
	res.ProactiveSent = st.sentSay
	res.Summary = res.summary(loc)

	next := m.cfg
	if st.scannedAt != "" {
		next.LastScannedCreatedAt = st.scannedAt
	}
	if st.extCLIScannedAt != "" {
		next.LastExternalCLIScannedAt = st.extCLIScannedAt
	}
	next.LastOrganizedAt = now.UTC().Format(time.RFC3339)
	next.LastOrganizeError = ""
	next.LastOrganizeErrorDetail = ""
	next.RecentlyUpdatedIDs = res.UpdatedIDs
	next.LastOrganizeSummary = res.Summary
	if err := commitJSON(m.configPath(), &m.cfg, next); err != nil {
		m.captures.revertDigested(digestedIDs)
		return fmt.Errorf("保存主猫整理状态失败: %w", err)
	}
	return nil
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

// ActiveOrganizeScope reports the exact input message IDs and lower time bound of
// the currently running organizer session; the policy layer treats them as trusted evidence.
func (m *Manager) ActiveOrganizeScope() (map[string]bool, time.Time, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	run := m.activeRun
	if run == nil || run.scopeIDs == nil {
		return nil, time.Time{}, false
	}
	return maps.Clone(run.scopeIDs), run.scopeSince, true
}

func (m *Manager) enterOrganizeScope(msgIDs map[string]bool, since time.Time) func() {
	m.mu.Lock()
	run := m.activeRun
	run.scopeIDs, run.scopeSince = msgIDs, since
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		run.scopeIDs = nil
		m.mu.Unlock()
	}
}
