package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	agentBroadcastFanoutWindow     = 15 * time.Minute
	agentBroadcastFanoutThreshold  = 2 // 3rd distinct friend within window forces manual approval
	agentBroadcastSimilarityWindow = 30 * time.Minute
	agentBroadcastMinCompareRunes  = 20
	agentBroadcastSimilarityRatio  = 0.75
	localKnockDailyHumanLimit      = 5
	localKnockDailyAgentLimit      = 3
	localKnockDailyWindow          = 24 * time.Hour
	maxBroadcastHistoryEntries     = 256
)

type agentSendRecord struct {
	token    uint64
	agentKey string
	friendID string
	normText string
	bigrams  map[string]struct{}
	sentAt   time.Time
}

type knockRecord struct {
	targetID string
	isAgent  bool
	sentAt   time.Time
}

type friendBroadcastGuard struct {
	mu      sync.Mutex
	nextTok uint64
	sends   []agentSendRecord
	knocks  []knockRecord
	fanout  int
	window  time.Duration
	simWin  time.Duration
	knockH  int
	knockA  int
	knockWn time.Duration
}

func newFriendBroadcastGuard() *friendBroadcastGuard {
	return &friendBroadcastGuard{
		fanout:  agentBroadcastFanoutThreshold,
		window:  agentBroadcastFanoutWindow,
		simWin:  agentBroadcastSimilarityWindow,
		knockH:  localKnockDailyHumanLimit,
		knockA:  localKnockDailyAgentLimit,
		knockWn: localKnockDailyWindow,
	}
}

func normalizeBroadcastText(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func textBigrams(norm string) map[string]struct{} {
	rs := []rune(norm)
	if len(rs) > 160 {
		rs = rs[:160]
	}
	if len(rs) < 2 {
		return nil
	}
	out := make(map[string]struct{}, len(rs)-1)
	for i := 0; i < len(rs)-1; i++ {
		out[string(rs[i:i+2])] = struct{}{}
	}
	return out
}

func bigramJaccard(a, b map[string]struct{}) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	inter := 0
	for k := range a {
		if _, ok := b[k]; ok {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

func (g *friendBroadcastGuard) checkAgentSend(agentID, friendDeviceID, text string, now time.Time) string {
	if g == nil {
		return ""
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.checkAgentSendLocked(agentID, friendDeviceID, text, now)
}

func (g *friendBroadcastGuard) checkAgentSendLocked(agentID, friendDeviceID, text string, now time.Time) string {
	agentKey := strings.TrimSpace(agentID)
	target := strings.ToLower(strings.TrimSpace(friendDeviceID))
	norm := normalizeBroadcastText(text)
	bg := textBigrams(norm)
	g.pruneSendsLocked(now)

	distinctPeers := make(map[string]struct{})
	fanoutCutoff := now.Add(-g.window)
	simCutoff := now.Add(-g.simWin)
	similarFound := false

	for _, rec := range g.sends {
		if rec.friendID == target {
			continue
		}
		if rec.sentAt.After(fanoutCutoff) && (agentKey == "" || rec.agentKey == "" || rec.agentKey == agentKey) {
			distinctPeers[rec.friendID] = struct{}{}
		}
		if !similarFound && rec.sentAt.After(simCutoff) &&
			len([]rune(norm)) >= agentBroadcastMinCompareRunes &&
			len([]rune(rec.normText)) >= agentBroadcastMinCompareRunes {
			if norm == rec.normText || bigramJaccard(bg, rec.bigrams) >= agentBroadcastSimilarityRatio {
				similarFound = true
			}
		}
	}

	if similarFound {
		return "检测到与 30 分钟内发给其他好友的内容高度相似（疑似群发），已覆盖自动放行并转为人工审批"
	}
	if len(distinctPeers) >= g.fanout {
		return fmt.Sprintf("检测到本机猫 15 分钟内已向 %d 位不同好友发信（触发群发防线），已转为人工审批", len(distinctPeers)+1)
	}
	return ""
}

// reserveAgentSend atomically checks the broadcast guard and reserves a slot so concurrent
// sends from the same agent cannot race past the fanout or similarity cap.
func (g *friendBroadcastGuard) reserveAgentSend(agentID, friendDeviceID, text string, willSendDirectly bool, now time.Time) (guardNotice string, token uint64) {
	if g == nil {
		return "", 0
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if notice := g.checkAgentSendLocked(agentID, friendDeviceID, text, now); notice != "" {
		return notice, 0
	}
	if !willSendDirectly {
		return "", 0
	}
	g.nextTok++
	tok := g.nextTok
	norm := normalizeBroadcastText(text)
	g.sends = append(g.sends, agentSendRecord{
		token:    tok,
		agentKey: strings.TrimSpace(agentID),
		friendID: strings.ToLower(strings.TrimSpace(friendDeviceID)),
		normText: norm,
		bigrams:  textBigrams(norm),
		sentAt:   now,
	})
	if len(g.sends) > maxBroadcastHistoryEntries {
		g.sends = g.sends[len(g.sends)-maxBroadcastHistoryEntries:]
	}
	return "", tok
}

func (g *friendBroadcastGuard) releaseAgentSend(token uint64) {
	if g == nil || token == 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for i := len(g.sends) - 1; i >= 0; i-- {
		if g.sends[i].token == token {
			g.sends = append(g.sends[:i], g.sends[i+1:]...)
			return
		}
	}
}

func (g *friendBroadcastGuard) recordAgentSend(agentID, friendDeviceID, text string, now time.Time) {
	if g == nil {
		return
	}
	norm := normalizeBroadcastText(text)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.pruneSendsLocked(now)
	g.sends = append(g.sends, agentSendRecord{
		agentKey: strings.TrimSpace(agentID),
		friendID: strings.ToLower(strings.TrimSpace(friendDeviceID)),
		normText: norm,
		bigrams:  textBigrams(norm),
		sentAt:   now,
	})
	if len(g.sends) > maxBroadcastHistoryEntries {
		g.sends = g.sends[len(g.sends)-maxBroadcastHistoryEntries:]
	}
}

func (g *friendBroadcastGuard) pruneSendsLocked(now time.Time) {
	maxWin := g.window
	if g.simWin > maxWin {
		maxWin = g.simWin
	}
	cutoff := now.Add(-maxWin)
	kept := g.sends[:0]
	for _, rec := range g.sends {
		if rec.sentAt.After(cutoff) {
			kept = append(kept, rec)
		}
	}
	g.sends = kept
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
