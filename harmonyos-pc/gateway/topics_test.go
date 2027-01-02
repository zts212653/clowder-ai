// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"
)

type topicStep struct {
	topic int
	step
}

func (s topicStep) request(seq int) string {
	return strings.Replace(s.step.request(seq), `"id":`, fmt.Sprintf(`"topic":%d,"id":`, s.topic), 1)
}

// Reuse the independent v2 fixtures for member states, adding the v3 wire fields.
func topicFrame(restored int, turns ...topicStep) string {
	steps := make([]step, len(turns))
	for i, turn := range turns {
		steps[i] = turn.step
	}
	line := strings.Replace(deskFrame(steps...), `"v":2`, `"v":3`, 1)
	line = strings.Replace(line, `"members":`, fmt.Sprintf(`"restored":%d,"members":`, restored), 1)
	for i, turn := range turns {
		before := strings.TrimSuffix(turn.step.request(i+1), "}")
		after := strings.TrimSuffix(turn.request(i+1), "}")
		line = strings.Replace(line, before, after, 1)
	}
	return line
}

func topicGateway(t *testing.T, out *bytes.Buffer, first string) (*gateway, string) {
	t.Helper()
	s := snap(t, first)
	if !s.initial() {
		t.Fatal("valid v3 initial frame rejected")
	}
	ticket := token()
	g := newGateway(endpoint, ticket, s, out, time.Now)
	return g, exchange(t, g, ticket)
}

func TestTopicsTLSResume(t *testing.T) {
	a := topicStep{1, step{"pi", "chat", "第一问", "replied", "第一答"}}
	b := topicStep{2, step{"codex", "probe", "", "verified", ""}}
	first := topicFrame(2, a, b)
	h := startLabWithFrame(t, first, nil)
	session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "{}", 200))
	h.awaitDesk(t, session, first)
	h.request(t, "/turn", session, a.request(2), 409)
	h.request(t, "/turn", session, topicStep{4, a.step}.request(3), 409)
	for _, path := range []string{"/write", "/read", "/review"} {
		h.request(t, path, session, "", 409)
	}
	history := []topicStep{a, b}
	var sent strings.Builder
	for _, turn := range []topicStep{{1, step{"pi", "probe", "", "blocked", ""}}, {3, step{"pi", "chat", "新话题\n", "replied", "收到"}}, b} {
		req := turn.request(len(history) + 1)
		sent.WriteString(req + "\n")
		pending := turn
		pending.state, pending.reply = "busy", ""
		busy := topicFrame(2, append(history, pending)...)
		if string(h.request(t, "/turn", session, req, 200)) != busy {
			t.Fatal("busy response lost topic, restored count or prior data")
		}
		h.awaitDesk(t, session, busy)
		h.request(t, "/turn", session, req, 409)
		history = append(history, turn)
		idle := topicFrame(2, history...)
		h.send(t, idle)
		h.awaitDesk(t, session, idle)
	}
	h.request(t, "/revoke", session, "", 200)
	h.request(t, "/turn", session, b.request(6), 401)
	h.parent.Close()
	h.wait(t, nil)
	if h.out.String() != sent.String() {
		t.Fatal("unexpected dispatch, replay or missing topic")
	}
}

func TestTopicsWindowText(t *testing.T) {
	for _, bad := range []string{"a\u202eb", "x\u2066", "\ufeff", "-----BEGIN CERTIFICATE-----"} {
		entry := topicStep{1, step{"pi", "chat", bad, "replied", "ok"}}
		if _, err := decodeFleet([]byte(topicFrame(1, entry))); err == nil {
			t.Errorf("accepted unrenderable user message %q", bad)
		}
		reply := topicStep{1, step{"pi", "chat", "ok", "replied", bad}}
		if _, err := decodeFleet([]byte(topicFrame(1, reply))); err == nil {
			t.Errorf("accepted unrenderable answer %q", bad)
		}
	}
}

func TestTopicsRequestShape(t *testing.T) {
	a := topicStep{1, step{"pi", "probe", "", "verified", ""}}
	for _, restored := range []int{-1, 0} {
		var out bytes.Buffer
		first := topicFrame(restored)
		g, session := topicGateway(t, &out, first)
		request := a.request(1)
		badTopic := func(value string) string { return strings.Replace(request, `"topic":1`, `"topic":`+value, 1) }
		for _, body := range []string{
			a.step.request(1), badTopic("null"), badTopic("0"), badTopic("-1"), badTopic("7"),
			badTopic("1.0"), badTopic("1e0"), badTopic(`"1"`), badTopic("true"), badTopic("[]"),
			badTopic(`1,"\u0074opic":1`), badTopic(`1,"restored":0`), badTopic(`1,"v":3`),
			strings.Replace(request, "topic", "Topic", 1),
		} {
			rejectedTurn(t, postTurn(g, session, body, nil), 400)
		}
		rejectedTurn(t, postTurn(g, session, badTopic("2"), nil), 409)
		rejectedTurn(t, postTurn(g, session, a.request(2), nil), 409)
		if out.Len() != 0 || string(g.desk.body) != first {
			t.Fatal("invalid turn changed the desk or dispatched")
		}
		shuffled := `{"id":"pi","text":"","op":"probe","topic":1,"seq":1}`
		if w := postTurn(g, session, shuffled, nil); w.Code != 200 || out.String() != request+"\n" ||
			!g.advance(snap(t, topicFrame(restored, a))) {
			t.Fatal("wire fields not preserved across the first turn")
		}
	}
}

func TestTopicsRestoreRules(t *testing.T) {
	a := topicStep{1, step{"pi", "chat", "问题", "replied", "结果"}}
	b := topicStep{2, step{"codex", "probe", "", "verified", ""}}
	frame := topicFrame(2, a, b)
	replace := func(old, next string) string { return strings.Replace(frame, old, next, 1) }
	for name, line := range map[string]string{
		"missing restored": replace(`"restored":2,`, ""), "missing topic": replace(`"topic":1,`, ""),
		"missing version": replace(`"v":3,`, ""), "null version": replace(`"v":3`, `"v":null`),
		"version as decimal": replace(`"v":3`, `"v":3.0`), "version as string": replace(`"v":3`, `"v":"3"`),
		"version repeated": replace(`"v":3`, `"v":3,"\u0076":3`),
		"first skipped":    topicFrame(1, b), "gap": topicFrame(2, a, topicStep{3, b.step}),
		"negative": topicFrame(-2), "too many": topicFrame(13), "more than seq": topicFrame(3, a, b),
		"wrong version": replace(`"v":3`, `"v":4`), "changed case": replace("restored", "Restored"),
		"unknown field": replace(`"v":3`, `"v":3,"extra":null`), "bad member": replace("verified", "found"),
		"busy": replace("idle", "busy"), "busy history": replace(`"state":"verified","reply"`, `"state":"busy","reply"`),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeView([]byte(line)); err != errView {
				t.Fatal("invalid v3 frame accepted")
			}
		})
	}
	for _, value := range []string{"null", "true", `"2"`, "2.0", "2e0", "{}", "[]", strings.Repeat("9", 50), `2,"restored":2`} {
		if _, err := decodeView([]byte(replace(`"restored":2`, `"restored":`+value))); err != errView {
			t.Fatal("malformed restored accepted")
		}
	}
	for _, value := range []string{"null", "-1", "0", "7", "true", `"1"`, "1.0", "1e0", "{}", "[]", strings.Repeat("9", 50), `1,"topic":1`} {
		if _, err := decodeView([]byte(replace(`"topic":1`, `"topic":`+value))); err != errView {
			t.Fatal("malformed topic accepted")
		}
	}
	for _, restored := range []int{-1, 0, 1} {
		if snap(t, topicFrame(restored, a, b)).initial() {
			t.Fatal("initial frame accepted more history than declared")
		}
	}
}

func TestTopicsNoRetrofit(t *testing.T) {
	a := topicStep{1, step{"pi", "probe", "", "verified", ""}}
	v2 := deskFrame(a.step)
	var out bytes.Buffer
	g, session := fleetGateway(t, &out, time.Now)
	for _, value := range []string{"null", "0", "1"} {
		for _, frame := range []string{
			strings.Replace(initial, `"v":1`, `"v":1,"restored":`+value, 1),
			strings.Replace(v2, `"v":2`, `"v":2,"restored":`+value, 1),
			strings.Replace(v2, `"op":`, `"topic":`+value+`,"op":`, 1),
		} {
			if _, err := decodeView([]byte(frame)); err != errView {
				t.Fatal("older protocol accepted a v3 field")
			}
		}
		rejectedTurn(t, postTurn(g, session, strings.Replace(a.request(1), `"topic":1`, `"topic":`+value, 1), nil), 400)
	}
	if out.Len() != 0 {
		t.Fatal("older protocol dispatched a v3 turn")
	}
}

func TestTopicsLegacyRejectsUnknownFieldBeforeExchange(t *testing.T) {
	a := topicStep{1, step{"pi", "probe", "", "verified", ""}}
	for _, first := range []string{initial, deskFrame()} {
		var out bytes.Buffer
		ticket := token()
		g := newGateway(endpoint, ticket, snap(t, first), &out, time.Now)
		// The old parser rejects all unknown /turn fields during body validation.
		rejectedTurn(t, postTurn(g, ticket, a.request(1), nil), 400)
		rejectedTurn(t, postTurn(g, ticket, a.step.request(1), nil), 401)
		session := exchange(t, g, ticket)
		rejectedTurn(t, postTurn(g, session, a.request(1), nil), 400)
		if out.Len() != 0 {
			t.Fatal("legacy protocol dispatched v3 fields")
		}
	}
}

func TestTopicsImmutableHistory(t *testing.T) {
	a := topicStep{1, step{"pi", "chat", "问题", "replied", "结果"}}
	b := topicStep{2, step{"codex", "probe", "", "verified", ""}}
	c := topicStep{1, step{"codex", "probe", "", "failed", ""}}
	var out bytes.Buffer
	g, session := topicGateway(t, &out, topicFrame(2, a, b))
	w := postTurn(g, session, c.request(3), nil)
	if w.Code != 200 {
		t.Fatal("cannot continue restored topic")
	}
	valid := topicFrame(2, a, b, c)
	for _, frame := range []string{
		initial, deskFrame(a.step, b.step, c.step), topicFrame(-1, a, b, c), topicFrame(1, a, b, c),
		topicFrame(3, a, b, c), topicFrame(2, a, topicStep{1, b.step}, c),
		topicFrame(2, a, b, topicStep{2, c.step}), strings.Replace(valid, "结果", "改写", 1),
	} {
		if g.advance(snap(t, frame)) || string(g.desk.body) != w.Body.String() {
			t.Fatal("accepted changed version, restored count, topic or history")
		}
	}
	if !g.advance(snap(t, valid)) || g.advance(snap(t, valid)) || out.String() != c.request(3)+"\n" {
		t.Fatal("expected only the requested completion once")
	}
}
