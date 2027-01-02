package diagnostics

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	MaxClientErrorBodyBytes  = 16 << 10
	MaxClientErrorsPerMinute = 30
)

type clientErrorPayload struct {
	Kind           string `json:"kind"`
	Message        string `json:"message"`
	Stack          string `json:"stack"`
	ComponentStack string `json:"componentStack"`
	URL            string `json:"url"`
	UserAgent      string `json:"userAgent"`
	Desktop        bool   `json:"desktop"`
}

// ClientErrorHandler rate-limits and logs sanitized frontend error reports.
type ClientErrorHandler struct {
	mu          sync.Mutex
	windowStart time.Time
	count       int
	logFn       func(string)
}

func NewClientErrorHandler() *ClientErrorHandler { return &ClientErrorHandler{} }

// SetLogFn overrides the log sink (used by tests).
func (h *ClientErrorHandler) SetLogFn(fn func(string)) {
	h.mu.Lock()
	h.logFn = fn
	h.mu.Unlock()
}

func (h *ClientErrorHandler) allowLog(now time.Time) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.windowStart.IsZero() || now.Sub(h.windowStart) >= time.Minute {
		h.windowStart = now
		h.count = 0
	}
	if h.count >= MaxClientErrorsPerMinute {
		return false
	}
	h.count++
	return true
}

func sanitizeField(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "...(truncated)"
	}
	return trimmed
}

func (h *ClientErrorHandler) HandleClientError(w http.ResponseWriter, r *http.Request) {
	if !h.allowLog(time.Now()) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, MaxClientErrorBodyBytes+1))
	if err != nil || len(raw) == 0 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if len(raw) > MaxClientErrorBodyBytes {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	var p clientErrorPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	kind := sanitizeField(p.Kind, 32)
	if kind == "" {
		kind = "unknown"
	}
	msg := sanitizeField(p.Message, 500)
	if msg == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	stack := sanitizeField(p.Stack, 1200)
	compStack := sanitizeField(p.ComponentStack, 800)
	pageURL := sanitizeField(p.URL, 300)
	ua := sanitizeField(p.UserAgent, 200)
	if ua == "" {
		ua = sanitizeField(r.UserAgent(), 200)
	}

	env := "web"
	if p.Desktop {
		env = "desktop"
	}
	line := "client error [" + env + "/" + kind + "] msg=" + jsonQuote(msg)
	if pageURL != "" {
		line += " url=" + jsonQuote(pageURL)
	}
	if ua != "" {
		line += " ua=" + jsonQuote(ua)
	}
	if stack != "" {
		line += "\n  stack: " + strings.ReplaceAll(stack, "\n", "\n    ")
	}
	if compStack != "" {
		line += "\n  componentStack: " + strings.ReplaceAll(compStack, "\n", "\n    ")
	}

	h.mu.Lock()
	logFn := h.logFn
	h.mu.Unlock()
	if logFn != nil {
		logFn(line)
	} else {
		log.Println(line)
	}
	w.WriteHeader(http.StatusNoContent)
}

func jsonQuote(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		return `""`
	}
	return string(b)
}
