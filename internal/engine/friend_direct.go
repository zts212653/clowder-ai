package engine

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// FriendDirectHumanPostInput captures a local human message posted in a P2P 1v1 friend topic.
type FriendDirectHumanPostInput struct {
	TopicID             string
	SenderName          string
	Content             string
	Attachments         []store.Attachment
	Quote               *store.MessageQuote
	FriendDeviceID      string
	FriendName          string
	Via                 string // lan | relay | offline
	LatencyMS           int64
	Offline             bool
	ErrorText           string
	LocalTargetAgentIDs []string
}

// FriendDirectIncomingDelivery carries a decrypted P2P 1v1 direct chat message from a friend
// (either from the friend's human or from one of the friend's cats).
type FriendDirectIncomingDelivery struct {
	FriendDeviceID     string
	FriendName         string
	SelfDeviceID       string
	SelfName           string
	FromHuman          bool
	FromCatName        string
	CatColor           string
	CatAdapter         string
	ReplyTo            string
	Quote              *store.MessageQuote
	Via                string // lan | relay
	Text               string
	Attachments        []store.Attachment
	PrepareAttachments func(topicID string) ([]store.Attachment, error)
	AutoAuth           bool
	WakeLocalAgentIDs  []string
}

// EnsureFriendThreadTopic lazily creates (or unarchives) a per-thread local topic for an
// unsolicited incoming cat-to-cat message ("按事承接"), isolating each cross-machine collaboration
// thread from the human 1v1 friend chat window.
func (e *Engine) EnsureFriendThreadTopic(
	ctx context.Context,
	deviceID, friendName, threadID, text string,
	attachments []store.Attachment,
	defaultAgentID string,
	loc i18n.Locale,
) (store.Topic, error) {
	dev := strings.TrimSpace(deviceID)
	tid := strings.TrimSpace(threadID)
	if !reSafeFriendID.MatchString(tid) {
		tid = "ft_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	}
	who := sanitizeFriendPromptLabel(friendName, 24)
	if who == "" {
		who = dev
	}
	snippet := deriveTitleForLocale(text, attachments, loc)
	if isPlaceholderTitle(snippet) {
		snippet = ""
	}
	prefix := i18n.Pick(loc, "来信 · ", "Mail · ")
	title := prefix + who
	if snippet != "" {
		title = truncateHeadTail(prefix+who+i18n.Pick(loc, "：", ": ")+snippet, 36)
	}
	return e.ensureKeyedTopicWithSource(ctx, store.FriendThreadTopicExternalKey(dev, tid), title, defaultAgentID, store.TitleSourceAuto)
}

// PostFriendDirectHumanMessage persists a human message in a P2P 1v1 friend topic and wakes
// ONLY explicitly @-mentioned local exposed cats (never waking any cat on plain human chat or
// when the peer is offline).
func (e *Engine) PostFriendDirectHumanMessage(ctx context.Context, in FriendDirectHumanPostInput) (PostResult, error) {
	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PostResult{}, err
	}
	loc := e.resolvedLocale(ctx)
	errTxt := ""
	if in.Offline {
		errTxt = strings.TrimSpace(in.ErrorText)
		if errTxt == "" {
			if i18n.IsEnglish(loc) {
				errTxt = fmt.Sprintf("%s is offline — message not delivered", in.FriendName)
			} else {
				errTxt = fmt.Sprintf("%s 当前离线，消息未送达", in.FriendName)
			}
		}
	}
	meta := &store.EventMeta{
		SourceID:   "friend:" + strings.TrimSpace(in.FriendDeviceID),
		SourceName: strings.TrimSpace(in.FriendName),
		EventType:  FriendDirectEventType,
		TopicKey:   encodeFriendEventTopicKeyFull("", in.Via, "", "human", ""),
	}
	userMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:        in.TopicID,
		Channel:        store.ChannelPublic,
		SenderType:     store.SenderUser,
		SenderName:     strings.TrimSpace(in.SenderName),
		PeerTopicID:    "friend:" + strings.TrimSpace(in.FriendDeviceID),
		PeerTopicTitle: formatFriendPeerTitle(in.FriendName, "", in.Via, in.LatencyMS, loc),
		PeerDirection:  store.PeerDirOut,
		Content:        strings.TrimSpace(in.Content),
		Attachments:    in.Attachments,
		Quote:          store.SanitizeMessageQuote(in.Quote),
		ErrorText:      errTxt,
		Status:         store.StatusComplete,
		EventMeta:      meta,
	})
	if err != nil {
		return PostResult{}, err
	}
	e.updateTopicOnUserPost(ctx, tp, userMsg, in.Content, in.Attachments, false, loc)
	e.broker.Publish(in.TopicID, SSEEvent{Type: "message_created", Data: userMsg})

	targets := in.LocalTargetAgentIDs
	if in.Offline {
		targets = nil
	}
	routing := RoutingDecision{
		TargetAgentIDs: targets,
		Mode:           ModeIdeate,
		Explicit:       len(targets) > 0,
		Layer:          "friend_direct_mention",
		Reason:         "好友对话显式点名",
	}
	if len(targets) == 0 {
		routing.Reason = "好友对话未显式 @ 猫（普通发言不唤醒）"
		if len(e.ActivePublicAgents(in.TopicID)) == 0 {
			e.updateTopicStatus(in.TopicID, store.TopicIdle, "")
		}
		return PostResult{Message: userMsg, Routing: routing}, nil
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return PostResult{Message: userMsg, Routing: routing}, nil
	}
	return e.deliverUserMessageToTargets(ctx, PostInput{
		TopicID:     in.TopicID,
		SenderName:  in.SenderName,
		Content:     in.Content,
		Attachments: in.Attachments,
		Quote:       userMsg.Quote,
		Delivery:    DeliveryAuto,
	}, in.Content, DeliveryAuto, loc, agents, userMsg, routing)
}

// DeliverFriendDirectIncoming persists an incoming P2P 1v1 direct chat message into the friend's
// dedicated 1v1 topic and wakes ONLY caller-authorized local cats (zero wake on plain human chat).
func (e *Engine) DeliverFriendDirectIncoming(ctx context.Context, in FriendDirectIncomingDelivery) (FriendIncomingOutcome, error) {
	cleanFriendName := sanitizeFriendPromptLabel(in.FriendName, 48)
	if cleanFriendName == "" {
		cleanFriendName = "好友"
	}
	tp, err := e.EnsureFriendTopic(ctx, in.FriendDeviceID, cleanFriendName, "")
	if err != nil {
		return FriendIncomingOutcome{}, err
	}
	atts := in.Attachments
	if in.PrepareAttachments != nil {
		prepared, perr := in.PrepareAttachments(tp.ID)
		if perr != nil {
			return FriendIncomingOutcome{}, perr
		}
		atts = prepared
	}

	sourceKind := "human"
	catName := ""
	displayWho := cleanFriendName
	if !in.FromHuman {
		sourceKind = "cat"
		catName = sanitizeFriendPromptLabel(in.FromCatName, 48)
		if catName != "" {
			displayWho = cleanFriendName + " · " + catName
		}
	}
	metaPayload := fmt.Sprintf("kind=%s|owner=%s|cat=%s|color=%s|adapter=%s|replyTo=%s|dev=%s",
		sourceKind,
		sanitizeGroupMetaField(cleanFriendName, 48),
		sanitizeGroupMetaField(catName, 48),
		sanitizeGroupMetaField(in.CatColor, 24),
		sanitizeGroupMetaField(in.CatAdapter, 24),
		sanitizeGroupMetaField(in.ReplyTo, 48),
		sanitizeGroupMetaField(in.FriendDeviceID, 32))
	if in.AutoAuth {
		metaPayload += "|auth=auto"
	}
	quote := store.StripLocalQuoteID(in.Quote)
	if quote != nil {
		quote.Seq = 0
		quote.GroupMsgID = ""
		if strings.TrimSpace(quote.SenderName) == "" {
			switch strings.TrimSpace(quote.SenderDeviceID) {
			case strings.TrimSpace(in.SelfDeviceID):
				if selfName := sanitizeFriendPromptLabel(in.SelfName, 48); selfName != "" {
					quote.SenderName = selfName
				}
			case strings.TrimSpace(in.FriendDeviceID):
				quote.SenderName = cleanFriendName
			}
		}
		quote = store.SanitizeMessageQuote(quote)
	}
	created, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     tp.ID,
		Channel:     store.ChannelPublic,
		SenderType:  store.SenderEvent,
		SenderName:  displayWho,
		Content:     strings.TrimSpace(in.Text),
		Attachments: atts,
		Quote:       quote,
		Status:      store.StatusComplete,
		EventMeta: &store.EventMeta{
			SourceID:   "friend:" + strings.TrimSpace(in.FriendDeviceID),
			SourceName: displayWho,
			EventType:  FriendDirectEventType,
			TopicKey:   "via=" + strings.TrimSpace(in.Via),
			Title:      metaPayload,
		},
	})
	if err != nil {
		return FriendIncomingOutcome{}, err
	}
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: created})
	if fresh, gerr := e.store.GetTopic(ctx, tp.ID); gerr == nil {
		e.broker.Publish(GlobalTopicKey, SSEEvent{Type: "topic_updated", Data: fresh})
	}

	if len(in.WakeLocalAgentIDs) > 0 {
		e.wakeGroupLocalCats(ctx, tp.ID, cleanFriendName, created, in.WakeLocalAgentIDs, true)
	}
	return FriendIncomingOutcome{
		TopicID:   tp.ID,
		MessageID: created.ID,
	}, nil
}

// PublishFriendDirectNotice appends a quiet system notice inside a P2P 1v1 friend topic
// (e.g. when a local cat reply could not sync because the peer went offline).
func (e *Engine) PublishFriendDirectNotice(topicID, text string) {
	if strings.TrimSpace(topicID) == "" || strings.TrimSpace(text) == "" {
		return
	}
	e.publishSystemNotice(topicID, text)
}

// MarkPeerReplySentOutOfBand marks an active turn in a peer-synced topic as having already
// sent a reply via an out-of-band CLI command so its owner-facing closing summary is not
// broadcast a second time to the remote peer or group.
func (e *Engine) MarkPeerReplySentOutOfBand(topicID, agentID string) {
	tid := strings.TrimSpace(topicID)
	aid := strings.TrimSpace(agentID)
	if tid == "" || aid == "" {
		return
	}
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: tid, agentID: aid}]; s != nil && s.busy {
		s.peerRepliedOutOfBand = true
	}
	e.mu.Unlock()
}

// friendDirectOutboundReplyTo derives a privacy-safe replyTo label when syncing a local cat's
// reply to a P2P 1v1 friend. Incoming peer messages store our local friend remark in SenderName,
// which MUST NEVER leak over the wire (ADR 020): peer-human triggers yield "" and peer-cat
// triggers yield only the peer's own cat name.
func friendDirectOutboundReplyTo(trigger store.Message) string {
	if trigger.SenderType == store.SenderEvent &&
		trigger.EventMeta != nil &&
		trigger.EventMeta.EventType == FriendDirectEventType {
		var kind, cat string
		for _, part := range strings.Split(trigger.EventMeta.Title, "|") {
			if strings.HasPrefix(part, "kind=") {
				kind = strings.TrimSpace(strings.TrimPrefix(part, "kind="))
			} else if strings.HasPrefix(part, "cat=") {
				cat = strings.TrimSpace(strings.TrimPrefix(part, "cat="))
			}
		}
		if kind == "cat" {
			return cat
		}
		return ""
	}
	if trigger.SenderType == store.SenderUser || trigger.SenderType == store.SenderAgent {
		return strings.TrimSpace(trigger.SenderName)
	}
	return ""
}
