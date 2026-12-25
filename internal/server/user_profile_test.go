package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestUserProfileUnifiedSourceAndFriendsSync(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay manager: %v", err)
	}
	t.Cleanup(func() { rm.Close() })
	srv.SetRelayManager(rm)

	fm, err := friends.NewManager(filepath.Join(dir, "friends.json"), rm, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends manager: %v", err)
	}
	t.Cleanup(func() { fm.Close() })
	// Seed an existing legacy display name in friends.json before wiring.
	legacyName := "政东旧名片"
	if _, err := fm.UpdateProfile(context.Background(), &legacyName, nil, nil, nil, nil, nil, nil); err != nil {
		t.Fatalf("seed legacy displayName: %v", err)
	}
	srv.SetFriendsManager(fm)

	handler := srv.Handler()

	// 1. Initial GET seamlessly inherits existing friends.json displayName.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/user-profile", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/user-profile status = %d, want 200", rec.Code)
	}
	var got store.UserProfile
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode user-profile: %v", err)
	}
	if got.Name != legacyName || got.Avatar != "" {
		t.Fatalf("initial profile = %+v, want Name=%q Avatar=%q", got, legacyName, "")
	}

	// 2. PUT /api/v1/user-profile updates both settings store and friends.json ("My Card").
	// Valid 1x1 transparent PNG.
	tinyPNG := "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
	body, _ := json.Marshal(map[string]string{
		"name":   "刘政东",
		"avatar": tinyPNG,
	})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/user-profile", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/user-profile status = %d, body = %s", rec.Code, rec.Body.String())
	}

	// Verify /api/v1/friends reflects the same name & avatar.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
	var fsnap friends.SnapshotView
	if err := json.Unmarshal(rec.Body.Bytes(), &fsnap); err != nil {
		t.Fatalf("decode friends snapshot: %v", err)
	}
	if fsnap.Profile.DisplayName != "刘政东" || fsnap.Profile.Avatar != tinyPNG {
		t.Fatalf("friends snapshot profile = %+v, want synchronized Name & Avatar", fsnap.Profile)
	}

	// Verify /api/v1/ui-style also includes userProfile for zero-flicker bootstrap.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ui-style", nil))
	var uiSnap struct {
		UserProfile store.UserProfile `json:"userProfile"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &uiSnap); err != nil {
		t.Fatalf("decode ui-style: %v", err)
	}
	if uiSnap.UserProfile.Name != "刘政东" || uiSnap.UserProfile.Avatar != tinyPNG {
		t.Fatalf("ui-style userProfile = %+v, want Name=刘政东 Avatar=tinyPNG", uiSnap.UserProfile)
	}

	// 3. Reverse sync: PATCH /api/v1/friends/profile propagates back to /api/v1/user-profile.
	patchBody, _ := json.Marshal(map[string]string{
		"displayName": "无限",
		"avatar":      "emoji:🐾",
	})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/profile", bytes.NewReader(patchBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/v1/friends/profile status = %d, body = %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/user-profile", nil))
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode user-profile after friends patch: %v", err)
	}
	if got.Name != "无限" || got.Avatar != "emoji:🐾" {
		t.Fatalf("reverse synced profile = %+v, want Name=无限 Avatar=emoji:🐾", got)
	}

	// 4. Validation: reject SVG, oversized base64, unknown mono tone, empty name.
	badCases := []string{
		`{}`,
		`{"name":"   "}`,
		`{"avatar":"data:image/svg+xml,<svg onload=alert(1)>"}`,
		`{"avatar":"https://evil.example/a.png"}`,
		`{"avatar":"mono:neon-invalid"}`,
		`{"avatar":"data:image/png;base64,` + strings.Repeat("A", store.MaxUserAvatarBytes+128) + `"}`,
	}
	for _, raw := range badCases {
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/user-profile", strings.NewReader(raw)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT /api/v1/user-profile(%s) = %d, want 400", raw, rec.Code)
		}
	}

	// 5. Clearing avatar back to "" resets to default pastel initial cleanly.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/user-profile", strings.NewReader(`{"avatar":""}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("clear avatar status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode cleared profile: %v", err)
	}
	if got.Avatar != "" || got.Name != "无限" {
		t.Fatalf("after clear avatar = %+v, want Name=无限 Avatar=\"\"", got)
	}
}
