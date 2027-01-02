package engine

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (tr *turnRunner) buildTurnSystemPrompt(
	agent store.Agent,
	tp store.Topic,
	allAgents []store.Agent,
	apiURL, dataPath string,
	turnLocale i18n.Locale,
) (sysPrompt string, commonsSchema []string, compCtx string, compLive bool, fallbackInstr string, lineage TopicLineageContext) {
	e := tr.e
	ctx := tr.ctx

	isExternalPeer := store.IsExternalContextTopicKey(tp.ExternalKey)
	if apiURL != "" && dataPath != "" && !isExternalPeer {
		schemaCtx, cancelSchema := context.WithTimeout(ctx, 2*time.Second)
		commonsSchema, _ = store.CommonsSchema(schemaCtx, dataPath)
		cancelSchema()
	}

	ph := e.snapshotPromptHooks()

	if ph.fallbackInstructions != nil {
		fallbackInstr = ph.fallbackInstructions(agent.Adapter)
	}
	lineage = e.buildTopicLineage(ctx, tp)
	lineage.FeedbackTarget = ph.feedbackTarget
	sysPrompt = BuildSystemPromptWithLineageAndLocale(agent, tp, allAgents, apiURL != "", lineage, turnLocale)
	// Dedicated friend and cat-group topics receive external peer input and must never receive the owner's living memories.
	if ph.companionPrompt != nil && !isExternalPeer {
		rawComp, live := ph.companionPrompt(agent.ID, tp.ID)
		compCtx = strings.TrimSpace(rawComp)
		compLive = live
	}
	if apiURL != "" && ph.devicesPrompt != nil && !isExternalPeer {
		if devCtx := strings.TrimSpace(ph.devicesPrompt(turnLocale)); devCtx != "" {
			sysPrompt += "\n\n" + devCtx
		}
	}
	isPeerSynced := store.IsGroupTopicExternalKey(tp.ExternalKey) || store.IsFriendTopicExternalKey(tp.ExternalKey)
	if apiURL != "" && ph.friendsPrompt != nil && !isPeerSynced {
		if frCtx := strings.TrimSpace(ph.friendsPrompt(turnLocale)); frCtx != "" {
			sysPrompt += "\n\n" + frCtx
		}
	}
	if ph.groupPrompt != nil && store.IsGroupTopicExternalKey(tp.ExternalKey) {
		if grpCtx := strings.TrimSpace(ph.groupPrompt(tp.ID, turnLocale)); grpCtx != "" {
			sysPrompt += "\n\n" + grpCtx
		}
	}
	if ph.friendDirectPrompt != nil && store.IsFriendTopicExternalKey(tp.ExternalKey) {
		if fdCtx := strings.TrimSpace(ph.friendDirectPrompt(tp.ID, turnLocale)); fdCtx != "" {
			sysPrompt += "\n\n" + fdCtx
		}
	}
	return sysPrompt, commonsSchema, compCtx, compLive, fallbackInstr, lineage
}

func (e *Engine) resolveTurnEffort(ctx context.Context, tp store.Topic, agent store.Agent, cliSessID, lastEffort, turnOverride string) (runEffort, recordedLastEffort, effectiveEffort, effortSource string) {
	global := strings.TrimSpace(agent.ReasoningEffort)
	var def string
	if global == "" {
		if lookup := e.defaultEffortLookup(); lookup != nil {
			def = strings.TrimSpace(lookup(ctx, agent.Adapter, agent.Model))
		}
	}
	ov, src := strings.TrimSpace(turnOverride), "turn"
	if ov == "" {
		ov, src = strings.TrimSpace(tp.AgentEfforts[agent.ID]), "topic"
	}
	if ov != "" {
		if global != "" && strings.EqualFold(ov, global) {
			return ov, ov, ov, "agent"
		}
		if global == "" && def != "" && strings.EqualFold(ov, def) {
			return ov, "", ov, "default"
		}
		return ov, ov, ov, src
	}
	if global != "" {
		return global, global, global, "agent"
	}
	if cliSessID != "" && strings.TrimSpace(lastEffort) != "" && strings.EqualFold(strings.TrimSpace(agent.Adapter), "codex") && def != "" {
		return def, "", def, "default"
	}
	if def != "" {
		return "", "", def, "default"
	}
	return "", "", "", ""
}

func (tr *turnRunner) replaceActiveBindingCleanup(fn func()) {
	if fn != nil && !tr.bindingCleanupRegistered {
		tr.bindingCleanupRegistered = true
		tr.addCleanup(func() { tr.replaceActiveBindingCleanup(nil) })
	}
	prev := tr.activeBindingCleanup
	tr.activeBindingCleanup = fn
	if prev != nil {
		prev()
	}
}

func (tr *turnRunner) recordTriedRoute(idx int) {
	if !slices.Contains(tr.triedRouteIndices, idx) {
		tr.triedRouteIndices = append(tr.triedRouteIndices, idx)
	}
}

func (tr *turnRunner) setSlotActiveRoute(adapter, accountID string) {
	if tr.e == nil || tr.slot == nil {
		return
	}
	tr.e.setSlotActiveRoute(tr.slot, adapter, accountID)
}

// routeMatchesPersistedSession checks whether nextRoute can safely resume the
// topic's persisted CLI session without crossing accounts or CLIs.
func (tr *turnRunner) routeMatchesPersistedSession(next store.AgentRoute) bool {
	if tr.sess.Route != nil {
		if len(tr.primaryAgent.EffectiveRoutes()) <= 1 {
			return next.SameIdentity(*tr.sess.Route)
		}
		return next.SameSlot(*tr.sess.Route)
	}
	// Unattributed legacy sessions (empty route_json) are only safe to reuse on
	// single-route agents; multi-route agents must reset unless route_json proves ownership.
	return len(tr.primaryAgent.EffectiveRoutes()) <= 1
}

func (tr *turnRunner) applyRouteBinding(binding TurnAccountBinding, isFailover bool) error {
	e := tr.e
	if tr.primaryAgent.ID == "" {
		tr.primaryAgent = tr.agent
		tr.activeRoute = tr.agent.PrimaryRoute()
	}
	prevRoute := tr.activeRoute
	nextRoute := prevRoute
	nextIdx := tr.activeRouteIdx
	if binding.Route != nil {
		nextRoute = store.NormalizeAgentRoute(*binding.Route)
		nextIdx = binding.RouteIndex
	}
	if binding.Route != nil && e != nil && e.runners != nil {
		nextRunner, err := e.runners.Get(nextRoute.Adapter)
		if err != nil {
			if binding.Cleanup != nil {
				binding.Cleanup()
			}
			return err
		}
		tr.runner = nextRunner
		tr.spec, _ = runtime.FindSpec(nextRoute.Adapter)
	}

	tr.replaceActiveBindingCleanup(binding.Cleanup)
	adapterChanged := !strings.EqualFold(nextRoute.Adapter, prevRoute.Adapter)
	routeChanged := nextRoute != prevRoute

	tr.activeRoute = nextRoute
	tr.activeRouteIdx = nextIdx
	tr.agent = tr.primaryAgent.WithRoute(nextRoute)
	if strings.TrimSpace(binding.AccountID) != "" {
		tr.activeAccountID = strings.TrimSpace(binding.AccountID)
	} else {
		tr.activeAccountID = strings.TrimSpace(nextRoute.AccountID)
	}
	tr.executedAccount = strings.TrimSpace(binding.AccountLabel)
	tr.recordTriedRoute(nextIdx)
	tr.setSlotActiveRoute(nextRoute.Adapter, tr.activeAccountID)

	if tr.baseRunEnv != nil {
		tr.runEnv = maps.Clone(tr.baseRunEnv)
	} else if len(binding.ExtraEnv) > 0 && tr.runEnv == nil {
		tr.runEnv = map[string]string{}
	}
	if len(binding.ExtraEnv) > 0 {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		for k, v := range binding.ExtraEnv {
			tr.runEnv[k] = v
		}
	}
	tr.stripEnv = append([]string(nil), binding.StripEnv...)

	if isFailover || routeChanged {
		tr.observedModel = ""
		tr.setObservedEffort("")
		tr.modelRerouted = false
		tr.reroutedFromModel = ""
		primary := tr.primaryAgent.PrimaryRoute()
		if !strings.EqualFold(nextRoute.Adapter, primary.Adapter) || !strings.EqualFold(nextRoute.Model, primary.Model) {
			orig := strings.TrimSpace(primary.Model)
			if orig == "" {
				orig = strings.TrimSpace(runtime.FallbackDefaultModel(primary.Adapter))
			}
			tr.requestedModel = orig
		} else {
			tr.requestedModel = strings.TrimSpace(nextRoute.Model)
		}
	}
	promptChanged := adapterChanged ||
		!strings.EqualFold(nextRoute.Model, prevRoute.Model) ||
		!strings.EqualFold(nextRoute.ReasoningEffort, prevRoute.ReasoningEffort)
	if promptChanged && e != nil {
		tr.sysPrompt, tr.commonsSchema, tr.compCtx, tr.compLive, tr.fallbackInstr, tr.lineage = tr.buildTurnSystemPrompt(
			tr.agent, tr.tp, tr.allAgents, tr.apiURL, tr.dataPath, tr.turnLocale,
		)
	}

	sessionMismatch := tr.requestedSessID != "" && !tr.routeMatchesPersistedSession(nextRoute)
	resetSession := isFailover || binding.ResetSession || sessionMismatch
	if !resetSession && tr.requestedSessID != "" && e != nil && e.store != nil {
		latest, err := e.store.GetAgentSession(tr.ctx, tr.task.topicID, tr.agent.ID)
		if err != nil {
			return err
		}
		resetSession = latest.CLISessionID == ""
	}
	if isFailover || sessionMismatch || (binding.ResetSession && binding.Route != nil) {
		if e != nil && e.store != nil {
			_ = e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
		}
	}
	if resetSession {
		tr.resetSessionState(true)
	}
	if (resetSession || promptChanged) && e != nil && e.store != nil {
		tr.promptRes, tr.seenAtStart = tr.preparePrompt(tr.requestedSessID)
		if isFailover {
			tr.resetPrompt()
		}
	}
	return nil
}

func (tr *turnRunner) applyBeforeRunHook() {
	e := tr.e
	if tr.primaryAgent.ID == "" {
		tr.primaryAgent = tr.agent
		tr.activeRoute = tr.agent.PrimaryRoute()
		tr.activeAccountID = strings.TrimSpace(tr.activeRoute.AccountID)
	}
	beforeHook := e.beforeRunHook()
	if beforeHook == nil {
		_ = tr.applyRouteBinding(TurnAccountBinding{}, false)
		return
	}
	binding, bErr := beforeHook(tr.ctx, TurnBindingRequest{
		TopicID:     tr.task.topicID,
		Agent:       tr.primaryAgent,
		StickyRoute: tr.sess.Route,
	})
	if bErr != nil {
		tr.accountBindErr = bErr
		return
	}
	if err := tr.applyRouteBinding(binding, false); err != nil {
		tr.accountBindErr = err
	}
}

func (tr *turnRunner) clearStaleNonPrimaryStickyOnZeroProgressError(msg store.Message) bool {
	if msg.Status != store.StatusError || tr.hasModelProgress || tr.sess.Route == nil {
		return false
	}
	routes := tr.primaryAgent.EffectiveRoutes()
	if len(routes) <= 1 || routes[0].SameSlot(*tr.sess.Route) {
		return false
	}
	tr.clearSessionBinding()
	return true
}
