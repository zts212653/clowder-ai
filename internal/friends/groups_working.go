package friends

import (
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func workingEntryKey(wp WorkingPayload) string {
	catKey := strings.ToLower(strings.TrimSpace(wp.CatID))
	if catKey == "" {
		catKey = strings.ToLower(strings.TrimSpace(wp.CatName))
	}
	return strings.TrimSpace(wp.DeviceID) + "|" + catKey
}

func workingMatchesCat(wp WorkingPayload, deviceID, catID, catName string) bool {
	if strings.TrimSpace(wp.DeviceID) != strings.TrimSpace(deviceID) {
		return false
	}
	cid := strings.TrimSpace(catID)
	wpCID := strings.TrimSpace(wp.CatID)
	if cid != "" && wpCID != "" && strings.EqualFold(cid, wpCID) {
		return true
	}
	cname := strings.TrimSpace(catName)
	wpCName := strings.TrimSpace(wp.CatName)
	return cname != "" && wpCName != "" && strings.EqualFold(cname, wpCName)
}

func (m *GroupManager) workingTTLDuration() time.Duration {
	m.mu.RLock()
	ttl := m.workingTTL
	m.mu.RUnlock()
	if ttl <= 0 {
		return defaultWorkingTTL
	}
	return ttl
}

func (m *GroupManager) workingTTLDurationLocked() time.Duration {
	if m.workingTTL <= 0 {
		return defaultWorkingTTL
	}
	return m.workingTTL
}

func (m *GroupManager) stopWorkingTimerLocked(groupID string) {
	if t := m.workingTimers[groupID]; t != nil {
		t.Stop()
		delete(m.workingTimers, groupID)
	}
	m.workingTimerGen[groupID]++
}

func (m *GroupManager) scheduleWorkingExpiryLocked(groupID string) {
	m.stopWorkingTimerLocked(groupID)
	if m.bg.isClosed() {
		return
	}
	entries := m.workingByGroup[groupID]
	if len(entries) == 0 {
		delete(m.workingByGroup, groupID)
		return
	}
	ttl := m.workingTTLDurationLocked()
	var earliest time.Time
	for _, e := range entries {
		exp := e.updatedAt.Add(ttl)
		if earliest.IsZero() || exp.Before(earliest) {
			earliest = exp
		}
	}
	delay := time.Until(earliest)
	if delay < time.Millisecond {
		delay = time.Millisecond
	}
	gen := m.workingTimerGen[groupID]
	m.workingTimers[groupID] = time.AfterFunc(delay, func() {
		m.pruneExpiredWorking(groupID, gen)
	})
}

func (m *GroupManager) activeWorkingLocked(groupID string, now time.Time) ([]WorkingPayload, bool) {
	entries := m.workingByGroup[groupID]
	if len(entries) == 0 {
		return []WorkingPayload{}, false
	}
	ttl := m.workingTTLDurationLocked()
	pruned := false
	out := make([]WorkingPayload, 0, len(entries))
	for k, e := range entries {
		if now.Sub(e.updatedAt) >= ttl {
			delete(entries, k)
			pruned = true
			continue
		}
		out = append(out, e.payload)
	}
	if len(entries) == 0 {
		delete(m.workingByGroup, groupID)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].OwnerName != out[j].OwnerName {
			return out[i].OwnerName < out[j].OwnerName
		}
		if out[i].CatName != out[j].CatName {
			return out[i].CatName < out[j].CatName
		}
		return out[i].DeviceID < out[j].DeviceID
	})
	return out, pruned
}

func (m *GroupManager) pruneExpiredWorking(groupID string, gen uint64) {
	_, done, ok := m.bg.enter()
	if !ok {
		return
	}
	defer done()
	m.mu.Lock()
	if m.bg.isClosed() || m.workingTimerGen[groupID] != gen {
		// Closed or superseded by a newer timer; ignore stale callback.
		m.mu.Unlock()
		return
	}
	delete(m.workingTimers, groupID)
	active, pruned := m.activeWorkingLocked(groupID, time.Now())
	m.scheduleWorkingExpiryLocked(groupID)
	fn := m.onWorkingFn
	m.mu.Unlock()
	if pruned && fn != nil {
		fn(groupID, active)
	}
}

func (m *GroupManager) updateWorking(groupID string, wp WorkingPayload) {
	key := workingEntryKey(wp)
	now := time.Now()
	m.mu.Lock()
	if m.bg.isClosed() {
		m.mu.Unlock()
		return
	}
	if wp.Working {
		if m.workingByGroup[groupID] == nil {
			m.workingByGroup[groupID] = make(map[string]workingEntry)
		}
		// Deduplicate if the same remote cat changed display name or switched between catId/catName keys.
		for k, e := range m.workingByGroup[groupID] {
			if k != key && workingMatchesCat(e.payload, wp.DeviceID, wp.CatID, wp.CatName) {
				delete(m.workingByGroup[groupID], k)
			}
		}
		m.workingByGroup[groupID][key] = workingEntry{payload: wp, updatedAt: now}
	} else if entries := m.workingByGroup[groupID]; len(entries) > 0 {
		delete(entries, key)
		for k, e := range entries {
			if workingMatchesCat(e.payload, wp.DeviceID, wp.CatID, wp.CatName) {
				delete(entries, k)
			}
		}
	}
	active, _ := m.activeWorkingLocked(groupID, now)
	m.scheduleWorkingExpiryLocked(groupID)
	fn := m.onWorkingFn
	m.mu.Unlock()
	if fn != nil {
		fn(groupID, active)
	}
}

func (m *GroupManager) clearWorkingForCat(groupID, deviceID, catID, catName string) {
	now := time.Now()
	m.mu.Lock()
	entries := m.workingByGroup[groupID]
	if len(entries) == 0 {
		m.mu.Unlock()
		return
	}
	removed := false
	for k, e := range entries {
		if workingMatchesCat(e.payload, deviceID, catID, catName) {
			delete(entries, k)
			removed = true
		}
	}
	active, pruned := m.activeWorkingLocked(groupID, now)
	if removed || pruned {
		m.scheduleWorkingExpiryLocked(groupID)
	}
	fn := m.onWorkingFn
	m.mu.Unlock()
	if (removed || pruned) && fn != nil {
		fn(groupID, active)
	}
}

func (m *GroupManager) clearWorkingForDevice(deviceID string) {
	devID := strings.TrimSpace(deviceID)
	if devID == "" {
		return
	}
	type update struct {
		groupID string
		active  []WorkingPayload
	}
	now := time.Now()
	var updates []update
	m.mu.Lock()
	for groupID, entries := range m.workingByGroup {
		removed := false
		for k, e := range entries {
			if strings.TrimSpace(e.payload.DeviceID) == devID {
				delete(entries, k)
				removed = true
			}
		}
		active, pruned := m.activeWorkingLocked(groupID, now)
		if removed || pruned {
			m.scheduleWorkingExpiryLocked(groupID)
			updates = append(updates, update{groupID: groupID, active: active})
		}
	}
	fn := m.onWorkingFn
	m.mu.Unlock()
	if fn != nil {
		for _, u := range updates {
			fn(u.groupID, u.active)
		}
	}
}

func (m *GroupManager) clearWorkingRemovedMembers(groupID string, members []relay.RoomMemberRecord) {
	allowed := make(map[string]struct{}, len(members))
	for _, rm := range members {
		if id := strings.TrimSpace(rm.DeviceID); id != "" {
			allowed[id] = struct{}{}
		}
	}
	now := time.Now()
	m.mu.Lock()
	entries := m.workingByGroup[groupID]
	if len(entries) == 0 {
		m.mu.Unlock()
		return
	}
	removed := false
	for k, e := range entries {
		if _, ok := allowed[strings.TrimSpace(e.payload.DeviceID)]; !ok {
			delete(entries, k)
			removed = true
		}
	}
	active, pruned := m.activeWorkingLocked(groupID, now)
	if removed || pruned {
		m.scheduleWorkingExpiryLocked(groupID)
	}
	fn := m.onWorkingFn
	m.mu.Unlock()
	if (removed || pruned) && fn != nil {
		fn(groupID, active)
	}
}

func (m *GroupManager) clearWorkingGroup(groupID string) {
	m.mu.Lock()
	m.stopWorkingTimerLocked(groupID)
	delete(m.workingByGroup, groupID)
	m.mu.Unlock()
}

func (m *GroupManager) activeWorking(groupID string) []WorkingPayload {
	m.mu.Lock()
	active, pruned := m.activeWorkingLocked(groupID, time.Now())
	if pruned {
		m.scheduleWorkingExpiryLocked(groupID)
	}
	m.mu.Unlock()
	if len(active) == 0 {
		return nil
	}
	return active
}

func (m *GroupManager) stopAllWorkingTimers() {
	m.mu.Lock()
	for groupID := range m.workingTimers {
		m.stopWorkingTimerLocked(groupID)
	}
	m.mu.Unlock()
}

func (m *GroupManager) lanManager() *Manager {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.lanMgr
}

func (m *GroupManager) renameTopicHook() TopicRenamer {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.renameTopicFn
}

func (m *GroupManager) deleteTopicHook() TopicDeleter {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.deleteTopicFn
}

func (m *GroupManager) ensureTopicHook() TopicEnsurer {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.ensureTopicFn
}

func (m *GroupManager) incomingHook() IncomingMessageHandler {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.onIncomingFn
}

func (m *GroupManager) activatedHook() func() {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.onActivatedFn
}
