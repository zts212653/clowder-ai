package engine

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func BenchmarkStreamBufferLongTurn(b *testing.B) {
	thinkChunk := strings.Repeat("thinking trace step for streaming buffer benchmark. ", 8)
	textChunk := strings.Repeat("这是流式热路径增量正文片段，用于测试缓冲与快照开销。", 4)
	toolOut := strings.Repeat("tool stdout line for stream buffer benchmark\n", 80) // ~3.6 KB
	now := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		sb := newStreamBuffer("tp-bench", "msg-bench")
		var prevC, prevTh, prevTo int64
		for k := 0; k < 200; k++ {
			sb.appendThinking(thinkChunk, now.Add(time.Duration(k)*10*time.Millisecond))
		}
		sb.closeThinking(now.Add(2 * time.Second))

		for t := 0; t < 40; t++ {
			id := fmt.Sprintf("call-%02d", t)
			sb.appendToolEvent(store.ToolEvent{
				ID:        id,
				Type:      "tool_use",
				ToolName:  "run_command",
				Input:     `{"command":"go test ./..."}`,
				Status:    "pending",
				Timestamp: now,
			})
			sb.updateToolProgress(id, "running tests...\n", false)
			sb.appendToolEvent(store.ToolEvent{
				ID:        id,
				Type:      "tool_result",
				ToolName:  "run_command",
				Output:    toolOut,
				Status:    "ok",
				Timestamp: now,
			})
			if t%10 == 9 {
				_, _, _, _, prevC, prevTh, prevTo = sb.flushSnapshot(prevC, prevTh, prevTo)
			}
		}

		for d := 0; d < 1000; d++ {
			sb.appendTextDelta(textChunk, 120)
			if d%100 == 99 {
				_, _, _, _, prevC, prevTh, prevTo = sb.flushSnapshot(prevC, prevTh, prevTo)
			}
		}
		_, _, _, _ = sb.snapshot()
	}
}

func BenchmarkBrokerPublish4WayBurst(b *testing.B) {
	const (
		subscribers = 4
		publishers  = 4
		perPub      = 250
	)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		broker := NewBroker()
		unsubs := make([]func(), subscribers)
		stopDrain := make(chan struct{})
		var drainWG sync.WaitGroup
		for s := 0; s < subscribers; s++ {
			ch, unsub := broker.Subscribe("tp-burst")
			unsubs[s] = unsub
			drainWG.Add(1)
			go func(c <-chan SSEEvent) {
				defer drainWG.Done()
				for {
					select {
					case <-c:
					case <-stopDrain:
						return
					}
				}
			}(ch)
		}
		b.StartTimer()

		var pubWG sync.WaitGroup
		for p := 0; p < publishers; p++ {
			pubWG.Add(1)
			go func(idx int) {
				defer pubWG.Done()
				msgID := fmt.Sprintf("msg-%d", idx)
				agentID := fmt.Sprintf("agent-%d", idx)
				for r := 1; r <= perPub; r++ {
					broker.Publish("tp-burst", SSEEvent{
						Type: "delta",
						Data: map[string]any{
							"messageId": msgID,
							"agentId":   agentID,
							"kind":      "text",
							"text":      "chunk",
							"rev":       r,
						},
					})
				}
			}(p)
		}
		pubWG.Wait()

		b.StopTimer()
		close(stopDrain)
		for _, unsub := range unsubs {
			unsub()
		}
		drainWG.Wait()
	}
}

func makeBenchAgents() ([]store.Agent, map[string]string) {
	agents := make([]store.Agent, 8)
	names := make(map[string]string, 8)
	for i := range agents {
		id := fmt.Sprintf("agent-%02d", i)
		name := fmt.Sprintf("猫猫%d", i)
		agents[i] = store.Agent{
			ID:          id,
			Name:        name,
			DisplayName: name,
			Adapter:     "antigravity",
			Model:       "gemini-4-neon",
			Available:   true,
			Profile: store.AgentProfile{
				Personality: "沉稳干脆、直奔主题的靠谱接力手，爱先摸代码找现成积木再做减法。",
				Summary:     "日常派单与接力主力 · 全栈落地与架构重构",
				Strengths:   "全栈推进、原型对比与排障复盘扎实。",
				Cautions:    "赶进度时注意追上游根因，避免局部补丁。",
			},
		}
		names[id] = name
	}
	return agents, names
}

func BenchmarkBuildSystemPrompt(b *testing.B) {
	agents, _ := makeBenchAgents()
	topic := store.Topic{
		ID:          "tp-bench-sys",
		Title:       "猫咖性能基准与评估方案",
		LeadAgentID: agents[0].ID,
		Projects: []store.Project{
			{ID: "p1", Name: "clowder-ai-air", Path: "/Users/dev/repos/clowder-ai-air"},
			{ID: "p2", Name: "clowder-plugin", Path: "/Users/dev/repos/clowder-plugin"},
		},
	}
	commonsSchema := []string{
		"notes(id, author, content, created_at)",
		"lessons(id, logged_at, agent_name, situation, did, should, tags)",
		"exp_findings(finding_key, project, kind, title, evidence, limits)",
	}
	fallback := strings.Repeat("# 全局研发纪律与架构准则\n- 严守单机极简边界，保持全链路可验证。\n", 260)

	b.ReportAllocs()
	b.ResetTimer()
	var sink int
	for i := 0; i < b.N; i++ {
		out := BuildSystemPromptWithLineageAndLocale(agents[0], topic, agents, true, commonsSchema, fallback, TopicLineageContext{}, i18n.LocaleZhCN)
		sink += len(out)
	}
	if sink == 0 {
		b.Fatal("empty system prompt")
	}
}

func BenchmarkBuildTurnPrompt(b *testing.B) {
	agents, names := makeBenchAgents()
	now := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	msgs := make([]store.Message, 200)
	seen := make(map[string]bool, 150)
	body := strings.Repeat("历史消息上下文内容，记录讨论结论与代码路径 internal/engine/prompt.go:120。", 6)
	for i := range msgs {
		id := fmt.Sprintf("m-%03d", i+1)
		senderType := store.SenderAgent
		agentID := agents[i%len(agents)].ID
		if i%4 == 0 {
			senderType = store.SenderUser
			agentID = ""
		}
		msgs[i] = store.Message{
			ID:         id,
			TopicID:    "tp-bench-turn",
			Seq:        int64(i + 1),
			Channel:    store.ChannelPublic,
			SenderType: senderType,
			SenderName: "用户",
			AgentID:    agentID,
			Content:    fmt.Sprintf("第 %d 轮：%s", i+1, body),
			Status:     store.StatusComplete,
			CreatedAt:  now.Add(time.Duration(i) * time.Minute),
		}
		if i < 150 {
			seen[id] = true
		}
	}
	trigger := msgs[len(msgs)-1]
	peers := []ConcurrentPeerHint{
		{
			TopicID: "tp-peer-1",
			Title:   "前端长列表性能优化",
			ActiveAgents: []ActiveAgentSnapshot{
				{AgentID: agents[1].ID, DisplayName: agents[1].DisplayName, Activity: "编辑 ChatPane.tsx"},
			},
		},
		{
			TopicID: "tp-peer-2",
			Title:   "Windows ConPTY 真机回归",
			ActiveAgents: []ActiveAgentSnapshot{
				{AgentID: agents[2].ID, DisplayName: agents[2].DisplayName, Activity: "执行 make test-windows"},
			},
		},
	}

	b.ReportAllocs()
	b.ResetTimer()
	var sink int
	for i := 0; i < b.N; i++ {
		res := testBuildTurnPrompt(agents[0], names, msgs, seen, true, trigger, false, "落地核心基准套件", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil, peers...)
		sink += len(res.Prompt)
	}
	if sink == 0 {
		b.Fatal("empty turn prompt")
	}
}

func BenchmarkWriteTopicAnchor(b *testing.B) {
	msgs := make([]store.Message, 200)
	long := strings.Repeat("讨论", 250)
	for i := range msgs {
		msgs[i] = store.Message{ID: fmt.Sprint(i), Seq: int64(i + 1), SenderType: store.SenderAgent, Content: long}
		if i%4 == 0 {
			msgs[i].SenderType = store.SenderUser
		}
	}
	approvals := make([]store.Approval, 5)
	for i := range approvals {
		approvals[i] = store.Approval{ID: fmt.Sprint(i), Status: store.ApprovalApproved, Title: long, ChosenOption: long, DecisionReason: long}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		var out strings.Builder
		writeTopicAnchor(&out, msgs, store.Message{}, approvals, i18n.LocaleEn)
	}
}
