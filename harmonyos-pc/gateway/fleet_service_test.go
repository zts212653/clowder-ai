// SPDX-License-Identifier: MIT
package main

import (
	"encoding/json/v2"
	"fmt"
	"strings"
	"testing"
)

// 按接口独立拼装模拟驱动和客户端的期望值，不使用网关的成员表或状态机。
const roster = "claude codex antigravity pi kimi opencode deepseek grok devin gemini copilot cursor qwen codebuddy trae codearts"

type step struct {
	id, op, text, state, reply string
}

func quoted(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic("无效测试字符串")
	}
	return string(b)
}

func (s step) request(seq int) string {
	return fmt.Sprintf(`{"seq":%d,"id":%s,"op":%s,"text":%s}`, seq, quoted(s.id), quoted(s.op), quoted(s.text))
}

func deskFrame(steps ...step) string {
	phase := "idle"
	states := map[string]string{"kimi": "absent"}
	var messages, members []string
	for i, s := range steps {
		if s.state == "busy" {
			phase = "busy"
		} else {
			states[s.id] = s.state
		}
		messages = append(messages, strings.TrimSuffix(s.request(i+1), "}")+
			`,"state":`+quoted(s.state)+`,"reply":`+quoted(s.reply)+"}")
	}
	for _, id := range strings.Fields(roster) {
		state := states[id]
		if state == "" {
			state = "found"
		}
		members = append(members, `{"id":`+quoted(id)+`,"state":`+quoted(state)+"}")
	}
	return fmt.Sprintf(`{"v":2,"phase":"%s","seq":%d,"members":[%s],"messages":[%s]}`,
		phase, len(steps), strings.Join(members, ","), strings.Join(messages, ","))
}

func busyFrame(history []step, next step) string {
	next.state, next.reply = "busy", ""
	return deskFrame(append(history[:len(history):len(history)], next)...)
}

func pairedFleet(t *testing.T) (*lab, string) {
	t.Helper()
	h := startLabWithFrame(t, deskFrame(), nil)
	session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "{}", 200))
	h.awaitDesk(t, session, deskFrame())
	return h, session
}

func TestFleetTLSFlow(t *testing.T) {
	h, session := pairedFleet(t)
	probe := step{"claude", "probe", "", "verified", ""}
	chat := step{"pi", "chat", "保留\t换行\n及引号 \"<> &\"\u2028\u2029", "replied", "收到\n第二行"}
	h.request(t, "/pair", h.bundle.Ticket, "", 401)
	h.request(t, "/turn", h.bundle.Ticket, probe.request(1), 401)
	h.request(t, "/turn", token(), probe.request(1), 401)
	h.request(t, "/turn", session, probe.request(2), 409)
	h.request(t, "/turn", session, step{id: "kimi", op: "probe"}.request(1), 409)
	for _, path := range []string{"/write", "/read", "/review"} {
		h.request(t, path, session, "", 409)
	}
	h.awaitDesk(t, session, deskFrame())
	var history []step
	var expected strings.Builder
	for i, s := range []step{probe, chat, {"claude", "chat", "再来一条", "auth", ""}} {
		body := s.request(i + 1)
		expected.WriteString(body + "\n")
		busy := busyFrame(history, s)
		if string(h.request(t, "/turn", session, body, 200)) != busy {
			t.Fatal("未立即返回完整忙碌视图")
		}
		h.request(t, "/turn", session, body, 409)
		h.request(t, "/turn", session, probe.request(i+2), 409)
		h.awaitDesk(t, session, busy)
		history = append(history, s)
		idle := deskFrame(history...)
		h.send(t, idle)
		h.awaitDesk(t, session, idle)
		h.request(t, "/turn", session, body, 409)
	}
	if string(h.request(t, "/revoke", session, "", 200)) != `{"v":1,"revoked":true}` {
		t.Fatal("撤销响应不符合配对协议")
	}
	h.request(t, "/turn", session, probe.request(4), 401)
	h.request(t, "/desk", session, "", 401)
	h.request(t, "/pair", h.bundle.Ticket, "", 401)
	h.parent.Close()
	h.wait(t, nil)
	if h.out.String() != expected.String() || strings.Count(h.out.String(), "\n") != 3 {
		t.Fatal("动作管道存在重复、转义异常、额外字段或多余输出")
	}
}

func TestFleetModeLocked(t *testing.T) {
	t.Run("旧模式拒绝成员请求及新帧", func(t *testing.T) {
		h := startLab(t)
		session := getSession(t, h.request(t, "/pair", h.bundle.Ticket, "", 200))
		h.request(t, "/turn", session, step{id: "pi", op: "probe"}.request(1), 409)
		h.awaitDesk(t, session, initial)
		h.send(t, deskFrame())
		h.wait(t, errView)
		if h.out.Len() != 0 {
			t.Fatal("跨模式派发")
		}
	})
	t.Run("成员模式拒绝旧帧", func(t *testing.T) {
		h, _ := pairedFleet(t)
		h.send(t, initial)
		h.wait(t, errView)
	})
	t.Run("未派发先收到结果", func(t *testing.T) {
		h, _ := pairedFleet(t)
		h.send(t, deskFrame(step{"claude", "probe", "", "verified", ""}))
		h.wait(t, errView)
	})
}

func TestFleetRevocationWhileBusy(t *testing.T) {
	h, session := pairedFleet(t)
	s := step{"codearts", "chat", "本轮", "blocked", ""}
	h.request(t, "/turn", session, s.request(1), 200)
	h.request(t, "/revoke", session, "", 200)
	h.request(t, "/turn", session, s.request(2), 401)
	h.send(t, deskFrame(s))
	h.request(t, "/desk", session, "", 401)
	h.request(t, "/turn", session, s.request(2), 401)
	h.request(t, "/revoke", session, "", 401)
	h.request(t, "/pair", h.bundle.Ticket, "", 401)
	h.parent.Close()
	h.wait(t, nil)
	if h.out.String() != s.request(1)+"\n" {
		t.Fatal("撤销后仍有新分派")
	}
}

func TestFleetBusyShutdown(t *testing.T) {
	for _, mode := range []string{"中断", "父进程关闭输入", "父进程返回截断帧"} {
		t.Run(mode, func(t *testing.T) {
			h, session := pairedFleet(t)
			action := step{id: "pi", op: "probe"}.request(1)
			h.request(t, "/turn", session, action, 200)
			var want error
			switch mode {
			case "中断":
				h.cancel()
			case "父进程关闭输入":
				h.parent.Close()
			default:
				if _, err := h.parent.Write([]byte("{")); err != nil {
					t.Fatal("写入截断帧失败")
				}
				h.parent.Close()
				want = errView
			}
			h.wait(t, want)
			if h.out.String() != action+"\n" {
				t.Fatal("停止时意外重发")
			}
		})
	}
}

func TestFleetHistoryViolationStopsLab(t *testing.T) {
	h, session := pairedFleet(t)
	first := step{"pi", "chat", "原文", "replied", "原回复"}
	second := step{"codex", "probe", "", "verified", ""}
	h.request(t, "/turn", session, first.request(1), 200)
	h.send(t, deskFrame(first))
	h.awaitDesk(t, session, deskFrame(first))
	h.request(t, "/turn", session, second.request(2), 200)
	first.reply = "被改写的回复"
	h.send(t, deskFrame(first, second))
	h.wait(t, errView)
	if h.out.String() != first.request(1)+"\n"+second.request(2)+"\n" {
		t.Fatal("无效结果引发额外派发")
	}
}
