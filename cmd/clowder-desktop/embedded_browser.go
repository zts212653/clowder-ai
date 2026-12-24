package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"sort"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type browserCommand struct {
	Action, TabID, URL string
	Seq                int64
	Rect               [4]float64
	Width, Height      float64
	Pinned             bool
	TopicID            string
}
type browserChoice struct {
	TabID  string `json:"tabId"`
	Title  string `json:"title"`
	Pinned bool   `json:"pinned"`
}

type browserEvictionCandidate struct {
	TabID  string
	Title  string
	URL    string
	Pinned bool
	Used   time.Time
}

// selectBrowserEvictionChoices orders active tabs by unpinned-first then LRU,
// returning the single oldest unpinned tab when available or all pinned choices.
func selectBrowserEvictionChoices(candidates []browserEvictionCandidate) []browserChoice {
	if len(candidates) == 0 {
		return nil
	}
	ordered := append([]browserEvictionCandidate(nil), candidates...)
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].Pinned != ordered[j].Pinned {
			return !ordered[i].Pinned
		}
		return ordered[i].Used.Before(ordered[j].Used)
	})
	limit := len(ordered)
	if !ordered[0].Pinned {
		limit = 1
	}
	choices := make([]browserChoice, 0, limit)
	for _, c := range ordered[:limit] {
		title := c.Title
		if title == "" {
			title = c.URL
		}
		choices = append(choices, browserChoice{TabID: c.TabID, Title: title, Pinned: c.Pinned})
	}
	return choices
}

type browserState struct {
	Rev          uint64          `json:"rev"`
	BrowserID    int             `json:"browserId,omitempty"`
	TopicID      string          `json:"topicId,omitempty"`
	Owner        string          `json:"owner,omitempty"`
	Operator     string          `json:"operator,omitempty"`
	Operation    string          `json:"operation,omitempty"`
	Paused       bool            `json:"paused,omitempty"`
	Front        bool            `json:"front,omitempty"`
	ManagedCount int             `json:"managedCount"`
	Limit        []browserChoice `json:"limit,omitempty"`
	Tabs         []browserState  `json:"tabs"`
	TabID        string          `json:"tabId"`
	URL          string          `json:"url"`
	Title        string          `json:"title"`
	NavigationID uint64          `json:"navigationId"`
	Loading      bool            `json:"loading"`
	CanBack      bool            `json:"canBack"`
	CanForward   bool            `json:"canForward"`
	Error        string          `json:"error,omitempty"`
}

func (b *desktopBridge) browserCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "method not allowed", 405)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", 401)
		return
	}
	var c browserCommand
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10)).Decode(&c); err != nil || (c.TabID == "" && c.Action != "list" && c.Action != "clean_managed") {
		http.Error(w, "invalid command", 400)
		return
	}
	b.quickBrowserMu.RLock()
	run := b.embedded
	b.quickBrowserMu.RUnlock()
	if run == nil {
		http.Error(w, "unavailable", 503)
		return
	}
	s, err := application.InvokeSyncWithResultAndError(func() (browserState, error) { return run(c) })
	if err != nil {
		writeBridgeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, 200, s)
}

func browserURL(raw string) (string, error) {
	u, err := opener.ValidateURL(raw)
	if err != nil {
		return "", err
	}
	parsed, err := url.Parse(u)
	if err != nil {
		return "", err
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return "", fmt.Errorf("expected HTTP(S) URL")
	}
	return u, nil
}

func (c browserCommand) bounds(width, height int32) (out [4]int32, ok bool) {
	if c.Width <= 0 || c.Height <= 0 || width <= 0 || height <= 0 {
		return out, false
	}
	for i, k := range c.Rect {
		n, v := width, c.Width
		if i%2 == 1 {
			n, v = height, c.Height
		}
		out[i] = int32(math.Round(max(0, min(1, k/v)) * float64(n)))
	}
	return out, out[2] > out[0] && out[3] > out[1]
}

func (s *browserState) complete(id uint64, success bool, status, code int32) bool {
	if id != s.NavigationID {
		return false
	}
	s.Loading = false
	const cancelled = 14 // COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
	if code == cancelled && s.Error != "" {
		return true
	}
	s.Error = ""
	if !success && status == 0 && code != 0 && code != cancelled {
		s.Error = fmt.Sprintf("WebView2 (WebErrorStatus %d)", code)
	}
	return true
}
