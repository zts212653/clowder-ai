package companion

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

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

// HandleAgentDeleted reconciles companion main-cat binding, memory visibility lists,
// CLI-synced memory blocks, and the dedicated companion topic after an agent is deleted.
func (m *Manager) HandleAgentDeleted(ctx context.Context, deletedID string) error {
	deletedID = strings.TrimSpace(deletedID)
	if deletedID == "" {
		return nil
	}
	var agents []store.Agent
	if m.store != nil {
		var err error
		agents, err = m.store.ListResolvedAgents(ctx)
		if err != nil {
			return err
		}
		agents = m.evaluateAgentsReadiness(ctx, agents)
	}

	res, err := m.reconcileAgentDeleted(deletedID, agents)
	if err != nil {
		return err
	}

	if res.wasMain && res.newMainID != "" && m.store != nil && res.topicID != "" {
		if tp, gErr := m.store.GetTopic(ctx, res.topicID); gErr == nil {
			tp.LeadAgentID = res.newMainID
			tp.PreferredAgentIDs = []string{res.newMainID}
			if updated, uErr := m.store.UpdateTopic(ctx, tp); uErr == nil && m.engine != nil {
				m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
				m.engine.Broker().Publish(updated.ID, engine.SSEEvent{Type: "topic_updated", Data: updated})
			}
		}
	}

	for _, mem := range res.resyncMemories {
		m.syncMemoryToLibrary(ctx, mem)
	}
	if res.changed {
		m.publishUpdated(ctx)
	}
	return nil
}
