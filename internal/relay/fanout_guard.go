package relay

import (
	"context"
	"net"
	"strings"
	"sync"
	"time"
)

const (
	// Default relay metadata anti-broadcast limits (distinct target recipients, never limiting 1:1 chat volume).
	DefaultPeerFanoutPerDev10Min       = 8
	DefaultPeerFanoutPerDevDay         = 20
	DefaultPeerFanoutPerIPDay          = 60
	DefaultCooldownPeerFanoutPerDevDay = 2
	DefaultKnockFanoutPerDevDay        = 5
	DefaultKnockFanoutPerIPDay         = 15
	DefaultRoomInviteFanoutPerDevDay   = 20

	peerFanoutShortWindow = 10 * time.Minute
	peerFanoutDayWindow   = 24 * time.Hour

	maxFanoutActors = 4096
)

// PeerFanoutLimitOptions overrides default distinct-recipient anti-broadcast limits on Hub.
type PeerFanoutLimitOptions struct {
	PeerSendPerDev10Min   int
	PeerSendPerDevDay     int
	PeerSendPerIPDay      int
	KnockPerDevDay        int
	KnockPerIPDay         int
	RoomInvitePerDevDay   int
	DisableIPFallbackCaps bool
}

type uniqueTargetLimiter struct {
	mu      sync.Mutex
	actors  map[string]map[string]time.Time
	limit   int
	window  time.Duration
	maxKeys int
}

func newUniqueTargetLimiter(limit int, window time.Duration) *uniqueTargetLimiter {
	if limit <= 0 {
		return nil
	}
	if window <= 0 {
		window = peerFanoutDayWindow
	}
	return &uniqueTargetLimiter{
		actors:  make(map[string]map[string]time.Time),
		limit:   limit,
		window:  window,
		maxKeys: maxFanoutActors,
	}
}

func (l *uniqueTargetLimiter) allow(actorKey, targetKey string, now time.Time) bool {
	if l == nil || actorKey == "" || targetKey == "" {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()

	cutoff := now.Add(-l.window)
	targets, ok := l.actors[actorKey]
	if ok {
		for k, ts := range targets {
			if ts.Before(cutoff) {
				delete(targets, k)
			}
		}
		if _, seen := targets[targetKey]; seen {
			targets[targetKey] = now
			return true
		}
		if len(targets) >= l.limit {
			return false
		}
		targets[targetKey] = now
		return true
	}

	if len(l.actors) >= l.maxKeys {
		for ak, m := range l.actors {
			for k, ts := range m {
				if ts.Before(cutoff) {
					delete(m, k)
				}
			}
			if len(m) == 0 {
				delete(l.actors, ak)
			}
		}
		if len(l.actors) >= l.maxKeys {
			for ak := range l.actors {
				delete(l.actors, ak)
				if len(l.actors) < l.maxKeys {
					break
				}
			}
		}
	}
	l.actors[actorKey] = map[string]time.Time{targetKey: now}
	return true
}

func (l *uniqueTargetLimiter) peekAllowed(actorKey, targetKey string, now time.Time) bool {
	if l == nil || actorKey == "" || targetKey == "" {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	targets, ok := l.actors[actorKey]
	if !ok {
		return true
	}
	cutoff := now.Add(-l.window)
	active := 0
	for k, ts := range targets {
		if ts.Before(cutoff) {
			continue
		}
		if k == targetKey {
			return true
		}
		active++
	}
	return active < l.limit
}

type peerFanoutGuard struct {
	mu                 sync.RWMutex
	sendDevShort       *uniqueTargetLimiter
	sendDevDay         *uniqueTargetLimiter
	sendIPDay          *uniqueTargetLimiter
	cooldownSendDevDay *uniqueTargetLimiter
	knockDevDay        *uniqueTargetLimiter
	knockIPDay         *uniqueTargetLimiter
	inviteDevDay       *uniqueTargetLimiter
	disableIPChecks    bool
}

func newPeerFanoutGuard() *peerFanoutGuard {
	return &peerFanoutGuard{
		sendDevShort:       newUniqueTargetLimiter(DefaultPeerFanoutPerDev10Min, peerFanoutShortWindow),
		sendDevDay:         newUniqueTargetLimiter(DefaultPeerFanoutPerDevDay, peerFanoutDayWindow),
		sendIPDay:          newUniqueTargetLimiter(DefaultPeerFanoutPerIPDay, peerFanoutDayWindow),
		cooldownSendDevDay: newUniqueTargetLimiter(DefaultCooldownPeerFanoutPerDevDay, peerFanoutDayWindow),
		knockDevDay:        newUniqueTargetLimiter(DefaultKnockFanoutPerDevDay, peerFanoutDayWindow),
		knockIPDay:         newUniqueTargetLimiter(DefaultKnockFanoutPerIPDay, peerFanoutDayWindow),
		inviteDevDay:       newUniqueTargetLimiter(DefaultRoomInviteFanoutPerDevDay, peerFanoutDayWindow),
	}
}

func (g *peerFanoutGuard) configure(opt PeerFanoutLimitOptions) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if opt.PeerSendPerDev10Min > 0 {
		g.sendDevShort = newUniqueTargetLimiter(opt.PeerSendPerDev10Min, peerFanoutShortWindow)
	} else if opt.PeerSendPerDev10Min < 0 {
		g.sendDevShort = nil
	}
	if opt.PeerSendPerDevDay > 0 {
		g.sendDevDay = newUniqueTargetLimiter(opt.PeerSendPerDevDay, peerFanoutDayWindow)
	} else if opt.PeerSendPerDevDay < 0 {
		g.sendDevDay = nil
	}
	if opt.PeerSendPerIPDay > 0 {
		g.sendIPDay = newUniqueTargetLimiter(opt.PeerSendPerIPDay, peerFanoutDayWindow)
	} else if opt.PeerSendPerIPDay < 0 {
		g.sendIPDay = nil
	}
	if opt.KnockPerDevDay > 0 {
		g.knockDevDay = newUniqueTargetLimiter(opt.KnockPerDevDay, peerFanoutDayWindow)
	} else if opt.KnockPerDevDay < 0 {
		g.knockDevDay = nil
	}
	if opt.KnockPerIPDay > 0 {
		g.knockIPDay = newUniqueTargetLimiter(opt.KnockPerIPDay, peerFanoutDayWindow)
	} else if opt.KnockPerIPDay < 0 {
		g.knockIPDay = nil
	}
	if opt.RoomInvitePerDevDay > 0 {
		g.inviteDevDay = newUniqueTargetLimiter(opt.RoomInvitePerDevDay, peerFanoutDayWindow)
	} else if opt.RoomInvitePerDevDay < 0 {
		g.inviteDevDay = nil
	}
	g.disableIPChecks = opt.DisableIPFallbackCaps
}

func normalizeNonLoopbackIP(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	ip := net.ParseIP(s)
	if ip == nil || ip.IsLoopback() {
		return ""
	}
	return ip.String()
}

func (g *peerFanoutGuard) allowPeerSend(fromDev, clientIP, toDev string, coolingDown bool, now time.Time) bool {
	if g == nil || fromDev == "" || toDev == "" || fromDev == toDev {
		return true
	}
	g.mu.RLock()
	shortLim, dayLim, ipLim, coolLim, noIP := g.sendDevShort, g.sendDevDay, g.sendIPDay, g.cooldownSendDevDay, g.disableIPChecks
	g.mu.RUnlock()

	if coolingDown {
		return coolLim.allow(fromDev, toDev, now)
	}
	ipKey := ""
	ipTarget := fromDev + ":" + toDev
	if !noIP {
		ipKey = normalizeNonLoopbackIP(clientIP)
	}
	if !shortLim.peekAllowed(fromDev, toDev, now) || !dayLim.peekAllowed(fromDev, toDev, now) {
		return false
	}
	if ipKey != "" && !ipLim.peekAllowed(ipKey, ipTarget, now) {
		return false
	}
	if !shortLim.allow(fromDev, toDev, now) || !dayLim.allow(fromDev, toDev, now) {
		return false
	}
	if ipKey != "" && !ipLim.allow(ipKey, ipTarget, now) {
		return false
	}
	return true
}

func (g *peerFanoutGuard) allowKnock(fromDev, clientIP, toDev string, now time.Time) bool {
	if g == nil || fromDev == "" || toDev == "" || fromDev == toDev {
		return true
	}
	g.mu.RLock()
	devLim, ipLim, noIP := g.knockDevDay, g.knockIPDay, g.disableIPChecks
	g.mu.RUnlock()

	ipKey := ""
	ipTarget := fromDev + ":" + toDev
	if !noIP {
		ipKey = normalizeNonLoopbackIP(clientIP)
	}
	if !devLim.peekAllowed(fromDev, toDev, now) {
		return false
	}
	if ipKey != "" && !ipLim.peekAllowed(ipKey, ipTarget, now) {
		return false
	}
	if !devLim.allow(fromDev, toDev, now) {
		return false
	}
	if ipKey != "" && !ipLim.allow(ipKey, ipTarget, now) {
		return false
	}
	return true
}

func (g *peerFanoutGuard) allowRoomInvite(fromDev, toDev string, now time.Time) bool {
	if g == nil || fromDev == "" || toDev == "" || fromDev == toDev {
		return true
	}
	g.mu.RLock()
	lim := g.inviteDevDay
	g.mu.RUnlock()
	return lim.allow(fromDev, toDev, now)
}

// SetPeerFanoutLimits configures distinct-recipient anti-broadcast limits on the relay hub.
func (h *Hub) SetPeerFanoutLimits(opt PeerFanoutLimitOptions) {
	if h == nil || h.fanout == nil {
		return
	}
	h.fanout.configure(opt)
}

func (h *Hub) isCommunityDeviceCoolingDown(ctx context.Context, deviceID string, now time.Time) bool {
	cs := h.communityStore()
	if cs == nil || strings.TrimSpace(deviceID) == "" {
		return false
	}
	return cs.IsDeviceCoolingDown(ctx, deviceID, now)
}

func (h *Hub) checkDaemonPeerSendAllowed(d *hubDaemon, targetID, sessionID string) bool {
	now := time.Now().UTC()
	coolingDown := h.isCommunityDeviceCoolingDown(context.Background(), d.deviceID, now)
	if h.fanout.allowPeerSend(d.deviceID, d.clientIP, targetID, coolingDown, now) {
		return true
	}
	_ = d.enqueue(Envelope{Op: "peer_err", DeviceID: targetID, SessionID: sessionID, Error: "rate_limited"})
	return false
}
