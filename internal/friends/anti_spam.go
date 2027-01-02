package friends

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	IncomingCatWakeAuto   = "auto"
	IncomingCatWakeManual = "manual"

	FriendSourcePlaza = "plaza"

	defaultNewThreadRateLimit        = 15
	defaultNewThreadRateWindow       = 10 * time.Minute
	defaultManualNewThreadRateLimit  = 3
	defaultManualNewThreadRateWindow = time.Hour
)

// AddFriendOptions carries optional origin metadata when sending a friend request (e.g. plaza knock).
type AddFriendOptions struct {
	Source      string
	SourceLabel string
}

// EffectiveIncomingCatWake returns the normalized incoming cat auto-wake policy.
// Legacy friends with an empty field stay "auto" for backward compatibility.
func EffectiveIncomingCatWake(f Friend) string {
	switch strings.ToLower(strings.TrimSpace(f.IncomingCatWake)) {
	case IncomingCatWakeManual:
		return IncomingCatWakeManual
	default:
		return IncomingCatWakeAuto
	}
}

// ShouldAutoWakeCat reports whether unsolicited incoming 1:1 messages from f may automatically
// wake a local reception cat (burning tokens). Muted or manual-wake friends land quietly unread.
func ShouldAutoWakeCat(f Friend) bool {
	return !f.Muted && EffectiveIncomingCatWake(f) == IncomingCatWakeAuto
}

// NormalizeFriendSource restricts friend origin tags to known safe values.
func NormalizeFriendSource(raw string) string {
	if strings.EqualFold(strings.TrimSpace(raw), FriendSourcePlaza) {
		return FriendSourcePlaza
	}
	return ""
}

// SetBlockChecker attaches an external block-list predicate (e.g. SocialManager) merged with friends.json.
func (m *Manager) SetBlockChecker(fn func(deviceID string) bool) {
	m.blockMu.Lock()
	m.isBlockedFn = fn
	m.blockMu.Unlock()
}

// SetBlockSyncHook registers a callback fired when BlockDevice / UnblockDevice mutates the block list.
func (m *Manager) SetBlockSyncHook(fn func(deviceID string, blocked bool)) {
	m.blockMu.Lock()
	m.onBlockSyncFn = fn
	m.blockMu.Unlock()
}

// SetPlazaClosedChecker attaches a predicate reporting whether local plaza gateMode is "closed".
func (m *Manager) SetPlazaClosedChecker(fn func() bool) {
	m.blockMu.Lock()
	m.isPlazaClosedFn = fn
	m.blockMu.Unlock()
}

// SetNewThreadRateLimit overrides the per-friend unsolicited new-thread rate cap (used in tests).
func (m *Manager) SetNewThreadRateLimit(limit int, window time.Duration) {
	m.rateMu.Lock()
	m.newThreadRateLimit = limit
	m.newThreadRateWindow = window
	m.rateMu.Unlock()
}

func (m *Manager) isPlazaClosed() bool {
	m.blockMu.RLock()
	fn := m.isPlazaClosedFn
	m.blockMu.RUnlock()
	return fn != nil && fn()
}

// IsBlocked reports whether deviceID is blocked at the friend protocol layer.
func (m *Manager) IsBlocked(deviceID string) bool {
	id := strings.ToLower(strings.TrimSpace(deviceID))
	if id == "" {
		return false
	}
	if m.store != nil && m.store.isBlockedDevice(id) {
		return true
	}
	m.blockMu.RLock()
	fn := m.isBlockedFn
	m.blockMu.RUnlock()
	return fn != nil && fn(id)
}

// BlockDevice permanently blocks deviceID at the friend protocol layer, removes any existing
// friendship/keys and pending requests, and syncs the block state to social config.
func (m *Manager) BlockDevice(ctx context.Context, deviceID string) (SnapshotView, error) {
	cleanID := strings.ToLower(strings.TrimSpace(deviceID))
	if norm, _, ok := NormalizeFriendID(cleanID); ok {
		cleanID = norm
	}
	if cleanID == "" {
		return SnapshotView{}, errors.New("invalid device id")
	}
	if id, err := m.identity(); err == nil && id.DeviceID() == cleanID {
		return SnapshotView{}, ErrSelfFriend
	}
	if err := m.store.addBlockedDevice(cleanID); err != nil {
		return SnapshotView{}, err
	}
	_, _ = m.store.removeFriend(cleanID)
	_, _, _ = m.store.removeIncomingRequest(cleanID)
	_, _, _ = m.store.removeOutgoingRequest(cleanID)

	m.clearLiveState(cleanID)
	m.blockMu.RLock()
	syncFn := m.onBlockSyncFn
	m.blockMu.RUnlock()
	if syncFn != nil {
		syncFn(cleanID, true)
	}
	m.reconcileRelayDemand()
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// UnblockDevice removes deviceID from the local protocol block list and syncs social config.
func (m *Manager) UnblockDevice(ctx context.Context, deviceID string) (SnapshotView, error) {
	cleanID := strings.ToLower(strings.TrimSpace(deviceID))
	if norm, _, ok := NormalizeFriendID(cleanID); ok {
		cleanID = norm
	}
	if cleanID == "" {
		return SnapshotView{}, errors.New("invalid device id")
	}
	if err := m.store.removeBlockedDevice(cleanID); err != nil {
		return SnapshotView{}, err
	}
	m.blockMu.RLock()
	syncFn := m.onBlockSyncFn
	m.blockMu.RUnlock()
	if syncFn != nil {
		syncFn(cleanID, false)
	}
	snap := m.Snapshot(ctx)
	m.notifyUpdated()
	return snap, nil
}

// AllowsAutoGroupInvite reports whether friendDeviceID is trusted enough to auto-join multi-member groups.
// Callers must still verify IsFriend separately; this only vetoes blocked, manual-wake (plaza), or muted peers.
func (m *Manager) AllowsAutoGroupInvite(friendDeviceID string) bool {
	if m.IsBlocked(friendDeviceID) {
		return false
	}
	if f, ok := m.store.getFriend(friendDeviceID); ok {
		return ShouldAutoWakeCat(f)
	}
	return true
}

func allowPeerTimestampWindow(buckets map[string][]time.Time, deviceID string, limit int, window time.Duration, now time.Time) bool {
	cutoff := now.Add(-window)
	stamps := buckets[deviceID]
	kept := stamps[:0]
	for _, ts := range stamps {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= limit {
		buckets[deviceID] = kept
		return false
	}
	kept = append(kept, now)
	if len(buckets) >= maxTrackedRatePeers {
		for k, list := range buckets {
			if len(list) == 0 || !list[len(list)-1].After(cutoff) {
				delete(buckets, k)
			}
		}
	}
	buckets[deviceID] = kept
	return true
}

func (m *Manager) allowIncomingFriendMessage(deviceID string, now time.Time) bool {
	m.rateMu.Lock()
	defer m.rateMu.Unlock()
	limit := m.msgRateLimit
	window := m.msgRateWindow
	if limit <= 0 {
		limit = defaultFriendMsgRateLimit
	}
	if window <= 0 {
		window = defaultFriendMsgRateWindow
	}
	if m.msgRateByPeer == nil {
		m.msgRateByPeer = make(map[string][]time.Time)
	}
	return allowPeerTimestampWindow(m.msgRateByPeer, deviceID, limit, window, now)
}

func (m *Manager) allowNewIncomingThread(friend Friend, now time.Time) bool {
	m.rateMu.Lock()
	defer m.rateMu.Unlock()
	limit := m.newThreadRateLimit
	window := m.newThreadRateWindow
	if limit <= 0 {
		limit = defaultNewThreadRateLimit
	}
	if window <= 0 {
		window = defaultNewThreadRateWindow
	}
	if !ShouldAutoWakeCat(friend) {
		if limit > defaultManualNewThreadRateLimit {
			limit = defaultManualNewThreadRateLimit
		}
		if window < defaultManualNewThreadRateWindow {
			window = defaultManualNewThreadRateWindow
		}
	}
	if m.newThreadRateByPeer == nil {
		m.newThreadRateByPeer = make(map[string][]time.Time)
	}
	return allowPeerTimestampWindow(m.newThreadRateByPeer, friend.DeviceID, limit, window, now)
}

func (fs *fileStore) isBlockedDevice(deviceID string) bool {
	target := strings.ToLower(strings.TrimSpace(deviceID))
	if target == "" {
		return false
	}
	blocked := false
	fs.read(func(st *FileState) {
		for _, id := range st.BlockedDeviceIDs {
			if strings.EqualFold(strings.TrimSpace(id), target) {
				blocked = true
				return
			}
		}
	})
	return blocked
}

func (fs *fileStore) addBlockedDevice(deviceID string) error {
	target := strings.ToLower(strings.TrimSpace(deviceID))
	if target == "" {
		return nil
	}
	return fs.update(func(st *FileState) (bool, error) {
		for _, id := range st.BlockedDeviceIDs {
			if strings.EqualFold(strings.TrimSpace(id), target) {
				return false, nil
			}
		}
		st.BlockedDeviceIDs = append(st.BlockedDeviceIDs[:len(st.BlockedDeviceIDs):len(st.BlockedDeviceIDs)], target)
		return true, nil
	})
}

func (fs *fileStore) removeBlockedDevice(deviceID string) error {
	target := strings.ToLower(strings.TrimSpace(deviceID))
	if target == "" {
		return nil
	}
	return fs.update(func(st *FileState) (bool, error) {
		kept := make([]string, 0, len(st.BlockedDeviceIDs))
		changed := false
		for _, id := range st.BlockedDeviceIDs {
			if strings.EqualFold(strings.TrimSpace(id), target) {
				changed = true
				continue
			}
			kept = append(kept, id)
		}
		if !changed {
			return false, nil
		}
		st.BlockedDeviceIDs = kept
		return true, nil
	})
}

func isRelayRateLimitedErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrRateLimited) || errors.Is(err, relay.ErrPeerRateLimited) || errors.Is(err, relay.ErrPeerMailboxRateLimited) {
		return true
	}
	msg := strings.ToLower(strings.TrimSpace(err.Error()))
	return strings.Contains(msg, "rate_limited") || msg == strings.ToLower(ErrRateLimited.Error())
}
