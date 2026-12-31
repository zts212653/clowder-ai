// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"io"
	"net"
	"os"
	"strings"
	"testing"
	"time"
)

func TestFleetInitialFrameBeforePublication(t *testing.T) {
	first := deskFrame()
	replace := func(a, b string) string { return strings.Replace(first, a, b, 1) }
	for name, line := range map[string]string{
		"旧历史":   deskFrame(step{"pi", "probe", "", "verified", ""}),
		"父进程忙碌": busyFrame(nil, step{id: "pi", op: "probe"}),
		"无消息数组": replace(`,"messages":[]`, ""), "空值数组": replace("[]", "null"),
		"无序号": replace(`"seq":0,`, ""), "空值序号": replace(`"seq":0`, `"seq":null`),
		"序号错误": replace(`"seq":0`, `"seq":1`), "未知版本": replace(`"v":2`, `"v":3`),
		"字段大小写": replace("members", "Members"), "重复字段": replace(`"v":2`, `"v":2,"v":2`),
		"未知字段":  replace(`"v":2`, `"v":2,"extra":false`),
		"初态已认证": replace("found", "verified"), "初态未知": replace("found", "unknown"),
		"缺少成员": replace(`{"id":"claude","state":"found"},`, ""),
		"额外成员": replace(`"members":[`, `"members":[{"id":"pi","state":"found"},`),
		"成员重复": replace("codex", "claude"), "成员未知": replace("gemini", "other"),
		"成员乱序":   strings.NewReplacer("codex", "claude", "claude", "codex").Replace(first),
		"成员字段额外": replace(`"id"`, `"path":"x","id"`),
		"成员字段重复": replace(`"id"`, `"\u0069d":"claude","id"`),
		"无效编码":   replace("claude", "\xff"), "多余回车": first + "\r",
		"额外对象": first + "{}", "超长行": first + strings.Repeat(" ", maxView-len(first)+1),
	} {
		t.Run(name, func(t *testing.T) {
			dir := testDir(t)
			err := run(t.Context(), dir, strings.NewReader(line+"\n"), io.Discard, func() (net.Listener, error) {
				t.Fatal("无效初态触发监听")
				return nil, errService
			})
			files, readErr := os.ReadDir(dir)
			if err != errView || readErr != nil || len(files) != 0 {
				t.Fatal("无效初态未在发布前被拒绝")
			}
		})
	}
}

func TestFleetResultValidation(t *testing.T) {
	for _, op := range []string{"probe", "chat"} {
		for _, state := range []string{"verified", "replied", "failed", "auth", "blocked", "found", "absent", "busy", "other"} {
			t.Run(op+"_"+state, func(t *testing.T) {
				s := step{id: "pi", op: op, state: state}
				if op == "chat" {
					s.text = "问题"
				}
				if state == "replied" {
					s.reply = "结果"
				}
				allowed := (state == "verified" && op == "probe") || (state == "replied" && op == "chat") ||
					state == "failed" || state == "auth" || state == "blocked"
				_, err := decodeView([]byte(deskFrame(s)))
				if allowed != (err == nil) {
					t.Fatal("结果与操作不匹配")
				}
				if state != "replied" {
					s.reply = "不应回传的附加数据"
					if _, err := decodeView([]byte(deskFrame(s))); err == nil {
						t.Fatal("非回复状态允许了正文")
					}
				}
			})
		}
	}
	s := step{"pi", "chat", "问题", "replied", "结果"}
	frame := deskFrame(s)
	replace := func(a, b string) string { return strings.Replace(frame, a, b, 1) }
	for name, line := range map[string]string{
		"结果为空": replace("结果", ""), "空白回复": replace("结果", `\n\t　`),
		"控制字符": replace("结果", `x\r`), "删除符": replace("结果", `x\u007f`),
		"超长中文回复": replace("结果", strings.Repeat("回", 683)),
		"正文超长":   replace("问题", strings.Repeat("x", 1025)),
		"缺少回复":   replace(`,"reply":"结果"`, ""), "空值回复": replace(`"结果"`, "null"),
		"回复键重复": replace(`"reply"`, `"reply":"","reply"`), "新增字段": replace(`"reply"`, `"data":1,"reply"`),
		"消息序号错误":  replace(`"messages":[{"seq":1`, `"messages":[{"seq":2`),
		"成员结果不同步": replace("replied", "verified"), "未知动作": replace("chat", "exec"),
		"忙碌混在历史中": strings.Replace(frame, `"state":"replied","reply":"结果"`, `"state":"busy","reply":""`, 1),
		"超过十二轮":   deskFrame(append(repeatSteps(s, 12), s)...),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeView([]byte(line)); err != errView {
				t.Fatal("非法结果被接受")
			}
		})
	}
}

func repeatSteps(s step, n int) []step {
	steps := make([]step, n)
	for i := range steps {
		steps[i] = s
	}
	return steps
}

func submitStep(t *testing.T, g *gateway, session string, history []step, s step) []step {
	t.Helper()
	w := postTurn(g, session, s.request(len(history)+1), nil)
	if w.Code != 200 || w.Body.String() != busyFrame(history, s) {
		t.Fatal("未完整保留忙碌视图")
	}
	history = append(history, s)
	idle := deskFrame(history...)
	if !g.advance(snap(t, idle)) || string(g.desk.body) != idle {
		t.Fatal("未接收或未完整保留结果")
	}
	return history
}

func TestFleetOnlyOutstandingResultMayChange(t *testing.T) {
	var out bytes.Buffer
	g, session := fleetGateway(t, &out, time.Now)
	a := step{"pi", "chat", "第一问", "replied", "第一答"}
	b := step{"pi", "probe", "", "verified", ""}
	c := step{"codex", "chat", "第二问", "replied", "第二答"}
	history := submitStep(t, g, session, nil, a)
	history = submitStep(t, g, session, history, b)
	busy := busyFrame(history, c)
	if w := postTurn(g, session, c.request(3), nil); w.Code != 200 || w.Body.String() != busy {
		t.Fatal("缺少本轮请求")
	}
	valid := deskFrame(a, b, c)
	for name, frame := range map[string]string{
		"覆盖旧问题": strings.Replace(valid, "第一问", "改写", 1),
		"覆盖旧回复": strings.Replace(valid, "第一答", "改写", 1),
		"改旧状态":  deskFrame(step{"pi", "chat", "第一问", "failed", ""}, b, c),
		"改旧成员":  deskFrame(step{"claude", "chat", "第一问", "replied", "第一答"}, b, c),
		"交换旧消息": deskFrame(b, a, c), "删除旧消息": deskFrame(b, c),
		"追加未请求的消息": deskFrame(a, b, c, a), "重放": deskFrame(a, b),
		"替换本轮正文": strings.Replace(valid, "第二问", "改写", 1),
		"替换本轮动作": deskFrame(a, b, step{"codex", "probe", "", "verified", ""}),
		"替换本轮成员": deskFrame(a, b, step{"gemini", "chat", "第二问", "replied", "第二答"}),
		"改其他成员":  strings.Replace(valid, "absent", "found", 1),
		"切换旧版":   initial,
	} {
		t.Run(name, func(t *testing.T) {
			if g.advance(snap(t, frame)) || string(g.desk.body) != busy {
				t.Fatal("接受了未授权修改或污染了忙碌视图")
			}
		})
	}
	equivalent := strings.Replace(valid, "第一问", `\u7b2c一问`, 1)
	equivalent = strings.Replace(equivalent, `"v":2,"phase":"idle"`, `"phase":"idle","v":2`, 1)
	if !g.advance(snap(t, equivalent)) || string(g.desk.body) != valid || g.advance(snap(t, valid)) {
		t.Fatal("未正确处理等价编码或重复回执")
	}
	if out.String() != a.request(1)+"\n"+b.request(2)+"\n"+c.request(3)+"\n" {
		t.Fatal("历史校验触发额外分派")
	}
}
