// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"io"
	"net"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestTopicsGlobalLimits(t *testing.T) {
	probe := step{"pi", "probe", "", "verified", ""}
	var history []topicStep
	for _, n := range []int{1, 2, 1, 3, 4, 5, 1, 6, 3, 2, 1} {
		history = append(history, topicStep{n, probe})
	}
	first := topicFrame(11, history...)
	var out bytes.Buffer
	g, session := topicGateway(t, &out, first)
	bad := topicStep{7, probe}
	rejectedTurn(t, postTurn(g, session, bad.request(12), nil), 400)
	if _, err := decodeView([]byte(topicFrame(12, append(history, bad)...))); err != errView {
		t.Fatal("accepted seventh topic in restored history")
	}
	action := topicStep{6, probe}
	history = append(history, action)
	last := topicFrame(11, history...)
	if w := postTurn(g, session, action.request(12), nil); w.Code != 200 || !g.advance(snap(t, last)) {
		t.Fatal("twelfth action on topic six rejected")
	}
	rejectedTurn(t, postTurn(g, session, topicStep{1, probe}.request(13), nil), 409)
	if out.String() != action.request(12)+"\n" || string(g.desk.body) != last {
		t.Fatal("global turn limit not enforced across topics")
	}
	out.Reset()
	restored := topicFrame(12, history...)
	g, session = topicGateway(t, &out, restored)
	rejectedTurn(t, postTurn(g, session, action.request(13), nil), 409)
	if out.Len() != 0 || string(g.desk.body) != restored {
		t.Fatal("restarting reset the limit or replayed history")
	}
	if _, err := decodeView([]byte(topicFrame(13, append(history, action)...))); err != errView {
		t.Fatal("accepted thirteen restored actions")
	}
}

func TestTopicsCapacityAndBody(t *testing.T) {
	full := topicStep{1, step{"pi", "chat", strings.Repeat(`"`, 1024), "replied", strings.Repeat(`\`, 2048)}}
	history := make([]topicStep, 10, 12)
	for i := range history {
		history[i] = full
	}
	tail := topicStep{2, step{"pi", "chat", "末尾", "replied", ""}}
	pending := topicStep{3, step{"codex", "probe", "", "busy", ""}}
	room := 65536 - len(topicFrame(11, append(history, tail, pending)...))
	if room < 1 || room > 4096 {
		t.Fatal("invalid boundary fixture")
	}
	tail.reply = strings.Repeat(`\`, room/2) + strings.Repeat("x", room%2)
	history = append(history, tail)
	last := pending
	last.state = "failed"
	if len(topicFrame(11, append(history, pending)...)) != 65536 ||
		len(topicFrame(11, append(history, last)...)) <= 65536 {
		t.Fatal("fixture must fit busy but not failure")
	}
	var out bytes.Buffer
	first := topicFrame(11, history...)
	g, session := topicGateway(t, &out, first)
	rejectedTurn(t, postTurn(g, session, pending.request(12), nil), 409)
	if out.Len() != 0 || string(g.desk.body) != first {
		t.Fatal("gateway dispatched without room for failure")
	}
	g, session = topicGateway(t, &out, topicFrame(0))
	request := full.request(1)
	padded := request + strings.Repeat(" ", 8192-len(request))
	rejectedTurn(t, postTurn(g, session, padded+" ", nil), 400)
	tooLong := full
	tooLong.text += "x"
	rejectedTurn(t, postTurn(g, session, tooLong.request(1), nil), 400)
	if w := postTurn(g, session, padded, nil); w.Code != 200 || out.String() != request+"\n" {
		t.Fatal("invalid handling of 8192-byte request or 1024-byte text")
	}
	tooLong = full
	tooLong.reply += "x"
	if _, err := decodeView([]byte(topicFrame(0, tooLong))); err != errView {
		t.Fatal("accepted 2049-byte reply")
	}
	if !g.advance(snap(t, topicFrame(0, full))) {
		t.Fatal("2048-byte reply rejected")
	}
}

func TestTopicsRestartCapacity(t *testing.T) {
	failed := topicStep{3, step{"codex", "chat", "末轮", "failed", ""}}
	reply := topicStep{3, step{"codex", "chat", "末轮", "replied", "已收到"}}
	for _, tc := range []struct {
		name           string
		restored, size int
		last           topicStep
		status         int
		accept         bool
	}{
		{"failure cannot restart", 9, 65536, failed, 409, false},
		{"reply cannot restart", 0, 65536, reply, 200, false},
		{"failure fits exactly after restart", 0, 65535, failed, 200, true},
		{"reply fits exactly after restart", 9, 65535, reply, 200, true},
		{"restored already has two digits", 10, 65536, failed, 200, true},
		{"temporary requires no reservation", -1, 65536, failed, 200, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			history := make([]topicStep, 12)
			for i := range 10 {
				history[i] = topicStep{1, step{"pi", "chat", strings.Repeat(`"`, 1024), "replied", strings.Repeat(`\`, 2048)}}
			}
			history[10] = topicStep{2, step{"pi", "chat", "调整长度", "replied", ""}}
			history[11] = tc.last
			room := tc.size - len(topicFrame(tc.restored, history...))
			if room < 1 || room > 4096 {
				t.Fatal("invalid boundary fixture")
			}
			history[10].reply = strings.Repeat(`\`, room/2) + strings.Repeat("x", room%2)
			live := topicFrame(tc.restored, history...)
			restart := topicFrame(12, history...)
			if len(live) != tc.size || (tc.restored >= 0 && (len(restart) <= 65536) != tc.accept) {
				t.Fatal("fixture does not reach intended restart boundary")
			}
			var out bytes.Buffer
			start := max(0, tc.restored)
			g, session := topicGateway(t, &out, topicFrame(tc.restored, history[:start]...))
			for i := start; i < 11; i++ {
				if w := postTurn(g, session, history[i].request(i+1), nil); w.Code != 200 ||
					!g.advance(snap(t, topicFrame(tc.restored, history[:i+1]...))) {
					t.Fatal("could not populate history before the boundary")
				}
			}
			out.Reset()
			req := tc.last.request(12)
			w := postTurn(g, session, req, nil)
			if tc.status == 409 {
				rejectedTurn(t, w, 409)
				if out.Len() != 0 || string(g.desk.body) != topicFrame(tc.restored, history[:11]...) {
					t.Fatal("dispatched or changed history without room to restart")
				}
				return
			}
			if w.Code != 200 || out.String() != req+"\n" {
				t.Fatal("turn with a recoverable failure was not dispatched once")
			}
			if g.advance(snap(t, live)) != tc.accept {
				t.Fatal("terminal view did not respect the restart capacity")
			}
			if !tc.accept {
				if string(g.desk.body) != w.Body.String() {
					t.Fatal("unrecoverable reply replaced the pending view")
				}
				return
			}
			if string(g.desk.body) != live || (tc.restored >= 0 && !snap(t, restart).initial()) {
				t.Fatal("changed current restored count or rejected valid restart")
			}
		})
	}
}

func TestTopicsConcurrentTurns(t *testing.T) {
	a := topicStep{1, step{"pi", "probe", "", "verified", ""}}
	var out bytes.Buffer
	g, session := topicGateway(t, &out, topicFrame(1, a))
	type result struct {
		turn topicStep
		w    *httptest.ResponseRecorder
	}
	const n = 32
	results := make(chan result, n)
	start := make(chan struct{})
	for i := range n {
		go func() {
			turn := topicStep{1 + i%2, step{"pi", "chat", strings.Repeat("问", i+1), "replied", "答"}}
			<-start
			results <- result{turn, postTurn(g, session, turn.request(2), nil)}
		}()
	}
	close(start)
	var winner result
	for range n {
		r := <-results
		if r.w.Code != 200 {
			rejectedTurn(t, r.w, 409)
			continue
		}
		if winner.w != nil {
			t.Fatal("same global sequence dispatched on multiple topics")
		}
		winner = r
	}
	if winner.w == nil || out.String() != winner.turn.request(2)+"\n" ||
		!g.advance(snap(t, topicFrame(1, a, winner.turn))) {
		t.Fatal("winning turn missing or inconsistent with dispatch")
	}
}

func TestTopicsInvalidInitialFrameBeforePublication(t *testing.T) {
	a := topicStep{1, step{"pi", "probe", "", "verified", ""}}
	b := topicStep{2, a.step}
	for _, line := range []string{topicFrame(-1, a), topicFrame(0, a), topicFrame(1, a, b), topicFrame(1, b), topicFrame(2, a)} {
		dir := testDir(t)
		err := run(t.Context(), dir, strings.NewReader(line+"\n"), io.Discard, func() (net.Listener, error) {
			t.Fatal("listening before validating the restored count and topics")
			return nil, errService
		})
		if files, readErr := os.ReadDir(dir); err != errView || readErr != nil || len(files) != 0 {
			t.Fatal("invalid initial view not rejected before publication")
		}
	}
}

func TestTopicsTLSProtocolLocked(t *testing.T) {
	a := topicStep{1, step{"pi", "probe", "", "verified", ""}}
	for _, tc := range []struct{ name, first, req, next string }{
		{"v2 to v3", deskFrame(), a.step.request(1), topicFrame(0, a)},
		{"v3 to v2", topicFrame(0), a.request(1), deskFrame(a.step)},
		{"changed persistence", topicFrame(-1), a.request(1), topicFrame(0, a)},
		{"changed restored", topicFrame(0), a.request(1), topicFrame(1, a)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := startLabWithFrame(t, tc.first, nil)
			session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "", 200))
			h.request(t, "/turn", session, tc.req, 200)
			h.send(t, tc.next)
			h.wait(t, errView)
			if h.out.String() != tc.req+"\n" {
				t.Fatal("extra dispatch after incompatible completion")
			}
		})
	}
}
