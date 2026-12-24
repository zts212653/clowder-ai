package server

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

const (
	maxClientErrorBodyBytes  = 16 << 10
	maxClientErrorsPerMinute = 30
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

func (s *Server) allowClientErrorLog(now time.Time) bool {
	s.diagnostics.clientErr.mu.Lock()
	defer s.diagnostics.clientErr.mu.Unlock()
	if s.diagnostics.clientErr.windowStart.IsZero() || now.Sub(s.diagnostics.clientErr.windowStart) >= time.Minute {
		s.diagnostics.clientErr.windowStart = now
		s.diagnostics.clientErr.count = 0
	}
	if s.diagnostics.clientErr.count >= maxClientErrorsPerMinute {
		return false
	}
	s.diagnostics.clientErr.count++
	return true
}

func sanitizeClientErrorField(raw string, maxRunes int) string {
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

func (s *Server) handleClientError(w http.ResponseWriter, r *http.Request) {
	if !s.allowClientErrorLog(time.Now()) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxClientErrorBodyBytes+1))
	if err != nil || len(raw) == 0 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if len(raw) > maxClientErrorBodyBytes {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	var p clientErrorPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	kind := sanitizeClientErrorField(p.Kind, 32)
	if kind == "" {
		kind = "unknown"
	}
	msg := sanitizeClientErrorField(p.Message, 500)
	if msg == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	stack := sanitizeClientErrorField(p.Stack, 1200)
	compStack := sanitizeClientErrorField(p.ComponentStack, 800)
	pageURL := sanitizeClientErrorField(p.URL, 300)
	ua := sanitizeClientErrorField(p.UserAgent, 200)
	if ua == "" {
		ua = sanitizeClientErrorField(r.UserAgent(), 200)
	}

	env := "web"
	if p.Desktop {
		env = "desktop"
	}
	line := "client error [" + env + "/" + kind + "] msg=" + strconvQuote(msg)
	if pageURL != "" {
		line += " url=" + strconvQuote(pageURL)
	}
	if ua != "" {
		line += " ua=" + strconvQuote(ua)
	}
	if stack != "" {
		line += "\n  stack: " + strings.ReplaceAll(stack, "\n", "\n    ")
	}
	if compStack != "" {
		line += "\n  componentStack: " + strings.ReplaceAll(compStack, "\n", "\n    ")
	}

	if s.diagnostics.clientErr.logFn != nil {
		s.diagnostics.clientErr.logFn(line)
	} else {
		log.Println(line)
	}
	w.WriteHeader(http.StatusNoContent)
}

func strconvQuote(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		return `""`
	}
	return string(b)
}
