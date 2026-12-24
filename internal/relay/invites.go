package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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

var (
	// ErrInviteNotFound indicates the blind invite envelope does not exist or has expired on the relay.
	ErrInviteNotFound = errors.New("invite not found or expired")
	// ErrInviteRateLimited indicates too many invite requests from this IP.
	ErrInviteRateLimited = errors.New("too many invite requests, try again shortly")

	reBlindInviteID = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
)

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
		return time.Time{}, http.StatusTooManyRequests, ErrInviteRateLimited
	}
	s.pruneExpiredLocked(now)

	if existing, ok := s.entries[id]; ok && existing.expiresAt.After(now) {
		if existing.deleteHash == "" || deleteHash == "" || subtle.ConstantTimeCompare([]byte(existing.deleteHash), []byte(deleteHash)) != 1 {
			return time.Time{}, http.StatusConflict, errors.New("invite slot already exists")
		}
	}

	if len(s.entries) >= maxBlindInviteEntries {
		// Evict the entry expiring soonest.
		var oldestID string
		var oldestExp time.Time
		for k, e := range s.entries {
			if oldestID == "" || e.expiresAt.Before(oldestExp) {
				oldestID = k
				oldestExp = e.expiresAt
			}
		}
		if oldestID != "" {
			delete(s.entries, oldestID)
		}
	}

	exp := now.Add(ttl)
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
		return blindInviteEntry{}, http.StatusTooManyRequests, ErrInviteRateLimited
	}
	e, ok := s.entries[id]
	if !ok || !e.expiresAt.After(now) {
		if ok {
			delete(s.entries, id)
		}
		return blindInviteEntry{}, http.StatusNotFound, ErrInviteNotFound
	}
	return e, http.StatusOK, nil
}

func (s *blindInviteStore) delete(id, deleteToken string, now time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	e, ok := s.entries[id]
	if !ok || !e.expiresAt.After(now) {
		delete(s.entries, id)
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

// PutBlindInvite stores an end-to-end encrypted invite envelope on the configured relay.
// The relay never receives the short invite code or encryption key.
func (m *Manager) PutBlindInvite(ctx context.Context, id, blob, deleteHash string, ttl time.Duration) error {
	base, token := m.effectiveRelayHTTPAuth()
	if base == "" {
		return ErrInvalidRelayURL
	}
	body, err := json.Marshal(map[string]any{
		"blob":       blob,
		"deleteHash": deleteHash,
		"ttlSec":     int(ttl.Seconds()),
	})
	if err != nil {
		return err
	}
	reqCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPut, base+"/relay/invites/"+id, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		return ErrInviteRateLimited
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("relay put invite (%d): %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

// GetBlindInvite retrieves a blind encrypted invite envelope from the configured relay.
func (m *Manager) GetBlindInvite(ctx context.Context, id string) (string, error) {
	base, token := m.effectiveRelayHTTPAuth()
	if base == "" {
		return "", ErrInvalidRelayURL
	}
	reqCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, base+"/relay/invites/"+id, nil)
	if err != nil {
		return "", err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{Timeout: 7 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return "", ErrInviteNotFound
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return "", ErrInviteRateLimited
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("relay get invite (%d): %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	var out struct {
		Blob string `json:"blob"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBlindInviteBodyBytes)).Decode(&out); err != nil {
		return "", err
	}
	if strings.TrimSpace(out.Blob) == "" {
		return "", ErrInviteNotFound
	}
	return strings.TrimSpace(out.Blob), nil
}

// DeleteBlindInvite best-effort removes an invite envelope from the relay once consumed or rotated.
func (m *Manager) DeleteBlindInvite(ctx context.Context, id, deleteToken string) error {
	if strings.TrimSpace(id) == "" || strings.TrimSpace(deleteToken) == "" {
		return nil
	}
	base, token := m.effectiveRelayHTTPAuth()
	if base == "" {
		return nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodDelete, base+"/relay/invites/"+id, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Invite-Delete-Token", strings.TrimSpace(deleteToken))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return nil
}

func (m *Manager) effectiveRelayHTTPAuth() (string, string) {
	cfg, _ := m.store.snapshot()
	base := effectiveRelayURLWithPolicy(cfg.RelayURL, m.Policy())
	tok := ""
	if base != "" && IsCustomRelayURL(cfg.RelayURL) {
		tok = strings.TrimSpace(cfg.Token)
	}
	return base, tok
}
