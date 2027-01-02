package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) friendsManager() *friends.Manager {
	return s.remoteState.friends.Load()
}

// SetFriendsManager wires the Cat Friends cross-machine manager onto the HTTP server and engine.
func (s *Server) SetFriendsManager(mgr *friends.Manager) {
	s.remoteState.reservedPortsMu.Lock()
	s.remoteState.friends.Store(mgr)
	reserved := append([]int(nil), s.remoteState.reservedPorts...)
	s.remoteState.reservedPortsMu.Unlock()
	if mgr == nil {
		return
	}
	if len(reserved) > 0 {
		mgr.SetReservedPorts(reserved...)
	}
	s.wireFriendsGroupHooks()
	s.syncSocialFriendsAntiSpamHooks()
	if dataDir, attDir, visDir := s.resolveStorageDirsForUpload(); dataDir != "" || attDir != "" || visDir != "" {
		mgr.SetStorageDirs(dataDir, attDir, visDir)
	}
	// Sync persisted user profile (settings table) into friends.json on startup if set.
	if prof, err := s.store.GetUserProfile(context.Background()); err == nil && (prof.Name != "" || prof.Avatar != "") {
		var namePtr, avatarPtr *string
		if prof.Name != "" {
			n := prof.Name
			namePtr = &n
		}
		if prof.Avatar != "" {
			a := prof.Avatar
			avatarPtr = &a
		}
		_, _ = mgr.UpdateUserProfile(context.Background(), namePtr, avatarPtr)
	}
	if s.engine != nil {
		mgr.SetIncomingHandler(func(ctx context.Context, msg friends.IncomingMessage) (friends.IncomingResult, error) {
			if msg.DirectChat {
				return s.handleIncomingFriendDirectMessage(ctx, mgr, msg)
			}
			var matchedTopicID string
			var matchedAgentID string
			var matchedOrigin bool
			if msg.MatchedRoute != nil {
				matchedTopicID = msg.MatchedRoute.LocalTopicID
				matchedAgentID = msg.MatchedRoute.LocalAgentID
				matchedOrigin = msg.MatchedRoute.Origin
			}
			var prepareAtts func(topicID string) ([]store.Attachment, error)
			var prepared []store.Attachment
			if len(msg.Files) > 0 {
				prepareAtts = func(topicID string) ([]store.Attachment, error) {
					var err error
					prepared, err = s.materializeIncomingFriendAttachments(ctx, mgr, msg.Friend.DeviceID, topicID, msg.Files)
					return prepared, err
				}
			}
			out, err := s.engine.DeliverFriendIncoming(ctx, engine.FriendIncomingDelivery{
				FriendDeviceID:     msg.Friend.DeviceID,
				FriendName:         msg.Friend.Name,
				FromCatName:        msg.FromCatName,
				FromHuman:          msg.FromHuman,
				TargetAgentID:      msg.TargetCatID,
				TargetCatName:      msg.TargetCatName,
				Via:                string(msg.Via),
				ThreadID:           msg.ThreadID,
				Hop:                msg.Hop,
				Text:               msg.Text,
				PrepareAttachments: prepareAtts,
				MatchedTopicID:     matchedTopicID,
				MatchedAgentID:     matchedAgentID,
				MatchedOrigin:      matchedOrigin,
				MatchedDirectHuman: msg.MatchedDirectHuman,
				SuppressAutoWake:   !friends.ShouldAutoWakeCat(msg.Friend),
			})
			if err != nil {
				removeFriendAttachments(prepared)
				return friends.IncomingResult{}, err
			}
			return friends.IncomingResult{
				LocalTopicID: out.TopicID,
				LocalAgentID: out.AgentID,
				TargetCat:    out.TargetCatName,
			}, nil
		})
		mgr.SetUpdatedObserver(func(snap friends.SnapshotView) {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "friends_updated",
				Data: snap,
			})
		})
		s.wireDeviceHooks(mgr)
		s.engine.SetFriendsPromptResolver(func(loc i18n.Locale) string {
			if !mgr.HasFriends() {
				return ""
			}
			return engine.BuildFriendsSystemPrompt(loc)
		})
		s.engine.SetFriendShareNoteResolver(func(deviceID string) string {
			if f, ok := mgr.GetFriend(deviceID); ok {
				return f.ShareNote
			}
			return ""
		})
		s.engine.SetFriendMutedResolver(func(deviceID string) bool {
			if f, ok := mgr.GetFriend(deviceID); ok {
				return f.Muted
			}
			return false
		})
		s.engine.SetFriendDirectHooks(
			func(topicID string, loc i18n.Locale) string {
				return s.resolveFriendDirectPrompt(topicID, loc)
			},
			func(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message) {
				s.handleFriendDirectCatReply(ctx, topicID, agent, replyTo, msg)
			},
		)
	}
}

// PauseFriendsLAN releases the isolated LAN direct listener and pauses group/friend background
// writes before hot handover transfers directory ownership to the successor.
func (s *Server) PauseFriendsLAN() {
	if s.remoteState.relay != nil {
		s.remoteState.relay.Close()
	}
	if s.remoteState.groups != nil {
		s.remoteState.groups.Close()
	}
	if fm := s.friendsManager(); fm != nil {
		fm.Close()
	}
}

// ResumeFriendsLAN restarts friends and groups background loops if a hot handover rolls back.
func (s *Server) ResumeFriendsLAN() {
	if s.remoteState.relay != nil {
		s.remoteState.relay.Start()
	}
	if fm := s.friendsManager(); fm != nil {
		fm.Start()
	}
	if s.remoteState.groups != nil {
		s.remoteState.groups.Start()
	}
}

func (s *Server) handleGetFriends(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeJSON(w, http.StatusOK, friends.SnapshotView{
			ExposedCats:      []friends.FriendCat{},
			DetectedLAN:      []string{},
			Friends:          []friends.FriendView{},
			IncomingRequests: []friends.FriendRequestView{},
			OutgoingRequests: []friends.FriendRequestView{},
		})
		return
	}
	snap := fm.Snapshot(r.Context())
	prof := s.resolveUserProfile(r.Context())
	snap.Profile.DisplayName = prof.Name
	snap.Profile.Avatar = prof.Avatar
	writeJSON(w, http.StatusOK, maybeSlimFriendsSnapshot(r.URL.Query().Get("avatars"), snap))
}

func (s *Server) handlePatchFriendsProfile(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		Activated      *bool     `json:"activated"`
		DisplayName    *string   `json:"displayName"`
		Avatar         *string   `json:"avatar"`
		DefaultCatID   *string   `json:"defaultCatId"`
		ExposedCatIDs  *[]string `json:"exposedCatIds"`
		AcceptRequests *bool     `json:"acceptRequests"`
		LANEnabled     *bool     `json:"lanEnabled"`
		LANPort        *int      `json:"lanPort"`
		ExtraLANAddrs  *[]string `json:"extraLanAddrs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	var cleanNamePtr *string
	if body.DisplayName != nil {
		if err := store.CheckMaxRunes("displayName", *body.DisplayName, store.MaxUserNameRunes); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if clean := store.SanitizeUserName(*body.DisplayName); clean != "" {
			cleanNamePtr = &clean
		}
	}
	var cleanAvatarPtr *string
	if body.Avatar != nil {
		clean, err := store.SanitizeUserAvatar(*body.Avatar)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		cleanAvatarPtr = &clean
	}
	if body.Activated != nil && !*body.Activated {
		writeErr(w, http.StatusBadRequest, errors.New("activated can only be set to true"))
		return
	}
	snap, err := fm.UpdateProfile(
		r.Context(),
		body.DisplayName,
		body.DefaultCatID,
		body.ExposedCatIDs,
		body.AcceptRequests,
		body.LANEnabled,
		body.LANPort,
		body.ExtraLANAddrs,
	)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if cleanAvatarPtr != nil {
		if updatedSnap, aerr := fm.UpdateUserProfile(r.Context(), nil, cleanAvatarPtr); aerr == nil {
			snap = updatedSnap
		}
	}
	if cleanNamePtr != nil || cleanAvatarPtr != nil {
		_, _ = s.store.SetUserProfile(r.Context(), cleanNamePtr, cleanAvatarPtr)
		resolved := s.resolveUserProfile(r.Context())
		snap.Profile.DisplayName = resolved.Name
		snap.Profile.Avatar = resolved.Avatar
		s.publishUserProfileUpdated(resolved)
		s.broadcastGroupProfileAsync()
		if cleanAvatarPtr != nil {
			s.syncPublishedSocialAvatarAsync(resolved.Avatar)
		}
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleGetFriendCard(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	card, err := fm.GetCard(r.Context())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	prof := s.resolveUserProfile(r.Context())
	card.DisplayName = prof.Name
	card.Avatar = prof.Avatar
	writeJSON(w, http.StatusOK, card)
}

func (s *Server) handleAddFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		Code  string `json:"code"`
		Alias string `json:"alias,omitempty"`
		Note  string `json:"note,omitempty"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if err := store.CheckMaxRunes("alias", body.Alias, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := store.CheckMaxRunes("note", body.Note, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := fm.AddByInput(r.Context(), body.Code, body.Alias, body.Note)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, friends.ErrFriendOffline) || errors.Is(err, relay.ErrRelayDisconnected) {
			status = http.StatusBadGateway
		} else if errors.Is(err, friends.ErrRequestsDisabled) {
			status = http.StatusForbidden
		}
		writeErr(w, status, err)
		return
	}
	if res.Status == "accepted" && res.Friend != nil && strings.TrimSpace(body.Alias) != "" {
		s.syncFriendTopicTitle(r.Context(), res.Friend.DeviceID, res.Friend.Name)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":   res.Status,
		"friend":   res.Friend,
		"request":  res.Request,
		"via":      res.Via,
		"snapshot": fm.Snapshot(r.Context()),
	})
}

func (s *Server) handleAcceptFriendRequest(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Alias string `json:"alias,omitempty"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err, "invalid json body")
			return
		}
	}
	if err := store.CheckMaxRunes("alias", body.Alias, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fv, synced, err := fm.AcceptRequest(r.Context(), id, body.Alias)
	if err != nil {
		if errors.Is(err, friends.ErrRequestNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		if errors.Is(err, friends.ErrRequestCancelled) {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(body.Alias) != "" {
		s.syncFriendTopicTitle(r.Context(), fv.DeviceID, fv.Name)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"friend":   fv,
		"synced":   synced,
		"snapshot": fm.Snapshot(r.Context()),
	})
}

func (s *Server) handleRejectFriendRequest(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := fm.RejectRequest(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrRequestNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleCancelFriendRequest(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := fm.CancelRequest(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrRequestNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleUpdateFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Name            *string   `json:"name"`
		ManualLANAddrs  *[]string `json:"manualLanAddrs"`
		ReplyPolicy     *string   `json:"replyPolicy"`
		ShareNote       *string   `json:"shareNote"`
		ExposedCatIDs   *[]string `json:"exposedCatIds"`
		Muted           *bool     `json:"muted"`
		IncomingCatWake *string   `json:"incomingCatWake"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	if body.Name != nil {
		if err := store.CheckMaxRunes("name", *body.Name, store.MaxTitleRunes); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
	}
	snap, err := fm.UpdateFriend(r.Context(), id, friends.FriendFieldsPatch{
		Name:            body.Name,
		ManualLANAddrs:  body.ManualLANAddrs,
		ReplyPolicy:     body.ReplyPolicy,
		ShareNote:       body.ShareNote,
		ExposedCatIDs:   body.ExposedCatIDs,
		Muted:           body.Muted,
		IncomingCatWake: body.IncomingCatWake,
	})
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		var pathErr *os.PathError
		if errors.As(err, &pathErr) || errors.Is(err, os.ErrPermission) {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// If friend already has a dedicated topic, keep its title synced when renamed.
	if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
		s.syncFriendTopicTitle(r.Context(), id, *body.Name)
	}
	if body.Muted != nil {
		if err := s.syncFriendMutedTopics(r.Context(), id, *body.Muted); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) directPeerOfGroup(ctx context.Context, g store.CatGroup) (string, bool) {
	var members []store.CatGroupMember
	if gm := s.remoteState.groups; gm != nil {
		members = gm.ResolvedMembers(ctx, g)
	} else if s.store != nil {
		members, _ = s.store.ListCatGroupMembers(ctx, g.ID)
	}
	return store.ResolveDirectChatPeer(g, members, s.groupMyDeviceID())
}

func (s *Server) resolveDirectFriendDeviceIDForTopic(ctx context.Context, tp store.Topic) (string, error) {
	if peerID := store.FriendDeviceIDFromExternalKey(tp.ExternalKey); peerID != "" {
		return peerID, nil
	}
	groupID := store.GroupIDFromExternalKey(tp.ExternalKey)
	if groupID == "" || s.store == nil {
		return "", nil
	}
	g, err := s.store.GetCatGroup(ctx, groupID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return "", nil
		}
		return "", err
	}
	if peerID, isDirect := s.directPeerOfGroup(ctx, g); isDirect {
		return peerID, nil
	}
	return "", nil
}

func (s *Server) syncFriendMutedTopics(ctx context.Context, deviceID string, muted bool) error {
	peerID := strings.TrimSpace(deviceID)
	if peerID == "" || s.store == nil {
		return nil
	}
	var firstErr error
	recordErr := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	apply := func(tp store.Topic) {
		if tp.ID == "" || tp.Muted == muted {
			return
		}
		var err error
		if s.engine != nil {
			_, err = s.engine.SetTopicMuted(ctx, tp.ID, muted)
		} else {
			_, err = s.store.SetTopicMuted(ctx, tp.ID, muted)
		}
		recordErr(err)
	}
	if tp, err := s.store.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(peerID)); err == nil {
		apply(tp)
	} else if !errors.Is(err, store.ErrNotFound) {
		recordErr(err)
	}
	groups, err := s.store.ListCatGroups(ctx)
	if err != nil {
		recordErr(err)
		return firstErr
	}
	for _, g := range groups {
		if directPeer, isDirect := s.directPeerOfGroup(ctx, g); !isDirect || directPeer != peerID {
			continue
		}
		var tp store.Topic
		var terr error
		if strings.TrimSpace(g.TopicID) != "" {
			tp, terr = s.store.GetTopic(ctx, g.TopicID)
		} else {
			tp, terr = s.store.GetTopicByExternalKey(ctx, store.GroupTopicExternalKey(g.ID))
		}
		if terr == nil {
			apply(tp)
		} else if !errors.Is(terr, store.ErrNotFound) {
			recordErr(terr)
		}
	}
	return firstErr
}

func (s *Server) syncTopicMutedWithFriend(ctx context.Context, tp store.Topic) error {
	peerID, err := s.resolveDirectFriendDeviceIDForTopic(ctx, tp)
	if err != nil || peerID == "" {
		return err
	}
	var firstErr error
	if fm := s.friendsManager(); fm != nil {
		if _, ferr := fm.SetFriendMuted(ctx, peerID, tp.Muted); ferr != nil {
			firstErr = ferr
		}
	}
	if serr := s.syncFriendMutedTopics(ctx, peerID, tp.Muted); serr != nil && firstErr == nil {
		firstErr = serr
	}
	return firstErr
}

func (s *Server) syncFriendTopicTitle(ctx context.Context, deviceID, name string) {
	cleanName := strings.TrimSpace(name)
	if cleanName == "" || s.store == nil {
		return
	}
	if tp, terr := s.store.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(deviceID)); terr == nil && tp.ID != "" {
		want := "好友 · " + cleanName
		if tp.Title == want {
			return
		}
		tp.Title = want
		if updated, uerr := s.store.UpdateTopic(ctx, tp); uerr == nil && s.engine != nil {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
		}
	}
}

func (s *Server) handleProbeFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	fv, err := fm.Probe(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"friend":   fv,
		"snapshot": fm.Snapshot(r.Context()),
	})
}

func (s *Server) handleEnsureFriendTopic(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil || s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	f, ok := fm.GetFriend(id)
	if !ok {
		writeErr(w, http.StatusNotFound, friends.ErrFriendNotFound)
		return
	}
	if s.remoteState.groups != nil && s.remoteState.groups.UseDirectFriendGroup() {
		tp, statusCode, err := s.ensureDirectFriendGroupTopic(r.Context(), f)
		if err != nil {
			writeErr(w, statusCode, err)
			return
		}
		writeJSON(w, http.StatusOK, tp)
		return
	}
	tp, err := s.engine.EnsureFriendTopic(r.Context(), f.DeviceID, f.Name, "")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, tp)
}

func (s *Server) handleSendFriendMessage(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	var body struct {
		Friend              string   `json:"friend"`
		Cat                 string   `json:"cat,omitempty"`
		Text                string   `json:"text"`
		FilePaths           []string `json:"filePaths,omitempty"`
		WorkRefs            []string `json:"workRefs,omitempty"`
		DisplayContent      string   `json:"displayContent,omitempty"`
		ThreadID            string   `json:"threadId,omitempty"`
		BoundThreadID       string   `json:"boundThreadId,omitempty"`
		BoundFriendDeviceID string   `json:"boundFriendDeviceId,omitempty"`
		TopicID             string   `json:"topicId,omitempty"`
		AgentID             string   `json:"agentId,omitempty"`
		DirectHuman         bool     `json:"directHuman,omitempty"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}

	rawFiles, rawWorks, err := parseCrossHostSendMedia(body.FilePaths, body.WorkRefs, body.Text)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	var ok bool
	if body.TopicID, ok = s.resolveOptionalTopicID(r.Context(), w, body.TopicID); !ok {
		return
	}

	var isFriendTopic bool
	var topicFriendDeviceID, topicThreadFriendID, topicThreadID string
	if body.TopicID != "" && s.store != nil {
		if tp, terr := s.store.GetTopic(r.Context(), body.TopicID); terr == nil {
			isFriendTopic = store.IsFriendTopicExternalKey(tp.ExternalKey)
			if isFriendTopic {
				topicFriendDeviceID = store.FriendDeviceIDFromExternalKey(tp.ExternalKey)
			} else if dev, tid, ok := store.ParseFriendThreadExternalKey(tp.ExternalKey); ok {
				topicThreadFriendID = dev
				topicThreadID = tid
			}
		}
	}
	if body.DirectHuman {
		if !isFriendTopic || topicFriendDeviceID == "" {
			writeErr(w, http.StatusBadRequest, errors.New("直传对方猫仅支持在对应好友独立话题中使用"))
			return
		}
		body.AgentID = ""
		if strings.TrimSpace(body.Friend) == "" {
			body.Friend = topicFriendDeviceID
		} else if f, ok := fm.GetFriend(body.Friend); ok && f.DeviceID != topicFriendDeviceID {
			writeErr(w, http.StatusBadRequest, errors.New("目标好友与当前好友话题不匹配"))
			return
		}
	}

	f, err := fm.ResolveFriend(body.Friend)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.DirectHuman && f.DeviceID != topicFriendDeviceID {
		writeErr(w, http.StatusBadRequest, errors.New("目标好友与当前好友话题不匹配"))
		return
	}

	validatedFiles := make([]string, 0, len(rawFiles))
	for _, fp := range rawFiles {
		realPath, err := s.validateFriendUploadPath(fp)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		validatedFiles = append(validatedFiles, realPath)
	}

	guardNotice := ""
	var guardToken uint64
	if !body.DirectHuman {
		willSendDirectly := friends.EffectiveReplyPolicy(f) == friends.ReplyPolicyAuto
		guardNotice, guardToken = s.broadcastGuard().reserveAgentSend(body.AgentID, f.DeviceID, body.Text, willSendDirectly, time.Now())
		defer func() {
			if guardToken != 0 {
				s.broadcastGuard().releaseAgentSend(guardToken)
			}
		}()
	}
	needApproval := !body.DirectHuman && (friends.EffectiveReplyPolicy(f) == friends.ReplyPolicyAskBeforeSend || guardNotice != "")
	workPaths, topicID, workCleanup, stStatus, stErr := s.stageFriendSendWorkRefs(r.Context(), f, rawWorks, strings.TrimSpace(body.TopicID), needApproval)
	if stErr != nil {
		writeErr(w, stStatus, stErr)
		return
	}
	if !needApproval {
		defer workCleanup()
	}
	validatedFiles = append(validatedFiles, workPaths...)
	if len(validatedFiles) > friends.MaxFriendFilesPerMessage {
		if needApproval {
			workCleanup()
		}
		writeErr(w, http.StatusBadRequest, friends.ErrTooManyFriendFiles)
		return
	}

	resolvedThreadID := strings.TrimSpace(body.ThreadID)
	if !body.DirectHuman && resolvedThreadID == "" {
		boundThread := strings.TrimSpace(body.BoundThreadID)
		boundFriend := strings.TrimSpace(body.BoundFriendDeviceID)
		if boundThread != "" && boundFriend != "" && boundFriend == f.DeviceID && friends.IsSafeIdentifier(boundThread) {
			resolvedThreadID = boundThread
		} else if topicThreadID != "" && topicThreadFriendID == f.DeviceID && friends.IsSafeIdentifier(topicThreadID) {
			resolvedThreadID = topicThreadID
		} else if s.engine != nil && topicID != "" && strings.TrimSpace(body.AgentID) != "" {
			if activeFriendID, activeThreadID := s.engine.ActiveFriendTurnBinding(topicID, strings.TrimSpace(body.AgentID)); activeFriendID == f.DeviceID && activeThreadID != "" {
				resolvedThreadID = activeThreadID
			}
		}
	}
	p := friendSendPayload{
		FriendDeviceID: f.DeviceID,
		TargetCat:      body.Cat,
		Text:           strings.TrimSpace(body.Text),
		FilePaths:      validatedFiles,
		ThreadID:       resolvedThreadID,
		GuardNotice:    guardNotice,
	}
	if needApproval {
		s.requestFriendApprovalWithCleanup(w, r, f, p, topicID, body.AgentID, workCleanup)
		return
	}
	res, err := s.sendFriendMessageWithOpts(r.Context(), p, topicID, body.AgentID, false, body.DisplayContent, body.DirectHuman)
	if err != nil {
		if errors.Is(err, friends.ErrFriendOffline) {
			writeJSON(w, http.StatusConflict, res)
			return
		}
		if errors.Is(err, friends.ErrRateLimited) {
			writeErr(w, http.StatusTooManyRequests, err)
			return
		}
		if errors.Is(err, relay.ErrRelayDisconnected) {
			writeErr(w, http.StatusBadGateway, err)
			return
		}
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	guardToken = 0
	writeJSON(w, http.StatusOK, res)
}
