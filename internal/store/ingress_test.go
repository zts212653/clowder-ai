package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestIngressSourceCRUDAndTopicExternalKey(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	if _, err := NormalizeIngressSourceID("Bad/Id"); err == nil {
		t.Fatalf("expected invalid source id to fail")
	}
	for _, reserved := range []string{"clowder", "CLOWDER", "plugin", "friend", "friend-thread", "group", "device", "subtopic"} {
		if _, err := NormalizeIngressSourceID(reserved); err == nil {
			t.Fatalf("expected reserved source id %q to be rejected", reserved)
		}
	}
	for _, key := range []string{
		CompanionTopicExternalKey,
		FriendTopicExternalKey("dev-1"),
		FriendThreadTopicExternalKey("dev-1", "thr-1"),
		GroupTopicExternalKey("grp-1"),
		DeviceTopicExternalKey("dev-2"),
		PluginExternalTopicKeyPrefix + "demo:room:1",
		"clowder:future:ns",
	} {
		if !IsProtectedIngressTopicKey(key) {
			t.Fatalf("expected protected ingress topic key %q", key)
		}
	}
	for _, p := range ExternalContextTopicKeyPrefixes() {
		if !IsProtectedIngressTopicKey(p + "sample") {
			t.Fatalf("ExternalContextTopicKeyPrefixes entry %q must be protected for ingress", p)
		}
	}
	for _, normal := range []string{"", "github:pr/42", "ci:build-1"} {
		if IsProtectedIngressTopicKey(normal) {
			t.Fatalf("expected normal external key %q not protected", normal)
		}
	}

	created, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:              "GitHub",
			Name:            "GitHub Webhook",
			TokenPrefix:     "clw_ing_1234",
			DefaultTargets:  []string{"codex"},
			DefaultMode:     EventModeWake,
			MaxWakesPerHour: 12,
			Enabled:         true,
		},
		TokenHash:  "hash_abc",
		HMACSecret: "sec_xyz",
	})
	if err != nil {
		t.Fatalf("create ingress source: %v", err)
	}
	if created.ID != "github" || !created.HasToken || !created.HasHMACSecret {
		t.Fatalf("unexpected created source: %+v", created)
	}

	// Duplicate ID must return ErrAlreadyExists.
	if _, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{ID: "github", Name: "dup", Enabled: true},
	}); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("expected ErrAlreadyExists, got %v", err)
	}

	// Update without replacing token or HMAC preserves existing secrets.
	updated, err := st.UpdateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:              "github",
			Name:            "GitHub CI",
			DefaultMode:     EventModeNotify,
			MaxWakesPerHour: 5,
			Enabled:         false,
		},
	}, false, false)
	if err != nil {
		t.Fatalf("update ingress source: %v", err)
	}
	if updated.Name != "GitHub CI" || updated.DefaultMode != EventModeNotify || updated.Enabled {
		t.Fatalf("unexpected updated source: %+v", updated)
	}
	sec, err := st.GetIngressSource(ctx, "github")
	if err != nil {
		t.Fatalf("get ingress source: %v", err)
	}
	if sec.TokenHash != "hash_abc" || sec.HMACSecret != "sec_xyz" {
		t.Fatalf("expected secrets preserved, got %+v", sec)
	}

	// External key lookup & unread count includes SenderEvent messages.
	tp, err := st.CreateTopic(ctx, Topic{
		Title:       "PR #42",
		ExternalKey: "github:pr/42",
	}, nil)
	if err != nil {
		t.Fatalf("create topic with external key: %v", err)
	}
	got, err := st.GetTopicByExternalKey(ctx, "github:pr/42")
	if err != nil || got.ID != tp.ID {
		t.Fatalf("get by external key: got=%+v err=%v", got, err)
	}

	msg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderEvent,
		SenderName: "GitHub CI",
		Content:    "Build failed",
		EventMeta: &EventMeta{
			SourceID:   "github",
			SourceName: "GitHub CI",
			EventType:  "ci.failed",
			URL:        "https://example.com/pr/42",
		},
		Status: StatusComplete,
	})
	if err != nil {
		t.Fatalf("create event message: %v", err)
	}
	loadedMsg, err := st.GetMessage(ctx, msg.ID)
	if err != nil || loadedMsg.EventMeta == nil || loadedMsg.EventMeta.EventType != "ci.failed" {
		t.Fatalf("expected persisted eventMeta, got %+v err=%v", loadedMsg, err)
	}

	got, err = st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("get topic after event: %v", err)
	}
	if got.UnreadCount != 1 {
		t.Fatalf("expected unreadCount=1 for event message, got %d", got.UnreadCount)
	}

	// Event receipts: atomic claim, dedup, and recent wake counting.
	existing, claimed, err := st.ClaimEventReceipt(ctx, "github", "deliv-1")
	if err != nil || !claimed || existing != nil {
		t.Fatalf("first claim failed: existing=%+v claimed=%v err=%v", existing, claimed, err)
	}
	if err := st.CompleteEventReceipt(ctx, EventReceipt{
		SourceID:       "github",
		IdempotencyKey: "deliv-1",
		TopicID:        tp.ID,
		MessageID:      msg.ID,
		Action:         "woken",
		Woke:           true,
	}); err != nil {
		t.Fatalf("complete receipt: %v", err)
	}
	existing, claimed, err = st.ClaimEventReceipt(ctx, "github", "deliv-1")
	if err != nil || claimed || existing == nil || existing.MessageID != msg.ID {
		t.Fatalf("second claim should deduplicate: existing=%+v claimed=%v err=%v", existing, claimed, err)
	}
	cnt, err := st.CountRecentEventWakes(ctx, "github", time.Now().UTC().Add(-1*time.Hour))
	if err != nil || cnt != 1 {
		t.Fatalf("expected 1 recent wake, got %d err=%v", cnt, err)
	}
}
