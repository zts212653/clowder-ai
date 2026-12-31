// SPDX-License-Identifier: MIT
package main

import (
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

const (
	maxTurnBody = 8192
	maxTurns    = 12
	maxTopics   = 6
	maxText     = 1024
	maxReply    = 2048
)

// 顺序也是协议的一部分。网关从不接收可执行文件、参数或地址。
var memberIDs = [...]string{
	"claude", "codex", "antigravity", "pi", "kimi", "opencode", "deepseek", "grok",
	"devin", "gemini", "copilot", "cursor", "qwen", "codebuddy", "trae", "codearts",
}

type member struct {
	ID    string `json:"id"`
	State string `json:"state"`
}

// v2 必须省略，v3 必须出现。普通 *int 无法区分省略与显式 null。
// JSON 解码器先校验完整值，再按十进制整数字面量解析，拒绝小数和指数。
type versionedInt struct {
	value   int
	present bool
}

func (n *versionedInt) UnmarshalJSON(raw []byte) error {
	value, err := strconv.Atoi(string(raw))
	if err != nil {
		return err
	}
	*n = versionedInt{value, true}
	return nil
}

func (n versionedInt) MarshalJSON() ([]byte, error) {
	return strconv.AppendInt(nil, int64(n.value), 10), nil
}

// 指针区分省略、null 与必填的 0 或空串。内容一经解码不再原地修改。
type Turn struct {
	Seq   *int         `json:"seq"`
	Topic versionedInt `json:"topic,omitzero"`
	ID    string       `json:"id"`
	Op    string       `json:"op"`
	Text  *string      `json:"text"`
}

type fleetMessage struct {
	Turn
	State string  `json:"state"`
	Reply *string `json:"reply"`
}

type fleetView struct {
	Version  int            `json:"v"`
	Phase    string         `json:"phase"`
	Seq      *int           `json:"seq"`
	Restored versionedInt   `json:"restored,omitzero"`
	Members  []member       `json:"members"`
	Messages []fleetMessage `json:"messages"`
}

// JSON 解码已严格检查 UTF-8。正文按解码后的字节数计，保留原文和空白。
func validText(s string, limit int) bool {
	// 窗口不能显示的内容不进入消息历史，否则恢复时会拒绝整份视图。
	if len(s) > limit || strings.TrimSpace(strings.ReplaceAll(s, "\ufeff", "")) == "" ||
		strings.Contains(s, "-----BEGIN CERTIFICATE-----") ||
		strings.ContainsAny(s, "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069") {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if (c < 0x20 && c != '\n' && c != '\t') || c == 0x7f {
			return false
		}
	}
	return true
}

func (q Turn) valid(topics bool) bool {
	if q.Seq == nil || q.Text == nil || !slices.Contains(memberIDs[:], q.ID) {
		return false
	}
	if q.Topic.present != topics || (topics && (q.Topic.value < 1 || q.Topic.value > maxTopics)) {
		return false
	}
	return (q.Op == "probe" && *q.Text == "") || (q.Op == "chat" && validText(*q.Text, maxText))
}

// 只从已验证的全局前缀推导话题上限。v2 不带话题，跳过此项检查。
func (q Turn) follows(history []fleetMessage) bool {
	if !q.Topic.present {
		return true
	}
	highest := 0
	for _, m := range history {
		highest = max(highest, m.Topic.value)
	}
	return q.Topic.value <= highest+1
}

func (m fleetMessage) validResult() bool {
	if m.Reply == nil {
		return false
	}
	switch m.State {
	case "verified":
		return m.Op == "probe" && *m.Reply == ""
	case "replied":
		return m.Op == "chat" && validText(*m.Reply, maxReply)
	case "auth", "blocked", "failed":
		return *m.Reply == ""
	}
	return false
}

func readTurn(r *http.Request, topics bool) (Turn, bool) {
	var q Turn
	types := r.Header.Values("Content-Type")
	if len(types) != 1 || !strings.EqualFold(types[0], "application/json") ||
		r.ContentLength > maxTurnBody || len(r.Trailer) != 0 {
		return q, false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil || len(body) > maxTurnBody || len(r.Trailer) != 0 ||
		json.Unmarshal(body, &q, json.RejectUnknownMembers(true)) != nil {
		return Turn{}, false
	}
	return q, q.valid(topics)
}

// HTTP、管道均发紧凑 UTF-8 JSON。只用 LF 分帧，U+2028、U+2029 均为正文。
func marshalFleet(value any) ([]byte, error) {
	return json.Marshal(value, jsontext.EscapeForHTML(false), jsontext.EscapeForJS(false))
}

func (v fleetView) encode() (snapshot, error) {
	b, err := marshalFleet(v)
	if err != nil || len(b) > maxView {
		return snapshot{}, errView
	}
	return snapshot{fleet: &v, body: b}, nil
}

// 父进程仅能提供 idle。按消息重算每个成员的最后状态，未操作的成员
// 只能是初扫得到的 found/absent。跨帧的不可变性另由 accepts 检查。
func decodeFleet(line []byte) (snapshot, error) {
	var v fleetView
	if len(line) > maxView || bytes.ContainsAny(line, "\r\n") ||
		json.Unmarshal(line, &v, json.RejectUnknownMembers(true)) != nil ||
		(v.Version != 2 && v.Version != 3) || v.Phase != "idle" || v.Seq == nil || v.Messages == nil ||
		*v.Seq != len(v.Messages) || len(v.Messages) > maxTurns || len(v.Members) != len(memberIDs) {
		return snapshot{}, errView
	}
	topics := v.Version == 3
	if v.Restored.present != topics || v.Restored.value < -1 || v.Restored.value > *v.Seq {
		return snapshot{}, errView
	}
	var last [len(memberIDs)]string
	for i, m := range v.Messages {
		if !m.valid(topics) || *m.Seq != i+1 || !m.validResult() || !m.follows(v.Messages[:i]) {
			return snapshot{}, errView
		}
		last[slices.Index(memberIDs[:], m.ID)] = m.State
	}
	for i, m := range v.Members {
		if m.ID != memberIDs[i] {
			return snapshot{}, errView
		}
		if last[i] == "" {
			if m.State != "found" && m.State != "absent" {
				return snapshot{}, errView
			}
		} else if m.State != last[i] {
			return snapshot{}, errView
		}
	}
	return v.encode()
}

// 仅替换本轮的结果字段和对应成员状态。忙碌视图与早先响应均保留原样。
func (v fleetView) complete(state string, reply *string) (snapshot, error) {
	v.Phase = "idle"
	v.Messages = slices.Clone(v.Messages)
	v.Members = slices.Clone(v.Members)
	last := &v.Messages[len(v.Messages)-1]
	last.State, last.Reply = state, reply
	v.Members[slices.Index(memberIDs[:], last.ID)].State = state
	// 保存时，下次启动的 restored 可能多一位。派发前的 failed 和实际回执
	// 均须容得下重启后的完整视图，本次连接的 restored 保持原值。
	if v.Version == 3 && v.Restored.value >= 0 {
		restart := v
		restart.Restored.value = *v.Seq
		if _, err := restart.encode(); err != nil {
			return snapshot{}, err
		}
	}
	return v.encode()
}

func (v fleetView) accepts(next snapshot) bool {
	if v.Phase != "busy" || next.fleet == nil || *v.Seq != *next.fleet.Seq {
		return false
	}
	// 双方均从相同的强类型结构编码，比对不受传入键顺序或等价转义影响。
	last := next.fleet.Messages[*v.Seq-1]
	expected, err := v.complete(last.State, last.Reply)
	return err == nil && bytes.Equal(expected.body, next.body)
}

// 调用方持有网关互斥锁，q 已通过 readTurn。先确认能原样返回完整的
// busy 和最小失败视图，容量耗尽时原历史保留且不会向父进程派发。
func (g *gateway) startTurn(q Turn) (int, []byte) {
	v := g.desk.fleet
	if v == nil || v.Phase != "idle" || *v.Seq >= maxTurns || *q.Seq != *v.Seq+1 ||
		!q.follows(v.Messages) || v.Members[slices.Index(memberIDs[:], q.ID)].State == "absent" {
		return http.StatusConflict, nil
	}
	action, err := marshalFleet(q)
	if err != nil || len(action)+1 > maxTurnBody {
		return http.StatusBadRequest, nil
	}
	empty := ""
	pending := *v
	pending.Phase, pending.Seq = "busy", q.Seq
	pending.Messages = append(slices.Clone(v.Messages), fleetMessage{q, "busy", &empty})
	busy, err := pending.encode()
	if err != nil {
		return http.StatusConflict, nil
	}
	if _, err = pending.complete("failed", &empty); err != nil {
		return http.StatusConflict, nil
	}
	g.desk = busy
	return g.dispatch(string(action) + "\n")
}
