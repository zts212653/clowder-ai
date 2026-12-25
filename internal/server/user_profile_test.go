package server

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestUserProfileUnifiedSourceAndFriendsSync(t *testing.T) {
	t.Parallel()
	srv, st, _, dbPath := newTestServer(t)
	dir := filepath.Dir(dbPath)

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	t.Cleanup(rm.Close)
	srv.SetRelayManager(rm)

	fm, err := friends.NewManager(filepath.Join(dir, "friends.json"), rm, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	t.Cleanup(fm.Close)
	legacyName := "政东旧名片"
	if _, err := fm.UpdateProfile(context.Background(), &legacyName, nil, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("seed legacy displayName: %v", err)
	}
	srv.SetFriendsManager(fm)
	h := srv.Handler()

	// 1. Initial GET seamlessly inherits existing friends.json displayName.
	var got store.UserProfile
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/user-profile", nil), http.StatusOK, &got)
	if got.Name != legacyName || got.Avatar != "" {
		t.Fatalf("initial profile = %+v, want Name=%q Avatar=%q", got, legacyName, "")
	}

	// 2. PUT /api/v1/user-profile updates both settings store, friends.json ("My Card"), and /api/v1/ui-style.
	tinyPNG := "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
	if rec := doReq(t, h, http.MethodPut, "/api/v1/user-profile", map[string]string{"name": "刘政东", "avatar": tinyPNG}); rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/user-profile status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var fsnap friends.SnapshotView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/friends", nil), http.StatusOK, &fsnap)
	if fsnap.Profile.DisplayName != "刘政东" || fsnap.Profile.Avatar != tinyPNG {
		t.Fatalf("friends snapshot profile = %+v, want synchronized Name & Avatar", fsnap.Profile)
	}
	var uiSnap struct {
		UserProfile store.UserProfile `json:"userProfile"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/ui-style", nil), http.StatusOK, &uiSnap)
	if uiSnap.UserProfile.Name != "刘政东" || uiSnap.UserProfile.Avatar != tinyPNG {
		t.Fatalf("ui-style userProfile = %+v", uiSnap.UserProfile)
	}

	// 3. Reverse sync: PATCH /api/v1/friends/profile propagates back to /api/v1/user-profile.
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/friends/profile", map[string]string{"displayName": "无限", "avatar": "emoji:🐾"}); rec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/v1/friends/profile status = %d, body = %s", rec.Code, rec.Body.String())
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/user-profile", nil), http.StatusOK, &got)
	if got.Name != "无限" || got.Avatar != "emoji:🐾" {
		t.Fatalf("reverse synced profile = %+v", got)
	}

	// 4. Validation: reject empty, SVG, remote URL, unknown mono tone, oversized base64.
	for _, raw := range []string{
		`{}`,
		`{"name":"   "}`,
		`{"avatar":"data:image/svg+xml,<svg onload=alert(1)>"}`,
		`{"avatar":"https://evil.example/a.png"}`,
		`{"avatar":"mono:neon-invalid"}`,
		`{"avatar":"data:image/png;base64,` + strings.Repeat("A", store.MaxUserAvatarBytes+128) + `"}`,
	} {
		if rec := doReq(t, h, http.MethodPut, "/api/v1/user-profile", raw); rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT /api/v1/user-profile(%s) = %d, want 400", raw, rec.Code)
		}
	}

	// 5. Clearing avatar back to "" resets cleanly.
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/user-profile", `{"avatar":""}`), http.StatusOK, &got)
	if got.Avatar != "" || got.Name != "无限" {
		t.Fatalf("after clear avatar = %+v", got)
	}
}
