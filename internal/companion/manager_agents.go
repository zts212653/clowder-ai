package companion

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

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

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return err
	}
	wasMain := m.cfg.MainAgentID == deletedID
	newMainID := ""
	changed := false
	if wasMain {
		m.clearOrganizeErrorLocked()
		if picked, ok := pickDefaultMainAgent(agents); ok {
			newMainID = picked.ID
		}
		m.cfg.MainAgentID = newMainID
		changed = true
	}
	if m.clearGreetingForAgentLocked(deletedID) {
		changed = true
	}

	replaceSingleWith := ""
	if wasMain {
		replaceSingleWith = newMainID
	}
	var resyncMemories []Memory
	if memChanged, resync := m.removeAgentFromMemoriesLocked(deletedID, replaceSingleWith, true); memChanged {
		changed = true
		resyncMemories = resync
	}

	topicID, _ := m.topicAndMainAgentLocked()
	var saveErr error
	if changed {
		saveErr = m.saveConfigAndMemoriesLocked()
	}
	m.mu.Unlock()
	if saveErr != nil {
		return saveErr
	}

	if wasMain && newMainID != "" && m.store != nil && topicID != "" {
		if tp, gErr := m.store.GetTopic(ctx, topicID); gErr == nil {
			tp.LeadAgentID = newMainID
			tp.PreferredAgentIDs = []string{newMainID}
			if updated, uErr := m.store.UpdateTopic(ctx, tp); uErr == nil && m.engine != nil {
				m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
				m.engine.Broker().Publish(updated.ID, engine.SSEEvent{Type: "topic_updated", Data: updated})
			}
		}
	}

	for _, mem := range resyncMemories {
		m.syncMemoryToLibrary(ctx, mem)
	}
	if changed {
		m.publishUpdated(ctx)
	}
	return nil
}
