package companion

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func removeAgentFromVisibility(vis []string, targetID string) ([]string, bool) {
	if len(vis) == 0 {
		return vis, false
	}
	changed := false
	out := make([]string, 0, len(vis))
	for _, id := range vis {
		if strings.TrimSpace(id) == targetID {
			changed = true
			continue
		}
		out = append(out, id)
	}
	return out, changed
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

	var (
		wasMain        bool
		newMainID      string
		changed        bool
		topicID        string
		resyncMemories []Memory
	)
	if err := m.withLoadedLocked(func() error {
		wasMain = m.cfg.MainAgentID == deletedID
		if wasMain {
			m.cfg.LastOrganizeError = ""
			m.cfg.LastOrganizeErrorDetail = ""
			m.resetRetryBackoffLocked()
			if picked, ok := pickDefaultMainAgent(agents); ok {
				newMainID = picked.ID
			}
			m.cfg.MainAgentID = newMainID
			changed = true
		}
		if m.cfg.Greeting != nil && m.cfg.Greeting.AgentID == deletedID {
			m.cfg.Greeting.AgentID = ""
			changed = true
		}

		for i := range m.memories {
			vis := m.memories[i].VisibleAgents
			if len(vis) == 0 {
				continue
			}
			hasAll := false
			for _, id := range vis {
				if id == AllAgentsToken {
					hasAll = true
					break
				}
			}
			if hasAll {
				continue
			}
			memChanged := false
			if wasMain && newMainID != "" && len(vis) == 1 && vis[0] == deletedID {
				m.memories[i].VisibleAgents = []string{newMainID}
				memChanged = true
			} else if nextVis, removed := removeAgentFromVisibility(vis, deletedID); removed {
				m.memories[i].VisibleAgents = nextVis
				memChanged = true
			}
			if memChanged {
				changed = true
				if m.memories[i].SyncCLI {
					memCopy := m.memories[i]
					memCopy.VisibleAgents = append([]string{}, memCopy.VisibleAgents...)
					resyncMemories = append(resyncMemories, memCopy)
				}
			}
		}

		topicID = m.cfg.TopicID
		if changed {
			return m.saveAllLocked()
		}
		return nil
	}); err != nil {
		return err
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
