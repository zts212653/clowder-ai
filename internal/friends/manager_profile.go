package friends

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// UpdateUserProfile updates only the host's human display name and/or avatar in friends.json
// so General Settings and Friends "My Card" stay strictly synchronized.
func (m *Manager) UpdateUserProfile(ctx context.Context, displayName *string, avatar *string) (SnapshotView, error) {
	m.store.mu.Lock()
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
	m.store.state.Profile = p
	err := m.store.saveLocked()
	m.store.mu.Unlock()
	if err != nil {
		return SnapshotView{}, err
	}
	m.notifyUpdated()
	return m.Snapshot(ctx), nil
}

// UpdateProfile updates the local host card, exposed cats, friend-request toggle, and LAN direct settings.
func (m *Manager) UpdateProfile(ctx context.Context, displayName *string, defaultCatID *string, exposedCatIDs *[]string, acceptRequests *bool, lanEnabled *bool, lanPort *int, extraLANAddrs *[]string) (SnapshotView, error) {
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
		alreadyListening := !m.closed && m.lanSrv != nil && m.lanPort == *lanPort
		closed := m.closed
		m.mu.RUnlock()
		if !closed && !alreadyListening {
			srv, err := startLANServer(*lanPort, m.handleLANPacket)
			if err != nil {
				return SnapshotView{}, fmt.Errorf("直连端口 %d 已被占用，请更换其他端口（或设为 0 自动分配）", *lanPort)
			}
			preboundSrv = srv
		}
	}

	m.store.mu.Lock()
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
	m.store.state.Profile = p
	err := m.store.saveLocked()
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
			if m.closed {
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
