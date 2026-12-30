package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// QueueHandoff records an explicit handoff / parallel action on the sender's currently
// active public or same-topic DM turn so it fires deterministically on turn completion
// regardless of trailing prose or segment splits (`$CLOWDER_BIN handoff`). Repeated calls
// in the same turn accumulate into a parallel dispatch while preserving per-target goals
// and efforts. Cross-topic DM turns remain isolated and cannot trigger a public handoff.
func (e *Engine) QueueHandoff(ctx context.Context, in QueueHandoffInput) (QueueHandoffResult, error) {
	tp, err := e.store.GetTopic(ctx, strings.TrimSpace(in.TopicID))
	if err != nil {
		return QueueHandoffResult{}, err
	}
	if tp.Archived {
		return QueueHandoffResult{}, errors.New("话题已归档，无法交接")
	}
	if err := store.CheckMaxRunes("title", in.Title, store.MaxTitleRunes); err != nil {
		return QueueHandoffResult{}, err
	}
	if err := store.CheckMaxRunes("goal", in.Goal, store.MaxPromptRunes); err != nil {
		return QueueHandoffResult{}, err
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return QueueHandoffResult{}, err
	}
	fromID := resolveSingleAgent(in.FromAgentID, agents)
	if fromID == "" {
		return QueueHandoffResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
	}

	var rawTargets []string
	for _, item := range in.Targets {
		for _, part := range strings.Split(item, ",") {
			if p := strings.TrimSpace(part); p != "" {
				rawTargets = append(rawTargets, p)
			}
		}
	}
	loc := e.resolvedLocale(ctx)
	targets, err := resolveHandoffTargets(rawTargets, fromID, agents, loc)
	if err != nil {
		applog.Warn("engine", "handoff.reject",
			"topic", applog.ShortID(tp.ID),
			"from", fromID,
			"rawTargets", strings.Join(rawTargets, ","),
			"err", err.Error(),
		)
		return QueueHandoffResult{}, err
	}
	if _, exhausted := splitExhausted(targets, agents); len(exhausted) > 0 {
		return QueueHandoffResult{}, quotaExhaustedDelegationError(exhausted, loc)
	}

	actionKind := "handoff"
	if in.Parallel || len(targets) > 1 {
		actionKind = "parallel"
	} else {
		targets = targets[:1]
	}

	rawThen := strings.TrimSpace(in.ThenNotify)
	thenExplicit := rawThen != ""
	resolvedThen := ""
	if thenExplicit {
		if strings.EqualFold(rawThen, "human") {
			resolvedThen = "human"
		} else if id := resolveSingleAgent(rawThen, agents); id != "" {
			resolvedThen = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	}

	effort, err := e.validateHandoffEffort(in.Effort, targets, agents)
	if err != nil {
		return QueueHandoffResult{}, err
	}

	incoming := store.ActionIntent{
		Action:     actionKind,
		Targets:    targets,
		Goal:       strings.TrimSpace(in.Goal),
		Effort:     effort,
		ThenNotify: resolvedThen,
		Title:      strings.TrimSpace(in.Title),
	}

	e.mu.Lock()
	s := e.slots[slotKey{topicID: tp.ID, agentID: fromID}]
	if s == nil || !s.busy {
		hasRemote := len(e.remoteSlots[slotKey{topicID: tp.ID, agentID: fromID}]) > 0
		e.mu.Unlock()
		if hasRemote {
			inCopy := in
			inCopy.TopicID = tp.ID
			inCopy.FromAgentID = fromID
			if res, handled, rErr := e.tryQueueHandoffRemote(ctx, inCopy, fromID); handled {
				return res, rErr
			}
		}
		return QueueHandoffResult{}, errNotInActiveTurn
	}
	if s.effectiveChannel() == store.ChannelDM && s.activeCrossTopicDM {
		e.mu.Unlock()
		err := errors.New("跨话题私聊回合不能直接触发本话题公屏交接，请通过 peer send --topic <原话题ID> 回复对方")
		if i18n.IsEnglish(loc) {
			err = errors.New("cross-topic DM turns cannot trigger a public handoff in this topic; reply via peer send --topic <originTopicId> instead")
		}
		applog.Warn("engine", "handoff.reject",
			"topic", applog.ShortID(tp.ID),
			"from", fromID,
			"channel", string(store.ChannelDM),
			"crossTopicDM", true,
			"err", err.Error(),
		)
		return QueueHandoffResult{}, err
	}
	activeChannel := s.effectiveChannel()
	if s.pendingArchive != nil {
		e.mu.Unlock()
		return QueueHandoffResult{}, errors.New(i18n.Pick(loc,
			"本轮已安排归档话题，不能再发起交接（如需取消归档请先运行 clowder topic unarchive）",
			"this turn has scheduled topic archiving and cannot queue a handoff (run `clowder topic unarchive` first to cancel)",
		))
	}
	wasExisting := s.pendingAction != nil
	merged, mergedThenExplicit, addedTargets, updatedTargets, mergeErr := mergePendingHandoff(
		fromID, s.pendingAction, s.pendingThenExplicit, incoming, thenExplicit, loc,
	)
	if mergeErr != nil {
		e.mu.Unlock()
		applog.Warn("engine", "handoff.conflict",
			"topic", applog.ShortID(tp.ID),
			"from", fromID,
			"targets", strings.Join(targets, ","),
			"err", mergeErr.Error(),
		)
		return QueueHandoffResult{}, mergeErr
	}
	s.pendingAction = &merged
	s.pendingThenExplicit = mergedThenExplicit
	e.mu.Unlock()

	thenMode := handoffThenMode(merged.ThenNotify, mergedThenExplicit)
	if wasExisting {
		applog.Info("engine", "handoff.merge",
			"topic", applog.ShortID(tp.ID),
			"from", fromID,
			"channel", string(activeChannel),
			"action", merged.Action,
			"added", strings.Join(addedTargets, ","),
			"updated", strings.Join(updatedTargets, ","),
			"targets", strings.Join(merged.Targets, ","),
			"then", merged.ThenNotify,
			"thenMode", thenMode,
		)
	} else {
		applog.Info("engine", "handoff.queue",
			"topic", applog.ShortID(tp.ID),
			"from", fromID,
			"channel", string(activeChannel),
			"action", merged.Action,
			"targets", strings.Join(merged.Targets, ","),
			"then", merged.ThenNotify,
			"thenMode", thenMode,
		)
	}

	return QueueHandoffResult{
		FromAgentID:    fromID,
		Action:         merged,
		AddedTargets:   addedTargets,
		UpdatedTargets: updatedTargets,
	}, nil
}

func formatThenLabel(id string) string {
	if strings.EqualFold(id, "human") {
		return "human"
	}
	return "@" + id
}

func handoffThenMode(thenNotify string, explicit bool) string {
	norm := strings.TrimSpace(thenNotify)
	switch {
	case strings.EqualFold(norm, "human"):
		return "human"
	case norm == "":
		return "none"
	case explicit:
		return "explicit"
	default:
		return "default_sender"
	}
}

func explicitThenValue(act *store.ActionIntent, explicit bool) string {
	if act == nil || !explicit {
		return ""
	}
	if strings.TrimSpace(act.ThenNotify) == "" {
		return "human"
	}
	return strings.TrimSpace(act.ThenNotify)
}

func actionToDispatches(act *store.ActionIntent) []store.ActionDispatch {
	if act == nil {
		return nil
	}
	if len(act.Dispatches) > 0 {
		out := make([]store.ActionDispatch, len(act.Dispatches))
		copy(out, act.Dispatches)
		return out
	}
	out := make([]store.ActionDispatch, 0, len(act.Targets))
	for _, t := range act.Targets {
		out = append(out, store.ActionDispatch{
			Target: t,
			Goal:   act.Goal,
			Effort: act.Effort,
		})
	}
	return out
}

func mergePendingHandoff(
	fromID string,
	existing *store.ActionIntent,
	existingThenExplicit bool,
	incoming store.ActionIntent,
	incomingThenExplicit bool,
	loc i18n.Locale,
) (merged store.ActionIntent, mergedThenExplicit bool, addedTargets []string, updatedTargets []string, err error) {
	dispatches := actionToDispatches(existing)
	idxByTarget := make(map[string]int, len(dispatches))
	for i, d := range dispatches {
		idxByTarget[d.Target] = i
	}
	for _, t := range incoming.Targets {
		if idx, ok := idxByTarget[t]; ok {
			dispatches[idx].Goal = incoming.Goal
			dispatches[idx].Effort = incoming.Effort
			updatedTargets = append(updatedTargets, t)
		} else {
			idxByTarget[t] = len(dispatches)
			dispatches = append(dispatches, store.ActionDispatch{
				Target: t,
				Goal:   incoming.Goal,
				Effort: incoming.Effort,
			})
			addedTargets = append(addedTargets, t)
		}
	}

	actionKind := "handoff"
	if len(dispatches) > 1 || (existing != nil && existing.Action == "parallel") || incoming.Action == "parallel" {
		actionKind = "parallel"
	}

	existingThen := explicitThenValue(existing, existingThenExplicit)
	incomingThen := ""
	if incomingThenExplicit {
		incomingThen = strings.TrimSpace(incoming.ThenNotify)
		if incomingThen == "" {
			incomingThen = "human"
		}
	}

	var mergedThen string
	switch {
	case existingThen != "" && incomingThen != "" && existingThen != incomingThen:
		if len(dispatches) > 1 {
			if i18n.IsEnglish(loc) {
				return store.ActionIntent{}, false, nil, nil, fmt.Errorf("conflicting --then targets in the same turn: already queued %q, cannot change to %q", existingThen, incomingThen)
			}
			return store.ActionIntent{}, false, nil, nil, fmt.Errorf("本轮已登记交接汇总人 %s，与本次 --then %s 冲突；请保持一致", formatThenLabel(existingThen), formatThenLabel(incomingThen))
		}
		mergedThen = incomingThen
		mergedThenExplicit = true
	case incomingThen != "":
		mergedThen = incomingThen
		mergedThenExplicit = true
	case existingThen != "":
		mergedThen = existingThen
		mergedThenExplicit = true
	}

	if actionKind == "handoff" && len(dispatches) == 1 && mergedThen != "" && mergedThen != "human" && mergedThen == dispatches[0].Target {
		return store.ActionIntent{}, false, nil, nil, errors.New("单棒交接的 --then 不能指向目标成员自己")
	}

	if actionKind == "parallel" && mergedThen == "" {
		if strings.TrimSpace(fromID) != "" {
			mergedThen = strings.TrimSpace(fromID)
		} else {
			mergedThen = "human"
		}
	} else if actionKind == "handoff" && strings.EqualFold(mergedThen, "human") {
		mergedThen = ""
	}

	title := ""
	if existing != nil {
		title = existing.Title
	}
	if incoming.Title != "" {
		title = incoming.Title
	}

	targets := make([]string, len(dispatches))
	sameGoal, sameEffort := true, true
	for i, d := range dispatches {
		targets[i] = d.Target
		if i > 0 {
			if d.Goal != dispatches[0].Goal {
				sameGoal = false
			}
			if d.Effort != dispatches[0].Effort {
				sameEffort = false
			}
		}
	}

	merged = store.ActionIntent{
		Action:     actionKind,
		Targets:    targets,
		ThenNotify: mergedThen,
		Title:      title,
	}
	if len(dispatches) == 1 || (sameGoal && sameEffort) {
		merged.Goal = dispatches[0].Goal
		merged.Effort = dispatches[0].Effort
	} else {
		merged.Dispatches = dispatches
		if sameEffort {
			merged.Effort = dispatches[0].Effort
		}
	}
	return merged, mergedThenExplicit, addedTargets, updatedTargets, nil
}

func (e *Engine) supportedEffortLevelsForAgent(ag store.Agent) []string {
	e.hooks.mu.RLock()
	resolver := e.hooks.turns.effortLevels
	e.hooks.mu.RUnlock()
	if resolver != nil {
		// The resolver already applies adapter defaults. An empty result can mean
		// that the selected model explicitly disallows effort overrides.
		return resolver(ag)
	}
	if spec, ok := runtime.FindSpec(ag.Adapter); ok && len(spec.DefaultEffortLevels) > 0 {
		return spec.DefaultEffortLevels
	}
	return nil
}

func knownEffortLevels() []string {
	seen := map[string]bool{}
	var out []string
	for _, spec := range runtime.AllSpecs() {
		for _, lv := range spec.DefaultEffortLevels {
			norm := strings.ToLower(strings.TrimSpace(lv))
			if norm == "" || seen[norm] {
				continue
			}
			seen[norm] = true
			out = append(out, norm)
		}
	}
	return out
}

func matchAllowedEffort(effort string, allowed []string) (string, bool) {
	for _, lv := range allowed {
		if strings.EqualFold(strings.TrimSpace(lv), effort) {
			return strings.TrimSpace(lv), true
		}
	}
	return "", false
}

func (e *Engine) validateHandoffEffort(raw string, targetIDs []string, agents []store.Agent) (string, error) {
	effort := strings.TrimSpace(raw)
	if effort == "" {
		return "", nil
	}
	byID := make(map[string]store.Agent, len(agents))
	for _, ag := range agents {
		byID[ag.ID] = ag
	}
	var canonical string
	effortUnion := knownEffortLevels()
	for _, tid := range targetIDs {
		ag, ok := byID[tid]
		if !ok {
			continue
		}
		levels := e.supportedEffortLevelsForAgent(ag)
		if len(levels) > 0 {
			matched, ok := matchAllowedEffort(effort, levels)
			if !ok {
				return "", fmt.Errorf("invalid handoff effort %q for agent %q (allowed: %s)", raw, ag.ID, strings.Join(levels, ", "))
			}
			if canonical == "" {
				canonical = matched
			}
			continue
		}
		if _, isBuiltin := runtime.FindSpec(ag.Adapter); isBuiltin {
			return "", fmt.Errorf("agent %q (adapter %q) does not support effort overrides", ag.ID, ag.Adapter)
		}
		// Non-registered adapters (e.g. mock test stubs) validate against
		// the union of effort levels declared across runtime.AllSpecs().
		matched, ok := matchAllowedEffort(effort, effortUnion)
		if !ok {
			return "", fmt.Errorf("invalid handoff effort %q (allowed: %s)", raw, strings.Join(effortUnion, ", "))
		}
		if canonical == "" {
			canonical = matched
		}
	}
	if canonical == "" {
		canonical = strings.ToLower(effort)
	}
	return canonical, nil
}
