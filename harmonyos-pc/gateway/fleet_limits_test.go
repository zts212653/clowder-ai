// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestFleetTLSFullHistory(t *testing.T) {
	h, session := pairedFleet(t)
	var history []step
	var want strings.Builder
	// 每轮正文 1024 字节、回复 2048 字节，前十一轮可触发可选的 HTML/JS 转义。
	const chars = "&<>\u2028\u2029"
	text := func(n int) string {
		return strings.Repeat(chars, n/len(chars)) + strings.Repeat("&", n%len(chars))
	}
	ids := strings.Fields(roster)
	for i := range 12 {
		s := step{ids[i], "chat", text(1024), "replied", text(2048)}
		if s.id == "kimi" {
			s.id = "codearts"
		}
		if i == 11 {
			s.text, s.reply = strings.Repeat("问", 341)+"a", strings.Repeat("答", 682)+"ab"
		}
		action := s.request(i + 1)
		want.WriteString(action + "\n")
		busy := h.request(t, "/turn", session, action, 200)
		if string(busy) != busyFrame(history, s) || !bytes.Contains(busy, []byte(chars)) {
			t.Fatal("视图中的历史丢失或正文被过度转义")
		}
		history = append(history, s)
		idle := deskFrame(history...)
		h.send(t, idle)
		h.awaitDesk(t, session, idle)
	}
	h.request(t, "/turn", session, step{id: "claude", op: "probe"}.request(13), 409)
	h.awaitDesk(t, session, deskFrame(history...))
	h.parent.Close()
	h.wait(t, nil)
	if h.out.String() != want.String() || strings.Count(want.String(), "\n") != 12 {
		t.Fatal("满十二轮后仍分派或管道报文发生变化")
	}
}

func TestFleetViewCapacity(t *testing.T) {
	for _, mode := range []string{"终态刚好满", "忙碌能放下但失败结果超限"} {
		t.Run(mode, func(t *testing.T) {
			var out bytes.Buffer
			g, session := fleetGateway(t, &out, time.Now)
			var history []step
			full := step{"pi", "chat", strings.Repeat(`"`, 1024), "replied", strings.Repeat(`\`, 2048)}
			for range 10 {
				history = submitStep(t, g, session, history, full)
			}
			tail := step{"pi", "chat", "x", "replied", ""}
			next := step{"codex", "probe", "", "failed", ""}
			projection := func(history []step) string {
				if mode == "终态刚好满" {
					return deskFrame(history...)
				}
				return busyFrame(history, next)
			}
			room := 65536 - len(projection(append(history, tail)))
			if room < 1 || room > 4096 {
				t.Fatal("测试视图容量预估错误")
			}
			tail.reply = strings.Repeat(`\`, room/2) + strings.Repeat("x", room%2)
			history = submitStep(t, g, session, history, tail)
			frame := projection(history)
			if len(frame) != 65536 || len(deskFrame(append(history, next)...)) <= 65536 {
				t.Fatal("未触及预定视图边界")
			}
			if _, err := decodeView([]byte(deskFrame(append(history, next)...))); err != errView {
				t.Fatal("未拒绝超过字节上限的完整视图")
			}
			size := out.Len()
			rejectedTurn(t, postTurn(g, session, next.request(12), nil), 409)
			if out.Len() != size || string(g.desk.body) != deskFrame(history...) {
				t.Fatal("容量不足时丢弃了历史或向管道写入了动作")
			}
		})
	}
}

func TestFleetAllMemberIDs(t *testing.T) {
	for _, id := range strings.Fields(roster) {
		t.Run(id, func(t *testing.T) {
			var out bytes.Buffer
			g, session := fleetGateway(t, &out, time.Now)
			s := step{id, "probe", "", "verified", ""}
			if id == "kimi" {
				// 默认模拟扫描将 kimi 标为 absent，本例单独设置为 found。
				g.desk = snap(t, strings.Replace(deskFrame(), "absent", "found", 1))
			}
			w := postTurn(g, session, s.request(1), nil)
			if w.Code != 200 || out.String() != s.request(1)+"\n" || !g.advance(snap(t, deskFrame(s))) {
				t.Fatal("合法成员派发或回执失败")
			}
		})
	}
}
