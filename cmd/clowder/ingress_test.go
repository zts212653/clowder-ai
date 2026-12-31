package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestIngressCLIListAndPropose(t *testing.T) {
	t.Parallel()

	var captured map[string]any
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/ingress/sources":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sources": []store.IngressSource{{
					ID:              "alerts",
					Name:            "告警",
					DefaultMode:     store.EventModeWake,
					Enabled:         true,
					RelayEnabled:    true,
					RelayWebhookURL: "https://relay.example.com/wh/whk_1234567890abcdef",
					WakePattern:     "ERROR",
				}},
				"relayAvailable": true,
				"relayConnected": true,
				"relayBaseUrl":   "https://relay.example.com",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/approvals":
			_ = json.NewDecoder(r.Body).Decode(&captured)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(store.Approval{
				ID:         "apr-1",
				ActionType: captured["actionType"].(string),
				Title:      "新建外部事件源「告警」",
				Status:     store.ApprovalPending,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	// Default list redacts the high-entropy webhook token suffix in both text and JSON.
	var listOut bytes.Buffer
	if err := runIngressCLI([]string{"list", "--api", ts.URL}, "", &listOut); err != nil {
		t.Fatalf("ingress list: %v", err)
	}
	if !strings.Contains(listOut.String(), "https://relay.example.com/wh/whk_1234…") ||
		strings.Contains(listOut.String(), "whk_1234567890abcdef") ||
		!strings.Contains(listOut.String(), "[正则: ERROR]") {
		t.Fatalf("expected redacted list output, got: %s", listOut.String())
	}

	var jsonOut bytes.Buffer
	if err := runIngressCLI([]string{"list", "--api", ts.URL, "--json"}, "", &jsonOut); err != nil {
		t.Fatalf("ingress list --json: %v", err)
	}
	if strings.Contains(jsonOut.String(), "whk_1234567890abcdef") || !strings.Contains(jsonOut.String(), "whk_1234…") {
		t.Fatalf("expected redacted JSON output, got: %s", jsonOut.String())
	}

	// Explicit --show-url reveals the full webhook URL.
	var fullOut bytes.Buffer
	if err := runIngressCLI([]string{"list", "--api", ts.URL, "--show-url"}, "", &fullOut); err != nil {
		t.Fatalf("ingress list --show-url: %v", err)
	}
	if !strings.Contains(fullOut.String(), "https://relay.example.com/wh/whk_1234567890abcdef") {
		t.Fatalf("expected unredacted URL with --show-url, got: %s", fullOut.String())
	}

	var propOut bytes.Buffer
	if err := runIngressCLI([]string{
		"propose", "--api", ts.URL, "--topic-context", "topic-1", "--from", "codex",
		"--id", "ops", "--name", "运维通知", "--mode", "wake", "--relay",
		"--pattern", "ERROR|FAIL", "--cooldown", "120", "--fallback", "notify",
	}, "", &propOut); err != nil {
		t.Fatalf("ingress propose: %v", err)
	}
	if captured["actionType"] != "ingress.create" {
		t.Fatalf("expected actionType=ingress.create, got %+v", captured)
	}
	payload, _ := captured["payload"].(map[string]any)
	if payload["id"] != "ops" || payload["relayEnabled"] != true || payload["wakePattern"] != "ERROR|FAIL" || payload["wakeFallbackMode"] != "notify" {
		t.Fatalf("unexpected propose payload: %+v", payload)
	}
}
