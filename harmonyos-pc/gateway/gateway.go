// SPDX-License-Identifier: MIT
package main

import (
	"encoding/json/v2"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type gateway struct {
	host   string
	topics bool // Immutable first-frame schema. Body validation runs outside mu.
	now    func() time.Time
	out    io.Writer
	failed chan struct{}

	mu              sync.Mutex
	ticket, session grant
	desk            snapshot
	closed          bool
}

func newGateway(host, ticket string, initial snapshot, out io.Writer, now func() time.Time) *gateway {
	return &gateway{
		host: host, now: now, out: out, failed: make(chan struct{}),
		topics: initial.fleet != nil && initial.fleet.Version == 3,
		ticket: newGrant(ticket, now().Add(10*time.Minute)), desk: initial,
	}
}

func (g *gateway) stop() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.closed = true
	g.ticket, g.session = grant{}, grant{}
	g.desk = snapshot{}
}

// Only the parent can finish a dispatched turn. A terminal state has no
// successor, even if a later frame claims an error.
func canAdvance(prev, next view) bool {
	if *prev.Project != *next.Project || *prev.Topic != *next.Topic {
		return false
	}
	switch prev.Phase {
	case "ready", "written", "reviewable":
		return next.Phase == "error"
	case "writing":
		return next.Phase == "written" || next.Phase == "error"
	case "reading":
		return next.Phase == "done" || next.Phase == "error" ||
			(next.Phase == "reviewable" && *prev.Proof == "" && next.preserves(prev, 2))
	case "reviewing":
		return next.Phase == "error" ||
			((next.Phase == "reviewed" || next.Phase == "reviewFailed") &&
				*prev.Proof == *next.Proof && next.preserves(prev, 4))
	default:
		return false
	}
}

func (g *gateway) advance(next snapshot) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return false
	}
	if g.desk.fleet != nil {
		if !g.desk.fleet.accepts(next) {
			return false
		}
	} else if next.fleet != nil || !canAdvance(g.desk.data, next.data) {
		return false
	}
	g.desk = next
	return true
}

func validBody(r *http.Request) bool {
	if r.ContentLength > 2 || len(r.Trailer) > 0 {
		return false
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, 3))
	if err != nil || len(r.Trailer) > 0 {
		return false
	}
	return len(b) == 0 || (r.Method == "POST" && (string(b) == "{}" || string(b) == `""`))
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	code, response := g.handle(r)
	if code != http.StatusOK {
		response = []byte(`{"v":1,"error":true}`)
	}
	w.WriteHeader(code)
	_, _ = w.Write(response)
}

func (g *gateway) handle(r *http.Request) (int, []byte) {
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || remote != "127.0.0.1" || r.TLS == nil || r.Host != g.host {
		return http.StatusForbidden, nil
	}
	// This is a native-only service. No browser origins, credentials in
	// cookies, proxy rewrites, alternative URI spellings or URL parameters.
	for key := range r.Header {
		switch key {
		case "Origin", "Referer", "Cookie", "Forwarded", "Proxy-Authorization", "Upgrade", "Content-Encoding", "Expect":
			return http.StatusForbidden, nil
		}
		if strings.HasPrefix(key, "Sec-Fetch-") || strings.HasPrefix(key, "X-Forwarded-") {
			return http.StatusForbidden, nil
		}
	}
	path := r.URL.Path
	if r.RequestURI != path || r.URL.IsAbs() || r.URL.ForceQuery || r.URL.RawQuery != "" || r.URL.RawPath != "" {
		return http.StatusBadRequest, nil
	}
	switch path {
	case "/desk":
		if r.Method != "GET" {
			return http.StatusMethodNotAllowed, nil
		}
	case "/pair", "/revoke", "/write", "/read", "/review", "/turn":
		if r.Method != "POST" {
			return http.StatusMethodNotAllowed, nil
		}
	default:
		return http.StatusNotFound, nil
	}
	auth := r.Header.Values("Authorization")
	const prefix = "Bearer "
	if len(auth) != 1 || !strings.HasPrefix(auth[0], prefix) || len(auth[0]) != len(prefix)+43 {
		return http.StatusUnauthorized, nil
	}
	value := auth[0][len(prefix):]
	if path == "/turn" {
		q, ok := readTurn(r, g.topics)
		if !ok || r.Context().Err() != nil {
			return http.StatusBadRequest, nil
		}
		return g.executeRequest(path, value, &q)
	}
	if !validBody(r) || r.Context().Err() != nil {
		return http.StatusBadRequest, nil
	}
	return g.execute(path, value)
}

func (g *gateway) execute(path, value string) (int, []byte) {
	return g.executeRequest(path, value, nil)
}

// Lock through the single short pipe write, never through a client network
// write. A parent reply can arrive immediately without changing this reply.
func (g *gateway) executeRequest(path, value string, q *Turn) (int, []byte) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	if g.closed {
		return http.StatusServiceUnavailable, nil
	}
	if path == "/pair" {
		if !g.ticket.accepts(value, now) {
			return http.StatusUnauthorized, nil
		}
		session := token()
		response, err := json.Marshal(struct {
			Version int    `json:"v"`
			Session string `json:"session"`
		}{1, session})
		if err != nil {
			return http.StatusInternalServerError, nil
		}
		g.ticket = grant{}
		g.session = newGrant(session, now.Add(30*time.Minute))
		return http.StatusOK, response
	}
	if !g.session.accepts(value, now) {
		return http.StatusUnauthorized, nil
	}
	switch path {
	case "/desk":
		return http.StatusOK, g.desk.body
	case "/revoke":
		g.session = grant{}
		return http.StatusOK, []byte(`{"v":1,"revoked":true}`)
	case "/turn":
		if q == nil {
			return http.StatusBadRequest, nil
		}
		return g.startTurn(*q)
	case "/write":
		return g.start("ready", "writing", "write\n")
	case "/read":
		return g.start("written", "reading", "read\n")
	case "/review":
		return g.start("reviewable", "reviewing", "review\n")
	default:
		return http.StatusNotFound, nil
	}
}

func (g *gateway) start(expected, phase, action string) (int, []byte) {
	if g.desk.fleet != nil || g.desk.data.Phase != expected {
		return http.StatusConflict, nil
	}
	g.desk.data.Phase = phase
	g.desk.body, g.desk.busy = g.desk.busy, nil
	return g.dispatch(action)
}

func (g *gateway) dispatch(action string) (int, []byte) {
	n, err := io.WriteString(g.out, action)
	if err != nil || n != len(action) {
		// Never retry an ambiguous dispatch or expose a stale desk.
		g.closed = true
		close(g.failed)
		return http.StatusServiceUnavailable, nil
	}
	return http.StatusOK, g.desk.body
}
