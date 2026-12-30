package engine

import (
	"context"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	// DeviceEventType identifies same-sovereignty owned-device cross-machine dispatches.
	DeviceEventType = "device_message"

	// DeviceThreadIDEnv and DeviceIDEnv bind an incoming owned-device turn to its originating
	// thread and peer computer so `clowder device send` routes replies accurately even when
	// `--thread` is omitted.
	DeviceThreadIDEnv = "CLOWDER_DEVICE_THREAD_ID"
	DeviceIDEnv       = "CLOWDER_DEVICE_ID"
)

func extractDeviceTriggerContext(msg store.Message) (deviceID, threadID string) {
	if msg.SenderType != store.SenderEvent || msg.EventMeta == nil || msg.EventMeta.EventType != DeviceEventType {
		return "", ""
	}
	deviceID = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(msg.EventMeta.SourceID), "device:"))
	if !reSafeFriendID.MatchString(deviceID) {
		return "", ""
	}
	tid, _, _, _, _ := parseFriendEventTopicKeyFull(msg.EventMeta.TopicKey)
	tid = strings.TrimSpace(tid)
	if !reSafeFriendID.MatchString(tid) {
		return "", ""
	}
	return deviceID, tid
}

// ActiveDeviceTurnBinding returns the (deviceID, threadID) bound to an active turn woken
// by an incoming same-sovereignty owned-device message.
func (e *Engine) ActiveDeviceTurnBinding(topicID, agentID string) (string, string) {
	if topicID == "" || agentID == "" {
		return "", ""
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if s := e.slots[slotKey{topicID: topicID, agentID: agentID}]; s != nil && s.busy {
		return s.activeDeviceID, s.activeDeviceThreadID
	}
	return "", ""
}

// DeviceOutboundRecord records an outbound same-sovereignty dispatch to another of the user's computers.
type DeviceOutboundRecord struct {
	TopicID       string
	FromAgentID   string
	FromCatName   string
	DeviceID      string
	DeviceName    string
	TargetCatName string
	Via           string // lan | relay | offline
	LatencyMS     int64
	ThreadID      string
	Text          string
	Attachments   []store.Attachment
	Offline       bool
	ErrorText     string
}

// DeviceIncomingDelivery describes an authenticated message arriving from another of the user's computers.
type DeviceIncomingDelivery struct {
	DeviceID           string
	DeviceName         string
	FromCatName        string
	TargetAgentID      string
	TargetCatName      string
	Via                string // lan | relay
	ThreadID           string
	Text               string
	Attachments        []store.Attachment
	PrepareAttachments func(topicID string) ([]store.Attachment, error)
	MatchedTopicID     string
	MatchedAgentID     string
	MatchedOrigin      bool
}

// BuildDevicesSystemPrompt returns a concise 3-line L0 prompt hint for dispatching work
// to other computers owned by the same user. Callers must return "" when no owned nodes exist.
func BuildDevicesSystemPrompt(loc i18n.Locale, nodeList string) string {
	nodeList = strings.TrimSpace(nodeList)
	if nodeList == "" {
		return ""
	}
	if i18n.IsEnglish(loc) {
		return fmt.Sprintf(`# My Devices (Same-Owner Computers)
- Linked computers: %s (check status/cats: `+"`\"$CLOWDER_BIN\" device list`"+`)
- Dispatch tasks/files directly to cats on your other computers (LAN direct first, E2EE relay fallback, auto-allowed): `+"`\"$CLOWDER_BIN\" device send <deviceNameOrId> [--cat <catName>] [--file <path>] [--work <id|slug>] \"message\"`"+`
- Replies from your other computers return directly to this topic.`, nodeList)
	}
	return fmt.Sprintf(`# 我的设备（本人跨机协同）
- 已配对电脑：%s（查状态与猫猫：`+"`\"$CLOWDER_BIN\" device list`"+`）
- 直接向本人另一台电脑上的猫派活或传文件（局域网直连优先、中继加密兜底、同主权免审）：`+"`\"$CLOWDER_BIN\" device send <设备名或ID> [--cat <猫名>] [--file <路径>] [--work <作品>] \"消息\"`"+`
- 对方电脑的回执会自动落回本话题。`, nodeList)
}

// EnsureDeviceTopic lazily creates (or unarchives) the dedicated dispatch topic for an owned peer device.
func (e *Engine) EnsureDeviceTopic(ctx context.Context, deviceID, deviceName, defaultAgentID string) (store.Topic, error) {
	cleanName := strings.TrimSpace(deviceName)
	if cleanName == "" {
		cleanName = deviceID
	}
	title := i18n.Pick(e.resolvedLocale(ctx), "跨机协同 · "+cleanName, "Device · "+cleanName)
	return e.ensureKeyedTopic(ctx, store.DeviceTopicExternalKey(deviceID), title, defaultAgentID)
}

// RecordDeviceOutbound records a quiet same-sovereignty cross-device dispatch row in the originating topic.
func (e *Engine) RecordDeviceOutbound(ctx context.Context, rec DeviceOutboundRecord) (store.Message, error) {
	topicID := strings.TrimSpace(rec.TopicID)
	if topicID == "" {
		return store.Message{}, nil
	}
	loc := e.resolvedLocale(ctx)
	fromName := strings.TrimSpace(rec.FromCatName)
	if fromName == "" {
		fromName = rec.FromAgentID
	}
	body := strings.TrimSpace(rec.Text)
	if rec.Offline {
		errTxt := strings.TrimSpace(rec.ErrorText)
		if errTxt == "" {
			errTxt = fmt.Sprintf("%s 当前离线，消息未送达", rec.DeviceName)
		}
		if body != "" {
			body = fmt.Sprintf("【未送达 · %s】\n%s", errTxt, body)
		} else {
			body = fmt.Sprintf("【未送达 · %s】", errTxt)
		}
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:        topicID,
		Channel:        store.ChannelDM,
		SenderType:     store.SenderAgent,
		SenderName:     fromName,
		AgentID:        strings.TrimSpace(rec.FromAgentID),
		PeerTopicID:    "device:" + strings.TrimSpace(rec.DeviceID),
		PeerTopicTitle: formatFriendPeerTitle(rec.DeviceName, rec.TargetCatName, rec.Via, rec.LatencyMS, loc),
		PeerDirection:  store.PeerDirOut,
		Content:        body,
		Attachments:    rec.Attachments,
		Status:         store.StatusComplete,
		EventMeta: &store.EventMeta{
			SourceID:   "device:" + strings.TrimSpace(rec.DeviceID),
			SourceName: strings.TrimSpace(rec.DeviceName),
			EventType:  DeviceEventType,
			TopicKey:   encodeFriendEventTopicKey(rec.ThreadID, rec.Via, rec.TargetCatName),
		},
	})
	if err != nil {
		return store.Message{}, err
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: msg})
	return msg, nil
}

// DeliverDeviceIncoming persists an authenticated same-sovereignty message from another of the user's
// computers and wakes or steers the target cat. Work-topic replies land back in the originating topic;
// new dispatches land in the device's dedicated topic.
func (e *Engine) DeliverDeviceIncoming(ctx context.Context, in DeviceIncomingDelivery) (FriendIncomingOutcome, error) {
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return FriendIncomingOutcome{}, err
	}
	loc := e.resolvedLocale(ctx)
	cleanName := sanitizeFriendPromptLabel(in.DeviceName, 48)
	if cleanName == "" {
		cleanName = "my-device"
	}
	fromCat := sanitizeFriendPromptLabel(in.FromCatName, 48)
	senderLabel := cleanName
	if fromCat != "" {
		senderLabel = senderLabel + " · " + fromCat
	}
	safeThread := strings.TrimSpace(in.ThreadID)
	if !reSafeFriendID.MatchString(safeThread) {
		safeThread = ""
	}
	meta := &store.EventMeta{
		SourceID:   "device:" + strings.TrimSpace(in.DeviceID),
		SourceName: senderLabel,
		EventType:  DeviceEventType,
		TopicKey:   encodeFriendEventTopicKey(safeThread, in.Via, fromCat),
	}

	targetID := resolveFriendTargetAgent(in.TargetAgentID, agents)
	if targetID == "" {
		return FriendIncomingOutcome{}, fmt.Errorf("no callable cat available to handle device message")
	}
	targetName := agentDisplayNameByID(agents, targetID)

	// Route 1: Reply to an originating work topic.
	if in.MatchedOrigin && strings.TrimSpace(in.MatchedTopicID) != "" {
		if tp, terr := e.store.GetTopic(ctx, in.MatchedTopicID); terr == nil && !tp.Archived && !store.IsDeviceTopicExternalKey(tp.ExternalKey) {
			atts := in.Attachments
			if in.PrepareAttachments != nil {
				prepared, perr := in.PrepareAttachments(tp.ID)
				if perr != nil {
					return FriendIncomingOutcome{}, perr
				}
				atts = prepared
			}
			dmMsg, cerr := e.store.CreateMessage(ctx, store.Message{
				TopicID:          tp.ID,
				Channel:          store.ChannelDM,
				SenderType:       store.SenderEvent,
				SenderName:       senderLabel,
				RecipientAgentID: targetID,
				PeerTopicID:      "device:" + strings.TrimSpace(in.DeviceID),
				PeerTopicTitle:   formatFriendPeerTitle(cleanName, fromCat, in.Via, 0, loc),
				PeerDirection:    store.PeerDirIn,
				Content:          strings.TrimSpace(in.Text),
				Attachments:      atts,
				Status:           store.StatusComplete,
				EventMeta:        meta,
			})
			if cerr != nil {
				return FriendIncomingOutcome{}, cerr
			}
			e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: dmMsg})
			steerPrompt := e.formatExternalEventPromptForLocale(dmMsg, loc)
			if attBlock := formatAttachmentBlockForLocale(dmMsg.Attachments, loc); attBlock != "" {
				steerPrompt += "\n\n" + attBlock
			}
			note := i18n.Pick(loc, fmt.Sprintf("收到本人设备回执 · %s", senderLabel), fmt.Sprintf("Reply from my device · %s", senderLabel))
			e.steerOrEnqueueDeviceMessage(tp.ID, targetID, dmMsg, steerPrompt, note)
			return FriendIncomingOutcome{
				TopicID:       tp.ID,
				AgentID:       targetID,
				TargetCatName: targetName,
				MessageID:     dmMsg.ID,
			}, nil
		}
	}

	// Route 2: Unsolicited dispatch -> dedicated same-sovereignty device topic.
	devTopic, err := e.EnsureDeviceTopic(ctx, in.DeviceID, cleanName, targetID)
	if err != nil {
		return FriendIncomingOutcome{}, err
	}
	atts := in.Attachments
	if in.PrepareAttachments != nil {
		prepared, perr := in.PrepareAttachments(devTopic.ID)
		if perr != nil {
			return FriendIncomingOutcome{}, perr
		}
		atts = prepared
	}
	msg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:        devTopic.ID,
		Channel:        store.ChannelPublic,
		SenderType:     store.SenderEvent,
		SenderName:     senderLabel,
		PeerTopicID:    "device:" + strings.TrimSpace(in.DeviceID),
		PeerTopicTitle: formatFriendPeerTitle(cleanName, fromCat, in.Via, 0, loc),
		PeerDirection:  store.PeerDirIn,
		Content:        strings.TrimSpace(in.Text),
		Attachments:    atts,
		Status:         store.StatusComplete,
		EventMeta:      meta,
	})
	if err != nil {
		return FriendIncomingOutcome{}, err
	}
	e.broker.Publish(devTopic.ID, SSEEvent{Type: "message_created", Data: msg})
	if updatedTopic, gerr := e.store.GetTopic(ctx, devTopic.ID); gerr == nil {
		e.publishTopicUpdated(updatedTopic)
	}
	steerPrompt := e.formatExternalEventPromptForLocale(msg, loc)
	if attBlock := formatAttachmentBlockForLocale(msg.Attachments, loc); attBlock != "" {
		steerPrompt += "\n\n" + attBlock
	}
	note := i18n.Pick(loc, fmt.Sprintf("收到本人设备派活 · %s", senderLabel), fmt.Sprintf("Task from my device · %s", senderLabel))
	e.steerOrEnqueueDeviceMessage(devTopic.ID, targetID, msg, steerPrompt, note)
	return FriendIncomingOutcome{
		TopicID:       devTopic.ID,
		AgentID:       targetID,
		TargetCatName: targetName,
		MessageID:     msg.ID,
	}, nil
}

func (e *Engine) steerOrEnqueueDeviceMessage(topicID, agentID string, msg store.Message, steerPrompt, routingNote string) {
	incomingDevID, incomingThreadID := extractDeviceTriggerContext(msg)
	rtAtts := toRuntimeAttachments(msg.Attachments)
	allowLocked := func(s *agentSlot) bool {
		if s.activeDeviceThreadID == "" {
			return true
		}
		return incomingThreadID != "" && s.activeDeviceThreadID == incomingThreadID && s.activeDeviceID == incomingDevID
	}
	if ok, _ := e.steerActive(steerRequest{
		topicID:      topicID,
		agentID:      agentID,
		text:         steerPrompt,
		seenMsgID:    msg.ID,
		attachments:  rtAtts,
		publicOnly:   true,
		splitSegment: true,
		localOnly:    true,
		allowSlot:    allowLocked,
	}); ok {
		return
	}
	_ = e.enqueue(queuedTask{
		topicID:     topicID,
		agentID:     agentID,
		trigger:     msg,
		routingNote: routingNote,
	})
}

func formatDeviceMessagePrompt(m store.Message, deviceID, deviceName, fromCat, via, threadID string, isWorkReply bool, loc i18n.Locale) string {
	var b strings.Builder
	viaLabel := formatFriendViaLabel(via, 0, loc)
	cleanDevice := sanitizeFriendPromptLabel(deviceName, 48)
	cleanCat := sanitizeFriendPromptLabel(fromCat, 48)
	who := cleanDevice
	if cleanCat != "" {
		if who != "" {
			who = who + " · " + cleanCat
		} else {
			who = cleanCat
		}
	}
	if who == "" {
		who = "my-device"
	}

	replyTarget := strings.TrimSpace(deviceID)
	if !reSafeFriendID.MatchString(replyTarget) {
		replyTarget = "<deviceId>"
	}
	threadFlag := ""
	if tid := strings.TrimSpace(threadID); reSafeFriendID.MatchString(tid) {
		threadFlag = fmt.Sprintf(" --thread %s", tid)
	}

	bodyText := strings.TrimSpace(m.Content)
	if bodyText == "" && len(m.Attachments) > 0 {
		if i18n.IsEnglish(loc) {
			bodyText = fmt.Sprintf("(attached %d file(s))", len(m.Attachments))
		} else {
			bodyText = fmt.Sprintf("（附带 %d 个文件）", len(m.Attachments))
		}
	}

	if i18n.IsEnglish(loc) {
		if isWorkReply {
			fmt.Fprintf(&b, "[My Device Reply · from %s (%s)]\n", who, viaLabel)
		} else {
			fmt.Fprintf(&b, "[My Device Dispatch (Same-Owner Host) · from %s (%s)]\n", who, viaLabel)
		}
		fmt.Fprintf(&b, "<device_message from=%q via=%q>\n", who, viaLabel)
		b.WriteString(escapeExternalEventBody(bodyText))
		b.WriteString("\n</device_message>\n")
		if isWorkReply {
			fmt.Fprintf(&b, "(Reply to the remote host if needed via `\"$CLOWDER_BIN\" device send %s%s \"...\"`, or summarize the result for the user in this topic.)", replyTarget, threadFlag)
		} else {
			fmt.Fprintf(&b, "(When finished, report back to the originating computer via `\"$CLOWDER_BIN\" device send %s%s \"result\"`.)", replyTarget, threadFlag)
		}
		return b.String()
	}

	if isWorkReply {
		fmt.Fprintf(&b, "[我的设备回执 · 来自 %s（%s）]\n", who, viaLabel)
	} else {
		fmt.Fprintf(&b, "[我的设备跨机派活（本人同主权电脑） · 来自 %s（%s）]\n", who, viaLabel)
	}
	fmt.Fprintf(&b, "<device_message from=%q via=%q>\n", who, viaLabel)
	b.WriteString(escapeExternalEventBody(bodyText))
	b.WriteString("\n</device_message>\n")
	if isWorkReply {
		fmt.Fprintf(&b, "（如需继续向对方电脑补充指令，运行 `\"$CLOWDER_BIN\" device send %s%s \"...\"`；已拿到结果直接在本话题向主人汇报即可。）", replyTarget, threadFlag)
	} else {
		fmt.Fprintf(&b, "（完成后请调用 `\"$CLOWDER_BIN\" device send %s%s \"结果回执\"` 回传给发起电脑。）", replyTarget, threadFlag)
	}
	return b.String()
}
