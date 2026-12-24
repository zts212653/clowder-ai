package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestDesktopLocaleWatcherSyncsInitialAndSSE(t *testing.T) {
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
}

func TestDesktopStringsSwitchWithLocale(t *testing.T) {
	defer resetDesktopLocaleForTest()

	setDesktopLocale(i18n.LocaleZhCN)
	if got := formatTrayTooltip(3); got != "Clowder AI · 3 条待读" {
		t.Fatalf("zh tooltip = %q", got)
	}
	if got := quickBrowserDefaultWindowTitle(); !strings.Contains(got, "随手看网页") {
		t.Fatalf("zh quick browser title = %q", got)
	}
	if html := buildQuickBrowserStartPageHTML("n1", true, desktopWindowAppearance{}, true); !strings.Contains(html, `lang="zh-CN"`) || !strings.Contains(html, "随手看网页") {
		t.Fatalf("zh start page html missing zh copy")
	}

	setDesktopLocale(i18n.LocaleEn)
	if got := formatTrayTooltip(1); got != "Clowder AI · 1 unread" {
		t.Fatalf("en tooltip(1) = %q", got)
	}
	if got := formatTrayTooltip(3); got != "Clowder AI · 3 unread" {
		t.Fatalf("en tooltip(3) = %q", got)
	}
	if got := quickBrowserDefaultWindowTitle(); !strings.Contains(got, "Quick Browser") {
		t.Fatalf("en quick browser title = %q", got)
	}
	if html := buildQuickBrowserStartPageHTML("n1", true, desktopWindowAppearance{}, true); !strings.Contains(html, `lang="en"`) || !strings.Contains(html, "Quick Browser") || strings.Contains(html, "随手看网页") {
		t.Fatalf("en start page html not localized")
	}
	if html := buildQuickBrowserChromeBarHTML(true, desktopWindowAppearance{}, ""); !strings.Contains(html, `lang="en"`) || !strings.Contains(html, "New tab") || strings.Contains(html, "新建标签页") {
		t.Fatalf("en chrome bar html not localized")
	}
	if js := buildQuickBrowserOverlayJS("n1", true); !strings.Contains(js, "Send to Clowder composer") || strings.Contains(js, "发回猫咖输入框") {
		t.Fatalf("en overlay js not localized")
	}
}
