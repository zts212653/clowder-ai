package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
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
	writeJSON(w, http.StatusOK, snap)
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
		if errors.Is(err, friends.ErrFriendOffline) {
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
		Name           *string   `json:"name"`
		ManualLANAddrs *[]string `json:"manualLanAddrs"`
		ReplyPolicy    *string   `json:"replyPolicy"`
		ShareNote      *string   `json:"shareNote"`
		ExposedCatIDs  *[]string `json:"exposedCatIds"`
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
	snap, err := fm.UpdateFriendFields(r.Context(), id, body.Name, body.ManualLANAddrs, body.ReplyPolicy, body.ShareNote, body.ExposedCatIDs)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// If friend already has a dedicated topic, keep its title synced when renamed.
	if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
		s.syncFriendTopicTitle(r.Context(), id, *body.Name)
	}
	writeJSON(w, http.StatusOK, snap)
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

func (s *Server) handleRemoveFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := fm.RemoveFriend(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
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
	_, defCatID := fm.ExposedCatsForFriend(r.Context(), f.DeviceID)
	tp, err := s.engine.EnsureFriendTopic(r.Context(), f.DeviceID, f.Name, defCatID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, tp)
}

// ensureDirectFriendGroupTopic unifies 1-on-1 friend conversations onto the standard Cat Group
// room model (a normal 2-person cat group). It performs a fail-closed hub sync before checking
// existing memberships so an expanded 3+ person group is never mistaken for a 2-person chat,
// builds the invite directly from the exact friend record without exposing local aliases, and
// honors per-friend exposed-cat privacy boundaries strictly.
func (s *Server) ensureDirectFriendGroupTopic(ctx context.Context, f friends.Friend) (store.Topic, int, error) {
	s.remoteState.directGroupMu.Lock()
	defer s.remoteState.directGroupMu.Unlock()

	if fm := s.friendsManager(); fm != nil {
		if fresh, ok := fm.GetFriend(f.DeviceID); ok {
			f = fresh
		}
	}
	myID := strings.TrimSpace(s.groupMyDeviceID())
	peerID := strings.TrimSpace(f.DeviceID)
	if myID == "" || peerID == "" {
		return store.Topic{}, http.StatusServiceUnavailable, errors.New("relay identity unavailable")
	}
	if strings.TrimSpace(f.SignPub) == "" {
		return store.Topic{}, http.StatusBadRequest, errors.New("缺少好友设备公钥信息，无法创建群聊")
	}

	// Always refresh authoritative room memberships and pending invites from the hub first
	// so we neither reuse a room that a peer expanded to 3+ members nor create duplicates.
	syncCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	activeRoomMembers, err := s.remoteState.groups.SyncRoomsStrict(syncCtx)
	cancel()
	if err != nil {
		return store.Topic{}, http.StatusBadGateway, err
	}

	// Re-verify friend trust and exposed-cat policy atomically AFTER the hub sync so a friend
	// removed while sync was in flight is rejected immediately and never falls back to global cats.
	fm := s.friendsManager()
	if fm == nil {
		return store.Topic{}, http.StatusServiceUnavailable, errors.New("friends manager unavailable")
	}
	confirmedFriend, myCats, ok := fm.ExposedCatsForConfirmedFriend(ctx, peerID)
	if !ok {
		return store.Topic{}, http.StatusNotFound, friends.ErrFriendNotFound
	}
	if strings.TrimSpace(confirmedFriend.SignPub) == "" {
		return store.Topic{}, http.StatusBadRequest, errors.New("缺少好友设备公钥信息，无法创建群聊")
	}

	if g, ok := s.findExistingDirectFriendGroup(ctx, myID, peerID, activeRoomMembers); ok {
		needSave := false
		if strings.TrimSpace(g.DirectPeerID) == "" {
			g.DirectPeerID = peerID
			needSave = true
		}
		if g.WakePolicy == store.GroupWakeAll {
			g.WakePolicy = store.GroupWakeConfirm
			needSave = true
		}
		if needSave && s.store != nil {
			if upgraded, uerr := s.store.UpsertCatGroup(ctx, g); uerr == nil {
				g = upgraded
				s.remoteState.groups.NotifyUpdated(ctx)
			}
		}
		tp, err := s.engine.EnsureGroupTopic(ctx, g.ID, g.Name)
		if err != nil {
			return store.Topic{}, http.StatusInternalServerError, err
		}
		return tp, http.StatusOK, nil
	}

	// Always pass a non-nil slice so an empty exposed-cat intersection stays empty (0 cats)
	// and never falls back to leaking a hidden local cat.
	myCatIDs := make([]string, 0, len(myCats))
	for _, c := range myCats {
		if cid := strings.TrimSpace(c.ID); cid != "" {
			myCatIDs = append(myCatIDs, cid)
		}
	}

	groupName := s.defaultDirectFriendGroupName(ctx)
	created, err := s.remoteState.groups.CreateDirectChat(ctx, groupName, myCatIDs, friendToInviteTarget(confirmedFriend), "")
	if err != nil {
		return store.Topic{}, http.StatusBadGateway, err
	}
	tp, err := s.engine.EnsureGroupTopic(ctx, created.ID, created.Name)
	if err != nil {
		return store.Topic{}, http.StatusInternalServerError, err
	}
	return tp, http.StatusOK, nil
}

func (s *Server) findExistingDirectFriendGroup(ctx context.Context, myID, peerID string, activeRoomMembers map[string][]string) (store.CatGroup, bool) {
	if s.store == nil {
		return store.CatGroup{}, false
	}
	groups, err := s.store.ListCatGroups(ctx)
	if err != nil {
		return store.CatGroup{}, false
	}
	for _, g := range groups {
		mode := strings.TrimSpace(g.DirectPeerID)
		if mode == store.CatGroupModeMulti {
			continue
		}
		if mode != "" && mode != peerID {
			continue
		}
		if mode == "" && !store.IsDefaultDirectRoomName(g.Name) {
			continue
		}
		memberIDs, alive := activeRoomMembers[g.ID]
		if !alive {
			continue
		}
		if isExactDirectPairMembers(memberIDs, myID, peerID) {
			return g, true
		}
	}
	return store.CatGroup{}, false
}

func isExactDirectPairMembers(memberIDs []string, myID, peerID string) bool {
	seen := make(map[string]struct{}, len(memberIDs))
	for _, id := range memberIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			seen[trimmed] = struct{}{}
		}
	}
	if len(seen) != 2 {
		return false
	}
	_, hasMe := seen[myID]
	_, hasPeer := seen[peerID]
	return hasMe && hasPeer
}

// defaultDirectFriendGroupName derives a shared room title exclusively from our own public
// display name so local-only friend aliases are never leaked to remote peers.
func (s *Server) defaultDirectFriendGroupName(ctx context.Context) string {
	myName := strings.TrimSpace(s.resolveUserProfile(ctx).Name)
	if myName != "" && myName != "我的猫咖" {
		return myName + " 的好友对话"
	}
	return "好友对话"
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

	isFriendTopic := false
	topicFriendDeviceID := ""
	if strings.TrimSpace(body.TopicID) != "" && s.store != nil {
		if tp, terr := s.store.GetTopic(r.Context(), body.TopicID); terr == nil {
			isFriendTopic = store.IsFriendTopicExternalKey(tp.ExternalKey)
			if isFriendTopic {
				topicFriendDeviceID = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(tp.ExternalKey), store.FriendTopicExternalKeyPrefix))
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

	needApproval := !body.DirectHuman && friends.EffectiveReplyPolicy(f) == friends.ReplyPolicyAskBeforeSend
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
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
