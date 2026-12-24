package usage

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestOpenCodeGoUsage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Now()
	status := 200
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" || r.URL.String() != "https://opencode.ai/inference/go/v1/usage" || r.Header.Get("Authorization") != "Bearer test" {
			t.Fatal("bad usage request")
		}
		body := `{"usage":{"rolling":{"status":"ok","percent":30,"resetsAt":"2026-11-21T15:00:00.000Z"},"weekly":{"status":"ok","percent":42,"resetsAt":"2026-11-24T15:00:00.000Z"},"monthly":{"status":"ok","percent":15,"resetsAt":"2026-12-01T15:00:00.000Z"}}}`
		if status == 401 {
			body = `{"type":"error","error":{"type":"AuthError","message":"Unauthorized"}}`
		}
		if status == 403 {
			body = `{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}`
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	card, err := ProbeOpenCodeGoUsage(ctx, client, "https://go.opencode.ai", "test", now)
	if err != nil || len(card.Windows) != 3 || card.Windows[0].UsedPercent != 30 || card.Windows[0].ResetsAt.Hour() != 15 || card.Windows[1].SpanSeconds != 604800 || LocalizeQuotaWindow(card.Windows[2], i18n.LocaleEn).Name != "Monthly" {
		t.Fatal(card, err)
	}
	if _, err := ProbeOpenCodeGoUsage(ctx, client, "https://opencode.ai.example.org", "test", now); err == nil {
		t.Fatal("forwarded third party key")
	}
	status = 401
	if _, err := ProbeOpenCodeGoUsage(ctx, client, "", "test", now); !errors.Is(err, ErrGoInvalidKey) {
		t.Fatal(err)
	}
	status = 403
	if _, err := ProbeOpenCodeGoUsage(ctx, client, "", "test", now); !errors.Is(err, ErrGoEntitlement) {
		t.Fatal(err)
	}
	qs := NewQuotaService(nil)
	qs.httpClient = client
	qs.piAgentDirFn = t.TempDir
	qs.openCodeAuthPathFn = func() string { return "" }
	qs.envLookupFn = func(string) string { return "test" }
	if _, ok := qs.probeOpenCodeGo(ctx, now); ok {
		t.Fatal("env-only 403 visible")
	}
	qs.SetBoundOpenCodeGo(func(ctx context.Context) (QuotaCard, bool) {
		card, err := ProbeOpenCodeGoUsage(ctx, client, "", "test", now)
		card.Error = OpenCodeGoErrorMessage(err)
		return card, true
	})
	if c, ok := qs.probeOpenCodeGo(ctx, now); !ok || c.Error != OpenCodeGoErrorMessage(ErrGoEntitlement) {
		t.Fatal(c)
	}
}

func TestOpenCodeGoCredentialOrder(t *testing.T) {
	t.Parallel()
	qs := NewQuotaService(nil)
	dir := t.TempDir()
	pi, oc := filepath.Join(dir, "auth.json"), filepath.Join(dir, "oc.json")
	qs.piAgentDirFn = func() string { return dir }
	qs.openCodeAuthPathFn = func() string { return oc }
	qs.envLookupFn = func(string) string { return "env" }
	for path, body := range map[string]string{pi: `{"opencode-go":{"type":"api_key","key":"pi"}}`, oc: `{"opencode-go":{"type":"api","key":"oc"}}`} {
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	qs.SetBoundOpenCodeGo(func(ctx context.Context) (QuotaCard, bool) {
		card, _ := ProbeOpenCodeGoUsage(ctx, qs.httpClient, "", "vault", time.Now())
		return card, true
	})
	var auth string
	qs.httpClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		auth = req.Header.Get("Authorization")
		return &http.Response{StatusCode: 401, Body: http.NoBody}, nil
	})}
	for _, want := range []string{"vault", "pi", "oc", "env"} {
		auth = ""
		qs.probeOpenCodeGo(context.Background(), time.Now())
		if auth != "Bearer "+want {
			t.Fatalf("expected %s credential", want)
		}
		switch want {
		case "vault":
			qs.SetBoundOpenCodeGo(nil)
		case "pi":
			if err := os.Remove(pi); err != nil {
				t.Fatal(err)
			}
		case "oc":
			if err := os.WriteFile(filepath.Join(dir, "opencode.db"), nil, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
}
