package store

import (
	"context"
	"fmt"
	"slices"
)

// RetargetStreamingMessage moves an empty segment to its actual steer trigger.
func (s *Store) RetargetStreamingMessage(ctx context.Context, id, parent string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE messages SET trigger_message_id=? WHERE id=? AND status='streaming' AND topic_id=(SELECT topic_id FROM messages WHERE id=?)`, parent, id, parent)
	return err
}

type IngressReply struct {
	Cursor           int64  `json:"-"`
	SourceID         string `json:"sourceId"`
	TopicID          string `json:"topicId"`
	RequestMessageID string `json:"requestMessageId"`
	ExternalID       string `json:"externalId"`
	TopicKey         string `json:"topicKey"`
	MessageID        string `json:"messageId"`
	AgentID          string `json:"agentId"`
	Content          string `json:"content"`
	Final            bool   `json:"final"`
	Status           string `json:"status"`
	Error            string `json:"error,omitempty"`
}

const pendingRoots = `SELECT DISTINCT r.topic_id FROM event_receipts r JOIN messages e ON e.id=r.message_id AND r.topic_id=e.topic_id
 WHERE r.woke=1 AND e.sender_type='event' AND e.channel='public' AND json_valid(e.event_meta_json)
 AND json_extract(e.event_meta_json,'$.replyFinal') IS NULL AND json_extract(e.event_meta_json,'$.replyTracked')=1`

func (s *Store) PendingIngressTopics(ctx context.Context, source string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, pendingRoots+` AND r.source_id=?`, source)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var topics []string
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return nil, err
		}
		topics = append(topics, id)
	}
	return topics, rows.Err()
}

// Record only references, never a second copy of the reply. Assign positions
// inside the SQLite writer transaction: a slow earlier request can finish last.
// A completed root is immutable even if its topic is reused or changes status.
func (s *Store) RecordIngressReplies(ctx context.Context, topic string, settled bool) ([]string, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, true, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE chain(root,id) AS (
 SELECT m.id,m.id FROM messages m JOIN event_receipts r ON r.message_id=m.id AND r.topic_id=m.topic_id AND r.woke=1
 WHERE m.topic_id=? AND m.sender_type='event' AND m.channel='public' AND json_valid(m.event_meta_json)
 AND json_extract(m.event_meta_json,'$.sourceId')=r.source_id AND json_extract(m.event_meta_json,'$.replyFinal') IS NULL
 AND json_extract(m.event_meta_json,'$.replyTracked')=1
 UNION
 SELECT c.root,m.id FROM chain c JOIN messages m ON m.trigger_message_id=c.id
 WHERE m.topic_id=? AND m.channel='public' AND m.sender_type IN ('agent','system')
 ) SELECT c.root,m.id,m.status,m.ping_reason!='',json_extract(e.event_meta_json,'$.sourceId'),
 EXISTS(SELECT 1 FROM json_each(e.event_meta_json,'$.replies') j WHERE j.value->>'id'=m.id),
 EXISTS(SELECT 1 FROM queue_entries q JOIN chain p ON q.source_message_id=p.id WHERE q.topic_id=m.topic_id AND p.root=c.root),t.status
 FROM chain c JOIN messages m ON m.id=c.id JOIN messages e ON e.id=c.root JOIN topics t ON t.id=m.topic_id
 WHERE m.sender_type='agent' OR (m.id=c.root AND NOT EXISTS(SELECT 1 FROM chain child WHERE child.root=c.root AND child.id!=c.root))
 ORDER BY c.root,coalesce(nullif(m.updated_at,''),m.created_at),m.seq`, topic, topic)
	if err != nil {
		return nil, true, err
	}
	type entry struct {
		root, id, status, source, topicStatus string
		ping, recorded, queued                bool
	}
	var list []entry
	for rows.Next() {
		var a entry
		if err = rows.Scan(&a.root, &a.id, &a.status, &a.ping, &a.source, &a.recorded, &a.queued, &a.topicStatus); err != nil {
			rows.Close()
			return nil, true, err
		}
		list = append(list, a)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, true, err
	}
	var sources []string
	for len(list) > 0 {
		n := 1
		for n < len(list) && list[n].root == list[0].root {
			n++
		}
		group := list[:n]
		list = list[n:]
		last := group[n-1]
		final := settled && !last.queued && last.topicStatus != "working"
		status := "complete"
		for _, a := range group {
			if a.status == "streaming" {
				final = false
			}
			if a.ping {
				status = "needs_reply"
			}
		}
		// A steer before the first token can supersede a wake without leaving
		// an agent row. End that wait without echoing the request or the new reply.
		if last.id == last.root && !final {
			continue
		}
		if last.id == last.root || last.status == "error" || last.status == "interrupted" || last.topicStatus == "error" {
			status = "error"
		} else if last.topicStatus == "needs_reply" {
			status = "needs_reply"
		}
		for i, a := range group {
			if a.status == "streaming" {
				continue
			}
			terminal := final && i == n-1
			if a.recorded && !terminal {
				continue
			}
			state := "progress"
			if terminal {
				state = status
			}
			var marker any
			if terminal {
				marker = true
			}
			_, err = tx.ExecContext(ctx, `UPDATE messages SET event_meta_json=json_set(event_meta_json,
 '$.replies',json_insert(coalesce(json_extract(event_meta_json,'$.replies'),'[]'),'$[#]',json_object('id',?,'cursor',?,'status',?)),
 '$.replyFinal',?) WHERE id=?`, a.id, s.nowUTC().UnixNano(), state, marker, a.root)
			if err != nil {
				return nil, true, fmt.Errorf("record ingress reply: %w", err)
			}
			if !slices.Contains(sources, a.source) {
				sources = append(sources, a.source)
			}
		}
	}
	var pending bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(`+pendingRoots+` AND r.topic_id=?)`, topic).Scan(&pending); err != nil {
		return nil, true, err
	}
	return sources, pending, tx.Commit()
}

func (s *Store) IngressReplies(ctx context.Context, source, request string, local bool, after int64) ([]IngressReply, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT j.value->>'cursor',e.topic_id,e.id,coalesce(e.event_meta_json->>'externalId',''),coalesce(e.event_meta_json->>'topicKey',''),m.id,m.agent_id,m.content,j.value->>'status'
 FROM event_receipts r JOIN messages e ON e.id=r.message_id AND e.topic_id=r.topic_id
 JOIN json_each(e.event_meta_json,'$.replies') j JOIN messages m ON m.id=j.value->>'id' AND m.topic_id=e.topic_id
 WHERE r.source_id=? AND r.woke=1 AND e.sender_type='event' AND e.channel='public' AND e.event_meta_json->>'sourceId'=r.source_id
 AND coalesce(e.event_meta_json->>'local',0)=? AND (?='' OR e.id=?) AND (m.sender_type='agent' OR m.id=e.id) AND m.channel='public'
 AND j.value->>'cursor'>? ORDER BY 1 LIMIT 32`, source, local, request, request, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []IngressReply
	for rows.Next() {
		a := IngressReply{SourceID: source}
		if err = rows.Scan(&a.Cursor, &a.TopicID, &a.RequestMessageID, &a.ExternalID, &a.TopicKey, &a.MessageID, &a.AgentID, &a.Content, &a.Status); err != nil {
			return nil, err
		}
		a.Final = a.Status != "progress"
		if a.MessageID == a.RequestMessageID {
			a.Content = ""
			a.Error = "wake ended without a reply"
		} else if a.Status == "error" {
			a.Error = "agent turn failed or interrupted"
		}
		out = append(out, a)
	}
	return out, rows.Err()
}
