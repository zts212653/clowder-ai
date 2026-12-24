package runtime

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestExtractAntigravityAccessToken(t *testing.T) {
	t.Parallel()
	rawJSON := `{"auth_method":"consumer","id_token_email":"u@example.com","token":{"access_token":"tok-nested","refresh_token":"r"}}`
	if got := ExtractAntigravityAccessToken([]byte(rawJSON)); got != "tok-nested" {
		t.Fatalf("nested token: got %q, want %q", got, "tok-nested")
	}

	b64 := "go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(rawJSON))
	if got := ExtractAntigravityAccessToken([]byte(b64)); got != "tok-nested" {
		t.Fatalf("keyring base64 token: got %q, want %q", got, "tok-nested")
	}

	flat := `{"access_token":"tok-flat"}`
	if got := ExtractAntigravityAccessToken([]byte(flat)); got != "tok-flat" {
		t.Fatalf("flat token: got %q, want %q", got, "tok-flat")
	}

	if got := ExtractAntigravityAccessToken([]byte(`{"id_token_email":"u@example.com"}`)); got != "" {
		t.Fatalf("missing token should return empty, got %q", got)
	}
}

func TestNormalizeAntigravityPlan(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		paidID      string
		paidName    string
		curID       string
		curName     string
		isWorkspace bool
		want        string
	}{
		{
			name:     "paidTier wins over free currentTier",
			paidID:   "g1-ultra-tier",
			paidName: "Google AI Ultra",
			curID:    "free-tier",
			curName:  "Antigravity",
			want:     "Google AI Ultra",
		},
		{
			name:   "paidTier ID fallback when name omitted",
			paidID: "g1-pro-tier",
			curID:  "free-tier",
			want:   "Google AI Pro",
		},
		{
			name:    "free personal account avoids redundant Antigravity label",
			curID:   "free-tier",
			curName: "Antigravity",
			want:    "Free",
		},
		{
			name:        "workspace starter account",
			curID:       "free-tier",
			curName:     "Antigravity",
			isWorkspace: true,
			want:        "Workspace",
		},
		{
			name:    "standard tier uses explicit name",
			curID:   "standard-tier",
			curName: "Team Standard",
			want:    "Team Standard",
		},
		{
			name: "empty tiers",
			want: "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := NormalizeAntigravityPlan(tc.paidID, tc.paidName, tc.curID, tc.curName, tc.isWorkspace); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestFetchAntigravityPlan(t *testing.T) {
	t.Parallel()
	var seenAuth string
	var seenPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		seenPath = r.URL.Path
		switch seenAuth {
		case "Bearer ultra-tok":
			fmt.Fprint(w, `{"currentTier":{"id":"free-tier","name":"Antigravity"},"paidTier":{"id":"g1-ultra-tier","name":"Google AI Ultra"}}`)
		case "Bearer free-tok":
			fmt.Fprint(w, `{"currentTier":{"id":"free-tier","name":"Antigravity"}}`)
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer srv.Close()

	plan, err := FetchAntigravityPlan(context.Background(), srv.Client(), srv.URL, "ultra-tok")
	if err != nil {
		t.Fatalf("ultra fetch failed: %v", err)
	}
	if seenPath != "/v1internal:loadCodeAssist" || plan != "Google AI Ultra" {
		t.Fatalf("unexpected result: path=%q plan=%q", seenPath, plan)
	}

	plan, err = FetchAntigravityPlan(context.Background(), srv.Client(), srv.URL, "free-tok")
	if err != nil {
		t.Fatalf("free fetch failed: %v", err)
	}
	if plan != "Free" {
		t.Fatalf("free plan: got %q, want Free", plan)
	}

	if _, err := FetchAntigravityPlan(context.Background(), srv.Client(), srv.URL, "expired-tok"); err == nil {
		t.Fatal("expected error on 401")
	}
}
