package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	localKnockDailyHumanLimit = 5
	localKnockDailyAgentLimit = 3
	localKnockDailyWindow     = 24 * time.Hour
)

type knockRecord struct {
	targetID string
	isAgent  bool
	sentAt   time.Time
}

type friendBroadcastGuard struct {
	mu      sync.Mutex
	knocks  []knockRecord
	knockH  int
	knockA  int
	knockWn time.Duration
}

func newFriendBroadcastGuard() *friendBroadcastGuard {
	return &friendBroadcastGuard{
		knockH:  localKnockDailyHumanLimit,
		knockA:  localKnockDailyAgentLimit,
		knockWn: localKnockDailyWindow,
	}
}

func (g *friendBroadcastGuard) canLocalKnock(isAgent bool, targetDeviceID string, now time.Time) (bool, string) {
	if g == nil {
		return true, ""
	}
	target := strings.ToLower(strings.TrimSpace(targetDeviceID))
	g.mu.Lock()
	defer g.mu.Unlock()
	cutoff := now.Add(-g.knockWn)
	kept := g.knocks[:0]
	allTargets := make(map[string]struct{})
	agentTargets := make(map[string]struct{})
	for _, rec := range g.knocks {
		if rec.sentAt.After(cutoff) {
			kept = append(kept, rec)
			allTargets[rec.targetID] = struct{}{}
			if rec.isAgent {
				agentTargets[rec.targetID] = struct{}{}
			}
		}
	}
	g.knocks = kept

	if _, seen := allTargets[target]; seen {
		return true, ""
	}
	if isAgent && len(agentTargets) >= g.knockA {
		return false, fmt.Sprintf("猫猫代发敲门已达每日上限（24 小时最多 %d 位），请明日再试或改为亲自发起", g.knockA)
	}
	if len(allTargets) >= g.knockH {
		return false, fmt.Sprintf("广场敲门已达每日上限（24 小时最多 %d 位），避免骚扰社区成员", g.knockH)
	}
	return true, ""
}

func (g *friendBroadcastGuard) recordLocalKnock(isAgent bool, targetDeviceID string, now time.Time) {
	if g == nil {
		return
	}
	target := strings.ToLower(strings.TrimSpace(targetDeviceID))
	if target == "" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.knocks = append(g.knocks, knockRecord{targetID: target, isAgent: isAgent, sentAt: now})
}

func (g *friendBroadcastGuard) allowLocalKnock(isAgent bool, targetDeviceID string, now time.Time) (bool, string) {
	ok, reason := g.canLocalKnock(isAgent, targetDeviceID, now)
	if !ok {
		return false, reason
	}
	g.recordLocalKnock(isAgent, targetDeviceID, now)
	return true, ""
}

func (s *Server) broadcastGuard() *friendBroadcastGuard {
	s.remoteState.guardOnce.Do(func() {
		if s.remoteState.broadcastGuard == nil {
			s.remoteState.broadcastGuard = newFriendBroadcastGuard()
		}
	})
	return s.remoteState.broadcastGuard
}

func (s *Server) syncSocialFriendsAntiSpamHooks() {
	fm := s.friendsManager()
	sm := s.remoteState.social
	if fm == nil {
		return
	}
	if sm == nil {
		fm.SetBlockChecker(nil)
		fm.SetBlockSyncHook(nil)
		fm.SetPlazaClosedChecker(nil)
		return
	}
	fm.SetBlockChecker(sm.IsBlocked)
	fm.SetPlazaClosedChecker(sm.IsGateClosed)
	fm.SetBlockSyncHook(func(deviceID string, blocked bool) {
		if sm.IsBlocked(deviceID) == blocked {
			return
		}
		if blocked {
			_, _ = sm.UpdateConfig(friends.SocialConfigPatch{BlockDeviceID: deviceID})
		} else {
			_, _ = sm.UpdateConfig(friends.SocialConfigPatch{UnblockDeviceID: deviceID})
		}
	})
}

func (s *Server) handleRemoveFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := fm.RemoveFriend(r.Context(), id)
	if err != nil {
		if errors.Is(err, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) leaveDirectGroupsForBlockedPeer(ctx context.Context, peerDeviceID string) {
	gm := s.remoteState.groups
	if gm == nil || s.store == nil {
		return
	}
	target := strings.ToLower(strings.TrimSpace(peerDeviceID))
	if norm, _, ok := friends.NormalizeFriendID(target); ok {
		target = norm
	}
	if target == "" {
		return
	}
	groups, err := s.store.ListCatGroups(ctx)
	if err != nil {
		return
	}
	for _, g := range groups {
		directPeer, isDirect := s.directPeerOfGroup(ctx, g)
		if isDirect && strings.EqualFold(strings.TrimSpace(directPeer), target) {
			_, _ = gm.LeaveGroup(ctx, g.ID)
		}
	}
}

func (s *Server) handleBlockFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Report bool   `json:"report,omitempty"`
		Reason string `json:"reason,omitempty"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err, "invalid json body")
			return
		}
	}
	snap, err := fm.BlockDevice(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.leaveDirectGroupsForBlockedPeer(r.Context(), id)
	reported := false
	reportErr := ""
	if body.Report && s.remoteState.social != nil {
		reason := strings.TrimSpace(body.Reason)
		if reason == "" {
			reason = "群发推广或骚扰消息"
		}
		targetID := strings.ToLower(strings.TrimSpace(id))
		if norm, _, ok := friends.NormalizeFriendID(targetID); ok {
			targetID = norm
		}
		if rerr := s.remoteState.social.Report(r.Context(), relay.CommunityReportInput{
			TargetType: "profile",
			TargetID:   targetID,
			Reason:     reason,
		}); rerr != nil {
			reportErr = rerr.Error()
		} else {
			reported = true
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"snapshot":    snap,
		"reported":    reported,
		"reportError": reportErr,
	})
}

func (s *Server) handleUnblockFriend(w http.ResponseWriter, r *http.Request) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	snap, err := fm.UnblockDevice(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}
