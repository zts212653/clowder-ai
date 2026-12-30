package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	roomAuthClockSkew    = 5 * time.Minute
	roomReplayTTL        = roomAuthClockSkew * 2
	roomReplayMaxEntries = 8192
	roomJSONBodyLimit    = 256 << 10 // 256 KiB
	HeaderRoomDeviceID   = "X-Clowder-Device"
	HeaderRoomSignPub    = "X-Clowder-Pub"
	HeaderRoomTimestamp  = "X-Clowder-Ts"
	HeaderRoomBodyHash   = "X-Clowder-Body-Sha256"
	HeaderRoomSignature  = "X-Clowder-Sig"
	HeaderRoomProto      = "X-Clowder-Proto"
	RelayProtoVersion    = 2
)

// BuildRoomAuthTranscript returns the canonical bytes signed by a device for /relay/rooms HTTP APIs.
func BuildRoomAuthTranscript(method, reqPath, ts, bodySHA256 string) []byte {
	return []byte(fmt.Sprintf("clowder-room-v1|%s|%s|%s|%s",
		strings.ToUpper(strings.TrimSpace(method)),
		strings.TrimSpace(reqPath),
		strings.TrimSpace(ts),
		strings.TrimSpace(bodySHA256),
	))
}

// RequestAuthTranscript binds the peer upload recipient to the signed request.
// Existing room and mailbox calls have no recipient header and retain their wire format.
func RequestAuthTranscript(req *http.Request, ts, bodySHA256 string) []byte {
	transcript := BuildRoomAuthTranscript(req.Method, req.URL.Path, ts, bodySHA256)
	if to := strings.TrimSpace(req.Header.Get(HeaderPeerFileRecipient)); to != "" {
		transcript = append(transcript, "|recipient="+to...)
	}
	return transcript
}

// SignRoomRequest attaches stateless P-256 device authentication headers onto an outbound HTTP request.
func SignRoomRequest(req *http.Request, id *IdentityKey, bodySHA256 string) error {
	if id == nil {
		return errors.New("missing device identity")
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	transcript := RequestAuthTranscript(req, ts, bodySHA256)
	sig, err := id.Sign(transcript)
	if err != nil {
		return err
	}
	req.Header.Set(HeaderRoomDeviceID, id.DeviceID())
	req.Header.Set(HeaderRoomSignPub, B64U(id.PublicBytes()))
	req.Header.Set(HeaderRoomTimestamp, ts)
	if bodySHA256 != "" {
		req.Header.Set(HeaderRoomBodyHash, bodySHA256)
	}
	req.Header.Set(HeaderRoomSignature, B64U(sig))
	req.Header.Set(HeaderRoomProto, strconv.Itoa(RelayProtoVersion))
	return nil
}

func requestProtoVersion(r *http.Request) int {
	if r == nil {
		return 1
	}
	v, err := strconv.Atoi(strings.TrimSpace(r.Header.Get(HeaderRoomProto)))
	if err != nil || v < 1 {
		return 1
	}
	return v
}

func (h *Hub) authenticateRoomRequest(r *http.Request, bodySHA256 string) (deviceID, signPub string, ok bool, status int, msg string) {
	if !h.checkAccessToken(r) {
		return "", "", false, http.StatusUnauthorized, "unauthorized"
	}
	devID := strings.TrimSpace(r.Header.Get(HeaderRoomDeviceID))
	pubB64 := strings.TrimSpace(r.Header.Get(HeaderRoomSignPub))
	tsStr := strings.TrimSpace(r.Header.Get(HeaderRoomTimestamp))
	sigB64 := strings.TrimSpace(r.Header.Get(HeaderRoomSignature))
	if devID == "" || pubB64 == "" || tsStr == "" || sigB64 == "" {
		return "", "", false, http.StatusUnauthorized, "missing device auth headers"
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return "", "", false, http.StatusUnauthorized, "invalid timestamp"
	}
	now, window := time.Now().Unix(), int64(roomAuthClockSkew/time.Second)
	if ts < now-window || ts > now+window {
		return "", "", false, http.StatusUnauthorized, "request timestamp expired"
	}
	pubRaw, err := DecodeB64U(pubB64)
	if err != nil || len(pubRaw) != 65 || KeyIDFromPublicBytes(pubRaw) != devID {
		return "", "", false, http.StatusUnauthorized, "invalid device public key"
	}
	sigRaw, err := DecodeB64U(sigB64)
	if err != nil {
		return "", "", false, http.StatusUnauthorized, "invalid signature encoding"
	}
	transcript := RequestAuthTranscript(r, tsStr, bodySHA256)
	if !VerifyRawSignature(pubRaw, transcript, sigRaw) {
		return "", "", false, http.StatusUnauthorized, "invalid signature"
	}
	if !h.recordRoomReplay(devID, B64U(sigRaw), time.Now()) {
		return "", "", false, http.StatusUnauthorized, "replayed request signature"
	}
	return devID, pubB64, true, http.StatusOK, ""
}

// recordRoomReplay tracks (deviceID, signature) pairs over a bounded TTL window to reject replayed requests.
func (h *Hub) recordRoomReplay(deviceID, sig string, now time.Time) bool {
	key := deviceID + "|" + sig
	h.roomReplayMu.Lock()
	defer h.roomReplayMu.Unlock()
	if h.roomReplays == nil {
		h.roomReplays = make(map[string]time.Time)
	}
	if exp, ok := h.roomReplays[key]; ok {
		if now.Before(exp) {
			return false
		}
		delete(h.roomReplays, key)
	}
	if len(h.roomReplays) >= roomReplayMaxEntries {
		for k, exp := range h.roomReplays {
			if !now.Before(exp) {
				delete(h.roomReplays, k)
			}
		}
		for len(h.roomReplays) >= roomReplayMaxEntries {
			var oldestKey string
			var oldestExp time.Time
			for k, exp := range h.roomReplays {
				if oldestKey == "" || exp.Before(oldestExp) {
					oldestKey = k
					oldestExp = exp
				}
			}
			if oldestKey == "" {
				break
			}
			delete(h.roomReplays, oldestKey)
		}
	}
	h.roomReplays[key] = now.Add(roomReplayTTL)
	return true
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !ok {
			return false
		}
	}
	return true
}

func (h *Hub) readSignedJSONBody(w http.ResponseWriter, r *http.Request) (deviceID, signPub string, body []byte, ok bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, roomJSONBodyLimit+1))
	if err != nil {
		http.Error(w, "read body failed", http.StatusBadRequest)
		return "", "", nil, false
	}
	if len(raw) > roomJSONBodyLimit {
		http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
		return "", "", nil, false
	}
	sum := sha256.Sum256(raw)
	bodyHash := hex.EncodeToString(sum[:])
	devID, pub, authOK, st, msg := h.authenticateRoomRequest(r, bodyHash)
	if !authOK {
		http.Error(w, msg, st)
		return "", "", nil, false
	}
	return devID, pub, raw, true
}

func writeRoomJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeRoomError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrRoomNotFound), errors.Is(err, ErrRoomFileNotFound), errors.Is(err, ErrRoomMemberNotFound):
		http.Error(w, err.Error(), http.StatusNotFound)
	case errors.Is(err, ErrRoomForbidden), errors.Is(err, ErrRoomOwnerOnly), errors.Is(err, ErrRoomSingleMemberUpload), errors.Is(err, ErrPeerFileSelfUpload), errors.Is(err, ErrPeerFileRecipientUnknown):
		http.Error(w, err.Error(), http.StatusForbidden)
	case errors.Is(err, ErrRoomFull), errors.Is(err, ErrRoomMembersChanged):
		http.Error(w, err.Error(), http.StatusConflict)
	case errors.Is(err, ErrRoomLimitReached), errors.Is(err, ErrUploadQuotaExceeded):
		http.Error(w, err.Error(), http.StatusTooManyRequests)
	case errors.Is(err, ErrRoomFileTooLarge):
		http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
	case errors.Is(err, ErrInvalidRoomID), errors.Is(err, ErrRoomCannotRemoveSelf):
		http.Error(w, err.Error(), http.StatusBadRequest)
	default:
		http.Error(w, err.Error(), http.StatusBadRequest)
	}
}

func (h *Hub) allowRoomCreate(ip, deviceID string) bool {
	now := time.Now()
	h.mu.RLock()
	ipLim := h.roomCreateIPLimit
	devLim := h.roomCreateDevLimit
	h.mu.RUnlock()
	if ipLim != nil && !ipLim.allow("ip:"+ip, now) {
		return false
	}
	if devLim != nil && !devLim.allow("dev:"+deviceID, now) {
		return false
	}
	return true
}

func (h *Hub) allowRoomMessage(deviceID string) bool {
	h.mu.RLock()
	lim := h.roomMsgDevLimit
	h.mu.RUnlock()
	return lim == nil || lim.allow("dev:"+deviceID, time.Now())
}

func (h *Hub) allowFileUploadStart(ip string, contentLen int64) bool {
	now := time.Now()
	h.mu.RLock()
	cntLim := h.fileUploadCountLimit
	byteLim := h.fileUploadBytesLimit
	h.mu.RUnlock()
	if cntLim != nil && !cntLim.allow("ip:"+ip, now) {
		return false
	}
	if byteLim != nil && !byteLim.hasQuota("ip:"+ip, now) {
		return false
	}
	if byteLim != nil && contentLen > 0 && contentLen > byteLim.limit {
		return false
	}
	return true
}

func (h *Hub) makeUploadByteReserver(ip string) func(written int64) (func(), error) {
	return func(written int64) (func(), error) {
		h.mu.RLock()
		byteLim := h.fileUploadBytesLimit
		h.mu.RUnlock()
		if byteLim == nil {
			return func() {}, nil
		}
		now := time.Now()
		key := "ip:" + ip
		if !byteLim.reserveAmount(key, written, now) {
			return nil, ErrUploadQuotaExceeded
		}
		return func() {
			byteLim.refundAmount(key, written, now)
		}, nil
	}
}

func (h *Hub) requireRooms(w http.ResponseWriter) *RoomStore {
	h.mu.RLock()
	rs := h.rooms
	h.mu.RUnlock()
	if rs == nil {
		http.Error(w, "room hub not enabled", http.StatusNotImplemented)
		return nil
	}
	return rs
}

func (h *Hub) registerRoomRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /relay/rooms/mine", h.handleRoomListMine)
	mux.HandleFunc("POST /relay/rooms", h.handleRoomCreate)
	mux.HandleFunc("GET /relay/rooms/{id}/members", h.handleRoomMembers)
	mux.HandleFunc("POST /relay/rooms/{id}/members", h.handleRoomAddMember)
	mux.HandleFunc("DELETE /relay/rooms/{id}/members/me", h.handleRoomLeave)
	mux.HandleFunc("DELETE /relay/rooms/{id}/members/{deviceId}", h.handleRoomRemoveMember)
	mux.HandleFunc("POST /relay/rooms/{id}/owner", h.handleRoomTransferOwner)
	mux.HandleFunc("POST /relay/rooms/{id}/invite/ack", h.handleRoomInviteAck)
	mux.HandleFunc("POST /relay/rooms/{id}/messages", h.handleRoomSendMessage)
	mux.HandleFunc("GET /relay/rooms/{id}/messages", h.handleRoomSyncMessages)
	mux.HandleFunc("POST /relay/rooms/{id}/ack", h.handleRoomAckMessages)
	mux.HandleFunc("POST /relay/rooms/{id}/working", h.handleRoomWorking)
	mux.HandleFunc("POST /relay/rooms/{id}/files", h.handleRoomUploadFile)
	mux.HandleFunc("GET /relay/rooms/{id}/files/{fileId}", h.handleRoomDownloadFile)
	h.registerPeerFileRoutes(mux)
}

func (h *Hub) pushRoomEvent(deviceIDs []string, excludeDeviceID, op string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	env := Envelope{Op: op, Payload: raw}
	h.mu.RLock()
	targets := make([]*hubDaemon, 0, len(deviceIDs))
	for _, id := range deviceIDs {
		if id == "" || id == excludeDeviceID {
			continue
		}
		if dm := h.daemons[id]; dm != nil {
			targets = append(targets, dm)
		}
	}
	h.mu.RUnlock()
	for _, dm := range targets {
		_ = dm.enqueue(env)
	}
}

func memberDeviceIDs(members []RoomMemberRecord) []string {
	out := make([]string, 0, len(members))
	for _, m := range members {
		out = append(out, m.DeviceID)
	}
	return out
}

func (h *Hub) handleRoomListMine(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	if pv := requestProtoVersion(r); pv > 1 {
		rs.UpdateDeviceProtoAcrossRooms(r.Context(), devID, pv)
	}
	rooms, err := rs.ListRoomsForDevice(r.Context(), devID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	if rooms == nil {
		rooms = []RoomSummary{}
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"rooms": rooms})
}

func (h *Hub) handleRoomCreate(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, pub, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	if !h.allowRoomCreate(extractClientIP(r), devID) {
		http.Error(w, "room creation rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	var req struct {
		RoomID string `json:"roomId"`
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &req); err != nil {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
	}
	summary, err := rs.CreateRoomWithProto(r.Context(), req.RoomID, devID, pub, requestProtoVersion(r))
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, summary)
}

func (h *Hub) handleRoomMembers(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	members, ownerID, err := rs.ListMembers(r.Context(), roomID, devID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"roomId": roomID, "ownerDeviceId": ownerID, "members": members})
}

func (h *Hub) handleRoomAddMember(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	var req struct {
		DeviceID     string `json:"deviceId"`
		SignPub      string `json:"signPub"`
		SealedInvite string `json:"sealedInvite"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	now := time.Now().UTC()
	if h.isCommunityDeviceCoolingDown(r.Context(), devID, now) ||
		!h.fanout.allowRoomInvite(devID, strings.ToLower(strings.TrimSpace(req.DeviceID)), now) {
		http.Error(w, "room invite rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	members, added, err := rs.AddMember(r.Context(), roomID, devID, req.DeviceID, req.SignPub, req.SealedInvite)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	// Notify only genuinely newly added members so existing members cannot receive overwritten/replayed invites.
	if added {
		if strings.TrimSpace(req.SealedInvite) != "" {
			h.pushRoomEvent([]string{req.DeviceID}, "", "room_invite", map[string]any{
				"roomId":       roomID,
				"fromDeviceId": devID,
				"sealedInvite": strings.TrimSpace(req.SealedInvite),
			})
		}
		h.pushRoomEvent(memberDeviceIDs(members), devID, "room_member", map[string]any{
			"roomId":  roomID,
			"action":  "joined",
			"actorId": devID,
			"target":  req.DeviceID,
			"members": members,
		})
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"roomId": roomID, "added": added, "members": members})
}

func (h *Hub) handleRoomInviteAck(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, _, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	if err := rs.ClearSealedInvite(r.Context(), roomID, devID); err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Hub) handleRoomLeave(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	remaining, ownerID, dissolved, err := rs.LeaveRoom(r.Context(), roomID, devID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	if !dissolved {
		h.pushRoomEvent(memberDeviceIDs(remaining), devID, "room_member", map[string]any{
			"roomId":        roomID,
			"action":        "left",
			"actorId":       devID,
			"ownerDeviceId": ownerID,
			"members":       remaining,
		})
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{
		"roomId":        roomID,
		"dissolved":     dissolved,
		"remaining":     len(remaining),
		"ownerDeviceId": ownerID,
	})
}

func (h *Hub) handleRoomRemoveMember(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	targetDeviceID := strings.TrimSpace(r.PathValue("deviceId"))
	if targetDeviceID == "me" {
		writeRoomError(w, ErrRoomCannotRemoveSelf)
		return
	}
	remaining, ownerID, err := rs.RemoveMember(r.Context(), roomID, devID, targetDeviceID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	h.pushRoomEvent(memberDeviceIDs(remaining), devID, "room_member", map[string]any{
		"roomId":        roomID,
		"action":        "removed",
		"actorId":       devID,
		"target":        targetDeviceID,
		"ownerDeviceId": ownerID,
		"members":       remaining,
	})
	// Notify the removed device without exposing remaining room roster.
	h.pushRoomEvent([]string{targetDeviceID}, devID, "room_member", map[string]any{
		"roomId":  roomID,
		"action":  "removed",
		"actorId": devID,
		"target":  targetDeviceID,
	})
	writeRoomJSON(w, http.StatusOK, map[string]any{
		"roomId":        roomID,
		"removed":       targetDeviceID,
		"ownerDeviceId": ownerID,
		"members":       remaining,
	})
}

func (h *Hub) handleRoomTransferOwner(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	var req struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	newOwner, members, err := rs.TransferOwner(r.Context(), roomID, devID, req.DeviceID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	h.pushRoomEvent(memberDeviceIDs(members), devID, "room_member", map[string]any{
		"roomId":        roomID,
		"action":        "owner_changed",
		"actorId":       devID,
		"target":        newOwner,
		"ownerDeviceId": newOwner,
		"members":       members,
	})
	writeRoomJSON(w, http.StatusOK, map[string]any{
		"roomId":        roomID,
		"ownerDeviceId": newOwner,
		"members":       members,
	})
}

func (h *Hub) handleRoomSendMessage(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	if !h.allowRoomMessage(devID) {
		http.Error(w, "message rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	if pv := requestProtoVersion(r); pv > 1 {
		rs.UpdateMemberProto(r.Context(), roomID, devID, pv)
	}
	var req struct {
		MsgID          string   `json:"msgId"`
		Epoch          int      `json:"epoch"`
		Ct             string   `json:"ct"`
		HideSender     bool     `json:"hideSender,omitempty"`
		AllowedMembers []string `json:"allowedMembers,omitempty"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	rec, members, created, err := rs.AppendMessage(r.Context(), roomID, devID, req.MsgID, req.Epoch, req.Ct, req.HideSender, req.AllowedMembers...)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	if created {
		h.pushRoomEvent(memberDeviceIDs(members), devID, "room_msg", rec)
	}
	writeRoomJSON(w, http.StatusOK, rec)
}

func (h *Hub) handleRoomAckMessages(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	if pv := requestProtoVersion(r); pv > 1 {
		rs.UpdateMemberProto(r.Context(), roomID, devID, pv)
	}
	var req struct {
		Seq int64 `json:"seq"`
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &req); err != nil {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
	}
	syncedSeq, err := rs.AckMessages(r.Context(), roomID, devID, req.Seq)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"roomId": roomID, "syncedSeq": syncedSeq})
}

func (h *Hub) handleRoomSyncMessages(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	if pv := requestProtoVersion(r); pv > 1 {
		rs.UpdateMemberProto(r.Context(), roomID, devID, pv)
	}
	afterSeq, _ := strconv.ParseInt(strings.TrimSpace(r.URL.Query().Get("afterSeq")), 10, 64)
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	msgs, members, ownerID, err := rs.SyncMessages(r.Context(), roomID, devID, afterSeq, limit)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{
		"roomId":        roomID,
		"ownerDeviceId": ownerID,
		"messages":      msgs,
		"members":       members,
	})
}

func (h *Hub) handleRoomWorking(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	members, _, err := rs.ListMembers(r.Context(), roomID, devID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	var req struct {
		Ct string `json:"ct"` // E2EE transient status payload ("who is working / idle")
	}
	if err := json.Unmarshal(raw, &req); err != nil || strings.TrimSpace(req.Ct) == "" {
		http.Error(w, "invalid working payload", http.StatusBadRequest)
		return
	}
	h.pushRoomEvent(memberDeviceIDs(members), devID, "room_working", map[string]any{
		"roomId":         roomID,
		"senderDeviceId": devID,
		"ct":             req.Ct,
		"ts":             time.Now().Unix(),
	})
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Hub) handleRoomUploadFile(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	// Streaming blob upload must sign a valid hex SHA-256 digest header so integrity is verified before commit.
	bodyHash := strings.TrimSpace(r.Header.Get(HeaderRoomBodyHash))
	if !isValidSHA256Hex(bodyHash) {
		http.Error(w, "missing or invalid X-Clowder-Body-Sha256 header", http.StatusBadRequest)
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, bodyHash)
	if !ok {
		http.Error(w, msg, st)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	clientIP := extractClientIP(r)
	if !h.allowFileUploadStart(clientIP, r.ContentLength) {
		http.Error(w, "upload rate or daily quota limit exceeded", http.StatusTooManyRequests)
		return
	}
	meta, err := rs.putRoomFileWithQuota(r.Context(), roomID, devID, r.Body, bodyHash, h.makeUploadByteReserver(clientIP))
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, meta)
}

func (h *Hub) handleRoomDownloadFile(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	roomID := strings.TrimSpace(r.PathValue("id"))
	fileID := strings.TrimSpace(r.PathValue("fileId"))
	f, meta, err := rs.OpenFile(r.Context(), roomID, fileID, devID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	defer f.Close()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(meta.SizeBytes, 10))
	w.Header().Set("X-Clowder-File-Sha256", meta.SHA256)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
}
