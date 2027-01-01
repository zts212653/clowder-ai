package companion

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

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

func collectOrganizeEvidenceScope(deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, since time.Time) (map[string]bool, time.Time) {
	scopeMsgIDs := map[string]bool{}
	earliest := time.Time{}
	recordScope := func(msgs []store.RecentCrossTopicMessage) {
		for _, dm := range msgs {
			if dm.MessageID != "" {
				scopeMsgIDs[dm.MessageID] = true
			}
			if eff := effectiveMessageTime(dm); !eff.IsZero() && (earliest.IsZero() || eff.Before(earliest)) {
				earliest = eff
			}
		}
	}
	recordScope(deltaMsgs)
	for _, msgs := range loopTopicMsgs {
		recordScope(msgs)
	}
	evidenceSince := since
	if !earliest.IsZero() && (evidenceSince.IsZero() || earliest.Before(evidenceSince)) {
		evidenceSince = earliest
	}
	return scopeMsgIDs, evidenceSince
}

func (m *Manager) resolveOrganizerTurnEnv(runCtx context.Context, topicID string, agent store.Agent, runner runtime.Runner) (store.Agent, runtime.Runner, map[string]string, []string, func(), error) {
	var cliEnv map[string]string
	stripEnv := []string{engine.FriendThreadIDEnv, engine.FriendDeviceIDEnv, engine.DeviceThreadIDEnv, engine.DeviceIDEnv, "CLOWDER_MESSAGE_ID"}
	var cleanup func()
	if m.engine == nil {
		return agent, runner, cliEnv, stripEnv, cleanup, nil
	}
	cliEnv = m.engine.BuildCLISubprocessEnv(topicID, agent.ID)
	binding, err := m.engine.ResolveTurnAccountBinding(runCtx, agent)
	if err != nil {
		return agent, runner, nil, nil, nil, err
	}
	if binding != nil {
		if binding.Route != nil {
			agent = agent.WithRoute(*binding.Route)
			if nextRunner, rErr := m.runners.Get(agent.Adapter); rErr == nil {
				runner = nextRunner
			}
		}
		if cliEnv == nil {
			cliEnv = map[string]string{}
		}
		for k, v := range binding.ExtraEnv {
			cliEnv[k] = v
		}
		stripEnv = append(stripEnv, binding.StripEnv...)
		cleanup = binding.Cleanup
	}
	return agent, runner, cliEnv, stripEnv, cleanup, nil
}

func (m *Manager) runOrganizerTurn(ctx context.Context, loc i18n.Locale, st organizeRunState, agent store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage, pendingCaptures []Capture, extSessions []ExternalCLISessionSummary, since time.Time) (organizerTurnStats, error) {
	if agent.ID == "" {
		var err error
		agent, err = m.store.GetAgent(ctx, st.cfg.MainAgentID)
		if err != nil {
			return organizerTurnStats{}, fmt.Errorf("未找到主猫 %q: %w", st.cfg.MainAgentID, err)
		}
	}
	runner, rErr := m.runners.Get(agent.Adapter)
	if rErr != nil {
		return organizerTurnStats{}, fmt.Errorf("主猫适配器 %q 不可用: %w", agent.Adapter, rErr)
	}

	allAgents, _ := m.store.ListResolvedAgents(ctx)
	lessonsSnap, _ := store.ReadCommonsLessonsSnapshot(ctx, m.store.Path(), maxLessonRecurring, maxLessonRecent)
	// Redact source titles that belong to friend/group topics before building prompts
	// (pending lists, closed-loop context and per-loop sections all render stored titles).
	promptLoops := m.promptSafeLoops(ctx, st.loops, st.cfg.LastOrganizedAt)
	sysPrompt, userPrompt := buildOrganizerPrompts(m.nowFn(), loc, st.cfg, st.mems, promptLoops, allAgents, deltaMsgs, loopTopicMsgs, pendingCaptures, extSessions, lessonsSnap)
	m.mu.Lock()
	socialHook := m.socialPromptFn
	m.mu.Unlock()
	if socialHook != nil {
		if extra := strings.TrimSpace(socialHook(ctx, loc)); extra != "" {
			userPrompt += "\n\n" + extra
		}
	}
	userPrompt = organizerContext(loc, st.version, st.startedAt, st.cfg.LastOrganizedAt, promptLoops) + userPrompt
	promptRunes := utf8.RuneCountInString(sysPrompt) + utf8.RuneCountInString(userPrompt)

	runCtx, cancel := context.WithTimeout(ctx, organizerTimeout)
	defer cancel()

	agent, runner, cliEnv, stripEnv, cleanup, err := m.resolveOrganizerTurnEnv(runCtx, st.cfg.TopicID, agent, runner)
	if err != nil {
		return organizerTurnStats{PromptRunes: promptRunes}, err
	}
	if cleanup != nil {
		defer cleanup()
	}

	scopeMsgIDs, evidenceSince := collectOrganizeEvidenceScope(deltaMsgs, loopTopicMsgs, since)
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

	rawCwd, err := os.MkdirTemp("", "clowder-companion-organize-*")
	if err != nil {
		return organizerTurnStats{PromptRunes: promptRunes}, fmt.Errorf("companion organize workdir: %w", err)
	}
	defer func() { _ = procutil.RemoveAll(rawCwd) }()
	cwd := rawCwd
	if resolved, rerr := procutil.EvalPath(rawCwd); rerr == nil && resolved != "" {
		cwd = resolved
	}
	handle, err := runner.Run(runCtx, runtime.RunRequest{
		AgentID:         agent.ID,
		Model:           agent.Model,
		ReasoningEffort: organizerReasoningEffort(agent.ReasoningEffort),
		SystemPrompt:    sysPrompt,
		Prompt:          userPrompt,
		Cwd:             cwd,
		IsScratch:       true,
		Env:             cliEnv,
		StripEnv:        stripEnv,
	})
	if err != nil {
		m.reportOrganizerAuthFailure(agent, err)
		return organizerTurnStats{PromptRunes: promptRunes}, err
	}
	stats, err := organizerResult(runCtx, handle.Events())
	stats.PromptRunes = promptRunes
	if err != nil {
		m.reportOrganizerAuthFailure(agent, err)
		return stats, err
	}
	if m.engine != nil {
		m.engine.ReportTurnSuccess(agent)
	}
	return stats, nil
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
