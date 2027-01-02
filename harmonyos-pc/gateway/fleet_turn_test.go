// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func fleetGateway(t *testing.T, out io.Writer, now func() time.Time) (*gateway, string) {
	t.Helper()
	ticket := token()
	g := newGateway(endpoint, ticket, snap(t, deskFrame()), out, now)
	return g, exchange(t, g, ticket)
}

// 直接驱动真实处理器，不为畸形输入开启网络连接。
func postTurn(g *gateway, session, body string, edit func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/turn", strings.NewReader(body))
	r.Host, r.RemoteAddr = endpoint, "127.0.0.1:1234"
	r.TLS = &tls.ConnectionState{Version: tls.VersionTLS13}
	r.Header.Set("Authorization", "Bearer "+session)
	r.Header.Set("Content-Type", "application/json")
	if edit != nil {
		edit(r)
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	return w
}

func rejectedTurn(t *testing.T, w *httptest.ResponseRecorder, want int) {
	t.Helper()
	if w.Code != want || w.Body.String() != `{"v":1,"error":true}` ||
		w.Header().Get("Location") != "" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("未安全拒绝请求，状态码 %d，期望 %d", w.Code, want)
	}
}

func TestFleetTurnRequestBoundary(t *testing.T) {
	var out bytes.Buffer
	g, session := fleetGateway(t, &out, time.Now)
	probe := step{id: "pi", op: "probe"}.request(1)
	chat := func(text string) string { return step{id: "pi", op: "chat", text: text}.request(1) }
	replace := func(old, value string) string { return strings.Replace(probe, old, value, 1) }
	padded := probe + strings.Repeat(" ", 8192-len(probe))
	for name, body := range map[string]string{
		"空请求": "", "空对象": "{}", "多值": probe + probe, "数组": "[" + probe + "]",
		"大小写": replace(`"seq"`, `"Seq"`), "缺少序号": replace(`"seq":1,`, ""),
		"空序号": replace(`"seq":1`, `"seq":null`), "字符串序号": replace("1", `"1"`),
		"小数序号": replace("1", "1.5"), "数值溢出": replace("1", strings.Repeat("9", 32)),
		"缺少编号": replace(`"id":"pi",`, ""), "未知编号": replace("pi", "unknown"),
		"缺少动作": replace(`"op":"probe",`, ""), "未知动作": replace("probe", "run"),
		"缺少正文": replace(`,"text":""`, ""), "空值正文": replace(`""`, "null"),
		"重复键":     replace(`"id"`, `"id":"pi","id"`),
		"等价转义重复键": replace(`"id"`, `"id":"pi","\u0069d"`),
		"命令":      replace("}", `,"command":"x"}`), "额外选项": replace("}", `,"args":[]}`),
		"路径": replace("}", `,"path":"x"}`), "工具": replace("}", `,"tools":[]}`),
		"地址": replace("}", `,"url":"x"}`), "伪造结果": replace("}", `,"state":"verified"}`),
		"探测带正文": replace(`""`, `" "`), "空聊天": chat(""), "全空白": chat(" \n\t\u3000"),
		"超长中文": chat(strings.Repeat("中", 341) + "ab"), "坏编码": replace("pi", "\xff"),
		"孤立代理项": replace("pi", `\ud800`), "请求超限": padded + " ",
	} {
		t.Run(name, func(t *testing.T) { rejectedTurn(t, postTurn(g, session, body, nil), 400) })
	}
	for i := 0; i < 128; i++ {
		if (i < 32 && i != '\t' && i != '\n') || i == 127 {
			rejectedTurn(t, postTurn(g, session, chat("a"+string(rune(i))), nil), 400)
		}
	}
	for _, tc := range []struct {
		name string
		want int
		edit func(*http.Request)
	}{
		{"无身份", 401, func(r *http.Request) { r.Header.Del("Authorization") }},
		{"双身份", 401, func(r *http.Request) { r.Header.Add("Authorization", "Bearer "+session) }},
		{"无类型", 400, func(r *http.Request) { r.Header.Del("Content-Type") }},
		{"双类型", 400, func(r *http.Request) { r.Header.Add("Content-Type", "application/json") }},
		{"其他类型", 400, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }},
		{"类型额外参数", 400, func(r *http.Request) { r.Header.Set("Content-Type", "application/json;x=y") }},
		{"携带尾头", 400, func(r *http.Request) { r.Trailer = http.Header{"X-Extra": {"x"}} }},
		{"明文", 403, func(r *http.Request) { r.TLS = nil }},
		{"代理", 403, func(r *http.Request) { r.Header.Set("X-Forwarded-For", "127.0.0.1") }},
		{"浏览器", 403, func(r *http.Request) { r.Header.Set("Origin", "null") }},
		{"GET", 405, func(r *http.Request) { r.Method = "GET" }},
		{"查询", 400, func(r *http.Request) { r.RequestURI += "?extra" }},
		{"编码路径", 400, func(r *http.Request) { r.RequestURI = "/tu%72n" }},
	} {
		t.Run(tc.name, func(t *testing.T) { rejectedTurn(t, postTurn(g, session, probe, tc.edit), tc.want) })
	}
	unknownLength := func(r *http.Request) { r.ContentLength = -1 }
	rejectedTurn(t, postTurn(g, session, padded+" ", unknownLength), 400)
	for _, seq := range []int{-1, 0, 2, 13} {
		rejectedTurn(t, postTurn(g, session, step{id: "pi", op: "probe"}.request(seq), nil), 409)
	}
	if out.Len() != 0 || string(g.desk.body) != deskFrame() {
		t.Fatal("拒绝请求后视图或管道发生变化")
	}
	if w := postTurn(g, session, padded, unknownLength); w.Code != 200 || out.String() != probe+"\n" {
		t.Fatal("拒绝恰好 8192 字节的请求或转发了原始帧")
	}
}

func TestFleetConcurrentTurns(t *testing.T) {
	var out bytes.Buffer
	g, session := fleetGateway(t, &out, time.Now)
	const n = 64
	type result struct {
		s step
		w *httptest.ResponseRecorder
	}
	start := make(chan struct{})
	results := make(chan result, n)
	for i := range n {
		go func() {
			s := step{"pi", "chat", fmt.Sprintf("并发请求 %d", i), "replied", "收到"}
			<-start
			results <- result{s, postTurn(g, session, s.request(1), nil)}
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
			t.Fatal("同一序号出现多个成功响应")
		}
		winner = r
	}
	if winner.w == nil || out.String() != winner.s.request(1)+"\n" ||
		!g.advance(snap(t, deskFrame(winner.s))) || winner.w.Body.String() != busyFrame(nil, winner.s) {
		t.Fatal("并发请求、管道与结果不一致")
	}
	rejectedTurn(t, postTurn(g, session, winner.s.request(1), nil), 409)
	if out.String() != winner.s.request(1)+"\n" {
		t.Fatal("完成后重发了同一请求")
	}
}

func TestFleetRevokeDuringUpload(t *testing.T) {
	var out bytes.Buffer
	g, session := fleetGateway(t, &out, time.Now)
	action := step{id: "pi", op: "probe"}.request(1)
	reader, writer := io.Pipe()
	defer writer.Close()
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		defer reader.Close()
		result <- postTurn(g, session, action, func(r *http.Request) { r.Body = reader })
	}()
	if _, err := io.WriteString(writer, action[:1]); err != nil {
		t.Fatal("请求未开始")
	}
	revoked := make(chan int, 1)
	go func() {
		code, _ := g.execute("/revoke", session)
		revoked <- code
	}()
	select {
	case code := <-revoked:
		if code != 200 {
			t.Fatal("撤销失败")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("请求体未读完导致撤销阻塞")
	}
	if _, err := io.WriteString(writer, action[1:]); err != nil {
		t.Fatal("请求未完成")
	}
	writer.Close()
	rejectedTurn(t, <-result, 401)
	if out.Len() != 0 {
		t.Fatal("撤销前开始上传的请求仍被派发")
	}
}

func TestFleetExpiredAndBrokenPipe(t *testing.T) {
	s := step{"pi", "probe", "", "verified", ""}
	now := time.Now()
	var out bytes.Buffer
	g, session := fleetGateway(t, &out, func() time.Time { return now })
	now = now.Add(30 * time.Minute)
	rejectedTurn(t, postTurn(g, session, s.request(1), nil), 401)
	if out.Len() != 0 {
		t.Fatal("过期后仍派发")
	}
	for _, err := range []error{nil, io.ErrClosedPipe} {
		b := &brokenPipe{err: err}
		g, session = fleetGateway(t, b, time.Now)
		for range 2 {
			rejectedTurn(t, postTurn(g, session, s.request(1), nil), 503)
		}
		if b.calls != 1 || g.advance(snap(t, deskFrame(s))) {
			t.Fatal("短写后仍重试或接受结果")
		}
		select {
		case <-g.failed:
		default:
			t.Fatal("未通知服务关闭")
		}
	}
}
