package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestPeerFanoutGuardAllowsHighFreqSinglePeerAndBlocksBroadcast(t *testing.T) {
	t.Parallel()
	g := newPeerFanoutGuard()
	g.configure(PeerFanoutLimitOptions{
		PeerSendPerDev10Min: 2,
		PeerSendPerDevDay:   4,
		PeerSendPerIPDay:    3,
		KnockPerDevDay:      2,
		KnockPerIPDay:       3,
		RoomInvitePerDevDay: 2,
	})
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	// High-frequency 1:1 chat with one friend never hits fanout caps.
	for i := 0; i < 25; i++ {
		if !g.allowPeerSend("devA", "203.0.113.10", "devB", false, now.Add(time.Duration(i)*time.Second)) {
			t.Fatalf("high-frequency single peer message #%d unexpectedly blocked", i)
		}
	}
	// Second distinct peer within 10min allowed.
	if !g.allowPeerSend("devA", "203.0.113.10", "devC", false, now.Add(time.Minute)) {
		t.Fatal("second distinct recipient should be allowed")
	}
	// Third distinct peer within 10min blocked (short window limit = 2).
	if g.allowPeerSend("devA", "203.0.113.10", "devD", false, now.Add(2*time.Minute)) {
		t.Fatal("third distinct recipient within 10min should be blocked")
	}
	// After 11min, short window rolls over, 3rd distinct target allowed on day cap (4) and IP cap (3).
	if !g.allowPeerSend("devA", "203.0.113.10", "devD", false, now.Add(11*time.Minute)) {
		t.Fatal("third distinct recipient after short window expiry should pass")
	}
	// Sybil device rotation from the same non-loopback IP hits IP day cap (3).
	if g.allowPeerSend("devSybil", "203.0.113.10", "devE", false, now.Add(12*time.Minute)) {
		t.Fatal("sybil device from same IP should hit IP daily fanout cap")
	}
	// Cooled-down device keeps 2 core peers / 24h (e.g. own phone/mac) but cannot broadcast to a 3rd peer.
	if !g.allowPeerSend("devCool", "203.0.113.20", "ownPhone", true, now) ||
		!g.allowPeerSend("devCool", "203.0.113.20", "coreFriend", true, now.Add(time.Minute)) ||
		!g.allowPeerSend("devCool", "203.0.113.20", "ownPhone", true, now.Add(2*time.Minute)) {
		t.Fatal("cooled-down device should still communicate with up to 2 distinct peers")
	}
	if g.allowPeerSend("devCool", "203.0.113.20", "stranger3", true, now.Add(3*time.Minute)) {
		t.Fatal("cooled-down device must be blocked from fanning out to a 3rd distinct peer")
	}

	// Knock fanout cap blocks 3rd distinct stranger in 24h.
	if !g.allowKnock("devA", "127.0.0.1", "stranger1", now) || !g.allowKnock("devA", "127.0.0.1", "stranger2", now) {
		t.Fatal("first two distinct knocks should pass")
	}
	if g.allowKnock("devA", "127.0.0.1", "stranger3", now) {
		t.Fatal("third distinct knock within 24h should be blocked")
	}
	// Re-sending to an already counted target within the window stays allowed.
	if !g.allowKnock("devA", "127.0.0.1", "stranger1", now.Add(time.Minute)) {
		t.Fatal("retry to already counted knock target should pass")
	}
}

func TestCommunityReportAutoCooldownAndClosedGateSignPubStripping(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cs, err := OpenCommunityStore(dir)
	if err != nil {
		t.Fatalf("open community store: %v", err)
	}
	defer func() { _ = cs.Close() }()

	ctx := context.Background()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	spammerID := "aaaa000000000001"
	closedID := "bbbb000000000002"
	if _, err := cs.UpsertProfile(ctx, spammerID, "pub_spammer", CommunityProfileInput{
		DisplayName: "Spammer",
		Bio:         "broadcast",
		NowText:     "promo",
		Circles:     []string{"clowder-eco"},
		GateMode:    "open",
	}, now); err != nil {
		t.Fatalf("upsert spammer: %v", err)
	}
	if _, err := cs.UpsertProfile(ctx, closedID, "pub_closed_secret", CommunityProfileInput{
		DisplayName: "ClosedUser",
		Bio:         "quiet",
		NowText:     "coding",
		Circles:     []string{"clowder-eco"},
		GateMode:    "closed",
	}, now); err != nil {
		t.Fatalf("upsert closed user: %v", err)
	}

	// Closed gate strips signPub for strangers in ListMembersPage and GetProfileForViewer, preserves for self.
	members, err := cs.ListMembersPage(ctx, "clowder-eco", "", 10, 0, now)
	if err != nil {
		t.Fatalf("list members: %v", err)
	}
	for _, m := range members {
		if m.DeviceID == closedID && m.SignPub != "" {
			t.Fatalf("closed gate member leaked signPub in ListMembersPage: %q", m.SignPub)
		}
	}
	if selfView, err := cs.GetProfileForViewer(ctx, closedID, closedID, now); err != nil || selfView.SignPub != "pub_closed_secret" {
		t.Fatalf("self view should preserve signPub, got %+v err=%v", selfView, err)
	}
	if strangerView, err := cs.GetProfileForViewer(ctx, spammerID, closedID, now); err != nil || strangerView.SignPub != "" {
		t.Fatalf("stranger view of closed gate should strip signPub, got %+v err=%v", strangerView, err)
	}

	// Seed 4 active plaza reporter profiles; throwaway non-plaza devices must NOT count toward auto-cooldown.
	for i := 1; i <= 4; i++ {
		repID := fmt.Sprintf("rep000000000000%d", i)
		if _, err := cs.UpsertProfile(ctx, repID, fmt.Sprintf("pub_rep_%d", i), CommunityProfileInput{
			DisplayName: fmt.Sprintf("Reporter%d", i),
			Circles:     []string{"clowder-eco"},
			GateMode:    "open",
		}, now); err != nil {
			t.Fatalf("upsert reporter %d: %v", i, err)
		}
	}

	// Self-report rejected.
	if err := cs.CreateReport(ctx, spammerID, CommunityReportInput{TargetType: "profile", TargetID: spammerID, Reason: "self"}, now); err == nil {
		t.Fatal("expected self-report to fail")
	}

	// Non-plaza throwaway devices cannot trigger auto-cooldown.
	for i := 1; i <= 3; i++ {
		if err := cs.CreateReportWithIP(ctx, fmt.Sprintf("sybil0000000000%d", i), fmt.Sprintf("198.51.100.%d", i), CommunityReportInput{
			TargetType: "profile", TargetID: spammerID, Reason: "sybil",
		}, now); err != nil {
			t.Fatalf("non-plaza report #%d: %v", i, err)
		}
	}
	if cs.IsDeviceCoolingDown(ctx, spammerID, now.Add(time.Minute)) {
		t.Fatal("throwaway non-plaza devices must not trigger auto-cooldown")
	}

	// Duplicate reports from the same reporter within 24h count once (do not trigger cooldown).
	for i := 0; i < 4; i++ {
		if err := cs.CreateReportWithIP(ctx, "rep0000000000001", "203.0.113.1", CommunityReportInput{TargetType: "profile", TargetID: spammerID, Reason: "spam"}, now.Add(time.Duration(i)*time.Minute)); err != nil {
			t.Fatalf("report #%d: %v", i, err)
		}
	}
	if cs.IsDeviceCoolingDown(ctx, spammerID, now.Add(5*time.Minute)) {
		t.Fatal("single reporter duplicate reports must not trigger auto-cooldown")
	}

	// Anti-Sybil IP dedup: two different plaza accounts from the SAME non-loopback IP only count as 1 vote.
	if err := cs.CreateReportWithIP(ctx, "rep0000000000002", "203.0.113.2", CommunityReportInput{TargetType: "profile", TargetID: spammerID, Reason: "spam"}, now.Add(6*time.Minute)); err != nil {
		t.Fatalf("reporter 2: %v", err)
	}
	if err := cs.CreateReportWithIP(ctx, "rep0000000000003", "203.0.113.2", CommunityReportInput{TargetType: "profile", TargetID: spammerID, Reason: "same-ip"}, now.Add(6*time.Minute)); err != nil {
		t.Fatalf("reporter 3 same IP: %v", err)
	}
	if cs.IsDeviceCoolingDown(ctx, spammerID, now.Add(6*time.Minute)) {
		t.Fatal("two plaza reporters from the same IP must not trigger cooldown as two distinct votes")
	}

	// 3rd distinct plaza reporter from a 3rd distinct IP triggers automatic 48h cooldown.
	if err := cs.CreateReportWithIP(ctx, "rep0000000000004", "203.0.113.3", CommunityReportInput{TargetType: "profile", TargetID: spammerID, Reason: "mass ads"}, now.Add(7*time.Minute)); err != nil {
		t.Fatalf("reporter 4: %v", err)
	}
	if !cs.IsDeviceCoolingDown(ctx, spammerID, now.Add(8*time.Minute)) {
		t.Fatal("three distinct plaza reporters from distinct IPs must trigger auto-cooldown")
	}
	// Cooled-down device is hidden from plaza directory, cannot delete+recreate profile to clear cooldown, and cannot post.
	afterMembers, err := cs.ListMembersPage(ctx, "clowder-eco", "", 10, 0, now.Add(8*time.Minute))
	if err != nil {
		t.Fatalf("list members after cooldown: %v", err)
	}
	for _, m := range afterMembers {
		if m.DeviceID == spammerID {
			t.Fatal("cooled-down spammer must be hidden from plaza members")
		}
	}
	if err := cs.DeleteProfileAt(ctx, spammerID, now.Add(8*time.Minute)); err != ErrCommunityBanned {
		t.Fatalf("expected DeleteProfileAt to return ErrCommunityBanned during cooldown, got %v", err)
	}
	if _, err := cs.UpsertProfile(ctx, spammerID, "pub_spammer", CommunityProfileInput{
		DisplayName: "SpammerReborn", Circles: []string{"clowder-eco"}, GateMode: "open",
	}, now.Add(8*time.Minute)); err != ErrCommunityBanned {
		t.Fatalf("expected UpsertProfile to return ErrCommunityBanned during cooldown, got %v", err)
	}
	if _, err := cs.CreatePost(ctx, spammerID, CommunityPostInput{CircleID: "clowder-eco", Kind: "finding", Title: "ad", Body: "buy"}, now.Add(8*time.Minute)); err != ErrCommunityBanned {
		t.Fatalf("expected ErrCommunityBanned for cooled-down poster, got %v", err)
	}
	// After 48h+ cooldown expires, device recovers cleanly.
	if cs.IsDeviceCoolingDown(ctx, spammerID, now.Add(49*time.Hour)) {
		t.Fatal("cooldown should expire after 48h")
	}
	if _, err := cs.UpsertProfile(ctx, spammerID, "pub_spammer", CommunityProfileInput{
		DisplayName: "SpammerRecovered", Circles: []string{"clowder-eco"}, GateMode: "open",
	}, now.Add(49*time.Hour)); err != nil {
		t.Fatalf("expected UpsertProfile to recover after 48h cooldown, got %v", err)
	}
}

func TestHubMailboxKnockFanoutLimitHTTP(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test")
	defer hub.Close()
	hub.SetPeerFanoutLimits(PeerFanoutLimitOptions{
		KnockPerDevDay:        2,
		DisableIPFallbackCaps: true,
	})
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	sender, err := GenerateIdentityKey()
	if err != nil {
		t.Fatalf("gen sender key: %v", err)
	}
	sendKnock := func(toDev string) int {
		t.Helper()
		pkt, _ := json.Marshal(map[string]any{
			"kind":         "friend_request",
			"fromDeviceId": sender.DeviceID(),
			"toDeviceId":   toDev,
		})
		body, _ := json.Marshal(map[string]any{
			"toDeviceId": toDev,
			"kind":       "friend_request",
			"payload":    json.RawMessage(pkt),
		})
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/relay/peers/mailbox", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		sum := sha256.Sum256(body)
		if err := SignRoomRequest(req, sender, hex.EncodeToString(sum[:])); err != nil {
			t.Fatalf("sign: %v", err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do: %v", err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}

	for i := 1; i <= 2; i++ {
		if code := sendKnock(fmt.Sprintf("111122223333000%d", i)); code != http.StatusOK {
			t.Fatalf("knock #%d expected 200, got %d", i, code)
		}
	}
	if code := sendKnock("1111222233330003"); code != http.StatusTooManyRequests {
		t.Fatalf("3rd distinct knock expected 429, got %d", code)
	}
}
