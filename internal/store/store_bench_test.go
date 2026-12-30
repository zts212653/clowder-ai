package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func makeHeavyToolEvents(approxBytes int) []ToolEvent {
	// Exercise near-ceiling tool_events_json payloads (bounded by MaxPersistedToolEventsBytes).
	const eventsPerMsg = 12
	chunkLen := max(256, approxBytes/eventsPerMsg)
	payload := strings.Repeat("output line from command/read tool execution benchmark\n", chunkLen/55+1)
	if len(payload) > chunkLen {
		payload = payload[:chunkLen]
	}
	now := time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)
	events := make([]ToolEvent, 0, eventsPerMsg)
	events = append(events, ToolEvent{
		ID:        "think-1",
		Type:      "thinking",
		ToolName:  "Thinking",
		Output:    payload,
		Status:    "ok",
		Timestamp: now,
	})
	for i := 1; i < eventsPerMsg; i++ {
		typ := "tool_result"
		if i%2 == 1 {
			typ = "tool_use"
		}
		events = append(events, ToolEvent{
			ID:         fmt.Sprintf("call-%02d", i/2),
			Type:       typ,
			ToolName:   "run_command",
			Input:      `{"command":"go test ./internal/store"}`,
			Output:     payload,
			Status:     "ok",
			DurationMS: 320,
			Timestamp:  now.Add(time.Duration(i) * time.Second),
		})
	}
	return events
}

type storeBenchFixture struct {
	st         *Store
	hotTopicID string
	streamMsg  Message
	heavyTools []ToolEvent
}

func seedStoreBenchFixture(b *testing.B, topicsCount, hotMsgsCount, totalSearchMsgs int) storeBenchFixture {
	b.Helper()
	ctx := context.Background()
	st, err := Open(filepath.Join(b.TempDir(), "bench.db"))
	if err != nil {
		b.Fatalf("open bench store: %v", err)
	}
	b.Cleanup(func() { _ = st.Close() })

	projs := make([]Project, 5)
	for i := range projs {
		p, err := st.EnsureProject(ctx, fmt.Sprintf("proj-%d", i), b.TempDir())
		if err != nil {
			b.Fatalf("ensure project: %v", err)
		}
		projs[i] = p
	}
	for i := 0; i < 6; i++ {
		if _, err := st.CreateAgent(ctx, Agent{
			ID:      fmt.Sprintf("agent-%d", i),
			Name:    fmt.Sprintf("Agent %d", i),
			Adapter: "mock",
			Model:   "mock-1",
		}); err != nil {
			b.Fatalf("create agent: %v", err)
		}
	}

	var hotTopicID string
	topicIDs := make([]string, 0, topicsCount)
	for i := 0; i < topicsCount; i++ {
		status := TopicIdle
		if i < 5 {
			status = TopicNeedsReply
		}
		tp, err := st.CreateTopic(ctx, Topic{
			Title:       fmt.Sprintf("基准测试话题 %03d 性能与架构", i),
			Status:      status,
			LeadAgentID: "agent-0",
		}, []string{projs[i%len(projs)].ID})
		if err != nil {
			b.Fatalf("create topic %d: %v", i, err)
		}
		topicIDs = append(topicIDs, tp.ID)
		if i == 0 {
			hotTopicID = tp.ID
		}
	}

	heavyTools := makeHeavyToolEvents(MaxPersistedToolEventsBytes - 8*1024)
	contentBody := strings.Repeat("猫咖性能评估与流式增量写入分析记录，定位内存分配与热点路径。", 10)
	for i := 0; i < hotMsgsCount; i++ {
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    hotTopicID,
			Channel:    ChannelPublic,
			SenderType: SenderAgent,
			AgentID:    "agent-0",
			Content:    fmt.Sprintf("热点消息 #%d: %s", i, contentBody),
			Thinking:   "analyzing query plan and serialization overhead",
			ToolEvents: heavyTools,
			Status:     StatusComplete,
		}); err != nil {
			b.Fatalf("create hot message %d: %v", i, err)
		}
	}

	remaining := totalSearchMsgs - hotMsgsCount
	for i := 0; i < remaining; i++ {
		tid := topicIDs[(i % len(topicIDs))]
		needle := ""
		if i%40 == 0 {
			needle = " bench_needle_sqlite_fts"
		}
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    tid,
			Channel:    ChannelPublic,
			SenderType: SenderAgent,
			AgentID:    fmt.Sprintf("agent-%d", i%6),
			Content:    fmt.Sprintf("归档讨论 #%d: %s%s", i, contentBody, needle),
			Status:     StatusComplete,
		}); err != nil {
			b.Fatalf("create search message %d: %v", i, err)
		}
	}

	streamMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    hotTopicID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "agent-0",
		Content:    strings.Repeat("流式输出正文内容。", 400),
		Thinking:   strings.Repeat("thinking step ", 400),
		ToolEvents: heavyTools,
		Status:     StatusStreaming,
	})
	if err != nil {
		b.Fatalf("create streaming message: %v", err)
	}

	return storeBenchFixture{
		st:         st,
		hotTopicID: hotTopicID,
		streamMsg:  streamMsg,
		heavyTools: heavyTools,
	}
}

func BenchmarkListTopics300(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 300, 10, 600)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		topics, err := fx.st.ListTopics(ctx)
		if err != nil || len(topics) != 300 {
			b.Fatalf("ListTopics: len=%d err=%v", len(topics), err)
		}
	}
}

func BenchmarkListAttentionTopics300(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 300, 10, 600)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		topics, err := fx.st.ListAttentionTopics(ctx)
		if err != nil || len(topics) != 5 {
			b.Fatalf("ListAttentionTopics: len=%d err=%v", len(topics), err)
		}
	}
}

func BenchmarkListMessagesPageHeavyTools(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 20, 100, 100)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		page, err := fx.st.ListMessagesPage(ctx, fx.hotTopicID, MessagePageOptions{
			Limit:     20,
			ExcludeDM: true,
		})
		if err != nil || len(page.Messages) != 20 {
			b.Fatalf("ListMessagesPage: len=%d err=%v", len(page.Messages), err)
		}
	}
}

func BenchmarkSearchFTS3000Messages(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 100, 20, 3000)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := fx.st.Search(ctx, SearchOptions{
			Query: "bench_needle_sqlite_fts",
			Limit: 30,
		})
		if err != nil || len(res.Messages) == 0 {
			b.Fatalf("Search: hits=%d err=%v", len(res.Messages), err)
		}
	}
}

func BenchmarkUpdateStreamingProgress(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 5, 5, 5)
	content := strings.Repeat("正在输出流式正文内容用于测量刷盘耗时。", 300) // ~16 KB

	b.Run("ContentOnly_SkipTools", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if err := fx.st.UpdateStreamingProgress(ctx, fx.streamMsg.ID, StreamingProgress{Content: new(content), StreamRev: int64(i + 1)}); err != nil {
				b.Fatalf("UpdateStreamingProgress content-only: %v", err)
			}
		}
	})

	b.Run("With120KBToolEvents", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if err := fx.st.UpdateStreamingProgress(ctx, fx.streamMsg.ID, StreamingProgress{Content: new(content), ToolEvents: &fx.heavyTools, StreamRev: int64(i + 1)}); err != nil {
				b.Fatalf("UpdateStreamingProgress with tools: %v", err)
			}
		}
	})
}

// BenchmarkRoutingHistoryLargeTopic compares routing's slim projection against the legacy
// full-message load (31 columns + JSON decoding of thinking/tool_events/attachments) on a
// 700-message topic with heavy tool payloads, mirroring the reported slow preview path.
func BenchmarkRoutingHistoryLargeTopic(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 1, 700, 700)

	b.Run("FullListMessages", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			msgs, err := fx.st.ListMessages(ctx, fx.hotTopicID, 0)
			if err != nil || len(msgs) != 701 {
				b.Fatalf("ListMessages: len=%d err=%v", len(msgs), err)
			}
		}
	})

	b.Run("SlimListRoutingHistory", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rows, err := fx.st.ListRoutingHistory(ctx, fx.hotTopicID)
			if err != nil || len(rows) != 701 {
				b.Fatalf("ListRoutingHistory: len=%d err=%v", len(rows), err)
			}
		}
	})
}

// BenchmarkLatestPublicMessagesByTopic compares the legacy ROW_NUMBER() window query against
// the indexed per-topic rowid seek on a 300-topic corpus. Both sides run the same full row
// pipeline (queryMessageRows column projection, scanMessage JSON decoding, map build) so the
// measured difference is purely the SQL query plan.
func BenchmarkLatestPublicMessagesByTopic(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 300, 10, 900)

	b.Run("LegacyRowNumberWindow", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rows, err := fx.st.queryMessageRows(ctx, fx.st.db, func(cols string) string {
				return `SELECT ` + cols + `
				FROM (
					SELECT *, ROW_NUMBER() OVER (PARTITION BY topic_id ORDER BY seq DESC) AS rn
					FROM messages
					WHERE (channel = '' OR channel = 'public')
					  AND status != 'streaming'
					  AND TRIM(content) != ''
				)
				WHERE rn = 1`
			})
			if err != nil {
				b.Fatalf("legacy query: %v", err)
			}
			out := make(map[string]Message)
			for rows.Next() {
				m, err := scanMessage(rows)
				if err != nil {
					_ = rows.Close()
					b.Fatalf("legacy scan: %v", err)
				}
				out[m.TopicID] = m
			}
			if err := rows.Err(); err != nil {
				_ = rows.Close()
				b.Fatalf("legacy rows: %v", err)
			}
			_ = rows.Close()
			if len(out) == 0 {
				b.Fatalf("legacy query returned no rows")
			}
		}
	})

	b.Run("IndexedPerTopicSeek", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			latest, err := fx.st.LatestPublicMessagesByTopic(ctx)
			if err != nil || len(latest) == 0 {
				b.Fatalf("LatestPublicMessagesByTopic: len=%d err=%v", len(latest), err)
			}
		}
	})
}

// BenchmarkWorktreeHistoryWindow measures the bounded ListRecentMessages window that
// mergeHistoricalWorktreeSignals now uses instead of loading full topic history.
func BenchmarkWorktreeHistoryWindow(b *testing.B) {
	ctx := context.Background()
	fx := seedStoreBenchFixture(b, 1, 700, 700)

	b.Run("LegacyFullThenSlice16", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			msgs, err := fx.st.ListMessages(ctx, fx.hotTopicID, 0)
			if err != nil {
				b.Fatalf("ListMessages: %v", err)
			}
			start := len(msgs) - 16
			if start < 0 {
				start = 0
			}
			if len(msgs[start:]) != 16 {
				b.Fatalf("unexpected tail len")
			}
		}
	})

	b.Run("BoundedListRecentMessages", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			msgs, err := fx.st.ListRecentMessages(ctx, fx.hotTopicID, 16)
			if err != nil || len(msgs) != 16 {
				b.Fatalf("ListRecentMessages: len=%d err=%v", len(msgs), err)
			}
		}
	})
}
