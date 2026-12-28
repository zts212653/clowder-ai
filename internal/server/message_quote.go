package server

import (
	"context"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func parseGroupTitleMeta(raw string) (kind, owner, cat, dev string) {
	for _, part := range strings.Split(raw, "|") {
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		switch strings.TrimSpace(k) {
		case "kind":
			kind = strings.TrimSpace(v)
		case "owner":
			owner = strings.TrimSpace(v)
		case "cat":
			cat = strings.TrimSpace(v)
		case "dev":
			dev = strings.TrimSpace(v)
		}
	}
	return
}

func resolveQuoteAttKind(atts []store.Attachment) string {
	for _, a := range atts {
		if a.IsSticker {
			return "sticker"
		}
		if a.IsImage {
			return "image"
		}
	}
	if len(atts) > 0 {
		return "file"
	}
	return ""
}

func (s *Server) resolveOutboundQuote(ctx context.Context, topicID string, tp store.Topic, hasTopic bool, raw *store.MessageQuote) *store.MessageQuote {
	clean := store.SanitizeMessageQuote(raw)
	if clean == nil {
		return nil
	}
	isGroupTopic := hasTopic && store.IsGroupTopicExternalKey(tp.ExternalKey)
	isFriendTopic := hasTopic && store.IsFriendTopicExternalKey(tp.ExternalKey)
	isPeerRoom := isGroupTopic || isFriendTopic
	myID := strings.TrimSpace(s.groupMyDeviceID())

	// Peer rooms (Cat Groups & 1:1 friend chats) never use local SQLite seq as a cross-host anchor.
	if isPeerRoom {
		clean.Seq = 0
	}
	if isFriendTopic {
		clean.GroupMsgID = ""
		if myID == "" || strings.TrimSpace(clean.SenderDeviceID) != myID {
			clean.SenderName = ""
		}
	}
	if clean.MessageID == "" || s.store == nil {
		return store.SanitizeMessageQuote(clean)
	}
	target, err := s.store.GetMessage(ctx, clean.MessageID)
	if err != nil || target.TopicID != topicID {
		return store.SanitizeMessageQuote(clean)
	}

	if target.EventMeta != nil && !isFriendTopic {
		if extID := strings.TrimSpace(target.EventMeta.ExternalID); extID != "" {
			clean.GroupMsgID = extID
		}
		if seqStr, ok := strings.CutPrefix(strings.TrimSpace(target.EventMeta.TopicKey), "group_seq:"); ok {
			if n, perr := strconv.ParseInt(strings.TrimSpace(seqStr), 10, 64); perr == nil && n > 0 {
				clean.Seq = n
			}
		}
	}
	if clean.Seq == 0 && !isPeerRoom {
		clean.Seq = target.Seq
	}

	myName := strings.TrimSpace(s.resolveUserProfile(ctx).Name)
	switch target.SenderType {
	case store.SenderUser:
		clean.SenderKind = "human"
		if isPeerRoom {
			clean.SenderDeviceID = myID
		}
		if myName != "" {
			clean.SenderName = myName
		} else if strings.TrimSpace(target.SenderName) != "" {
			clean.SenderName = strings.TrimSpace(target.SenderName)
		}
	case store.SenderAgent:
		catName := strings.TrimSpace(target.SenderName)
		if target.AgentID != "" {
			if ag, aerr := s.store.GetAgent(ctx, target.AgentID); aerr == nil {
				if dn := strings.TrimSpace(ag.DisplayName); dn != "" {
					catName = dn
				} else if nm := strings.TrimSpace(ag.Name); nm != "" {
					catName = nm
				}
			}
		}
		if isPeerRoom {
			clean.SenderKind = "cat"
			clean.SenderDeviceID = myID
			clean.SenderName = myName
			clean.CatName = catName
		} else {
			clean.SenderKind = "agent"
			clean.SenderName = catName
		}
	case store.SenderEvent:
		if target.EventMeta != nil && target.EventMeta.EventType == engine.GroupEventType {
			kind, owner, cat, dev := parseGroupTitleMeta(target.EventMeta.Title)
			if kind == "cat" {
				clean.SenderKind = "cat"
				clean.CatName = cat
			} else {
				clean.SenderKind = "human"
			}
			clean.SenderDeviceID = dev
			// Always overwrite client-supplied SenderName with authoritative signed group owner name.
			clean.SenderName = owner
		} else if target.EventMeta != nil && target.EventMeta.EventType == engine.FriendDirectEventType {
			kind, _, cat, dev := parseGroupTitleMeta(target.EventMeta.Title)
			if kind == "cat" {
				clean.SenderKind = "cat"
				clean.CatName = cat
			} else {
				clean.SenderKind = "human"
			}
			clean.SenderDeviceID = dev
			// Never copy owner from FriendDirectEventType metadata: it holds our local friend remark.
			clean.SenderName = ""
		} else {
			clean.SenderKind = "event"
			if target.EventMeta != nil && strings.TrimSpace(target.EventMeta.SourceName) != "" {
				clean.SenderName = strings.TrimSpace(target.EventMeta.SourceName)
			} else if strings.TrimSpace(target.SenderName) != "" {
				clean.SenderName = strings.TrimSpace(target.SenderName)
			}
		}
	case store.SenderSchedule:
		clean.SenderKind = "schedule"
		if target.ScheduleMeta != nil && strings.TrimSpace(target.ScheduleMeta.ScheduleName) != "" {
			clean.SenderName = strings.TrimSpace(target.ScheduleMeta.ScheduleName)
		} else if strings.TrimSpace(target.SenderName) != "" {
			clean.SenderName = strings.TrimSpace(target.SenderName)
		}
	default:
		clean.SenderKind = "system"
		if strings.TrimSpace(target.SenderName) != "" {
			clean.SenderName = strings.TrimSpace(target.SenderName)
		}
	}

	if clean.AttKind == "" {
		clean.AttKind = resolveQuoteAttKind(target.Attachments)
	}
	if clean.Snippet == "" {
		if txt := strings.TrimSpace(target.Content); txt != "" {
			clean.Snippet = txt
		} else if len(target.Attachments) > 0 {
			clean.Snippet = strings.TrimSpace(target.Attachments[0].Name)
		}
	}
	return store.SanitizeMessageQuote(clean)
}
