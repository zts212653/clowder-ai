package relay

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	maxBlindInviteBodyBytes = 8 << 10
	maxBlindInviteBlobLen   = 4096
	maxBlindInviteEntries   = 4096
	minBlindInviteTTL       = 60 * time.Second
	maxBlindInviteTTL       = 24 * time.Hour

	inviteRateWindow = time.Minute
	invitePutPerMin  = 20
	inviteGetPerMin  = 15
	maxRateBucketIPs = 2048
)

var reBlindInviteID = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

type blindInviteEntry struct {
	blob       string
	deleteHash string
	expiresAt  time.Time
}

type rateWindow struct {
	windowStart time.Time
	count       int
}

type blindInviteStore struct {
	mu      sync.Mutex
	db      *sql.DB
	entries map[string]blindInviteEntry
	putRate map[string]rateWindow
	getRate map[string]rateWindow
}

func newBlindInviteStore() *blindInviteStore {
	return &blindInviteStore{
		entries: make(map[string]blindInviteEntry),
		putRate: make(map[string]rateWindow),
		getRate: make(map[string]rateWindow),
	}
}

func (s *blindInviteStore) attachDB(db *sql.DB) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.db = db
	if db == nil {
		return
	}
	ctx := context.Background()
	now := time.Now().UTC()
	nowStr := now.Format(peerMailboxCreatedFormat)
	_, _ = db.ExecContext(ctx, `DELETE FROM blind_invites WHERE expires_at <= ?`, nowStr)
	if rows, err := db.QueryContext(ctx, `SELECT id, blob, delete_hash, expires_at FROM blind_invites WHERE expires_at > ?`, nowStr); err == nil {
		for rows.Next() {
			var id, blob, delHash, expStr string
			if rows.Scan(&id, &blob, &delHash, &expStr) == nil {
				if exp, err := time.Parse(peerMailboxCreatedFormat, expStr); err == nil && exp.After(now) {
					if _, exists := s.entries[id]; !exists {
						s.entries[id] = blindInviteEntry{blob: blob, deleteHash: delHash, expiresAt: exp}
					}
				}
			}
		}
		_ = rows.Close()
	}
	for id, e := range s.entries {
		if e.expiresAt.After(now) {
			_, _ = db.ExecContext(ctx,
				`INSERT OR REPLACE INTO blind_invites(id, blob, delete_hash, expires_at) VALUES (?, ?, ?, ?)`,
				id, e.blob, e.deleteHash, e.expiresAt.UTC().Format(peerMailboxCreatedFormat),
			)
		}
	}
}

func allowRateWindowLocked(buckets map[string]rateWindow, key string, limit, maxBuckets int, window time.Duration, now time.Time) bool {
	if len(buckets) > maxBuckets {
		for k, w := range buckets {
			if now.Sub(w.windowStart) > window*2 {
				delete(buckets, k)
			}
		}
	}
	w := buckets[key]
	if w.windowStart.IsZero() || now.Sub(w.windowStart) >= window {
		buckets[key] = rateWindow{windowStart: now, count: 1}
		return true
	}
	if w.count >= limit {
		return false
	}
	w.count++
	buckets[key] = w
	return true
}

func (s *blindInviteStore) allowRateLocked(buckets map[string]rateWindow, ip string, limit int, now time.Time) bool {
	return allowRateWindowLocked(buckets, ip, limit, maxRateBucketIPs, inviteRateWindow, now)
}

func (s *blindInviteStore) pruneExpiredLocked(now time.Time) {
	for id, e := range s.entries {
		if !e.expiresAt.After(now) {
			delete(s.entries, id)
		}
	}
}

func (s *blindInviteStore) put(ip, id, blob, deleteHash string, ttl time.Duration, now time.Time) (time.Time, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if !s.allowRateLocked(s.putRate, ip, invitePutPerMin, now) {
		return time.Time{}, http.StatusTooManyRequests, errors.New("too many invite requests, try again shortly")
	}
	s.pruneExpiredLocked(now)

	if existing, ok := s.entries[id]; ok && existing.expiresAt.After(now) {
		if existing.deleteHash == "" || deleteHash == "" || subtle.ConstantTimeCompare([]byte(existing.deleteHash), []byte(deleteHash)) != 1 {
			return time.Time{}, http.StatusConflict, errors.New("invite slot already exists")
		}
	}

	var evictedID string
	if _, exists := s.entries[id]; !exists && len(s.entries) >= maxBlindInviteEntries {
		// Evict the entry expiring soonest.
		var oldestExp time.Time
		for k, e := range s.entries {
			if evictedID == "" || e.expiresAt.Before(oldestExp) {
				evictedID = k
				oldestExp = e.expiresAt
			}
		}
	}

	exp := now.Add(ttl).UTC()
	if s.db != nil {
		ctx := context.Background()
		if _, err := s.db.ExecContext(ctx,
			`INSERT OR REPLACE INTO blind_invites(id, blob, delete_hash, expires_at) VALUES (?, ?, ?, ?)`,
			id, blob, deleteHash, exp.Format(peerMailboxCreatedFormat),
		); err != nil {
			return time.Time{}, http.StatusInternalServerError, err
		}
		if evictedID != "" {
			_, _ = s.db.ExecContext(ctx, `DELETE FROM blind_invites WHERE id = ?`, evictedID)
		}
	}
	if evictedID != "" {
		delete(s.entries, evictedID)
	}
	s.entries[id] = blindInviteEntry{
		blob:       blob,
		deleteHash: deleteHash,
		expiresAt:  exp,
	}
	return exp, http.StatusOK, nil
}

func (s *blindInviteStore) get(ip, id string, now time.Time) (blindInviteEntry, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if !s.allowRateLocked(s.getRate, ip, inviteGetPerMin, now) {
		return blindInviteEntry{}, http.StatusTooManyRequests, errors.New("too many invite requests, try again shortly")
	}
	e, ok := s.entries[id]
	if !ok || !e.expiresAt.After(now) {
		if ok {
			delete(s.entries, id)
		}
		return blindInviteEntry{}, http.StatusNotFound, errors.New("invite not found or expired")
	}
	return e, http.StatusOK, nil
}

func (s *blindInviteStore) delete(id, deleteToken string, now time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	e, ok := s.entries[id]
	if !ok || !e.expiresAt.After(now) {
		delete(s.entries, id)
		if s.db != nil {
			_, _ = s.db.ExecContext(context.Background(), `DELETE FROM blind_invites WHERE id = ?`, id)
		}
		return http.StatusOK, nil
	}
	if e.deleteHash == "" || strings.TrimSpace(deleteToken) == "" {
		return http.StatusForbidden, errors.New("missing delete token")
	}
	sum := sha256.Sum256([]byte(strings.TrimSpace(deleteToken)))
	gotHash := hex.EncodeToString(sum[:])
	if subtle.ConstantTimeCompare([]byte(gotHash), []byte(e.deleteHash)) != 1 {
		return http.StatusForbidden, errors.New("invalid delete token")
	}
	if s.db != nil {
		if _, err := s.db.ExecContext(context.Background(), `DELETE FROM blind_invites WHERE id = ?`, id); err != nil {
			return http.StatusInternalServerError, err
		}
	}
	delete(s.entries, id)
	return http.StatusOK, nil
}

func extractClientIP(r *http.Request) string {
	host := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	ip := net.ParseIP(host)
	// Only trust reverse-proxy headers when the direct peer is loopback or private LAN.
	if ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			parts := strings.Split(xff, ",")
			// Use the rightmost proxy-appended IP to prevent client-spoofed prefix bypass.
			for i := len(parts) - 1; i >= 0; i-- {
				cand := strings.TrimSpace(parts[i])
				if net.ParseIP(cand) != nil {
					return cand
				}
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); net.ParseIP(xri) != nil {
			return xri
		}
	}
	if host == "" {
		return "unknown"
	}
	return host
}

func (h *Hub) handlePutBlindInvite(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if !reBlindInviteID.MatchString(id) {
		http.Error(w, "invalid invite id", http.StatusBadRequest)
		return
	}
	var req struct {
		Blob       string `json:"blob"`
		DeleteHash string `json:"deleteHash,omitempty"`
		TTLSec     int    `json:"ttlSec,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, maxBlindInviteBodyBytes)).Decode(&req); err != nil {
		http.Error(w, "invalid json body", http.StatusBadRequest)
		return
	}
	req.Blob = strings.TrimSpace(req.Blob)
	req.DeleteHash = strings.ToLower(strings.TrimSpace(req.DeleteHash))
	if req.Blob == "" || len(req.Blob) > maxBlindInviteBlobLen {
		http.Error(w, "invalid invite blob", http.StatusBadRequest)
		return
	}
	if req.DeleteHash != "" && len(req.DeleteHash) != 64 {
		http.Error(w, "invalid delete hash", http.StatusBadRequest)
		return
	}
	ttl := maxBlindInviteTTL
	if req.TTLSec > 0 {
		ttl = time.Duration(req.TTLSec) * time.Second
		if ttl < minBlindInviteTTL {
			ttl = minBlindInviteTTL
		}
		if ttl > maxBlindInviteTTL {
			ttl = maxBlindInviteTTL
		}
	}
	exp, code, err := h.invites.put(extractClientIP(r), id, req.Blob, req.DeleteHash, ttl, time.Now())
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":        true,
		"expiresAt": exp.UTC().Format(time.RFC3339),
	})
}

func (h *Hub) handleGetBlindInvite(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if !reBlindInviteID.MatchString(id) {
		http.Error(w, "invalid invite id", http.StatusBadRequest)
		return
	}
	entry, code, err := h.invites.get(extractClientIP(r), id, time.Now())
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"blob":      entry.blob,
		"expiresAt": entry.expiresAt.UTC().Format(time.RFC3339),
	})
}

func (h *Hub) handleDeleteBlindInvite(w http.ResponseWriter, r *http.Request) {
	if !h.checkAccessToken(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if !reBlindInviteID.MatchString(id) {
		http.Error(w, "invalid invite id", http.StatusBadRequest)
		return
	}
	token := strings.TrimSpace(r.Header.Get("X-Invite-Delete-Token"))
	code, err := h.invites.delete(id, token, time.Now())
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
}
