package friends

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// IsActivated reports whether cross-machine networking (LAN direct thin listener and
// outbound peer relay) has been activated for this instance. Fresh empty instances stay
// dormant until the user enters a cross-machine workflow; legacy friends.json files with
// existing friends, requests, threads, or non-default preferences activate automatically.
func (st FileState) IsActivated() bool {
	if len(st.Friends) > 0 || len(st.IncomingRequests) > 0 || len(st.OutgoingRequests) > 0 {
		return true
	}
	// Owned-device routes share the thread cache but never activate friends.
	for _, tr := range st.Threads {
		if !strings.HasPrefix(tr.FriendDeviceID, deviceThreadPrefix) {
			return true
		}
	}
	if st.Activated != nil {
		return *st.Activated
	}
	return st.Profile.LANPort != DefaultLANPort ||
		len(st.Profile.ExtraLANAddrs) > 0 ||
		len(st.Profile.ExposedCatIDs) > 0 ||
		strings.TrimSpace(st.Profile.DefaultCatID) != "" ||
		!st.Profile.LANEnabled ||
		!st.Profile.AcceptsRequests()
}

// SetHasGroupsProvider registers a check reporting whether this instance has joined any cat groups.
// Existing cat groups keep cross-machine networking active even when the friends list is empty.
func (m *Manager) SetHasGroupsProvider(fn func() bool) {
	m.mu.Lock()
	m.hasGroupsFn = fn
	m.mu.Unlock()
}

func (m *Manager) hasGroups() bool {
	m.mu.RLock()
	fn := m.hasGroupsFn
	m.mu.RUnlock()
	return fn != nil && fn()
}

func (m *Manager) isActivated(st FileState) bool {
	return st.IsActivated() || m.hasGroups()
}

// Activate persists cross-machine activation and starts the LAN thin listener and peer relay
// according to the current profile preferences. It is idempotent and preserves explicit user
// toggles (LANEnabled / AcceptRequests) once activated.
func (m *Manager) Activate() error {
	if m == nil || m.store == nil {
		return nil
	}
	m.store.mu.Lock()
	if m.store.closed {
		m.store.mu.Unlock()
		return ErrManagerClosed
	}
	alreadyExplicit := m.store.state.Activated != nil && *m.store.state.Activated
	wasActive := m.store.state.IsActivated()
	if !alreadyExplicit {
		prevActivated := m.store.state.Activated
		m.store.state.Activated = boolPtr(true)
		if err := m.store.saveLocked(); err != nil {
			m.store.state.Activated = prevActivated
			m.store.mu.Unlock()
			return err
		}
	}
	m.store.mu.Unlock()

	if !wasActive && !m.isClosed() {
		m.reconcileLANListener()
		m.reconcileRelayDemand()
		m.reconcileLocalRetryLoop()
		if m.relayMgr != nil && m.relayMgr.Status().Connected {
			m.handleRelayConnected()
		}
		m.notifyUpdated()
	}
	return nil
}

// UpdateUserProfile updates only the host's human display name and/or avatar in friends.json
// so General Settings and Friends "My Card" stay strictly synchronized.
func (m *Manager) UpdateUserProfile(ctx context.Context, displayName *string, avatar *string) (SnapshotView, error) {
	m.store.mu.Lock()
	if m.store.closed {
		m.store.mu.Unlock()
		return SnapshotView{}, ErrManagerClosed
	}
	p := m.store.state.Profile
	if displayName != nil {
		v := sanitizeDisplayLabel(*displayName, 48)
		if v != "" {
			p.DisplayName = v
		}
	}
	if avatar != nil {
		clean, err := store.SanitizeUserAvatar(*avatar)
		if err != nil {
			m.store.mu.Unlock()
			return SnapshotView{}, err
		}
		p.Avatar = clean
	}
	prev := m.store.state.Profile
	m.store.state.Profile = p
	err := m.store.saveLocked()
	if err != nil {
		m.store.state.Profile = prev
	}
	m.store.mu.Unlock()
	if err != nil {
		return SnapshotView{}, err
	}
	m.notifyUpdated()
	return m.Snapshot(ctx), nil
}

// UpdateProfile updates the local host card, exposed cats, friend-request toggle, and LAN direct settings.
func (m *Manager) UpdateProfile(ctx context.Context, displayName *string, defaultCatID *string, exposedCatIDs *[]string, acceptRequests *bool, lanEnabled *bool, lanPort *int, extraLANAddrs *[]string) (SnapshotView, error) {
	if m.isClosed() {
		return SnapshotView{}, ErrManagerClosed
	}
	if lanPort != nil {
		if *lanPort < 0 || *lanPort > 65535 {
			return SnapshotView{}, errors.New("端口必须在 0–65535 之间")
		}
		if *lanPort > 0 && m.isReservedPort(*lanPort) {
			return SnapshotView{}, fmt.Errorf("直连端口 %d 与当前主服务端口冲突，请更换其他端口（或设为 0 自动分配）", *lanPort)
		}
	}

	curProfile := m.store.snapshot().Profile
	targetEnabled := curProfile.LANEnabled
	if lanEnabled != nil {
		targetEnabled = *lanEnabled
	}

	var preboundSrv *lanServer
	if lanPort != nil && *lanPort > 0 && targetEnabled {
		m.mu.RLock()
		closed := m.bg.isClosed()
		alreadyListening := !closed && m.lanSrv != nil && m.lanPort == *lanPort
		m.mu.RUnlock()
		if !closed && !alreadyListening {
			srv, err := m.startLANListener(*lanPort)
			if err != nil {
				return SnapshotView{}, fmt.Errorf("直连端口 %d 已被占用，请更换其他端口（或设为 0 自动分配）", *lanPort)
			}
			preboundSrv = srv
		}
	}

	m.store.mu.Lock()
	if m.store.closed {
		m.store.mu.Unlock()
		if preboundSrv != nil {
			preboundSrv.Close()
		}
		return SnapshotView{}, ErrManagerClosed
	}
	p := m.store.state.Profile
	if displayName != nil {
		v := sanitizeDisplayLabel(*displayName, 48)
		if v != "" {
			p.DisplayName = v
		}
	}
	if defaultCatID != nil {
		p.DefaultCatID = strings.TrimSpace(*defaultCatID)
	}
	if exposedCatIDs != nil {
		clean := make([]string, 0, len(*exposedCatIDs))
		seen := map[string]bool{}
		for _, id := range *exposedCatIDs {
			id = strings.TrimSpace(id)
			if id != "" && !seen[id] {
				seen[id] = true
				clean = append(clean, id)
			}
		}
		p.ExposedCatIDs = clean
	}
	if p.DefaultCatID != "" {
		found := false
		for _, id := range p.ExposedCatIDs {
			if id == p.DefaultCatID {
				found = true
				break
			}
		}
		if !found {
			p.ExposedCatIDs = append([]string{p.DefaultCatID}, p.ExposedCatIDs...)
		}
	}
	if acceptRequests != nil {
		p.AcceptRequests = boolPtr(*acceptRequests)
	}
	if lanEnabled != nil {
		p.LANEnabled = *lanEnabled
	}
	if lanPort != nil {
		p.LANPort = *lanPort
	}
	if extraLANAddrs != nil {
		p.ExtraLANAddrs = cleanAddrList(*extraLANAddrs)
	}
	prevActivated := m.store.state.Activated
	prevProfile := m.store.state.Profile
	m.store.state.Activated = boolPtr(true)
	m.store.state.Profile = p
	err := m.store.saveLocked()
	if err != nil {
		m.store.state.Activated = prevActivated
		m.store.state.Profile = prevProfile
	}
	m.store.mu.Unlock()
	if err != nil {
		if preboundSrv != nil {
			preboundSrv.Close()
		}
		return SnapshotView{}, err
	}

	if preboundSrv != nil {
		latest := m.store.snapshot().Profile
		if !latest.LANEnabled || latest.LANPort != preboundSrv.port {
			preboundSrv.Close()
			m.reconcileLANListener()
		} else {
			m.mu.Lock()
			if m.bg.isClosed() {
				m.mu.Unlock()
				preboundSrv.Close()
			} else {
				oldSrv := m.lanSrv
				m.lanGen++
				m.lanSrv = preboundSrv
				m.lanPort = preboundSrv.port
				m.lanErr = ""
				host := preboundSrv.host
				if host == "" {
					host = "0.0.0.0"
				}
				log.Printf("friends: LAN direct thin listener ready on %s:%d", host, preboundSrv.port)
				m.mu.Unlock()
				if oldSrv != nil {
					oldSrv.Close()
				}
			}
		}
	} else {
		m.reconcileLANListener()
	}

	m.reconcileRelayDemand()
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

func resolveSenderCatName(requestedName, requestedAgentID string, exposed []FriendCat) string {
	if len(exposed) == 0 {
		return ""
	}
	if aid := strings.TrimSpace(requestedAgentID); aid != "" {
		for _, c := range exposed {
			if c.ID == aid {
				return c.Name
			}
		}
	}
	if name := strings.TrimSpace(requestedName); name != "" {
		for _, c := range exposed {
			if strings.EqualFold(c.Name, name) || strings.EqualFold(c.ID, name) {
				return c.Name
			}
		}
	}
	// Never expose a hidden cat's identity: fall back to the friend's default exposed cat.
	return exposed[0].Name
}

func (m *Manager) resolveTargetCatForFriend(ctx context.Context, friend Friend, requested string, matched *ThreadRoute) (string, string, error) {
	callable := make(map[string]bool)
	exposed, defID := m.exposedCatsForFriend(ctx, friend.DeviceID, callable)
	if len(exposed) == 0 {
		if len(friend.ExposedCatIDs) > 0 {
			return "", "", fmt.Errorf("%w: 当前未向该好友开放任何接待猫，请主人重新选择开放猫", ErrNoExposedCat)
		}
		return "", "", nil
	}
	q := strings.TrimSpace(requested)
	if q != "" {
		for _, c := range exposed {
			if callable[c.ID] && (strings.EqualFold(c.ID, q) || strings.EqualFold(c.Name, q)) {
				return c.ID, c.Name, nil
			}
		}
		// Never silently substitute another cat when the requested cat is not exposed.
		return "", "", fmt.Errorf("%w: %q", ErrTargetCatNotExposed, q)
	}
	// Matched work-topic replies prefer the originating cat when it is still exposed.
	if matched != nil && strings.TrimSpace(matched.LocalAgentID) != "" {
		for _, c := range exposed {
			if c.ID == matched.LocalAgentID && callable[c.ID] {
				return c.ID, c.Name, nil
			}
		}
	}
	if defID != "" {
		return defID, exposed[0].Name, nil
	}
	return "", "", fmt.Errorf("%w: 当前没有可调用的接待猫", ErrNoExposedCat)
}

func (m *Manager) acquireOutgoingProbe(deviceID string) (func(), bool) {
	m.mu.Lock()
	if m.bg.isClosed() {
		m.mu.Unlock()
		return nil, false
	}
	if _, busy := m.outgoingProbing[deviceID]; busy {
		m.mu.Unlock()
		return nil, false
	}
	m.outgoingProbing[deviceID] = struct{}{}
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		delete(m.outgoingProbing, deviceID)
		m.mu.Unlock()
	}, true
}

func (m *Manager) recordPeerLiveSeen(deviceID string, online bool) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.bg.isClosed() {
		return false
	}
	cur := m.live[deviceID]
	cur.RelayOnline = online
	if !online {
		cur.lanFailSig = ""
		cur.lanFailUntil = time.Time{}
	}
	if !online && cur.Status == ViaRelay {
		cur.Status = ViaOffline
		cur.LatencyMS = 0
	} else if online && (cur.Status == "" || cur.Status == ViaOffline) {
		cur.Status = ViaRelay
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	return true
}

func (m *Manager) claimLocalRetryLoop(need bool) (context.Context, func(), <-chan struct{}, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.bg.isClosed() || !need {
		if m.localRetryStop != nil {
			close(m.localRetryStop)
			m.localRetryStop = nil
		}
		return nil, nil, nil, false
	}
	if m.localRetryStop != nil {
		return nil, nil, nil, false
	}
	ctx, done, ok := m.bg.enter()
	if !ok {
		return nil, nil, nil, false
	}
	stopCh := make(chan struct{})
	m.localRetryStop = stopCh
	return ctx, done, stopCh, true
}

func (m *Manager) lanFileHook() func(ctx context.Context, senderDeviceID, groupID string, ref PeerFileRef, stream *lanBundleStream) error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.onGroupLANFileFn
}
