package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestDesktopLocaleWatcherAndStrings(t *testing.T) {
	t.Run("watcher syncs initial and SSE", func(t *testing.T) {
		defer resetDesktopLocaleForTest()

		pushCh := make(chan string, 2)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v1/ui-style":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"style":"catcafe","locale":"en","resolvedLocale":"en"}`))
			case "/api/v1/events":
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Cache-Control", "no-cache")
				flusher, _ := w.(http.Flusher)
				_, _ = w.Write([]byte(": connected\n\n"))
				if flusher != nil {
					flusher.Flush()
				}
				for {
					select {
					case <-r.Context().Done():
						return
					case ev := <-pushCh:
						_, _ = fmt.Fprintf(w, "event: ui_style_changed\ndata: %s\n\n", ev)
						if flusher != nil {
							flusher.Flush()
						}
					}
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		gotCh := make(chan i18n.Locale, 4)
		watcher := newDesktopLocaleWatcher(func(loc i18n.Locale) {
			gotCh <- loc
		})
		stopCh := make(chan struct{})
		defer close(stopCh)

		watcher.Start(srv.URL, stopCh)

		select {
		case loc := <-gotCh:
			if loc != i18n.LocaleEn {
				t.Fatalf("initial locale = %q, want en", loc)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for initial locale sync")
		}

		// Push live SSE locale change to zh-CN.
		pushCh <- `{"style":"catcafe","locale":"zh-CN","resolvedLocale":"zh-CN"}`

		select {
		case loc := <-gotCh:
			if loc != i18n.LocaleZhCN {
				t.Fatalf("SSE updated locale = %q, want zh-CN", loc)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for SSE locale update")
		}

		// Verify fetchBackendLocale standalone helper.
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		loc, ok := fetchBackendLocale(ctx, srv.URL)
		if !ok || loc != i18n.LocaleEn {
			t.Fatalf("fetchBackendLocale = (%q, %v), want (en, true)", loc, ok)
		}
	})

	t.Run("strings switch with locale", func(t *testing.T) {
		defer resetDesktopLocaleForTest()

		setDesktopLocale(i18n.LocaleZhCN)
		if got := formatTrayTooltip(3); got != "Clowder AI · 3 条待读" {
			t.Fatalf("zh tooltip = %q", got)
		}

		setDesktopLocale(i18n.LocaleEn)
		if got := formatTrayTooltip(1); got != "Clowder AI · 1 unread" {
			t.Fatalf("en tooltip(1) = %q", got)
		}
		if got := formatTrayTooltip(3); got != "Clowder AI · 3 unread" {
			t.Fatalf("en tooltip(3) = %q", got)
		}
	})
}
