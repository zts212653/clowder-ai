package companion

import (
	"context"
	"errors"
	"fmt"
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
	loops := m.cloneLoopsLocked()
	pendingCaptures := m.pendingCaptureCountLocked()
	_, startedAt := m.runtimeInfoLocked()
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

type organizeRunState struct {
	start     time.Time
	version   string
	startedAt time.Time
	cfg       Config
	mems      []Memory
	loops     []OpenLoop
	captures  []Capture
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

	var (
		scannedAt          string
		digestedCaptureIDs []string
		extCLIScannedAt    string
		turnStats          organizerTurnStats
	)
	defer func() {
		m.finishOrganizeRun(ctx, manual, loc, st.start, scannedAt, digestedCaptureIDs, extCLIScannedAt, turnStats, &res, &runErr)
	}()

	deltaMsgs, since, usedManualFallback, err := m.loadOrganizeDelta(ctx, st.cfg, manual)
	if err != nil {
		runErr = err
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

	stats, err := m.runOrganizerTurn(ctx, loc, st, mainAgent, deltaMsgs, loopTopicMsgs, pendingCaptures, extSessions, since)
	turnStats = stats
	if err != nil {
		runErr = err
		return OrganizeResult{}, err
	}

	if len(pendingCaptures) > 0 {
		digestedCaptureIDs = make([]string, len(pendingCaptures))
		for i, c := range pendingCaptures {
			digestedCaptureIDs[i] = c.ID
		}
	}
	if !latestExtAt.IsZero() {
		extCLIScannedAt = latestExtAt.UTC().Format(time.RFC3339Nano)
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
	version, startedAt := m.runtimeInfoLocked()
	return organizeRunState{
		start:     m.nowFn(),
		version:   version,
		startedAt: startedAt,
		cfg:       m.cfg,
		mems:      m.cloneMemoriesLocked(),
		loops:     m.cloneLoopsLocked(),
		captures:  m.cloneCapturesLocked(),
	}, OrganizeResult{}, true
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

func (m *Manager) isOrganizingLocked() bool {
	return m.organizing
}

func (m *Manager) recordRunMemoryUpdatedLocked(id string) {
	if !m.organizing {
		return
	}
	if m.runUpdatedID == nil {
		m.runUpdatedID = map[string]bool{}
	}
	m.runUpdatedID[id] = true
}

func (m *Manager) recordRunLoopAddedLocked() {
	if m.organizing {
		m.runLoopsAdded++
	}
}

func (m *Manager) recordLoopRunChangeLocked(lp OpenLoop, prevStatus string) {
	if !m.organizing {
		return
	}
	if lp.Status == "done" && prevStatus != "done" {
		if m.runLoopsClosed == nil {
			m.runLoopsClosed = map[string]bool{}
		}
		m.runLoopsClosed[lp.ID] = true
		delete(m.runLoopsUpdated, lp.ID)
	} else if !m.runLoopsClosed[lp.ID] {
		if m.runLoopsUpdated == nil {
			m.runLoopsUpdated = map[string]bool{}
		}
		m.runLoopsUpdated[lp.ID] = true
	}
}

func (m *Manager) recordRunProactiveSentLocked() {
	if m.organizing {
		m.runSentSay = true
	}
}

// RecordAgentProfileUpdated records a member profile update performed by an agent
// during an active organize pass so organize summaries accurately reflect profile writes.
func (m *Manager) RecordAgentProfileUpdated(agentID string) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return
	}
	m.mu.Lock()
	if m.organizing {
		if m.runUpdatedProfileID == nil {
			m.runUpdatedProfileID = map[string]bool{}
		}
		m.runUpdatedProfileID[agentID] = true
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

func (m *Manager) finishOrganizeRun(ctx context.Context, manual bool, loc i18n.Locale, start time.Time, scannedAt string, digestedCaptureIDs []string, extCLIScannedAt string, turnStats organizerTurnStats, res *OrganizeResult, runErr *error) {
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
	if turnStats.SessionID != "" {
		m.cfg.IgnoredExternalCLISessionIDs = recordIgnoredExternalSessionID(m.cfg.IgnoredExternalCLISessionIDs, turnStats.SessionID)
	}
	interrupted := ctx.Err()
	var (
		logDetail string
		backoff   time.Duration
		failures  int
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
		var (
			digestedCount   int
			commitCaptures  = func() {}
			rollbackCapture = func() {}
		)
		if len(digestedCaptureIDs) > 0 {
			var err error
			digestedCount, commitCaptures, rollbackCapture, err = m.stageDigestedCapturesLocked(digestedCaptureIDs, now)
			if err != nil {
				persistErr := fmt.Errorf("保存见闻消化状态失败: %w", err)
				_, logDetail, backoff, failures = m.recordOrganizeFailureLocked(loc, now, manual, persistErr)
				*runErr = persistErr
				*res = OrganizeResult{}
				_ = m.saveConfigLocked()
				break
			}
		}
		nextCfg := m.cfg
		if scannedAt != "" {
			nextCfg.LastScannedCreatedAt = scannedAt
		}
		if extCLIScannedAt != "" {
			nextCfg.LastExternalCLIScannedAt = extCLIScannedAt
		}
		nextCfg.LastOrganizedAt = now.UTC().Format(time.RFC3339)
		nextCfg.LastOrganizeError = ""
		nextCfg.LastOrganizeErrorDetail = ""
		nextCfg.RecentlyUpdatedIDs = updated
		summary := formatOrganizeSummary(loc, res.ScannedTopics, digestedCount, res.ScannedExternalCLI, len(updated), len(updatedProfiles), loopsAdded, loopsUpdated, loopsClosed, sentSay)
		nextCfg.LastOrganizeSummary = summary
		if err := atomicWriteJSON(m.configPath(), nextCfg); err != nil {
			persistErr := fmt.Errorf("保存主猫整理状态失败: %w", err)
			_, logDetail, backoff, failures = m.recordOrganizeFailureLocked(loc, now, manual, persistErr)
			// Keeping captures pending in memory avoids silently dropping progress; attempt restore.
			rollbackCapture()
			*runErr = persistErr
			*res = OrganizeResult{}
			break
		}
		commitCaptures()
		m.cfg = nextCfg
		m.resetRetryBackoffLocked()
		m.hasPendingBacklog = res.HasMore
		res.DigestedCaptures = digestedCount
		res.UpdatedIDs = updated
		res.UpdatedProfileIDs = updatedProfiles
		res.LoopsAdded = loopsAdded
		res.LoopsUpdated = loopsUpdated
		res.LoopsClosed = loopsClosed
		res.ProactiveSent = sentSay
		res.Summary = summary
		m.recordOrganizeRunLocked(newOrganizeRun(now, *res), manual)
	case manual: // nothing to go through, but the user asked for it
		m.recordOrganizeRunLocked(newOrganizeRun(now, *res), true)
	}
	if interrupted == nil && (*runErr != nil || (res.Skipped && turnStats.SessionID != "")) {
		_ = m.saveConfigLocked()
	}
	m.mu.Unlock()
	if interrupted != nil {
		applog.Info("companion", "organize_interrupted", "elapsed", now.Sub(start), "err", interrupted)
	} else if *runErr != nil && !manual {
		applog.Warn("companion", "auto_organize_failed",
			"elapsed", now.Sub(start),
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
	if !m.organizeScopeActive {
		return nil, time.Time{}, false
	}
	ids := make(map[string]bool, len(m.organizeScopeMsgIDs))
	for id := range m.organizeScopeMsgIDs {
		ids[id] = true
	}
	return ids, m.organizeScopeSince, true
}

func (m *Manager) enterOrganizeScope(msgIDs map[string]bool, since time.Time) func() {
	m.mu.Lock()
	m.organizeScopeMsgIDs = msgIDs
	m.organizeScopeSince = since
	m.organizeScopeActive = true
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		m.organizeScopeActive = false
		m.organizeScopeMsgIDs = nil
		m.organizeScopeSince = time.Time{}
		m.mu.Unlock()
	}
}
