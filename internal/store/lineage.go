package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ListRelatedTopics returns active topics directly related to cur via native parent/child
// lineage: parent (cur.SourceTopicID), direct children (other.SourceTopicID == cur.ID),
// and siblings sharing the same parent.
func (s *Store) ListRelatedTopics(ctx context.Context, cur Topic) ([]TopicRelation, error) {
	all, err := s.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	return ComputeRelatedTopics(cur, all), nil
}

// ComputeRelatedTopics computes parent / child / sibling relations from a preloaded slice of
// active topics using native SourceTopicID links only.
func ComputeRelatedTopics(cur Topic, candidates []Topic) []TopicRelation {
	var parents, children, siblings []TopicRelation
	curParent := strings.TrimSpace(cur.SourceTopicID)

	for _, other := range candidates {
		if other.ID == cur.ID || other.Archived {
			continue
		}
		otherParent := strings.TrimSpace(other.SourceTopicID)
		switch {
		case curParent != "" && other.ID == curParent:
			parents = append(parents, TopicRelation{Topic: other, Role: TopicRelParent})
		case otherParent == cur.ID:
			children = append(children, TopicRelation{Topic: other, Role: TopicRelChild})
		case curParent != "" && otherParent == curParent:
			siblings = append(siblings, TopicRelation{Topic: other, Role: TopicRelSibling})
		}
	}

	out := make([]TopicRelation, 0, len(parents)+len(children)+len(siblings))
	out = append(out, parents...)
	out = append(out, children...)
	out = append(out, siblings...)
	return out
}

// SetTopicParent updates a topic's native parent link (SourceTopicID) and recalculates
// SpawnDepth for the topic and all its descendants. Pass parentTopicID == "" to detach
// the topic into a standalone root topic.
func (s *Store) SetTopicParent(ctx context.Context, topicID, parentTopicID string) (Topic, error) {
	topicID = strings.TrimSpace(topicID)
	parentTopicID = strings.TrimSpace(parentTopicID)
	if topicID == "" {
		return Topic{}, ErrNotFound
	}
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	if parentTopicID == topicID {
		return Topic{}, errors.New("不能将话题设为自身的父话题")
	}

	all, err := s.ListAllTopics(ctx)
	if err != nil {
		return Topic{}, err
	}
	byID := make(map[string]Topic, len(all))
	childrenOf := make(map[string][]string)
	for _, t := range all {
		byID[t.ID] = t
		if p := strings.TrimSpace(t.SourceTopicID); p != "" {
			childrenOf[p] = append(childrenOf[p], t.ID)
		}
	}

	newDepth := 0
	if parentTopicID != "" {
		parent, ok := byID[parentTopicID]
		if !ok {
			return Topic{}, ErrNotFound
		}
		// Prevent cycles: parentTopicID must not be topicID or any of its descendants.
		for cursor := parentTopicID; cursor != ""; {
			if cursor == topicID {
				return Topic{}, fmt.Errorf("不能将话题挂到其子话题下")
			}
			next, exists := byID[cursor]
			if !exists {
				break
			}
			cursor = strings.TrimSpace(next.SourceTopicID)
		}
		newDepth = parent.SpawnDepth + 1
	}

	nowRaw := formatSortableTimestamp(time.Now().UTC())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if parentTopicID == "" {
		if _, err := tx.ExecContext(ctx, `
			UPDATE topics
			SET source_topic_id = '', source_message_id = '', spawn_depth = 0, updated_at = ?
			WHERE id = ?`, nowRaw, topicID); err != nil {
			return Topic{}, err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `
			UPDATE topics
			SET source_topic_id = ?, spawn_depth = ?, updated_at = ?
			WHERE id = ?`, parentTopicID, newDepth, nowRaw, topicID); err != nil {
			return Topic{}, err
		}
	}

	if err := propagateSpawnDepthTx(ctx, tx, childrenOf, []spawnDepthSeed{{id: topicID, depth: newDepth}}); err != nil {
		return Topic{}, err
	}

	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

type spawnDepthSeed struct {
	id    string
	depth int
}

func propagateSpawnDepthTx(ctx context.Context, tx *sql.Tx, childrenOf map[string][]string, seeds []spawnDepthSeed) error {
	queue := make([]spawnDepthSeed, 0, len(seeds))
	seen := make(map[string]bool, len(seeds))
	for _, seed := range seeds {
		seen[seed.id] = true
		queue = append(queue, seed)
	}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, childID := range childrenOf[cur.id] {
			if seen[childID] {
				continue
			}
			seen[childID] = true
			childDepth := cur.depth + 1
			if _, err := tx.ExecContext(ctx, `UPDATE topics SET spawn_depth = ? WHERE id = ?`, childDepth, childID); err != nil {
				return err
			}
			queue = append(queue, spawnDepthSeed{id: childID, depth: childDepth})
		}
	}
	return nil
}

func loadTopicChildrenMapTx(ctx context.Context, tx *sql.Tx) (map[string][]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, source_topic_id FROM topics WHERE source_topic_id != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	childrenOf := map[string][]string{}
	for rows.Next() {
		var childID, parentID string
		if err := rows.Scan(&childID, &parentID); err != nil {
			return nil, err
		}
		if parentID = strings.TrimSpace(parentID); parentID != "" {
			childrenOf[parentID] = append(childrenOf[parentID], childID)
		}
	}
	return childrenOf, rows.Err()
}

func detachDeletedTopicReferencesTx(ctx context.Context, tx *sql.Tx, deletedID string, childrenOf map[string][]string) error {
	nowRaw := formatSortableTimestamp(time.Now().UTC())
	if _, err := tx.ExecContext(ctx, `
		UPDATE topics
		SET return_topic_id = '', return_agent_id = '', updated_at = ?
		WHERE return_topic_id = ?`, nowRaw, deletedID); err != nil {
		return err
	}
	directChildren := childrenOf[deletedID]
	if len(directChildren) == 0 {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE topics
		SET source_topic_id = '', source_message_id = '', spawn_depth = 0, updated_at = ?
		WHERE source_topic_id = ?`, nowRaw, deletedID); err != nil {
		return err
	}
	seeds := make([]spawnDepthSeed, 0, len(directChildren))
	for _, childID := range directChildren {
		seeds = append(seeds, spawnDepthSeed{id: childID, depth: 0})
	}
	return propagateSpawnDepthTx(ctx, tx, childrenOf, seeds)
}

// ListSubtreeArchiveTargets collects rootTopicID and all active descendant topics reachable
// via native SourceTopicID links.
func (s *Store) ListSubtreeArchiveTargets(ctx context.Context, rootTopicID string) ([]string, error) {
	rootTopicID = strings.TrimSpace(rootTopicID)
	if rootTopicID == "" {
		return nil, nil
	}
	all, err := s.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	childrenOf := make(map[string][]string)
	exists := false
	for _, t := range all {
		if t.ID == rootTopicID {
			exists = true
		}
		if p := strings.TrimSpace(t.SourceTopicID); p != "" {
			childrenOf[p] = append(childrenOf[p], t.ID)
		}
	}
	if !exists {
		return []string{rootTopicID}, nil
	}

	out := make([]string, 0, 4)
	seen := map[string]bool{rootTopicID: true}
	queue := []string{rootTopicID}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		out = append(out, id)
		for _, childID := range childrenOf[id] {
			if seen[childID] {
				continue
			}
			seen[childID] = true
			queue = append(queue, childID)
		}
	}
	return out, nil
}
