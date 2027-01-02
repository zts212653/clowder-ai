// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func snap(t *testing.T, line string) snapshot {
	t.Helper()
	s, err := decodeView([]byte(line))
	if err != nil {
		t.Fatal("invalid test snapshot")
	}
	return s
}

func exchange(t *testing.T, g *gateway, ticket string) string {
	t.Helper()
	code, b := g.execute("/pair", ticket)
	if code != 200 {
		t.Fatalf("exchange status %d", code)
	}
	return getSession(t, b)
}

func TestDeadlinesAreFixed(t *testing.T) {
	start := time.Now()
	now := start
	clock := func() time.Time { return now }
	ticket := token()
	g := newGateway(endpoint, ticket, snap(t, initial), io.Discard, clock)
	now = start.Add(10 * time.Minute)
	if c, _ := g.execute("/pair", ticket); c != 401 {
		t.Fatal("expired ticket accepted")
	}
	now = start
	g = newGateway(endpoint, ticket, snap(t, initial), io.Discard, clock)
	now = start.Add(10*time.Minute - time.Nanosecond)
	session := exchange(t, g, ticket)
	now = now.Add(30*time.Minute - time.Nanosecond)
	if c, _ := g.execute("/desk", session); c != 200 {
		t.Fatal("premature expiry")
	}
	now = now.Add(time.Nanosecond)
	for _, path := range []string{"/desk", "/write", "/read", "/review", "/revoke"} {
		if c, _ := g.execute(path, session); c != 401 {
			t.Fatalf("expired session accepted at %s", path)
		}
	}
	if c, _ := g.execute("/pair", ticket); c != 401 {
		t.Fatal("ticket revived after session expiry")
	}
}

// Exercise a contested linearization point. No client can consume a ticket
// or enqueue a turn twice, even before the first response reaches its caller.
func raceCalls(t *testing.T, g *gateway, path, value string, loser int) []byte {
	t.Helper()
	const n = 64
	type result struct {
		code int
		b    []byte
	}
	start := make(chan struct{})
	results := make(chan result, n)
	var wg sync.WaitGroup
	for range n {
		wg.Go(func() {
			<-start
			c, b := g.execute(path, value)
			results <- result{c, b}
		})
	}
	close(start)
	wg.Wait()
	close(results)
	var one []byte
	for r := range results {
		switch r.code {
		case 200:
			if one != nil || len(r.b) == 0 {
				t.Fatal("multiple successes or missing body")
			}
			one = r.b
		case loser:
			if len(r.b) != 0 {
				t.Fatal("error leaked response")
			}
		default:
			t.Fatalf("unexpected status %d", r.code)
		}
	}
	if one == nil {
		t.Fatal("missing winner")
	}
	return one
}

func TestConcurrentActions(t *testing.T) {
	var out bytes.Buffer
	ticket := token()
	g := newGateway(endpoint, ticket, snap(t, initial), &out, time.Now)
	session := getSession(t, raceCalls(t, g, "/pair", ticket, 401))
	first := raceCalls(t, g, "/write", session, 409)
	if !g.advance(snap(t, written)) {
		t.Fatal("missing write dispatch")
	}
	second := raceCalls(t, g, "/read", session, 409)
	if !g.advance(snap(t, done)) {
		t.Fatal("missing read dispatch")
	}
	raceCalls(t, g, "/revoke", session, 401)
	if string(first) != strings.Replace(initial, "ready", "writing", 1) ||
		string(second) != strings.Replace(written, "written", "reading", 1) || out.String() != "write\nread\n" {
		t.Fatal("response snapshot changed or extra pipe data")
	}
}

func TestParentOrderAndIdentity(t *testing.T) {
	ticket := token()
	g := newGateway(endpoint, ticket, snap(t, initial), io.Discard, time.Now)
	session := exchange(t, g, ticket)
	if g.advance(snap(t, written)) || g.advance(snap(t, done)) || g.advance(snap(t, initial)) {
		t.Fatal("unsolicited completion accepted")
	}
	if c, _ := g.execute("/write", session); c != 200 {
		t.Fatal("write failed")
	}
	for _, line := range []string{done, strings.Replace(written, "访客簿", "other", 1), strings.Replace(written, "离线", "other", 1)} {
		if g.advance(snap(t, line)) {
			t.Fatal("invalid completion")
		}
	}
	failed := strings.Replace(initial, "ready", "error", 1)
	if !g.advance(snap(t, failed)) || g.advance(snap(t, written)) || g.advance(snap(t, failed)) {
		t.Fatal("error must be terminal")
	}
	for _, path := range []string{"/write", "/read", "/review"} {
		if c, _ := g.execute(path, session); c != 409 {
			t.Fatal("retried after error")
		}
	}
	if c, b := g.execute("/desk", session); c != 200 || string(b) != failed {
		t.Fatal("error did not replace data")
	}
}

func TestRequestBoundary(t *testing.T) {
	var out bytes.Buffer
	ticket := token()
	g := newGateway(endpoint, ticket, snap(t, initial), &out, time.Now)
	session := exchange(t, g, ticket)
	cases := []struct {
		name, method, uri, body string
		edit                    func(*http.Request)
		want                    int
	}{
		{"missing bearer", "POST", "/write", "", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"multiple bearer", "POST", "/write", "", func(r *http.Request) { r.Header.Add("Authorization", "Bearer "+session) }, 401},
		{"wrong scheme", "POST", "/write", "", func(r *http.Request) { r.Header.Set("Authorization", "Basic "+session) }, 401},
		{"ticket as session", "POST", "/write", "", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+ticket) }, 401},
		{"wrong host", "POST", "/write", "", func(r *http.Request) { r.Host = "localhost" }, 403},
		{"wrong port", "POST", "/write", "", func(r *http.Request) { r.Host = "127.0.0.1:1" }, 403},
		{"wrong peer", "POST", "/write", "", func(r *http.Request) { r.RemoteAddr = "192.0.2.1:4567" }, 403},
		{"missing TLS", "POST", "/write", "", func(r *http.Request) { r.TLS = nil }, 403},
		{"get action", "GET", "/write", "", nil, 405},
		{"get review", "GET", "/review", "", nil, 405},
		{"review origin", "POST", "/review", "", func(r *http.Request) { r.Header.Set("Origin", "null") }, 403},
		{"review without session", "POST", "/review", "", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"review extra data", "POST", "/review", `{"path":"x"}`, nil, 400},
		{"post desk", "POST", "/desk", "", nil, 405},
		{"head", "HEAD", "/desk", "", nil, 405},
		{"preflight", "OPTIONS", "/write", "", nil, 405},
		{"extra endpoint", "POST", "/admin", "", nil, 404},
		{"url data", "POST", "/write?x=1", "", nil, 400},
		{"empty query", "POST", "/write?", "", nil, 400},
		{"encoded path", "POST", "/wr%69te", "", nil, 400},
		{"absolute uri", "POST", "https://" + endpoint + "/write", "", nil, 400},
		{"alternate path", "POST", "/desk/../write", "", nil, 404},
		{"get payload", "GET", "/desk", "{}", nil, 400},
		{"body data", "POST", "/write", `{"path":"x"}`, nil, 400},
		{"body array", "POST", "/write", "[]", nil, 400},
		{"body spaces", "POST", "/write", "  ", nil, 400},
		{"trailer", "POST", "/write", "", func(r *http.Request) { r.Trailer = http.Header{"Origin": {"null"}} }, 400},
		{"stream", "POST", "/write", strings.Repeat("x", 8192), func(r *http.Request) { r.ContentLength = -1 }, 400},
	}
	check := func(t *testing.T, r *http.Request, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Access-Control-Allow-Origin") != "" ||
			w.Header().Get("Location") != "" || w.Body.String() != `{"v":1,"error":true}` {
			t.Fatalf("rejection got status %d, expected %d and generic body", w.Code, want)
		}
	}
	request := func(method, uri, body string) *http.Request {
		r := httptest.NewRequest(method, uri, strings.NewReader(body))
		r.Host = endpoint
		r.RemoteAddr = "127.0.0.1:1234"
		r.TLS = &tls.ConnectionState{Version: tls.VersionTLS13}
		r.Header.Set("Authorization", "Bearer "+session)
		return r
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := request(tc.method, tc.uri, tc.body)
			if tc.edit != nil {
				tc.edit(r)
			}
			check(t, r, tc.want)
		})
	}
	for _, key := range []string{"Origin", "Referer", "Cookie", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Forwarded", "X-Forwarded-Host", "Proxy-Authorization", "Content-Encoding", "Upgrade", "Expect"} {
		t.Run(key, func(t *testing.T) {
			r := request("POST", "/write", "")
			r.Header.Set(key, "null")
			check(t, r, 403)
		})
	}
	if out.Len() != 0 {
		t.Fatal("rejected request triggered an action")
	}
}

type brokenPipe struct {
	calls int
	err   error
}

func (b *brokenPipe) Write([]byte) (int, error) { b.calls++; return 1, b.err }

func TestBrokenParentStopsDispatch(t *testing.T) {
	for _, err := range []error{nil, io.ErrClosedPipe} {
		b := &brokenPipe{err: err}
		ticket := token()
		g := newGateway(endpoint, ticket, snap(t, initial), b, time.Now)
		session := exchange(t, g, ticket)
		for _, path := range []string{"/write", "/write", "/desk"} {
			if c, _ := g.execute(path, session); c != 503 {
				t.Fatal("ambiguous write did not stop service")
			}
		}
		select {
		case <-g.failed:
		default:
			t.Fatal("server loop not notified")
		}
		if b.calls != 1 {
			t.Fatal("retried broken pipe")
		}
	}
}
