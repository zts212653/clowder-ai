package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// QueueHandoff records an explicit handoff / parallel action on the sender's currently
// active public turn so it fires deterministically on turn completion regardless of
// trailing prose or segment splits (`$CLOWDER_BIN handoff`).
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
	targets := resolveUniqueTargets(rawTargets, fromID, agents)
	if len(targets) == 0 {
		return QueueHandoffResult{}, errors.New("未找到可用的交接目标成员（不能交接给自己或离线成员）")
	}
	if exhausted := findExhaustedAgents(targets, agents); len(exhausted) > 0 {
		return QueueHandoffResult{}, quotaExhaustedDelegationError(exhausted, e.resolvedLocale(ctx))
	}

	actionKind := "handoff"
	if in.Parallel || len(targets) > 1 {
		actionKind = "parallel"
	} else {
		targets = targets[:1]
	}

	thenNotify := strings.TrimSpace(in.ThenNotify)
	if actionKind == "parallel" {
		if thenNotify == "" || strings.EqualFold(thenNotify, "human") {
			thenNotify = "human"
		} else if id := resolveSingleAgent(thenNotify, agents); id != "" {
			thenNotify = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	} else if thenNotify != "" {
		if strings.EqualFold(thenNotify, "human") {
			thenNotify = ""
		} else if id := resolveSingleAgent(thenNotify, agents); id != "" {
			if id == targets[0] {
				return QueueHandoffResult{}, errors.New("单棒交接的 --then 不能指向目标成员自己")
			}
			thenNotify = id
		} else {
			return QueueHandoffResult{}, fmt.Errorf("unknown thenNotify target %q", in.ThenNotify)
		}
	}

	effort, err := e.validateHandoffEffort(in.Effort, targets, agents)
	if err != nil {
		return QueueHandoffResult{}, err
	}

	act := store.ActionIntent{
		Action:     actionKind,
		Targets:    targets,
		Goal:       strings.TrimSpace(in.Goal),
		Effort:     effort,
		ThenNotify: thenNotify,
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
	if s.activeChannel == store.ChannelDM {
		e.mu.Unlock()
		return QueueHandoffResult{}, errors.New("私聊（dm）回合不能直接触发公屏交接，请先通过 peer send 回复或回到主对话")
	}
	s.pendingAction = &act
	e.mu.Unlock()

	return QueueHandoffResult{
		FromAgentID: fromID,
		Action:      act,
	}, nil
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

func knownBuiltinEffortLevels() []string {
	seen := map[string]bool{}
	var out []string
	for _, spec := range runtime.BuiltinSpecs() {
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
	builtinUnion := knownBuiltinEffortLevels()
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
		// Non-builtin adapters (e.g. mock test stubs or external plugins) validate against
		// the union of effort levels declared across runtime.BuiltinSpecs().
		matched, ok := matchAllowedEffort(effort, builtinUnion)
		if !ok {
			return "", fmt.Errorf("invalid handoff effort %q (allowed: %s)", raw, strings.Join(builtinUnion, ", "))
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
