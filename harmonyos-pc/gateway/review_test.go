// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"io"
	"slices"
	"strings"
	"testing"
	"time"
)

const twoTurns = `{"role":"user","text":"写"},{"role":"agent","text":"已写"},{"role":"user","text":"读"},{"role":"agent","text":"已读 sample-17"}`
const reviewTurn = `{"role":"user","text":"复核"},{"role":"reviewer","text":"复核 sample-17"}`
const reviewable = `{"v":1,"project":"访客簿","topic":"离线","phase":"reviewable","messages":[` + twoTurns + `],"source":"sample","proof":"sample-17"}`
const reviewed = `{"v":1,"project":"访客簿","topic":"离线","phase":"reviewed","messages":[` + twoTurns + `,` + reviewTurn + `],"source":"sample","proof":"sample-17"}`

func reviewPhase(phase string) string {
	return strings.Replace(reviewable, "reviewable", phase, 1)
}

func (h *lab) prepareReview(t *testing.T) string {
	t.Helper()
	h.request(t, "/review", h.bundle.Ticket, "", 401)
	session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "", 200))
	for _, step := range []struct{ path, reply string }{{"/write", written}, {"/read", reviewable}} {
		h.request(t, "/review", session, "", 409)
		h.request(t, step.path, session, "", 200)
		h.request(t, "/review", session, "", 409)
		h.send(t, step.reply)
		h.awaitDesk(t, session, step.reply)
	}
	return session
}

func TestTLSReviewFlow(t *testing.T) {
	for _, tc := range []struct{ name, body, result string }{
		{"success", "{}", reviewed},
		{"failure", `""`, reviewPhase("reviewFailed")},
		{"lock", "", strings.Replace(initial, "ready", "error", 1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := startLab(t)
			session := h.prepareReview(t)
			h.request(t, "/review", h.bundle.Ticket, "", 401)
			h.request(t, "/review", token(), "", 401)
			h.request(t, "/review?path=x", session, "", 400)
			h.request(t, "/review", session, `{"command":"x"}`, 400)
			h.awaitDesk(t, session, reviewable)
			if string(h.request(t, "/review", session, tc.body, 200)) != reviewPhase("reviewing") {
				t.Fatal("wrong immediate response")
			}
			h.awaitDesk(t, session, reviewPhase("reviewing"))
			h.request(t, "/review", session, "", 409)
			h.send(t, tc.result)
			h.awaitDesk(t, session, tc.result)
			for _, path := range []string{"/write", "/read", "/review"} {
				h.request(t, path, session, "", 409)
			}
			h.request(t, "/revoke", session, "", 200)
			h.request(t, "/desk", session, "", 401)
			h.request(t, "/review", session, "", 401)
			h.parent.Close()
			h.wait(t, nil)
			if h.out.String() != "write\nread\nreview\n" {
				t.Fatal("wrong action sequence")
			}
		})
	}
}

func TestReviewRevocation(t *testing.T) {
	for _, phase := range []string{"reviewable", "reviewing"} {
		t.Run(phase, func(t *testing.T) {
			h := startLab(t)
			session := h.prepareReview(t)
			want := "write\nread\n"
			if phase == "reviewing" {
				h.request(t, "/review", session, "", 200)
				want += "review\n"
			}
			h.request(t, "/revoke", session, "", 200)
			if phase == "reviewing" {
				h.send(t, reviewed)
			}
			h.request(t, "/desk", session, "", 401)
			h.request(t, "/review", session, "", 401)
			h.request(t, "/pair", h.bundle.Ticket, "", 401)
			h.parent.Close()
			h.wait(t, nil)
			if h.out.String() != want {
				t.Fatal("revoked action reached parent")
			}
		})
	}
}

func pairedForReview(t *testing.T, out io.Writer, now func() time.Time) (*gateway, string) {
	t.Helper()
	ticket := token()
	g := newGateway(endpoint, ticket, snap(t, initial), out, now)
	session := exchange(t, g, ticket)
	for _, step := range []struct{ path, reply string }{{"/write", written}, {"/read", reviewable}} {
		if code, _ := g.execute(step.path, session); code != 200 || !g.advance(snap(t, step.reply)) {
			t.Fatal("cannot reach reviewable")
		}
	}
	return g, session
}

func TestConcurrentReview(t *testing.T) {
	var out bytes.Buffer
	g, session := pairedForReview(t, &out, time.Now)
	response := raceCalls(t, g, "/review", session, 409)
	if !g.advance(snap(t, reviewed)) || out.String() != "write\nread\nreview\n" {
		t.Fatal("wrong review dispatch or completion")
	}
	if string(response) != reviewPhase("reviewing") {
		t.Fatal("reviewing did not retain the completed turns")
	}
}

func TestReviewSessionExpires(t *testing.T) {
	var out bytes.Buffer
	now := time.Now()
	g, session := pairedForReview(t, &out, func() time.Time { return now })
	now = now.Add(30 * time.Minute)
	for _, path := range []string{"/desk", "/review"} {
		if c, b := g.execute(path, session); c != 401 || len(b) != 0 {
			t.Fatal("expired session still active")
		}
	}
	if out.String() != "write\nread\n" {
		t.Fatal("dispatched after expiry")
	}
}

func TestReviewPipeFailure(t *testing.T) {
	for _, err := range []error{nil, io.ErrClosedPipe} {
		g, session := pairedForReview(t, io.Discard, time.Now)
		b := &brokenPipe{err: err}
		g.out = b
		for _, path := range []string{"/review", "/review", "/desk"} {
			if c, body := g.execute(path, session); c != 503 || len(body) != 0 {
				t.Fatal("served stale data after ambiguous dispatch")
			}
		}
		if b.calls != 1 || g.advance(snap(t, reviewed)) {
			t.Fatal("retried or accepted reply after pipe failure")
		}
	}
}

func TestReviewParentTransitions(t *testing.T) {
	failure := reviewPhase("reviewFailed")
	lock := strings.Replace(initial, "ready", "error", 1)
	replies := []string{initial, written, done, lock, reviewable, reviewed, failure}
	for _, tc := range []struct {
		line, phase string
		allowed     []string
	}{
		{initial, "ready", []string{"error"}},
		{initial, "writing", []string{"written", "error"}},
		{written, "written", []string{"error"}},
		{written, "reading", []string{"done", "reviewable", "error"}},
		{reviewable, "reviewable", []string{"error"}},
		{reviewable, "reviewing", []string{"reviewed", "reviewFailed", "error"}},
		{reviewed, "reviewed", nil},
		{failure, "reviewFailed", nil},
		{done, "done", nil},
		{lock, "error", nil},
	} {
		prev := snap(t, tc.line).data
		prev.Phase = tc.phase
		for _, line := range replies {
			next := snap(t, line).data
			if canAdvance(prev, next) != slices.Contains(tc.allowed, next.Phase) {
				t.Errorf("unexpected parent transition %s to %s", prev.Phase, next.Phase)
			}
		}
	}
}

func TestReviewContinuity(t *testing.T) {
	for _, line := range []string{reviewable, reviewed, reviewPhase("reviewFailed")} {
		next := snap(t, line).data
		prev := snap(t, reviewable).data
		prev.Phase = "reviewing"
		if next.Phase == "reviewable" {
			prev = snap(t, written).data
			prev.Phase = "reading"
		}
		t.Run(next.Phase, func(t *testing.T) {
			for _, field := range []*string{prev.Project, prev.Topic, prev.Source, prev.Proof} {
				original := *field
				*field = "changed"
				if canAdvance(prev, next) {
					t.Error("parent could replace an existing field")
				}
				*field = original
			}
			for i := range prev.Messages {
				text := next.Messages[i].Text
				original := *text
				*text = "changed"
				if canAdvance(prev, next) {
					t.Errorf("parent could replace message %d", i)
				}
				*text = original
			}
			prev.Messages = prev.Messages[:1]
			if canAdvance(prev, next) {
				t.Error("incomplete prior turn accepted")
			}
		})
	}
}

func TestInvalidReviewStopsLab(t *testing.T) {
	h := startLab(t)
	session := h.prepareReview(t)
	h.request(t, "/review", session, "", 200)
	// The new reply is internally well formed, but rewrites a previous turn.
	h.send(t, strings.Replace(reviewed, "已写", "改写", 1))
	h.wait(t, errView)
	if h.out.String() != "write\nread\nreview\n" {
		t.Fatal("unexpected output on invalid completion")
	}
}
