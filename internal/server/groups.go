package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SetGroupsManager wires the Cat Groups E2EE collaboration manager onto HTTP server and engine.
func (s *Server) SetGroupsManager(mgr *friends.GroupManager) {
	s.remoteState.reservedPortsMu.Lock()
	s.remoteState.groups = mgr
	relayMgr := s.remoteState.relay
	s.remoteState.reservedPortsMu.Unlock()
	if mgr == nil {
		return
	}
	if relayMgr != nil {
		relayMgr.AddPeerStatusObserver(func(deviceID string, online bool, _ string) {
			mgr.HandlePeerOnlineChange(deviceID, online)
		})
	}

	mgr.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			prof := s.resolveUserProfile(ctx)
			displayName := prof.Name
			if strings.TrimSpace(displayName) == "" {
				displayName = "我的猫咖"
			}
			agents, err := s.listResolvedAgents(ctx)
			if err != nil {
				return displayName, prof.Avatar, nil, err
			}
			cats := make([]store.CatGroupCat, 0, len(agents))
			for _, a := range agents {
				if !a.Available {
					continue
				}
				catName := strings.TrimSpace(a.DisplayName)
				if catName == "" {
					catName = strings.TrimSpace(a.Name)
				}
				cats = append(cats, store.CatGroupCat{
					ID:      a.ID,
					Name:    catName,
					Color:   a.Color,
					Avatar:  a.Avatar,
					Adapter: a.Adapter,
					Model:   a.Model,
				})
			}
			return displayName, prof.Avatar, cats, nil
		},
		func(deviceID string) bool {
			fm := s.friendsManager()
			if fm == nil {
				return false
			}
			_, ok := fm.GetFriend(deviceID)
			return ok
		},
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
			if s.engine == nil {
				return store.Topic{}, errors.New("engine unavailable")
			}
			return s.engine.EnsureGroupTopic(ctx, groupID, name)
		},
		func(ctx context.Context, topicID, name string) error {
			tp, err := s.store.GetTopic(ctx, topicID)
			if err != nil {
				return err
			}
			tp.Title = name
			updated, err := s.store.UpdateTopic(ctx, tp)
			if err == nil && s.engine != nil {
				s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
			}
			return err
		},
		func(ctx context.Context, topicID string) error {
			tp, err := s.store.GetTopic(ctx, topicID)
			if err != nil {
				if errors.Is(err, store.ErrNotFound) {
					if s.engine != nil {
						s.engine.Cancel(topicID, "")
						s.engine.CancelEndlessTimer(topicID)
						s.engine.CleanupTopicDirs(topicID)
					}
					s.forgetTopic(topicID)
					return nil
				}
				return err
			}
			return s.deleteTopicAndCleanup(ctx, tp)
		},
		func(ctx context.Context, ev friends.IncomingMessageEvent) error {
			return s.handleIncomingGroupMessage(ctx, mgr, ev)
		},
	)

	s.bindGroupFriendProviders(mgr)
	s.wireFriendsGroupHooks()
	if s.engine != nil {
		mgr.SetApplyTopicMutedHook(func(ctx context.Context, topicID string, muted bool) {
			_, _ = s.engine.SetTopicMuted(ctx, topicID, muted)
		})
	}

	mgr.SetObservers(
		func(snap friends.GroupSnapshotView) {
			if s.engine != nil {
				s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
					Type: "groups_updated",
					Data: snap,
				})
			}
		},
		func(groupID string, working []friends.WorkingPayload) {
			if s.engine != nil {
				s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
					Type: "group_working",
					Data: map[string]any{
						"groupId": groupID,
						"working": working,
					},
				})
			}
		},
	)

	if s.engine != nil {
		s.engine.SetGroupTopicReboundHook(func(ctx context.Context, groupID, topicID string) {
			mgr.NotifyUpdated(ctx)
		})
		s.engine.SetGroupPromptResolver(func(topicID string, loc i18n.Locale) string {
			g, err := s.store.GetCatGroupByTopicID(context.Background(), topicID)
			if err != nil {
				return ""
			}
			members := mgr.ResolvedMembers(context.Background(), g)
			label, isDirect := s.resolveGroupDisplayContext(context.Background(), g, members)
			return engine.BuildGroupSystemPrompt(label, members, isDirect, loc)
		})
		s.engine.SetGroupTurnHooks(
			func(parentCtx context.Context, topicID string, agent store.Agent, working bool) {
				if parentCtx == nil {
					parentCtx = context.Background()
				}
				ctx, cancel := context.WithTimeout(parentCtx, 5*time.Second)
				defer cancel()
				g, err := s.store.GetCatGroupByTopicID(ctx, topicID)
				if err != nil {
					return
				}
				catName := strings.TrimSpace(agent.DisplayName)
				if catName == "" {
					catName = strings.TrimSpace(agent.Name)
				}
				mgr.BroadcastWorking(ctx, g.ID, agent.ID, catName, working)
			},
			func(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message) {
				s.handleLocalGroupCatReply(ctx, mgr, topicID, agent, replyTo, msg)
			},
		)
	}
}

func (s *Server) handleLocalGroupCatReply(ctx context.Context, mgr *friends.GroupManager, topicID string, agent store.Agent, replyTo string, msg store.Message) {
	sendCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	g, err := s.store.GetCatGroupByTopicID(sendCtx, topicID)
	if err != nil {
		return
	}
	catName := strings.TrimSpace(agent.DisplayName)
	if catName == "" {
		catName = strings.TrimSpace(agent.Name)
	}
	// Upload ONLY the final dialogue text (never local tool traces or thinking steps).
	// For 1:1 direct chats, bind the broadcast to the original pair so a legacy peer adding
	// a third member mid-turn can never receive the private cat reply.
	myID := s.groupMyDeviceID()
	members := mgr.ResolvedMembers(sendCtx, g)
	var allowedMembers []string
	if peerID, isDirect := mgr.DirectChatPeerWithMembers(g, members); isDirect && peerID != "" {
		allowedMembers = []string{myID, peerID}
	}
	rec, wire, sendErr := mgr.SendCatMessage(sendCtx, g.ID, agent.ID, catName, agent.Color, agent.Adapter, replyTo, msg.Content, nil, allowedMembers...)
	if sendErr != nil {
		if errors.Is(sendErr, relay.ErrRoomMembersChanged) {
			_ = mgr.SyncAll(sendCtx)
		}
		return
	}
	// Backfill global room msgId (ExternalID) onto our local agent reply so cross-host
	// quotes can reference and jump to it without disturbing auth=auto markers.
	if strings.TrimSpace(rec.MsgID) != "" && msg.ID != "" {
		meta := store.EventMeta{
			SourceID:   "group:" + strings.TrimSpace(g.ID),
			SourceName: catName,
			EventType:  engine.GroupEventType,
			ExternalID: strings.TrimSpace(rec.MsgID),
		}
		if msg.EventMeta != nil {
			meta = *msg.EventMeta
			if strings.TrimSpace(meta.SourceID) == "" {
				meta.SourceID = "group:" + strings.TrimSpace(g.ID)
			}
			if strings.TrimSpace(meta.EventType) == "" {
				meta.EventType = engine.GroupEventType
			}
			meta.ExternalID = strings.TrimSpace(rec.MsgID)
		}
		if strings.TrimSpace(meta.TopicKey) == "" && rec.Seq > 0 {
			meta.TopicKey = fmt.Sprintf("group_seq:%d", rec.Seq)
		}
		if uerr := s.store.UpdateMessageEventMeta(sendCtx, msg.ID, &meta); uerr == nil {
			msg.EventMeta = &meta
			s.engine.Broker().Publish(topicID, engine.SSEEvent{Type: "message_done", Data: msg})
		}
	}
	// Also support same-host multi-cat relay when a local cat @-mentions another local cat in this group.
	localTargets := resolveLocalGroupWakeTargets(friends.IncomingMessageEvent{
		Group:   g,
		Members: members,
		Wire:    wire,
	}, myID)
	relayTargets := make([]string, 0, len(localTargets))
	for _, tid := range localTargets {
		if tid != agent.ID {
			relayTargets = append(relayTargets, tid)
		}
	}
	if len(relayTargets) > 0 {
		if msg.EventMeta != nil && msg.EventMeta.TopicKey == "auth=auto" {
			s.engine.WakeGroupLocalCatsAuto(sendCtx, topicID, g.Name, msg, relayTargets)
		} else {
			s.engine.WakeGroupLocalCats(sendCtx, topicID, g.Name, msg, relayTargets)
		}
	}
}

func (s *Server) wireFriendsGroupHooks() {
	s.remoteState.reservedPortsMu.Lock()
	fm := s.friendsManager()
	gm := s.remoteState.groups
	s.remoteState.reservedPortsMu.Unlock()
	if fm != nil && s.store != nil {
		fm.SetHasGroupsProvider(func() bool {
			groups, err := s.store.ListCatGroups(context.Background())
			return err == nil && len(groups) > 0
		})
	}
	if gm != nil {
		if fm != nil {
			gm.AttachLANManager(fm)
		}
		gm.SetActivatedHook(func() {
			if cur := s.friendsManager(); cur != nil {
				_ = cur.Activate()
			}
		})
	}
}

func (s *Server) bindGroupFriendProviders(mgr *friends.GroupManager) {
	mgr.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		fm := s.friendsManager()
		if fm == nil {
			return "", false
		}
		f, ok := fm.GetFriend(deviceID)
		if !ok || strings.TrimSpace(f.SignPub) == "" {
			return "", false
		}
		return strings.TrimSpace(f.SignPub), true
	})

	mgr.SetFriendExposedCatsProvider(func(ctx context.Context, deviceID string) ([]string, bool) {
		fm := s.friendsManager()
		if fm == nil {
			return nil, false
		}
		_, exposed, ok := fm.ExposedCatsForConfirmedFriend(ctx, deviceID)
		if !ok {
			return nil, false
		}
		ids := make([]string, 0, len(exposed))
		for _, c := range exposed {
			if cid := strings.TrimSpace(c.ID); cid != "" {
				ids = append(ids, cid)
			}
		}
		return ids, true
	})
}

func (s *Server) groupMyDeviceID() string {
	if s.remoteState.relay != nil && s.remoteState.relay.Identity() != nil {
		return s.remoteState.relay.Identity().DeviceID()
	}
	return ""
}

func (s *Server) previewGroupRouting(ctx context.Context, tp store.Topic, content string) engine.RoutingDecision {
	dec := engine.RoutingDecision{
		TargetAgentIDs: []string{},
		Mode:           engine.ModeIdeate,
		Explicit:       false,
		Layer:          "group_mention",
		Reason:         "猫猫群未显式 @ 群内猫（普通发言不唤醒）",
	}
	mgr := s.remoteState.groups
	if mgr == nil || strings.TrimSpace(content) == "" {
		return dec
	}
	groupID := store.GroupIDFromExternalKey(tp.ExternalKey)
	g, err := s.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return dec
	}
	members := mgr.ResolvedMembers(ctx, g)
	isDirect := mgr.IsDirectChatWithMembers(g, members)
	if isDirect {
		dec.Reason = "好友对话未显式 @ 猫（普通发言不唤醒）"
	}
	mentions := friends.ParseGroupMentionsForRoom(content, members, isDirect)
	localTargets := resolveLocalGroupWakeTargets(friends.IncomingMessageEvent{
		Group:   g,
		Members: members,
		Wire:    friends.WireMessage{Mentions: mentions},
	}, s.groupMyDeviceID())
	if len(localTargets) > 0 {
		dec.TargetAgentIDs = localTargets
		dec.Explicit = true
		if isDirect {
			dec.Reason = "好友对话显式点名"
		} else {
			dec.Reason = "猫猫群显式点名"
		}
	}
	return dec
}

func (s *Server) handleIncomingGroupMessage(ctx context.Context, mgr *friends.GroupManager, ev friends.IncomingMessageEvent) error {
	if s.engine == nil {
		return nil
	}
	myID := s.groupMyDeviceID()
	ev.Members = mgr.ResolvedMembers(ctx, ev.Group)

	// Determine which of OUR local cats in this group are explicitly @-mentioned.
	isDirect := mgr.IsDirectChatWithMembers(ev.Group, ev.Members)
	wakeIDs := resolveLocalGroupWakeTargets(ev, myID)
	allowedWake := wakeIDs
	needConfirm := false
	senderBlocked := !ev.FromMe && s.friendsManager() != nil && s.friendsManager().IsBlocked(ev.SenderDeviceID)
	if !ev.FromMe && len(wakeIDs) > 0 {
		if senderBlocked {
			allowedWake = nil
		} else {
			effectivePolicy := store.EffectiveGroupWakePolicy(ev.Group, isDirect)
			switch effectivePolicy {
			case store.GroupWakeAll:
			case store.GroupWakeFriends:
				if !mgr.IsFriend(ev.SenderDeviceID) {
					needConfirm = true
					allowedWake = nil
				}
			default:
				needConfirm = true
				allowedWake = nil
			}
		}
	}

	// Build attachment descriptors; auto-decrypt files when waking a local cat so it can read them directly.
	attachments := make([]store.Attachment, 0, len(ev.Wire.Files))
	for _, fref := range ev.Wire.Files {
		if !friends.IsSafeGroupIdentifier(fref.FileID) {
			continue
		}
		if len(allowedWake) > 0 {
			if att, derr := mgr.DownloadGroupFile(ctx, ev.Group.ID, fref.FileID); derr == nil {
				attachments = append(attachments, att)
				continue
			}
		}
		attachments = append(attachments, friends.BuildLazyAttachment(ev.Group.ID, fref))
	}

	mentionedMe := !ev.FromMe && !senderBlocked && friends.IsHumanMentioned(ev.Wire.Mentions, myID, !isDirect)
	msg, err := s.engine.DeliverGroupIncoming(ctx, engine.GroupIncomingDelivery{
		GroupID:           ev.Group.ID,
		GroupName:         ev.Group.Name,
		Seq:               ev.Seq,
		MsgID:             ev.MsgID,
		SenderDeviceID:    ev.SenderDeviceID,
		SenderName:        ev.Wire.SenderName,
		SenderKind:        ev.Wire.SenderKind,
		CatName:           ev.Wire.CatName,
		CatColor:          ev.Wire.CatColor,
		CatAdapter:        ev.Wire.CatAdapter,
		ReplyTo:           ev.Wire.ReplyTo,
		Quote:             ev.Wire.Quote,
		Text:              ev.Wire.Text,
		Attachments:       attachments,
		FromMe:            ev.FromMe,
		MentionedMe:       mentionedMe,
		WakeLocalAgentIDs: allowedWake,
		IsRenameOrSystem:  ev.Wire.Kind == "rename" || ev.Wire.Kind == "system",
	})
	if err != nil {
		return err
	}
	if needConfirm && msg.ID != "" && len(wakeIDs) > 0 {
		s.proposeGroupWakeApproval(ctx, msg.TopicID, msg.ID, ev.Group.ID, ev.Wire.SenderName, ev.SenderDeviceID, wakeIDs)
	}
	return nil
}

func resolveLocalGroupWakeTargets(ev friends.IncomingMessageEvent, myDeviceID string) []string {
	var myMemberCats []store.CatGroupCat
	for _, m := range ev.Members {
		if m.DeviceID == myDeviceID {
			myMemberCats = m.Cats
			break
		}
	}
	return resolveMentionedLocalCatIDs(ev.Wire.Mentions, myDeviceID, ev.Group.MyCatIDs, myMemberCats, "")
}

func (s *Server) handlePostGroupTopicMessage(
	w http.ResponseWriter,
	r *http.Request,
	tp store.Topic,
	senderName, content string,
	attachments []store.Attachment,
	quote *store.MessageQuote,
) {
	mgr := s.remoteState.groups
	if mgr == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	groupID := store.GroupIDFromExternalKey(tp.ExternalKey)
	g, err := s.store.GetCatGroup(r.Context(), groupID)
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("未找到对应的猫猫群"))
		return
	}
	if g.TopicID != tp.ID && s.engine != nil {
		if ensured, eerr := s.engine.EnsureGroupTopic(r.Context(), g.ID, g.Name); eerr == nil && ensured.ID != "" {
			g.TopicID = ensured.ID
		}
	}

	myID := s.groupMyDeviceID()
	members := mgr.ResolvedMembers(r.Context(), g)
	var allowedMembers []string
	if peerID, isDirect := mgr.DirectChatPeerWithMembers(g, members); isDirect && peerID != "" {
		allowedMembers = []string{myID, peerID}
		if len(attachments) > 0 && !mgr.VerifyRoomMembersSubset(r.Context(), g.ID, allowedMembers) {
			_ = mgr.SyncAll(r.Context())
			writeErr(w, http.StatusConflict, errors.New("该对话已拉入新成员，不再是 1 对 1 好友私聊，本次发送已取消以防泄露"))
			return
		}
	}

	// Encrypt and upload any attached files to the hub blob store first.
	fileRefs := make([]friends.GroupFileRef, 0, len(attachments))
	for _, att := range attachments {
		if strings.TrimSpace(att.Path) == "" {
			continue
		}
		ref, uerr := mgr.UploadGroupFile(r.Context(), g.ID, att.Path, att.Name, att.MimeType, allowedMembers...)
		if uerr != nil {
			if errors.Is(uerr, relay.ErrRoomMembersChanged) {
				_ = mgr.SyncAll(r.Context())
				writeErr(w, http.StatusConflict, errors.New("该对话已拉入新成员，不再是 1 对 1 好友私聊，本次发送已取消以防泄露"))
				return
			}
			writeErr(w, groupSendHTTPStatus(uerr), uerr)
			return
		}
		ref.IsSticker = att.IsSticker && ref.IsImage
		fileRefs = append(fileRefs, ref)
	}

	rec, wire, err := mgr.SendHumanMessageWithQuote(r.Context(), g.ID, content, fileRefs, quote, allowedMembers...)
	if err != nil {
		if errors.Is(err, relay.ErrRoomMembersChanged) {
			_ = mgr.SyncAll(r.Context())
			writeErr(w, http.StatusConflict, errors.New("该对话已拉入新成员，不再是 1 对 1 好友私聊，本次发送已取消以防泄露"))
			return
		}
		writeErr(w, http.StatusBadGateway, err)
		return
	}

	localTargets := resolveLocalGroupWakeTargets(friends.IncomingMessageEvent{
		Group:   g,
		Members: members,
		Wire:    wire,
	}, myID)

	if strings.TrimSpace(senderName) == "" {
		senderName = wire.SenderName
	}
	res, err := s.engine.PostGroupHumanMessageWithQuote(r.Context(), tp.ID, senderName, content, attachments, g.ID, rec.Seq, rec.MsgID, quote, localTargets)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleGetGroups(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		p := s.currentHostRelayPolicy()
		writeJSON(w, http.StatusOK, friends.GroupSnapshotView{
			HubAvailable:            false,
			PublicRelayDisabled:     p.DisablePublicRelay,
			PreferDirectFriendTopic: p.PreferDirectFriendTopic,
			Groups:                  []friends.GroupView{},
		})
		return
	}
	writeJSON(w, http.StatusOK, maybeSlimGroupsSnapshot(r.URL.Query().Get("slim"), r.URL.Query().Get("avatars"), s.remoteState.groups.Snapshot(r.Context())))
}

func writeGroupErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, relay.ErrPublicRelayDisabled), errors.Is(err, friends.ErrGroupOwnerOnly):
		writeErr(w, http.StatusForbidden, err)
	case errors.Is(err, friends.ErrGroupMemberNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, friends.ErrHubOwnerUnsupported):
		writeErr(w, http.StatusNotImplemented, err)
	case errors.Is(err, friends.ErrGroupOwnerLeaveHubFailed):
		writeErr(w, http.StatusBadGateway, err)
	default:
		writeErr(w, http.StatusBadRequest, err)
	}
}

func (s *Server) handleCreateGroup(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	var body struct {
		Name            string   `json:"name"`
		MyCatIDs        []string `json:"myCatIds"`
		FriendDeviceIDs []string `json:"friendDeviceIds"`
		HubURL          string   `json:"hubUrl"`
	}
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	targets := s.resolveFriendInviteTargets(r.Context(), body.FriendDeviceIDs)
	view, err := s.remoteState.groups.CreateGroup(r.Context(), body.Name, body.MyCatIDs, targets, body.HubURL)
	if err != nil {
		writeGroupErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, view)
}

func (s *Server) handleUpdateGroup(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Name       *string                   `json:"name"`
		MyCatIDs   *[]string                 `json:"myCatIds"`
		WakePolicy *store.CatGroupWakePolicy `json:"wakePolicy"`
	}
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := s.remoteState.groups.UpdateGroupSettings(r.Context(), id, body.Name, body.MyCatIDs, body.WakePolicy)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleInviteGroupMembers(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		FriendDeviceIDs []string `json:"friendDeviceIds"`
	}
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	targets := s.resolveFriendInviteTargets(r.Context(), body.FriendDeviceIDs)
	if len(targets) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("未找到可邀请的猫咖好友"))
		return
	}
	for _, t := range targets {
		if err := s.remoteState.groups.InviteMember(r.Context(), id, t); err != nil {
			writeGroupErr(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, s.remoteState.groups.Snapshot(r.Context()))
}

func (s *Server) handleLeaveGroup(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	isDirect := false
	if existing, gerr := s.store.GetCatGroup(r.Context(), id); gerr == nil {
		isDirect = s.remoteState.groups.IsDirectChat(r.Context(), existing)
	}
	dissolved, err := s.remoteState.groups.LeaveGroup(r.Context(), id)
	if err != nil {
		writeGroupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"dissolved": dissolved,
		"isDirect":  isDirect,
		"snapshot":  s.remoteState.groups.Snapshot(r.Context()),
	})
}

func (s *Server) handleSyncGroups(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	if err := s.remoteState.groups.SyncAll(r.Context()); err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, s.remoteState.groups.Snapshot(r.Context()))
}

func engineGroupDeliveryFromCatSend(g store.CatGroup, seq int64, myDeviceID string, wire friends.WireMessage, atts []store.Attachment) engine.GroupIncomingDelivery {
	return engine.GroupIncomingDelivery{
		GroupID:        g.ID,
		GroupName:      g.Name,
		Seq:            seq,
		SenderDeviceID: myDeviceID,
		SenderName:     wire.SenderName,
		SenderKind:     "cat",
		CatName:        wire.CatName,
		CatColor:       wire.CatColor,
		CatAdapter:     wire.CatAdapter,
		ReplyTo:        wire.ReplyTo,
		Text:           wire.Text,
		Attachments:    atts,
		FromMe:         true,
	}
}

func (s *Server) handleSendGroupMessageCLI(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Text        string   `json:"text"`
		FilePaths   []string `json:"filePaths"`
		WorkRefs    []string `json:"workRefs"`
		AgentID     string   `json:"agentId"`
		TopicID     string   `json:"topicId"`
		DirectHuman bool     `json:"directHuman"`
	}
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	aid := strings.TrimSpace(body.AgentID)
	if body.DirectHuman && aid != "" {
		writeErr(w, http.StatusBadRequest, errors.New("directHuman 与 agentId 不能同时指定"))
		return
	}
	if aid != "" {
		if _, aerr := s.store.GetAgent(r.Context(), aid); aerr != nil {
			writeErr(w, http.StatusBadRequest, errors.New("未找到指定的本机猫成员"))
			return
		}
	}
	g, err := s.resolveGroupByIDOrName(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if s.engine != nil {
		if tp, terr := s.engine.EnsureGroupTopic(r.Context(), g.ID, g.Name); terr == nil && tp.ID != "" {
			g.TopicID = tp.ID
		}
	}

	isExplicitHuman := body.DirectHuman && aid == "" && !isAgentOrCLIRequest(r)
	needApproval := false
	if !isExplicitHuman {
		needApproval, _ = s.authorizeGroupAutoSend(r.Context(), g.ID)
	}
	approvalTopicID, ok := s.resolveOptionalTopicID(r.Context(), w, body.TopicID)
	if !ok {
		return
	}
	if needApproval && approvalTopicID == "" {
		approvalTopicID = g.TopicID
	}
	var stagedFiles []stagedWorkShareFile
	for _, fp := range body.FilePaths {
		fp = strings.TrimSpace(fp)
		if fp == "" {
			continue
		}
		realPath, verr := s.validateUploadPathBase(fp)
		if verr != nil {
			writeErr(w, http.StatusBadRequest, verr)
			return
		}
		stagedFiles = append(stagedFiles, stagedWorkShareFile{Path: realPath})
	}
	workCleanup := func() {}
	if len(body.WorkRefs) > 0 {
		if s.engine == nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("work storage unavailable"))
			return
		}
		var stageDir string
		var derr error
		if needApproval && approvalTopicID != "" {
			stageDir, derr = s.engine.TopicAttachmentsDir(approvalTopicID)
		} else {
			stageDir, derr = s.engine.StagingAttachmentsDir()
		}
		if derr != nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
			return
		}
		workFiles, cleanupWorks, stStatus, stErr := s.stageWorkRefsForTransfer(r.Context(), body.WorkRefs, stageDir)
		if stErr != nil {
			writeErr(w, stStatus, stErr)
			return
		}
		workCleanup = cleanupWorks
		if !needApproval {
			defer cleanupWorks()
		}
		stagedFiles = append(stagedFiles, workFiles...)
	}
	if strings.TrimSpace(body.Text) == "" && len(stagedFiles) == 0 {
		if needApproval {
			workCleanup()
		}
		writeErr(w, http.StatusBadRequest, errors.New("消息内容和附件不能同时为空"))
		return
	}
	if needApproval {
		s.requestGroupSendApprovalFromStaged(w, r, g, body.Text, stagedFiles, approvalTopicID, aid, workCleanup)
		return
	}

	seq, _, serr := s.sendStagedFilesToGroupWithOpts(r.Context(), g, body.Text, stagedFiles, aid, groupSendOpts{isExplicitHuman: isExplicitHuman, callerTopicID: approvalTopicID})
	if serr != nil {
		if errors.Is(serr, errGroupSendApprovalRequired) {
			s.downgradeGroupSendToApproval(w, r, g, body.Text, stagedFiles, approvalTopicID, aid)
			return
		}
		writeErr(w, groupSendHTTPStatus(serr), serr)
		return
	}
	isDirect := s.remoteState.groups.IsDirectChat(r.Context(), g)
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "seq": seq, "groupId": g.ID, "files": len(stagedFiles), "isDirect": isDirect})
}
