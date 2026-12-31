package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	DefaultPeerMailboxTTL             = 7 * 24 * time.Hour
	DefaultPeerMailboxMaxPerRecipient = 64
	maxPeerMailboxMemItems            = 4096
	maxPeerMailboxPacketBytes         = 64 << 10 // 64 KiB cap for E2EE friend handshake packets
	peerMailboxRateWindow             = time.Minute
	peerMailboxPutPerMin              = 20
	maxPeerMailboxRateSenders         = 2048
	peerMailboxHTTPTimeout            = 10 * time.Second
	peerMailboxCreatedFormat          = "2006-01-02T15:04:05.000000000Z"
)

var (
	// ErrPeerKeyNotFound indicates the target device has never registered its public key on this relay.
	ErrPeerKeyNotFound = errors.New("peer public key not found on relay")
	// ErrPeerMailboxFull indicates the recipient's offline handshake mailbox is full.
	ErrPeerMailboxFull = errors.New("peer offline mailbox is full")
	// ErrPeerMailboxRateLimited indicates too many offline handshake submissions from this sender.
	ErrPeerMailboxRateLimited = errors.New("peer mailbox rate limit exceeded")
	// ErrInvalidPeerMailboxKind indicates an unsupported packet kind for offline mailbox delivery.
	ErrInvalidPeerMailboxKind = errors.New("unsupported peer mailbox packet kind")
	// ErrMailboxUnsupported indicates the connected relay does not implement peer directory/mailbox endpoints.
	ErrMailboxUnsupported = errors.New("relay does not support offline friend mailbox")

	rePeerDeviceIDHex       = regexp.MustCompile(`^[0-9a-f]{16}$`)
	allowedPeerMailboxKinds = map[string]bool{
		"friend_request": true,
		"friend_accept":  true,
		"friend_reject":  true,
		"friend_cancel":  true,
	}
	oppositePeerMailboxKind = map[string]string{
		"friend_cancel":  "friend_request",
		"friend_request": "friend_cancel",
		"friend_accept":  "friend_reject",
		"friend_reject":  "friend_accept",
	}
)

// PeerDirectoryEntry holds a daemon's self-certifying P-256 public key observed during WS registration.
// Clients MUST still verify KeyIDFromPublicBytes(signPub) == deviceId locally without trusting the relay.
type PeerDirectoryEntry struct {
	DeviceID   string `json:"deviceId"`
	SignPub    string `json:"signPub"`
	DeviceName string `json:"deviceName,omitempty"`
	ProtoVer   int    `json:"protoVer,omitempty"`
	UpdatedAt  string `json:"updatedAt,omitempty"`
}

// PeerMailboxItem holds one opaque E2EE friend handshake packet queued for an offline recipient.
type PeerMailboxItem struct {
	ID           string          `json:"id"`
	ToDeviceID   string          `json:"toDeviceId,omitempty"`
	FromDeviceID string          `json:"fromDeviceId"`
	Kind         string          `json:"kind"`
	Payload      json.RawMessage `json:"payload"`
	CreatedAt    string          `json:"createdAt"`
	ExpiresAt    string          `json:"expiresAt"`
}

type peerMailboxStore struct {
	mu            sync.Mutex
	db            *sql.DB
	ttl           time.Duration
	maxPerTo      int
	directory     map[string]PeerDirectoryEntry
	memItems      map[string]PeerMailboxItem // id -> item
	senderPutRate map[string]rateWindow
}

func newPeerMailboxStore() *peerMailboxStore {
	return &peerMailboxStore{
		ttl:           DefaultPeerMailboxTTL,
		maxPerTo:      DefaultPeerMailboxMaxPerRecipient,
		directory:     make(map[string]PeerDirectoryEntry),
		memItems:      make(map[string]PeerMailboxItem),
		senderPutRate: make(map[string]rateWindow),
	}
}

func (s *peerMailboxStore) attachDB(db *sql.DB) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.db = db
	if db == nil {
		return
	}
	ctx := context.Background()
	for _, entry := range s.directory {
		pv := entry.ProtoVer
		if pv < 1 {
			pv = 1
		}
		_, _ = db.ExecContext(ctx,
			`INSERT INTO peer_directory(device_id, sign_pub, device_name, proto_ver, updated_at)
			 VALUES (?, ?, '', ?, ?)
			 ON CONFLICT(device_id) DO UPDATE SET
			   sign_pub = excluded.sign_pub,
			   device_name = '',
			   proto_ver = MAX(peer_directory.proto_ver, excluded.proto_ver),
			   updated_at = excluded.updated_at`,
			entry.DeviceID, entry.SignPub, pv, entry.UpdatedAt,
		)
	}
	for _, item := range s.memItems {
		_, _ = db.ExecContext(ctx,
			`INSERT INTO peer_mailbox(id, to_device_id, from_device_id, kind, payload, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(from_device_id, to_device_id, kind) DO UPDATE SET
			   id = excluded.id,
			   payload = excluded.payload,
			   created_at = excluded.created_at,
			   expires_at = excluded.expires_at`,
			item.ID, item.ToDeviceID, item.FromDeviceID, item.Kind, string(item.Payload), item.CreatedAt, item.ExpiresAt,
		)
	}
	s.directory = make(map[string]PeerDirectoryEntry)
	s.memItems = make(map[string]PeerMailboxItem)
}

func (s *peerMailboxStore) allowSenderRateLocked(senderID string, now time.Time) bool {
	return allowRateWindowLocked(s.senderPutRate, senderID, peerMailboxPutPerMin, maxPeerMailboxRateSenders, peerMailboxRateWindow, now)
}

func (s *peerMailboxStore) UpsertPeerKey(ctx context.Context, deviceID, signPub, _ string) error {
	return s.UpsertPeerKeyWithProto(ctx, deviceID, signPub, 1)
}

func (s *peerMailboxStore) UpsertPeerKeyWithProto(ctx context.Context, deviceID, signPub string, protoVer int) error {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	signPub = strings.TrimSpace(signPub)
	if !rePeerDeviceIDHex.MatchString(deviceID) || signPub == "" {
		return nil
	}
	if protoVer < 1 {
		protoVer = 1
	}
	pubRaw, err := DecodeB64U(signPub)
	if err != nil || len(pubRaw) != 65 || KeyIDFromPublicBytes(pubRaw) != deviceID {
		return errors.New("invalid peer signPub binding")
	}
	// Never persist plaintext hostnames in peer_directory; coarsen updated_at to UTC hour.
	now := nowUTCHour()

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db != nil {
		_, err := s.db.ExecContext(ctx,
			`INSERT INTO peer_directory(device_id, sign_pub, device_name, proto_ver, updated_at)
			 VALUES (?, ?, '', ?, ?)
			 ON CONFLICT(device_id) DO UPDATE SET
			   sign_pub = excluded.sign_pub,
			   device_name = '',
			   proto_ver = MAX(peer_directory.proto_ver, excluded.proto_ver),
			   updated_at = excluded.updated_at`,
			deviceID, signPub, protoVer, now,
		)
		return err
	}
	existing := s.directory[deviceID]
	if existing.ProtoVer > protoVer {
		protoVer = existing.ProtoVer
	}
	s.directory[deviceID] = PeerDirectoryEntry{
		DeviceID:  deviceID,
		SignPub:   signPub,
		ProtoVer:  protoVer,
		UpdatedAt: now,
	}
	return nil
}

func (s *peerMailboxStore) GetPeerKey(ctx context.Context, deviceID string) (PeerDirectoryEntry, error) {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	if !rePeerDeviceIDHex.MatchString(deviceID) {
		return PeerDirectoryEntry{}, ErrPeerKeyNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db != nil {
		var entry PeerDirectoryEntry
		err := s.db.QueryRowContext(ctx,
			`SELECT device_id, sign_pub, proto_ver, updated_at FROM peer_directory WHERE device_id = ?`,
			deviceID,
		).Scan(&entry.DeviceID, &entry.SignPub, &entry.ProtoVer, &entry.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return PeerDirectoryEntry{}, ErrPeerKeyNotFound
		}
		return entry, err
	}
	entry, ok := s.directory[deviceID]
	if !ok {
		return PeerDirectoryEntry{}, ErrPeerKeyNotFound
	}
	entry.DeviceName = ""
	return entry, nil
}

func (s *peerMailboxStore) Enqueue(ctx context.Context, fromDeviceID, toDeviceID, kind string, payload json.RawMessage) (PeerMailboxItem, error) {
	fromDeviceID = strings.ToLower(strings.TrimSpace(fromDeviceID))
	toDeviceID = strings.ToLower(strings.TrimSpace(toDeviceID))
	kind = strings.TrimSpace(kind)
	if !allowedPeerMailboxKinds[kind] {
		return PeerMailboxItem{}, ErrInvalidPeerMailboxKind
	}
	if !rePeerDeviceIDHex.MatchString(fromDeviceID) || !rePeerDeviceIDHex.MatchString(toDeviceID) || fromDeviceID == toDeviceID {
		return PeerMailboxItem{}, errors.New("invalid mailbox peer device id")
	}
	if len(payload) == 0 || len(payload) > maxPeerMailboxPacketBytes {
		return PeerMailboxItem{}, errors.New("invalid mailbox payload size")
	}
	randBytes, err := RandomBytes(12)
	if err != nil {
		return PeerMailboxItem{}, err
	}
	now := time.Now().UTC()
	nowStr := now.Format(peerMailboxCreatedFormat)
	expStr := now.Add(s.ttl).Format(time.RFC3339)
	item := PeerMailboxItem{
		ID:           "mb_" + B64U(randBytes),
		ToDeviceID:   toDeviceID,
		FromDeviceID: fromDeviceID,
		Kind:         kind,
		Payload:      append(json.RawMessage(nil), payload...),
		CreatedAt:    nowStr,
		ExpiresAt:    expStr,
	}
	opposite := oppositePeerMailboxKind[kind]

	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.allowSenderRateLocked(fromDeviceID, now) {
		return PeerMailboxItem{}, ErrPeerMailboxRateLimited
	}

	if s.db != nil {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return PeerMailboxItem{}, err
		}
		defer func() { _ = tx.Rollback() }()

		nowCutoff := now.Format(time.RFC3339)
		_, _ = tx.ExecContext(ctx, `DELETE FROM peer_mailbox WHERE expires_at <= ?`, nowCutoff)
		if opposite != "" {
			_, _ = tx.ExecContext(ctx,
				`DELETE FROM peer_mailbox WHERE from_device_id = ? AND to_device_id = ? AND kind = ?`,
				fromDeviceID, toDeviceID, opposite,
			)
		}
		var alreadyExists int
		_ = tx.QueryRowContext(ctx,
			`SELECT COUNT(1) FROM peer_mailbox WHERE from_device_id = ? AND to_device_id = ? AND kind = ?`,
			fromDeviceID, toDeviceID, kind,
		).Scan(&alreadyExists)
		if alreadyExists == 0 {
			var count int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM peer_mailbox WHERE to_device_id = ?`, toDeviceID).Scan(&count); err != nil {
				return PeerMailboxItem{}, err
			}
			if count >= s.maxPerTo {
				return PeerMailboxItem{}, ErrPeerMailboxFull
			}
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO peer_mailbox(id, to_device_id, from_device_id, kind, payload, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(from_device_id, to_device_id, kind) DO UPDATE SET
			   id = excluded.id,
			   payload = excluded.payload,
			   created_at = excluded.created_at,
			   expires_at = excluded.expires_at`,
			item.ID, item.ToDeviceID, item.FromDeviceID, item.Kind, string(item.Payload), item.CreatedAt, item.ExpiresAt,
		); err != nil {
			return PeerMailboxItem{}, err
		}
		if err := tx.Commit(); err != nil {
			return PeerMailboxItem{}, err
		}
		return item, nil
	}

	// In-memory store path (used by headless unit tests without EnableRooms).
	for id, existing := range s.memItems {
		if exp, err := time.Parse(time.RFC3339, existing.ExpiresAt); err == nil && !exp.After(now) {
			delete(s.memItems, id)
		}
	}
	existingSameID := ""
	toCount := 0
	for id, existing := range s.memItems {
		if existing.ToDeviceID == toDeviceID && existing.FromDeviceID == fromDeviceID {
			if opposite != "" && existing.Kind == opposite {
				delete(s.memItems, id)
				continue
			}
			if existing.Kind == kind {
				existingSameID = id
				continue
			}
		}
		if existing.ToDeviceID == toDeviceID {
			toCount++
		}
	}
	if existingSameID != "" {
		delete(s.memItems, existingSameID)
	} else if toCount >= s.maxPerTo {
		return PeerMailboxItem{}, ErrPeerMailboxFull
	}
	if len(s.memItems) >= maxPeerMailboxMemItems {
		var oldestID, oldestAt string
		for id, existing := range s.memItems {
			if oldestID == "" || existing.CreatedAt < oldestAt {
				oldestID = id
				oldestAt = existing.CreatedAt
			}
		}
		if oldestID != "" {
			delete(s.memItems, oldestID)
		}
	}
	s.memItems[item.ID] = item
	return item, nil
}

func (s *peerMailboxStore) List(ctx context.Context, toDeviceID string) ([]PeerMailboxItem, error) {
	toDeviceID = strings.ToLower(strings.TrimSpace(toDeviceID))
	if !rePeerDeviceIDHex.MatchString(toDeviceID) {
		return []PeerMailboxItem{}, nil
	}
	now := time.Now().UTC()
	nowCutoff := now.Format(time.RFC3339)

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db != nil {
		_, _ = s.db.ExecContext(ctx, `DELETE FROM peer_mailbox WHERE to_device_id = ? AND expires_at <= ?`, toDeviceID, nowCutoff)
		rows, err := s.db.QueryContext(ctx,
			`SELECT id, to_device_id, from_device_id, kind, payload, created_at, expires_at
			 FROM peer_mailbox
			 WHERE to_device_id = ? AND expires_at > ?
			 ORDER BY rowid ASC`,
			toDeviceID, nowCutoff,
		)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		out := make([]PeerMailboxItem, 0)
		for rows.Next() {
			var it PeerMailboxItem
			var payloadStr string
			if err := rows.Scan(&it.ID, &it.ToDeviceID, &it.FromDeviceID, &it.Kind, &payloadStr, &it.CreatedAt, &it.ExpiresAt); err != nil {
				return nil, err
			}
			it.Payload = json.RawMessage(payloadStr)
			out = append(out, it)
		}
		return out, rows.Err()
	}

	out := make([]PeerMailboxItem, 0)
	for id, it := range s.memItems {
		if exp, err := time.Parse(time.RFC3339, it.ExpiresAt); err == nil && !exp.After(now) {
			delete(s.memItems, id)
			continue
		}
		if it.ToDeviceID == toDeviceID {
			cp := it
			cp.Payload = append(json.RawMessage(nil), it.Payload...)
			out = append(out, cp)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out, nil
}

func (s *peerMailboxStore) Ack(ctx context.Context, toDeviceID string, ids []string) error {
	toDeviceID = strings.ToLower(strings.TrimSpace(toDeviceID))
	if !rePeerDeviceIDHex.MatchString(toDeviceID) || len(ids) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db != nil {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		for _, id := range ids {
			id = strings.TrimSpace(id)
			if id == "" {
				continue
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM peer_mailbox WHERE id = ? AND to_device_id = ?`, id, toDeviceID); err != nil {
				return err
			}
		}
		return tx.Commit()
	}
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if it, ok := s.memItems[id]; ok && it.ToDeviceID == toDeviceID {
			delete(s.memItems, id)
		}
	}
	return nil
}

func (h *Hub) registerPeerMailboxRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /relay/peers/{id}/key", h.handlePeerKeyLookup)
	mux.HandleFunc("POST /relay/peers/mailbox", h.handlePeerMailboxEnqueue)
	mux.HandleFunc("GET /relay/peers/mailbox", h.handlePeerMailboxList)
	mux.HandleFunc("POST /relay/peers/mailbox/ack", h.handlePeerMailboxAck)
}

func (h *Hub) handlePeerKeyLookup(w http.ResponseWriter, r *http.Request) {
	if _, _, ok, st, msg := h.authenticateRoomRequest(r, ""); !ok {
		http.Error(w, msg, st)
		return
	}
	targetID := strings.ToLower(strings.TrimSpace(r.PathValue("id")))
	if !rePeerDeviceIDHex.MatchString(targetID) {
		http.Error(w, "invalid device id", http.StatusBadRequest)
		return
	}
	entry, err := h.mailbox.GetPeerKey(r.Context(), targetID)
	if err != nil {
		if errors.Is(err, ErrPeerKeyNotFound) {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeRoomJSON(w, http.StatusOK, entry)
}

func (h *Hub) handlePeerMailboxEnqueue(w http.ResponseWriter, r *http.Request) {
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	var req struct {
		ToDeviceID string          `json:"toDeviceId"`
		Kind       string          `json:"kind"`
		Payload    json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	toID := strings.ToLower(strings.TrimSpace(req.ToDeviceID))
	kind := strings.TrimSpace(req.Kind)
	if !allowedPeerMailboxKinds[kind] {
		http.Error(w, ErrInvalidPeerMailboxKind.Error(), http.StatusBadRequest)
		return
	}
	if !rePeerDeviceIDHex.MatchString(toID) || toID == devID {
		http.Error(w, "invalid target device id", http.StatusBadRequest)
		return
	}
	if len(req.Payload) == 0 || len(req.Payload) > maxPeerMailboxPacketBytes {
		http.Error(w, "invalid payload size", http.StatusBadRequest)
		return
	}
	var peek struct {
		Kind         string `json:"kind"`
		FromDeviceID string `json:"fromDeviceId"`
		ToDeviceID   string `json:"toDeviceId"`
	}
	if err := json.Unmarshal(req.Payload, &peek); err != nil {
		http.Error(w, "invalid packet envelope", http.StatusBadRequest)
		return
	}
	if peek.Kind != kind || strings.ToLower(strings.TrimSpace(peek.FromDeviceID)) != devID || strings.ToLower(strings.TrimSpace(peek.ToDeviceID)) != toID {
		http.Error(w, "packet envelope mismatch", http.StatusForbidden)
		return
	}
	if kind == "friend_request" {
		now := time.Now().UTC()
		if h.isCommunityDeviceCoolingDown(r.Context(), devID, now) ||
			!h.fanout.allowKnock(devID, extractClientIP(r), toID, now) {
			http.Error(w, ErrPeerMailboxRateLimited.Error(), http.StatusTooManyRequests)
			return
		}
	}

	item, err := h.mailbox.Enqueue(r.Context(), devID, toID, kind, req.Payload)
	if err != nil {
		switch {
		case errors.Is(err, ErrPeerMailboxRateLimited):
			http.Error(w, err.Error(), http.StatusTooManyRequests)
		case errors.Is(err, ErrPeerMailboxFull):
			http.Error(w, err.Error(), http.StatusConflict)
		default:
			http.Error(w, err.Error(), http.StatusBadRequest)
		}
		return
	}

	// If the recipient reconnected concurrently while this packet was being enqueued, wake them immediately.
	h.mu.RLock()
	target := h.daemons[toID]
	h.mu.RUnlock()
	if target != nil {
		_ = target.enqueue(Envelope{Op: "peer_mailbox_notify", DeviceID: toID})
	}

	writeRoomJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"id":        item.ID,
		"expiresAt": item.ExpiresAt,
	})
}

func (h *Hub) handlePeerMailboxList(w http.ResponseWriter, r *http.Request) {
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	items, err := h.mailbox.List(r.Context(), devID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if items == nil {
		items = []PeerMailboxItem{}
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Hub) handlePeerMailboxAck(w http.ResponseWriter, r *http.Request) {
	devID, _, raw, ok := h.readSignedJSONBody(w, r)
	if !ok {
		return
	}
	var req struct {
		IDs []string `json:"ids"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := h.mailbox.Ack(r.Context(), devID, req.IDs); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
}

var signedRelayHTTPClient = NewDirectFirstHTTPClient(peerMailboxHTTPTimeout)

func (m *Manager) doSignedRelayJSON(ctx context.Context, method, reqPath string, bodyObj any, out any) (int, string, error) {
	return m.doSignedRelayJSONAt(ctx, m.EffectiveRelayURL(), m.RelayAuthToken(), method, reqPath, bodyObj, out)
}

func (m *Manager) doSignedRelayJSONAt(ctx context.Context, baseURL, authToken, method, reqPath string, bodyObj any, out any) (int, string, error) {
	base := NormalizeRelayHTTPBase(baseURL)
	if base == "" {
		return 0, "", ErrRelayDisconnected
	}
	id := m.Identity()
	if id == nil {
		return 0, "", errors.New("missing relay identity")
	}
	var rawBody []byte
	var bodyHash string
	if bodyObj != nil {
		b, err := json.Marshal(bodyObj)
		if err != nil {
			return 0, "", err
		}
		rawBody = b
		sum := sha256.Sum256(rawBody)
		bodyHash = hex.EncodeToString(sum[:])
	}
	if ctx == nil {
		ctx = context.Background()
	}
	reqCtx, cancel := context.WithTimeout(ctx, peerMailboxHTTPTimeout)
	defer cancel()

	var reader io.Reader
	if len(rawBody) > 0 {
		reader = bytes.NewReader(rawBody)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, strings.TrimRight(base, "/")+reqPath, reader)
	if err != nil {
		return 0, "", err
	}
	if len(rawBody) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if tok := strings.TrimSpace(authToken); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if err := SignRoomRequest(req, id, bodyHash); err != nil {
		return 0, "", err
	}
	resp, err := signedRelayHTTPClient.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	respRaw, err := ReadRelayJSONResponse(method, reqPath, resp, 1<<20, out)
	if err != nil {
		if respRaw == nil {
			return 0, "", err
		}
		return resp.StatusCode, strings.TrimSpace(string(respRaw)), err
	}
	return resp.StatusCode, strings.TrimSpace(string(respRaw)), nil
}

func mapMailboxStatusErr(status int, err error) error {
	if errors.Is(err, ErrRelayInvalidResponse) {
		return err
	}
	switch status {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return ErrMailboxUnsupported
	default:
		return err
	}
}

// LookupPeerKey queries the relay directory for a peer's registered P-256 public key and
// verifies locally that KeyIDFromPublicBytes(signPub) == targetDeviceID.
func (m *Manager) LookupPeerKey(ctx context.Context, targetDeviceID string) (PeerDirectoryEntry, error) {
	targetID := strings.ToLower(strings.TrimSpace(targetDeviceID))
	if !rePeerDeviceIDHex.MatchString(targetID) {
		return PeerDirectoryEntry{}, ErrPeerKeyNotFound
	}
	var entry PeerDirectoryEntry
	status, msg, err := m.doSignedRelayJSON(ctx, http.MethodGet, "/relay/peers/"+targetID+"/key", nil, &entry)
	if err != nil {
		if !errors.Is(err, ErrRelayInvalidResponse) && status == http.StatusNotFound && strings.Contains(strings.ToLower(msg), "not found on relay") {
			return PeerDirectoryEntry{}, ErrPeerKeyNotFound
		}
		return PeerDirectoryEntry{}, mapMailboxStatusErr(status, err)
	}
	pubRaw, derr := DecodeB64U(entry.SignPub)
	if derr != nil || len(pubRaw) != 65 || KeyIDFromPublicBytes(pubRaw) != targetID {
		return PeerDirectoryEntry{}, errors.New("relay returned unverified peer public key")
	}
	entry.DeviceID = targetID
	return entry, nil
}

// EnqueuePeerMailbox uploads an opaque E2EE friend handshake packet to the relay's offline mailbox.
func (m *Manager) EnqueuePeerMailbox(ctx context.Context, toDeviceID, kind string, payload json.RawMessage) (PeerMailboxItem, error) {
	toID := strings.ToLower(strings.TrimSpace(toDeviceID))
	var resp struct {
		ID        string `json:"id"`
		ExpiresAt string `json:"expiresAt"`
	}
	status, _, err := m.doSignedRelayJSON(ctx, http.MethodPost, "/relay/peers/mailbox", map[string]any{
		"toDeviceId": toID,
		"kind":       kind,
		"payload":    payload,
	}, &resp)
	if err != nil {
		if !errors.Is(err, ErrRelayInvalidResponse) {
			switch status {
			case http.StatusConflict:
				return PeerMailboxItem{}, ErrPeerMailboxFull
			case http.StatusTooManyRequests:
				return PeerMailboxItem{}, ErrPeerMailboxRateLimited
			}
		}
		return PeerMailboxItem{}, mapMailboxStatusErr(status, err)
	}
	return PeerMailboxItem{
		ID:         resp.ID,
		ToDeviceID: toID,
		Kind:       kind,
		ExpiresAt:  resp.ExpiresAt,
	}, nil
}

// FetchPeerMailbox retrieves all pending E2EE friend handshake packets queued for this device.
func (m *Manager) FetchPeerMailbox(ctx context.Context) ([]PeerMailboxItem, error) {
	var resp struct {
		Items []PeerMailboxItem `json:"items"`
	}
	status, _, err := m.doSignedRelayJSON(ctx, http.MethodGet, "/relay/peers/mailbox", nil, &resp)
	if err != nil {
		return nil, mapMailboxStatusErr(status, err)
	}
	return resp.Items, nil
}

// AckPeerMailbox deletes processed offline handshake packets from the relay mailbox.
func (m *Manager) AckPeerMailbox(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	status, _, err := m.doSignedRelayJSON(ctx, http.MethodPost, "/relay/peers/mailbox/ack", map[string]any{
		"ids": ids,
	}, nil)
	if err != nil {
		return mapMailboxStatusErr(status, err)
	}
	return nil
}
