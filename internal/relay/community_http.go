package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	communityWriteRateMax    = 20
	communityWriteRateWindow = time.Minute
)

// EnableCommunity opens and attaches the Cat Social plaza SQLite store onto this hub.
func (h *Hub) EnableCommunity(dir string) error {
	cs, err := OpenCommunityStore(dir)
	if err != nil {
		return err
	}
	h.mu.Lock()
	old := h.community
	h.community = cs
	h.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	return nil
}

func (h *Hub) closeCommunity() {
	h.mu.Lock()
	cs := h.community
	h.community = nil
	h.mu.Unlock()
	if cs != nil {
		_ = cs.Close()
	}
}

func (h *Hub) communityStore() *CommunityStore {
	h.mu.RLock()
	cs := h.community
	h.mu.RUnlock()
	return cs
}

func (h *Hub) registerCommunityRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /relay/community/circles", h.handleCommunityListCircles)
	mux.HandleFunc("GET /relay/community/feed", h.handleCommunityListFeed)
	mux.HandleFunc("GET /relay/community/members", h.handleCommunityListMembers)
	mux.HandleFunc("GET /relay/community/profiles/{deviceId}", h.handleCommunityGetProfile)
	mux.HandleFunc("PUT /relay/community/profile", h.handleCommunityUpsertProfile)
	mux.HandleFunc("DELETE /relay/community/profile", h.handleCommunityDeleteProfile)
	mux.HandleFunc("POST /relay/community/posts", h.handleCommunityCreatePost)
	mux.HandleFunc("DELETE /relay/community/posts/{id}", h.handleCommunityDeletePost)
	mux.HandleFunc("POST /relay/community/posts/{id}/like", h.handleCommunityToggleLike)
	mux.HandleFunc("GET /relay/community/posts/{id}/comments", h.handleCommunityListComments)
	mux.HandleFunc("POST /relay/community/posts/{id}/comments", h.handleCommunityCreateComment)
	mux.HandleFunc("DELETE /relay/community/comments/{id}", h.handleCommunityDeleteComment)
	mux.HandleFunc("POST /relay/community/reports", h.handleCommunityCreateReport)
}

func (h *Hub) allowCommunityWrite(deviceID string) bool {
	h.mu.RLock()
	lim := h.communityLimit
	h.mu.RUnlock()
	if lim == nil {
		return true
	}
	return lim.allow("dev:"+deviceID, time.Now())
}

func (h *Hub) optionalCommunityViewer(r *http.Request) (viewerID string, ok bool, status int, msg string) {
	if !h.checkAccessToken(r) {
		return "", false, http.StatusUnauthorized, "unauthorized"
	}
	if strings.TrimSpace(r.Header.Get(HeaderRoomDeviceID)) == "" {
		return "", true, http.StatusOK, ""
	}
	devID, _, authOK, st, errMsg := h.authenticateRoomRequest(r, "")
	if !authOK {
		return "", false, st, errMsg
	}
	return devID, true, http.StatusOK, ""
}

func writeCommunityError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrCommunityDisabled):
		http.Error(w, err.Error(), http.StatusNotImplemented)
	case errors.Is(err, ErrCommunityNotFound):
		http.Error(w, err.Error(), http.StatusNotFound)
	case errors.Is(err, ErrCommunityForbidden), errors.Is(err, ErrCommunityBanned):
		http.Error(w, err.Error(), http.StatusForbidden)
	case errors.Is(err, ErrCommunityRateLimited):
		http.Error(w, err.Error(), http.StatusTooManyRequests)
	default:
		http.Error(w, err.Error(), http.StatusBadRequest)
	}
}

func (h *Hub) handleCommunityListCircles(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	circles, err := cs.ListCircles(r.Context(), time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"circles": circles})
}

func (h *Hub) handleCommunityListFeed(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	viewerID, ok, st, msg := h.optionalCommunityViewer(r)
	if !ok {
		http.Error(w, msg, st)
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	posts, err := cs.ListFeed(r.Context(), viewerID, r.URL.Query().Get("circle"), r.URL.Query().Get("q"), limit, time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"posts": posts})
}

func (h *Hub) handleCommunityListMembers(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	members, err := cs.ListMembersPage(r.Context(), r.URL.Query().Get("circle"), r.URL.Query().Get("q"), limit, offset, time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"members": members})
}

func (h *Hub) handleCommunityGetProfile(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	viewerID, ok, st, msg := h.optionalCommunityViewer(r)
	if !ok {
		http.Error(w, msg, st)
		return
	}
	devID := strings.TrimSpace(r.PathValue("deviceId"))
	if devID == "" {
		http.Error(w, "missing deviceId", http.StatusBadRequest)
		return
	}
	profile, err := cs.GetProfileForViewer(r.Context(), viewerID, devID, time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"profile": profile})
}

func (h *Hub) handleCommunityUpsertProfile(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, signPub, body, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	var in CommunityProfileInput
	if err := json.Unmarshal(body, &in); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	profile, err := cs.UpsertProfile(r.Context(), devID, signPub, in, time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	// Keep the self-certifying peer key directory warm for non-closed gates so plaza knocks work offline.
	if h.mailbox != nil && signPub != "" && profile.GateMode != "closed" {
		_ = h.mailbox.UpsertPeerKey(r.Context(), devID, signPub, profile.DisplayName)
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"profile": profile})
}

func (h *Hub) handleCommunityDeleteProfile(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	if err := cs.DeleteProfileAt(r.Context(), devID, time.Now().UTC()); err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Hub) handleCommunityCreatePost(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, body, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	var in CommunityPostInput
	if err := json.Unmarshal(body, &in); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	post, err := cs.CreatePost(r.Context(), devID, in, time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, map[string]any{"post": post})
}

func (h *Hub) handleCommunityDeletePost(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	if err := cs.DeletePost(r.Context(), devID, strings.TrimSpace(r.PathValue("id"))); err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Hub) handleCommunityToggleLike(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	liked, count, err := cs.ToggleLike(r.Context(), devID, strings.TrimSpace(r.PathValue("id")), time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"liked": liked, "likesCount": count})
}

func (h *Hub) handleCommunityListComments(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	comments, err := cs.ListComments(r.Context(), strings.TrimSpace(r.PathValue("id")), limit)
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"comments": comments})
}

func (h *Hub) handleCommunityCreateComment(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, body, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	var in CommunityCommentInput
	if err := json.Unmarshal(body, &in); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	comment, err := cs.CreateComment(r.Context(), devID, strings.TrimSpace(r.PathValue("id")), in.Body, time.Now().UTC())
	if err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, map[string]any{"comment": comment})
}

func (h *Hub) handleCommunityDeleteComment(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	if err := cs.DeleteComment(r.Context(), devID, strings.TrimSpace(r.PathValue("id"))); err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Hub) handleCommunityCreateReport(w http.ResponseWriter, r *http.Request) {
	cs := h.communityStore()
	if cs == nil {
		http.Error(w, "community disabled", http.StatusNotImplemented)
		return
	}
	devID, _, body, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	if !h.allowCommunityWrite(devID) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	var in CommunityReportInput
	if err := json.Unmarshal(body, &in); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := cs.CreateReportWithIP(r.Context(), devID, extractClientIP(r), in, time.Now().UTC()); err != nil {
		writeCommunityError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, map[string]any{"ok": true})
}

// DoSignedRelayJSON sends a P-256 device-signed JSON request to the configured relay hub.
// It fails closed when no relay hub is configured or public relay is disabled without a custom hub.
func (m *Manager) DoSignedRelayJSON(ctx context.Context, method, reqPath string, bodyObj any, out any) (int, string, error) {
	if m == nil {
		return 0, "", ErrRelayDisconnected
	}
	return m.doSignedRelayJSON(ctx, method, reqPath, bodyObj, out)
}
