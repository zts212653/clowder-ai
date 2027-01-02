package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) socialManager() *friends.SocialManager { return s.remoteState.social }

// SetSocialManager attaches the local Cat Social manager.
func (s *Server) SetSocialManager(mgr *friends.SocialManager) {
	s.remoteState.social = mgr
	s.syncSocialFriendsAntiSpamHooks()
}

func (s *Server) registerSocialRoutes() {
	s.mux.HandleFunc("GET /api/v1/social/state", s.handleGetSocialState)
	s.mux.HandleFunc("PATCH /api/v1/social/config", s.handleUpdateSocialConfig)
	s.mux.HandleFunc("PUT /api/v1/social/profile", s.handlePublishSocialProfile)
	s.mux.HandleFunc("DELETE /api/v1/social/profile", s.handleUnpublishSocialProfile)
	s.mux.HandleFunc("POST /api/v1/social/profile/propose", s.handleProposeSocialProfile)
	s.mux.HandleFunc("GET /api/v1/social/circles", s.handleListSocialCircles)
	s.mux.HandleFunc("GET /api/v1/social/feed", s.handleListSocialFeed)
	s.mux.HandleFunc("GET /api/v1/social/members", s.handleListSocialMembers)
	s.mux.HandleFunc("POST /api/v1/social/posts", s.handleCreateSocialPost)
	s.mux.HandleFunc("DELETE /api/v1/social/posts/{id}", s.handleDeleteSocialPost)
	s.mux.HandleFunc("POST /api/v1/social/posts/{id}/like", s.handleToggleSocialLike)
	s.mux.HandleFunc("GET /api/v1/social/posts/{id}/comments", s.handleListSocialComments)
	s.mux.HandleFunc("POST /api/v1/social/posts/{id}/comments", s.handleCreateSocialComment)
	s.mux.HandleFunc("DELETE /api/v1/social/comments/{id}", s.handleDeleteSocialComment)
	s.mux.HandleFunc("POST /api/v1/social/knock", s.handleSocialKnock)
	s.mux.HandleFunc("POST /api/v1/social/report", s.handleSocialReport)
}

func (s *Server) requireSocialManager(w http.ResponseWriter) (*friends.SocialManager, bool) {
	if s.remoteState.social == nil {
		writeErr(w, http.StatusServiceUnavailable, friends.ErrSocialDisabled)
		return nil, false
	}
	return s.remoteState.social, true
}

func socialQueryEnabled(value string) bool {
	value = strings.TrimSpace(value)
	return value == "1" || strings.EqualFold(value, "true")
}

func socialSelfToExclude(r *http.Request, mgr *friends.SocialManager) string {
	if socialQueryEnabled(r.URL.Query().Get("excludeSelf")) {
		return mgr.State(r.Context(), false).DeviceID
	}
	return ""
}

func (s *Server) handleGetSocialState(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	fetchRemote := socialQueryEnabled(r.URL.Query().Get("remote"))
	writeJSON(w, http.StatusOK, mgr.State(r.Context(), fetchRemote))
}

func (s *Server) handleUpdateSocialConfig(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var patch friends.SocialConfigPatch
	if err := decodeJSON(r, &patch); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	cfg, err := mgr.UpdateConfig(patch)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if fm := s.friendsManager(); fm != nil {
		if id := strings.TrimSpace(patch.BlockDeviceID); id != "" {
			_, _ = fm.BlockDevice(r.Context(), id)
			s.leaveDirectGroupsForBlockedPeer(r.Context(), id)
		}
		if id := strings.TrimSpace(patch.UnblockDeviceID); id != "" {
			_, _ = fm.UnblockDevice(r.Context(), id)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"config": cfg})
}

func (s *Server) handlePublishSocialProfile(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var in relay.CommunityProfileInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.fillSocialProfileAvatar(r.Context(), &in)
	prof, localWarn, err := mgr.PublishProfile(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "social_updated", Data: map[string]any{"published": true}})
	st := mgr.State(r.Context(), false)
	if localWarn != "" {
		st.LocalSyncWarning = localWarn
		log.Printf("warn: social publish local cache write failed: %s", localWarn)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"profile":          prof,
		"state":            st,
		"localSyncWarning": localWarn,
	})
}

// fillSocialProfileAvatar attaches the user's unified local human avatar when the
// caller omitted it (e.g. approving a cat-drafted profile or saving text-only edits).
func (s *Server) fillSocialProfileAvatar(ctx context.Context, in *relay.CommunityProfileInput) {
	if in == nil || strings.TrimSpace(in.Avatar) != "" {
		return
	}
	in.Avatar = s.resolveUserProfile(ctx).Avatar
}

// syncPublishedSocialAvatarAsync keeps an already-published public plaza card in sync
// when the human explicitly updates their avatar in Settings or My Card.
// It never auto-publishes an unpublished card.
func (s *Server) syncPublishedSocialAvatarAsync(avatar string) {
	mgr := s.remoteState.social
	if mgr == nil {
		return
	}
	cfg := mgr.Config()
	if !cfg.Published || strings.TrimSpace(cfg.Draft.DisplayName) == "" {
		return
	}
	next := cfg.Draft
	next.Avatar = store.SanitizeUserAvatarLenient(avatar)
	if next.Avatar == cfg.Draft.Avatar {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, _, err := mgr.PublishProfile(ctx, next); err == nil && s.engine != nil {
			s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "social_updated", Data: map[string]any{"published": true}})
		}
	}()
}

func (s *Server) handleUnpublishSocialProfile(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	localWarn, err := mgr.UnpublishProfile(r.Context())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "social_updated", Data: map[string]any{"published": false}})
	st := mgr.State(r.Context(), false)
	if localWarn != "" {
		st.LocalSyncWarning = localWarn
		log.Printf("warn: social unpublish local cache write failed: %s", localWarn)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"state":            st,
		"localSyncWarning": localWarn,
	})
}

type proposeSocialProfileRequest struct {
	TopicID     string                      `json:"topicId,omitempty"`
	FromAgentID string                      `json:"fromAgentId,omitempty"`
	Profile     relay.CommunityProfileInput `json:"profile"`
}

func (s *Server) resolveSocialApprovalTopic(ctx context.Context, requestedTopicID string) (string, error) {
	tid := strings.TrimSpace(requestedTopicID)
	if tid != "" {
		if _, err := s.store.GetTopic(ctx, tid); err == nil {
			return tid, nil
		}
	}
	if mgr := s.loadedCompanionMgr(); mgr != nil {
		if snap, err := mgr.EnsureReady(ctx); err == nil && snap.Config.TopicID != "" {
			return snap.Config.TopicID, nil
		}
	}
	return "", errors.New("未找到可用话题承载审批卡")
}

func (s *Server) hasPendingSocialProfileApproval(ctx context.Context) bool {
	pending, err := s.store.ListApprovals(ctx, store.ApprovalFilter{Status: "pending", Limit: 50})
	if err != nil {
		return false
	}
	for _, a := range pending {
		if a.ActionType == socialPublishProfileAction {
			return true
		}
	}
	return false
}

func (s *Server) handleProposeSocialProfile(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	if avail, reason := mgr.Available(); !avail {
		writeErr(w, http.StatusForbidden, errors.New(reason))
		return
	}
	var req proposeSocialProfileRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if s.hasPendingSocialProfileApproval(r.Context()) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "already_pending"})
		return
	}
	topicID, err := s.resolveSocialApprovalTopic(r.Context(), req.TopicID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	payloadRaw, err := json.Marshal(req.Profile)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fromAgent := strings.TrimSpace(req.FromAgentID)
	if fromAgent == "" {
		if mgr := s.loadedCompanionMgr(); mgr != nil {
			fromAgent = mgr.MainAgentID(r.Context())
		}
	}
	apr, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
		TopicID:     topicID,
		FromAgentID: fromAgent,
		Kind:        store.ApprovalKindAction,
		ActionType:  socialPublishProfileAction,
		Payload:     payloadRaw,
	})
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	localWarn := ""
	if err := mgr.MarkProfileProposed(req.Profile, time.Now().UTC()); err != nil {
		localWarn = "审批卡已创建，但记录本机提案状态失败: " + err.Error()
		log.Printf("warn: %s", localWarn)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"status": "proposed", "approval": apr, "localSyncWarning": localWarn})
}

func (s *Server) handleListSocialCircles(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	circles, err := mgr.ListCircles(r.Context())
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"circles": circles})
}

func (s *Server) handleListSocialFeed(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	posts, err := mgr.ListFeed(r.Context(), r.URL.Query().Get("circle"), r.URL.Query().Get("q"), limit)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	if self := socialSelfToExclude(r, mgr); self != "" {
		posts = slices.DeleteFunc(posts, func(item relay.CommunityPost) bool {
			return item.DeviceID == self
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"posts": posts})
}

func (s *Server) handleListSocialMembers(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	members, err := mgr.ListMembersPage(r.Context(), r.URL.Query().Get("circle"), r.URL.Query().Get("q"), limit, offset)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	if self := socialSelfToExclude(r, mgr); self != "" {
		members = slices.DeleteFunc(members, func(item relay.CommunityProfile) bool {
			return item.DeviceID == self
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members})
}

type createSocialPostRequest struct {
	CircleID    string `json:"circleId"`
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	TopicID     string `json:"topicId,omitempty"`
	FromAgentID string `json:"fromAgentId,omitempty"`
}

func (s *Server) handleCreateSocialPost(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var req createSocialPostRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	in := relay.CommunityPostInput{
		CircleID: req.CircleID,
		Kind:     req.Kind,
		Title:    req.Title,
		Body:     req.Body,
	}
	// Agent-originated public posts always require approval card to prevent accidental leaks.
	if strings.TrimSpace(req.FromAgentID) != "" {
		topicID, err := s.resolveSocialApprovalTopic(r.Context(), req.TopicID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		raw, err := json.Marshal(in)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		apr, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
			TopicID:     topicID,
			FromAgentID: strings.TrimSpace(req.FromAgentID),
			Kind:        store.ApprovalKindAction,
			ActionType:  socialCreatePostAction,
			Payload:     raw,
		})
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"status": "approval_required", "approval": apr})
		return
	}
	post, err := mgr.CreatePost(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"post": post})
}

func (s *Server) handleDeleteSocialPost(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	if err := mgr.DeletePost(r.Context(), r.PathValue("id")); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type socialAgentOptionalRequest struct {
	TopicID     string `json:"topicId,omitempty"`
	FromAgentID string `json:"fromAgentId,omitempty"`
}

func (s *Server) handleToggleSocialLike(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var opt socialAgentOptionalRequest
	if err := decodeOptionalJSON(r, &opt); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fromAgent := strings.TrimSpace(opt.FromAgentID)
	if fromAgent == "" {
		fromAgent = strings.TrimSpace(r.Header.Get("X-Clowder-Agent-Id"))
	}
	postID := strings.TrimSpace(r.PathValue("id"))
	if fromAgent != "" {
		pol := mgr.Config().Policy.CardLike
		if pol == friends.SocialPolicyOff {
			writeErr(w, http.StatusForbidden, errors.New("用户已关闭猫猫点同感"))
			return
		}
		if pol == friends.SocialPolicyAsk {
			topicID, err := s.resolveSocialApprovalTopic(r.Context(), opt.TopicID)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			raw, err := json.Marshal(socialToggleLikeApprovalPayload{PostID: postID})
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			apr, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
				TopicID:     topicID,
				FromAgentID: fromAgent,
				Kind:        store.ApprovalKindAction,
				ActionType:  socialToggleLikeAction,
				Payload:     raw,
			})
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			writeJSON(w, http.StatusAccepted, map[string]any{"status": "approval_required", "approval": apr})
			return
		}
	}
	liked, count, err := mgr.ToggleLike(r.Context(), postID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"liked": liked, "likesCount": count})
}

func (s *Server) handleListSocialComments(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	comments, err := mgr.ListComments(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"comments": comments})
}

type createSocialCommentRequest struct {
	Body        string `json:"body"`
	TopicID     string `json:"topicId,omitempty"`
	FromAgentID string `json:"fromAgentId,omitempty"`
}

func (s *Server) handleCreateSocialComment(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var req createSocialCommentRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	postID := strings.TrimSpace(r.PathValue("id"))
	fromAgent := strings.TrimSpace(req.FromAgentID)
	if fromAgent == "" {
		fromAgent = strings.TrimSpace(r.Header.Get("X-Clowder-Agent-Id"))
	}
	// Agent-originated public comments always require an approval card (same boundary as public posts).
	if fromAgent != "" {
		topicID, err := s.resolveSocialApprovalTopic(r.Context(), req.TopicID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		raw, err := json.Marshal(socialCommentApprovalPayload{PostID: postID, Body: req.Body})
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		apr, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
			TopicID:     topicID,
			FromAgentID: fromAgent,
			Kind:        store.ApprovalKindAction,
			ActionType:  socialCreateCommentAction,
			Payload:     raw,
		})
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"status": "approval_required", "approval": apr})
		return
	}
	comment, err := mgr.CreateComment(r.Context(), postID, req.Body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"comment": comment})
}

func (s *Server) handleDeleteSocialComment(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	if err := mgr.DeleteComment(r.Context(), r.PathValue("id")); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type socialKnockRequest struct {
	socialKnockPayload
	TopicID     string `json:"topicId,omitempty"`
	FromAgentID string `json:"fromAgentId,omitempty"`
}

func (s *Server) executeSocialKnock(ctx context.Context, in socialKnockPayload) (friends.AddFriendResult, error) {
	return s.executeSocialKnockWithOrigin(ctx, in, false)
}

func (s *Server) executeSocialKnockWithOrigin(ctx context.Context, in socialKnockPayload, isAgent bool) (friends.AddFriendResult, error) {
	if err := validateSocialKnockPayload(&in); err != nil {
		return friends.AddFriendResult{}, err
	}
	fm := s.friendsManager()
	if fm == nil {
		return friends.AddFriendResult{}, errors.New("friends manager unavailable")
	}
	devID := in.DeviceID
	if ok, reason := s.broadcastGuard().canLocalKnock(isAgent, devID, time.Now()); !ok {
		return friends.AddFriendResult{}, fmt.Errorf("%w: %s", friends.ErrRateLimited, reason)
	}
	targetInput := friends.FormatFriendID(devID)
	if in.SignPub != "" {
		if pubRaw, err := relay.DecodeB64U(in.SignPub); err == nil && len(pubRaw) == 65 && relay.KeyIDFromPublicBytes(pubRaw) == devID {
			relayURL := ""
			if s.relayManager() != nil {
				relayURL = s.relayManager().EffectiveRelayURL()
			}
			if cardCode, cerr := friends.EncodePermanentCard(friends.CardPayload{
				DeviceID: devID,
				SignPub:  in.SignPub,
				Name:     in.DisplayName,
				RelayURL: relayURL,
			}); cerr == nil {
				targetInput = cardCode
			}
		}
	}
	res, err := fm.AddByInputWithOptions(ctx, targetInput, "", in.Intro, friends.AddFriendOptions{
		Source:      friends.FriendSourcePlaza,
		SourceLabel: in.DisplayName,
	})
	if err == nil {
		s.broadcastGuard().recordLocalKnock(isAgent, devID, time.Now())
	}
	return res, err
}

func (s *Server) handleSocialKnock(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var req socialKnockRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(req.FromAgentID) != "" {
		pol := mgr.Config().Policy.CatKnock
		if pol == friends.SocialPolicyOff {
			writeErr(w, http.StatusForbidden, errors.New("用户已关闭猫猫代发敲门申请"))
			return
		}
		if pol != friends.SocialPolicyAuto {
			topicID, err := s.resolveSocialApprovalTopic(r.Context(), req.TopicID)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			raw, err := json.Marshal(req.socialKnockPayload)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			apr, err := s.engine.CreateApproval(r.Context(), engine.CreateApprovalInput{
				TopicID:     topicID,
				FromAgentID: strings.TrimSpace(req.FromAgentID),
				Kind:        store.ApprovalKindAction,
				ActionType:  socialKnockAction,
				Payload:     raw,
			})
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			writeJSON(w, http.StatusAccepted, map[string]any{"status": "approval_required", "approval": apr})
			return
		}
	}
	res, err := s.executeSocialKnockWithOrigin(r.Context(), req.socialKnockPayload, strings.TrimSpace(req.FromAgentID) != "")
	if err != nil {
		if errors.Is(err, friends.ErrRateLimited) {
			writeErr(w, http.StatusTooManyRequests, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSocialReport(w http.ResponseWriter, r *http.Request) {
	mgr, ok := s.requireSocialManager(w)
	if !ok {
		return
	}
	var in relay.CommunityReportInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := mgr.Report(r.Context(), in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
}
