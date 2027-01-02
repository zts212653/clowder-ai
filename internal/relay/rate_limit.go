package relay

import (
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultRateLimiterMaxEntries = 8192

	// Relay anti-abuse defaults (purely in-memory fixed-window counters, never persisted to disk or logs).
	DefaultRoomCreateMaxPerIPHour  = 60
	DefaultRoomCreateMaxPerDevHour = 30
	DefaultRoomMsgMaxPerDevMin     = 180
	DefaultFileUploadMaxPerIPMin   = 30
	DefaultFileUploadBytesPerIPDay = 200 << 20 // 200 MiB / IP / 24h

	// Concurrent WebSocket caps. Per-IP leaves room for a whole office behind one NAT address;
	// the relay-wide cap bounds idle-connection memory (~45 KiB each, so roughly 370 MiB).
	DefaultMaxConnsPerIP = 256
	maxRelayConns        = 8192
)

// connLimiter caps concurrent WebSocket connections per source IP and relay-wide.
type connLimiter struct {
	mu       sync.Mutex
	perIP    map[string]int
	total    int
	maxPerIP int // <= 0 disables the per-IP cap
	maxTotal int
}

// acquire reserves a slot for ip, returning 0 on success or the HTTP status to reject with.
// Loopback means a reverse proxy that forwards no client address, so everyone would share
// one per-IP budget: only the relay-wide cap applies there.
func (l *connLimiter) acquire(ip string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.total >= l.maxTotal {
		return http.StatusServiceUnavailable
	}
	if l.maxPerIP > 0 && l.perIP[ip] >= l.maxPerIP && !net.ParseIP(ip).IsLoopback() {
		return http.StatusTooManyRequests
	}
	l.total++
	l.perIP[ip]++
	return 0
}

func (l *connLimiter) release(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.total--
	if l.perIP[ip]--; l.perIP[ip] <= 0 {
		delete(l.perIP, ip)
	}
}

// SetMaxConnsPerIP overrides the concurrent WebSocket cap per source IP (negative = unlimited).
func (h *Hub) SetMaxConnsPerIP(n int) {
	h.conns.mu.Lock()
	h.conns.maxPerIP = n
	h.conns.mu.Unlock()
}

// hubRateLimits owns all configurable in-memory anti-abuse limiters for Hub.
type hubRateLimits struct {
	mu                   sync.RWMutex
	telemetryLimit       *rateCounterLimiter
	telemetryAuthLimit   *rateCounterLimiter
	communityLimit       *rateCounterLimiter
	roomCreateIPLimit    *rateCounterLimiter
	roomCreateDevLimit   *rateCounterLimiter
	roomMsgDevLimit      *rateCounterLimiter
	fileUploadCountLimit *rateCounterLimiter
	fileUploadBytesLimit *rateCounterLimiter
	webhookIPLimit       *rateCounterLimiter
	webhookTokenLimit    *rateCounterLimiter
}

func newHubRateLimits() *hubRateLimits {
	return &hubRateLimits{
		telemetryLimit:       newRateCounterLimiter(telemetryRateMaxPerIP, telemetryRateWindow),
		telemetryAuthLimit:   newRateCounterLimiter(telemetryAuthRateMaxPerIP, telemetryAuthRateWindow),
		communityLimit:       newRateCounterLimiter(communityWriteRateMax, communityWriteRateWindow),
		roomCreateIPLimit:    newRateCounterLimiter(DefaultRoomCreateMaxPerIPHour, time.Hour),
		roomCreateDevLimit:   newRateCounterLimiter(DefaultRoomCreateMaxPerDevHour, time.Hour),
		roomMsgDevLimit:      newRateCounterLimiter(DefaultRoomMsgMaxPerDevMin, time.Minute),
		fileUploadCountLimit: newRateCounterLimiter(DefaultFileUploadMaxPerIPMin, time.Minute),
		fileUploadBytesLimit: newRateCounterLimiter(DefaultFileUploadBytesPerIPDay, 24*time.Hour),
		webhookIPLimit:       newRateCounterLimiter(DefaultWebhookIngestPerIPMin, time.Minute),
		webhookTokenLimit:    newRateCounterLimiter(DefaultWebhookIngestPerTokenMin, time.Minute),
	}
}

// RoomRateLimitOptions overrides default in-memory room & file anti-abuse limits.
type RoomRateLimitOptions struct {
	CreatePerIPHour  int64
	CreatePerDevHour int64
	MsgPerDevMin     int64
	UploadPerIPMin   int64
	UploadBytesPerIP int64
}

// SetRoomRateLimits configures anti-abuse rate limits for room creation, messages, and file uploads.
func (h *Hub) SetRoomRateLimits(opt RoomRateLimitOptions) {
	h.limits.mu.Lock()
	defer h.limits.mu.Unlock()
	if opt.CreatePerIPHour > 0 {
		h.limits.roomCreateIPLimit = newRateCounterLimiter(opt.CreatePerIPHour, time.Hour)
	}
	if opt.CreatePerDevHour > 0 {
		h.limits.roomCreateDevLimit = newRateCounterLimiter(opt.CreatePerDevHour, time.Hour)
	}
	if opt.MsgPerDevMin > 0 {
		h.limits.roomMsgDevLimit = newRateCounterLimiter(opt.MsgPerDevMin, time.Minute)
	}
	if opt.UploadPerIPMin > 0 {
		h.limits.fileUploadCountLimit = newRateCounterLimiter(opt.UploadPerIPMin, time.Minute)
	}
	if opt.UploadBytesPerIP < 0 {
		h.limits.fileUploadBytesLimit = nil
	} else if opt.UploadBytesPerIP > 0 {
		h.limits.fileUploadBytesLimit = newRateCounterLimiter(opt.UploadBytesPerIP, 24*time.Hour)
	}
}

func (h *Hub) setWebhookRateLimits(ingestPerIPMin, ingestPerTokenMin int64) {
	h.limits.mu.Lock()
	if ingestPerIPMin > 0 {
		h.limits.webhookIPLimit = newRateCounterLimiter(ingestPerIPMin, time.Minute)
	}
	if ingestPerTokenMin > 0 {
		h.limits.webhookTokenLimit = newRateCounterLimiter(ingestPerTokenMin, time.Minute)
	}
	h.limits.mu.Unlock()
}

func (h *Hub) allowWebhookIP(ip string, now time.Time) bool {
	h.limits.mu.RLock()
	lim := h.limits.webhookIPLimit
	h.limits.mu.RUnlock()
	return lim == nil || lim.allow(ip, now)
}

func (h *Hub) allowWebhookToken(tokenHash string, now time.Time) bool {
	h.limits.mu.RLock()
	lim := h.limits.webhookTokenLimit
	h.limits.mu.RUnlock()
	return lim == nil || lim.allow(tokenHash, now)
}

func (h *Hub) allowCommunityWrite(deviceID string) bool {
	h.limits.mu.RLock()
	lim := h.limits.communityLimit
	h.limits.mu.RUnlock()
	return lim == nil || lim.allow("dev:"+deviceID, time.Now())
}

func (h *Hub) allowTelemetryIngest(ip string) bool {
	h.limits.mu.RLock()
	lim := h.limits.telemetryLimit
	h.limits.mu.RUnlock()
	return lim == nil || lim.allow(ip, time.Now())
}

func (h *Hub) allowTelemetryAuth(ip string) bool {
	h.limits.mu.RLock()
	lim := h.limits.telemetryAuthLimit
	h.limits.mu.RUnlock()
	return lim == nil || lim.allow(ip, time.Now())
}

func (h *Hub) allowRoomCreate(ip, deviceID string) bool {
	now := time.Now()
	h.limits.mu.RLock()
	ipLim := h.limits.roomCreateIPLimit
	devLim := h.limits.roomCreateDevLimit
	h.limits.mu.RUnlock()
	if ipLim != nil && !ipLim.allow("ip:"+ip, now) {
		return false
	}
	if devLim != nil && !devLim.allow("dev:"+deviceID, now) {
		return false
	}
	return true
}

func (h *Hub) allowRoomMessage(deviceID string) bool {
	h.limits.mu.RLock()
	lim := h.limits.roomMsgDevLimit
	h.limits.mu.RUnlock()
	return lim == nil || lim.allow("dev:"+deviceID, time.Now())
}

func (h *Hub) allowFileUploadStart(ip string, contentLen int64) bool {
	now := time.Now()
	h.limits.mu.RLock()
	cntLim := h.limits.fileUploadCountLimit
	byteLim := h.limits.fileUploadBytesLimit
	h.limits.mu.RUnlock()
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
		h.limits.mu.RLock()
		byteLim := h.limits.fileUploadBytesLimit
		h.limits.mu.RUnlock()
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

// limitConns rejects WebSocket upgrades beyond the connection caps before any upgrade work,
// and holds the slot until the handler returns.
func (h *Hub) limitConns(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ip := extractClientIP(r)
		if status := h.conns.acquire(ip); status != 0 {
			http.Error(w, "too many connections, try again later", status)
			return
		}
		defer h.conns.release(ip)
		next(w, r)
	}
}

type rateCounterBucket struct {
	windowStart time.Time
	used        int64
}

// rateCounterLimiter keeps bounded ephemeral in-memory fixed-window counters (request counts or byte quotas)
// solely to shed abuse and prevent disk/bandwidth exhaustion. Keys (e.g. IPs) are never logged or persisted.
type rateCounterLimiter struct {
	mu      sync.Mutex
	buckets map[string]rateCounterBucket
	limit   int64
	window  time.Duration
}

func newRateCounterLimiter(limit int64, window time.Duration) *rateCounterLimiter {
	if limit <= 0 {
		limit = telemetryRateMaxPerIP
	}
	if window <= 0 {
		window = telemetryRateWindow
	}
	return &rateCounterLimiter{
		buckets: make(map[string]rateCounterBucket),
		limit:   limit,
		window:  window,
	}
}

func (l *rateCounterLimiter) allow(key string, now time.Time) bool {
	return l.reserveAmount(key, 1, now)
}

func (l *rateCounterLimiter) reserveAmount(key string, amount int64, now time.Time) bool {
	if l == nil || amount <= 0 {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.evictIfFullLocked(key, now)
	b, ok := l.buckets[key]
	if !ok || now.Sub(b.windowStart) >= l.window {
		if amount > l.limit {
			return false
		}
		l.buckets[key] = rateCounterBucket{windowStart: now, used: amount}
		return true
	}
	if b.used+amount > l.limit {
		return false
	}
	b.used += amount
	l.buckets[key] = b
	return true
}

func (l *rateCounterLimiter) refundAmount(key string, amount int64, now time.Time) {
	if l == nil || amount <= 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.buckets[key]
	if !ok || now.Sub(b.windowStart) >= l.window {
		return
	}
	b.used -= amount
	if b.used <= 0 {
		delete(l.buckets, key)
		return
	}
	l.buckets[key] = b
}

func (l *rateCounterLimiter) hasQuota(key string, now time.Time) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.buckets[key]
	if !ok || now.Sub(b.windowStart) >= l.window {
		return true
	}
	return b.used < l.limit
}

// evictIfFullLocked bounds map memory without wiping active quota entries:
// first drops expired windows, then evicts only the oldest 1/8 entries by windowStart.
func (l *rateCounterLimiter) evictIfFullLocked(incomingKey string, now time.Time) {
	if len(l.buckets) < defaultRateLimiterMaxEntries {
		return
	}
	if _, exists := l.buckets[incomingKey]; exists {
		return
	}
	cutoff := now.Add(-l.window)
	for k, b := range l.buckets {
		if !b.windowStart.After(cutoff) {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) < defaultRateLimiterMaxEntries {
		return
	}
	type agedKey struct {
		k string
		t time.Time
	}
	aged := make([]agedKey, 0, len(l.buckets))
	for k, b := range l.buckets {
		aged = append(aged, agedKey{k: k, t: b.windowStart})
	}
	sort.Slice(aged, func(i, j int) bool { return aged[i].t.Before(aged[j].t) })
	drop := len(aged) / 8
	if drop < 1 {
		drop = 1
	}
	for i := 0; i < drop; i++ {
		delete(l.buckets, aged[i].k)
	}
}

// redactLogDeviceID shortens a device ID before writing operational logs so logs never store
// full persistent device identifiers alongside connection timestamps.
func redactLogDeviceID(deviceID string) string {
	id := strings.TrimSpace(deviceID)
	if len(id) <= 4 {
		return id
	}
	return id[:4] + "…"
}
