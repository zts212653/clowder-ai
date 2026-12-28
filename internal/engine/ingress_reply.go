package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// IngressReplyEnv marks a reply command so nested Clowder
// invocations (for example an `emit` inside a reply command) can refuse to loop.
const IngressReplyEnv = "CLOWDER_INGRESS_REPLY"

const ingressReplyTimeout = 60 * time.Second

// IngressReply is the JSON document written to a source's reply command stdin.
type IngressReply struct {
	SourceID     string `json:"sourceId"`
	SourceName   string `json:"sourceName"`
	EventType    string `json:"eventType,omitempty"`
	ExternalID   string `json:"externalId,omitempty"`
	TopicKey     string `json:"topicKey,omitempty"`
	TopicID      string `json:"topicId"`
	TopicTitle   string `json:"topicTitle"`
	MessageID    string `json:"messageId"`
	AgentID      string `json:"agentId"`
	AgentName    string `json:"agentName"`
	RequestID    string `json:"requestMessageId"`
	RequestTitle string `json:"requestTitle,omitempty"`
	RequestBody  string `json:"requestBody,omitempty"`
	Content      string `json:"content"`
	CreatedAt    string `json:"createdAt"`
}

// Only the direct wake owns the reply. Topic history can include later events
// and unrelated human requests, even before this turn finishes.
func (e *Engine) ingressReply(ctx context.Context, tp store.Topic, req, msg store.Message) ([]string, IngressReply) {
	if req.SenderType != store.SenderEvent || req.EventMeta == nil || req.EventMeta.Mode != store.EventModeWake ||
		req.ID == "" || req.ID != msg.TriggerMessageID || req.TopicID != tp.ID || msg.TopicID != tp.ID ||
		msg.Channel != store.ChannelPublic || msg.Status != store.StatusComplete || strings.TrimSpace(msg.Content) == "" {
		return nil, IngressReply{}
	}
	src, err := e.store.GetIngressSource(ctx, req.EventMeta.SourceID)
	if err != nil || !src.Enabled || len(src.ReplyCommand) == 0 {
		return nil, IngressReply{}
	}
	return src.ReplyCommand, IngressReply{
		SourceID:     src.ID,
		SourceName:   src.Name,
		EventType:    req.EventMeta.EventType,
		ExternalID:   req.EventMeta.ExternalID,
		TopicKey:     req.EventMeta.TopicKey,
		TopicID:      tp.ID,
		TopicTitle:   tp.Title,
		MessageID:    msg.ID,
		AgentID:      msg.AgentID,
		AgentName:    msg.SenderName,
		RequestID:    req.ID,
		RequestTitle: req.EventMeta.Title,
		RequestBody:  requestEventBody(req),
		Content:      msg.Content,
		CreatedAt:    msg.CreatedAt.UTC().Format(time.RFC3339Nano),
	}
}

// requestEventBody recovers the bare event body from the stored message, which
// composeEventMessageContent rendered as "**title**\n\nbody" when a title was given.
func requestEventBody(req store.Message) string {
	body := strings.TrimSpace(req.Content)
	if title := strings.TrimSpace(req.EventMeta.Title); title != "" && body != "" {
		if after, ok := strings.CutPrefix(body, "**"+title+"**"); ok {
			body = strings.TrimSpace(after)
		}
	}
	return body
}

func (e *Engine) runIngressReplyCommand(argv []string, payload IngressReply) {
	defer func() {
		if r := recover(); r != nil {
			applog.Error("engine", "ingress_reply.panic", "source", payload.SourceID, "panic", r)
		}
	}()
	raw, err := json.Marshal(payload)
	if err != nil {
		applog.Error("engine", "ingress_reply.encode", "source", payload.SourceID, "error", err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), ingressReplyTimeout)
	defer cancel()
	cmd := procutil.CommandContextTree(ctx, argv[0], argv[1:]...)
	cmd.Stdin = bytes.NewReader(append(raw, '\n'))
	cmd.Env = procutil.SetEnv(procutil.WithNonInteractiveGitEnv(os.Environ()), IngressReplyEnv, "1")
	if err := cmd.Run(); err != nil {
		applog.Warn("engine", "ingress_reply.fail", "source", payload.SourceID, "message", payload.MessageID, "error", err)
		return
	}
	applog.Info("engine", "ingress_reply.sent", "source", payload.SourceID, "message", payload.MessageID, "argv0", argv[0])
}
