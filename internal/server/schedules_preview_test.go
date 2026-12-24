package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSchedulePreviewEndpoint(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	postPreview := func(body string) (int, []byte) {
		t.Helper()
		resp, err := http.Post(ts.URL+"/api/v1/schedules/preview", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, raw
	}

	t.Run("valid 3 runs with offset", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 9 * * 1-5","timezone":"Asia/Shanghai"}`)
		if code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", code, raw)
		}
		var out struct {
			Timezone string   `json:"timezone"`
			NextRuns []string `json:"nextRuns"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		if out.Timezone != "Asia/Shanghai" || len(out.NextRuns) != 3 {
			t.Fatalf("unexpected response: %+v", out)
		}
		var prev time.Time
		for i, s := range out.NextRuns {
			if !strings.HasSuffix(s, "+08:00") {
				t.Fatalf("run[%d] expected +08:00 offset, got %q", i, s)
			}
			parsed, err := time.Parse(time.RFC3339, s)
			if err != nil {
				t.Fatalf("invalid RFC3339 %q: %v", s, err)
			}
			if !prev.IsZero() && !parsed.After(prev) {
				t.Fatalf("runs not strictly increasing: %v then %v", prev, parsed)
			}
			prev = parsed
		}
	})

	t.Run("empty timezone rejected without fallback", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 3 * * *","timezone":"   "}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"timezone_empty"`) {
			t.Fatalf("expected 400 timezone_empty, got %d: %s", code, raw)
		}
	})

	t.Run("invalid timezone rejected", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 3 * * *","timezone":"Mars/Phobos"}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"timezone_invalid"`) {
			t.Fatalf("expected 400 timezone_invalid, got %d: %s", code, raw)
		}
	})

	t.Run("invalid cron rejected", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"99 * * * *","timezone":"UTC"}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"cron_invalid"`) {
			t.Fatalf("expected 400 cron_invalid, got %d: %s", code, raw)
		}
	})

	t.Run("impossible date returns ErrNoNextRun message", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 0 31 2 *","timezone":"UTC"}`)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), `"code":"no_next_run"`) {
			t.Fatalf("expected 400 no_next_run, got %d: %s", code, raw)
		}
	})

	t.Run("DST timezone converges", func(t *testing.T) {
		code, raw := postPreview(`{"cronExpr":"0 3 * * *","timezone":"America/New_York"}`)
		if code != http.StatusOK {
			t.Fatalf("expected 200 for NY DST tz, got %d: %s", code, raw)
		}
		var out struct {
			Timezone string   `json:"timezone"`
			NextRuns []string `json:"nextRuns"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		if out.Timezone != "America/New_York" || len(out.NextRuns) != 3 {
			t.Fatalf("unexpected NY response: %+v", out)
		}
	})
}
