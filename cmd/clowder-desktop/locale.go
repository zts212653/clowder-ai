package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

var (
	desktopLocaleMu  sync.RWMutex
	desktopLocaleSet bool
	desktopLocaleVal i18n.Locale
)

func currentDesktopLocale() i18n.Locale {
	desktopLocaleMu.RLock()
	set := desktopLocaleSet
	val := desktopLocaleVal
	desktopLocaleMu.RUnlock()
	if set {
		return val
	}
	return i18n.LocaleZhCN
}

func setDesktopLocale(loc i18n.Locale) bool {
	norm := i18n.NormalizeLocale(string(loc))
	desktopLocaleMu.Lock()
	changed := !desktopLocaleSet || desktopLocaleVal != norm
	desktopLocaleSet = true
	desktopLocaleVal = norm
	desktopLocaleMu.Unlock()
	return changed
}

func resetDesktopLocaleForTest() {
	desktopLocaleMu.Lock()
	desktopLocaleSet = false
	desktopLocaleVal = ""
	desktopLocaleMu.Unlock()
}

func dt(zh, en string) string {
	return i18n.Pick(currentDesktopLocale(), zh, en)
}

func fetchBackendLocale(ctx context.Context, backendURL string) (i18n.Locale, bool) {
	base := strings.TrimRight(strings.TrimSpace(backendURL), "/")
	if base == "" {
		return "", false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/v1/ui-style", nil)
	if err != nil {
		return "", false
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", false
	}
	var snap struct {
		ResolvedLocale string `json:"resolvedLocale"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&snap); err != nil {
		return "", false
	}
	return i18n.ParseSystemLocaleTag(snap.ResolvedLocale)
}

type desktopLocaleWatcher struct {
	mu       sync.Mutex
	url      string
	cancel   context.CancelFunc
	onChange func(i18n.Locale)
}

func newDesktopLocaleWatcher(onChange func(i18n.Locale)) *desktopLocaleWatcher {
	return &desktopLocaleWatcher{onChange: onChange}
}

func (w *desktopLocaleWatcher) Start(backendURL string, stopCh <-chan struct{}) {
	w.SetBackendURL(backendURL)
	go func() {
		<-stopCh
		w.mu.Lock()
		if w.cancel != nil {
			w.cancel()
			w.cancel = nil
		}
		w.mu.Unlock()
	}()
}

func (w *desktopLocaleWatcher) SetBackendURL(backendURL string) {
	norm := strings.TrimRight(strings.TrimSpace(backendURL), "/")
	w.mu.Lock()
	if norm == "" || norm == w.url {
		w.mu.Unlock()
		return
	}
	if w.cancel != nil {
		w.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	w.url = norm
	w.cancel = cancel
	onChange := w.onChange
	w.mu.Unlock()

	go w.watchLoop(ctx, norm, onChange)
}

func (w *desktopLocaleWatcher) watchLoop(ctx context.Context, baseURL string, onChange func(i18n.Locale)) {
	apply := func(loc i18n.Locale) {
		if setDesktopLocale(loc) && onChange != nil {
			onChange(loc)
		}
	}

	if loc, ok := fetchBackendLocale(ctx, baseURL); ok {
		apply(loc)
	}

	backoff := 1 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		err := consumeLocaleSSE(ctx, baseURL+"/api/v1/events", apply)
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			backoff = 1 * time.Second
		}
		// Re-fetch snapshot on reconnect so any missed ui_style_changed is picked up.
		if loc, ok := fetchBackendLocale(ctx, baseURL); ok {
			apply(loc)
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		if backoff < 5*time.Second {
			backoff *= 2
			if backoff > 5*time.Second {
				backoff = 5 * time.Second
			}
		}
	}
}

func consumeLocaleSSE(ctx context.Context, eventsURL string, onLocale func(i18n.Locale)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, eventsURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	client := &http.Client{}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return context.Canceled
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	var eventName string
	var dataLines []string
	flush := func() {
		if eventName == "ui_style_changed" && len(dataLines) > 0 {
			raw := strings.Join(dataLines, "\n")
			var payload struct {
				ResolvedLocale string `json:"resolvedLocale"`
			}
			if json.Unmarshal([]byte(raw), &payload) == nil {
				if loc, ok := i18n.ParseSystemLocaleTag(payload.ResolvedLocale); ok {
					onLocale(loc)
				}
			}
		}
		eventName = ""
		dataLines = dataLines[:0]
	}

	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if rest, ok := strings.CutPrefix(line, "event:"); ok {
			eventName = strings.TrimSpace(rest)
		} else if rest, ok := strings.CutPrefix(line, "data:"); ok {
			dataLines = append(dataLines, strings.TrimSpace(rest))
		}
	}
	flush()
	return scanner.Err()
}
