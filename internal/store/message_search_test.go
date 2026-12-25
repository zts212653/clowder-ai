package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSearchTopicMessagesContracts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	topic, err := st.CreateTopic(ctx, Topic{Title: "长会话测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	otherTopic, err := st.CreateTopic(ctx, Topic{Title: "其他话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic other: %v", err)
	}

	// Seed 75 messages: sparse speaker early (seq 1), removed agent (seq 2),
	// image-only attachment with empty content (seq 3), DM (seq 4), streaming (seq 75).
	insertMsg := func(tid string, sender SenderType, agentID, senderName string, ch MessageChannel, status MessageStatus, content string, atts []Attachment) Message {
		m, err := st.CreateMessage(ctx, Message{
			TopicID:     tid,
			Channel:     ch,
			SenderType:  sender,
			AgentID:     agentID,
			SenderName:  senderName,
			Content:     content,
			Attachments: atts,
			Status:      status,
		})
		if err != nil {
			t.Fatalf("CreateMessage: %v", err)
		}
		return m
	}

	sparseMsg := insertMsg(topic.ID, SenderAgent, "agent-sparse", "早期稀疏猫", ChannelPublic, StatusComplete, "很久以前的关键结论：使用游标分页", nil)
	_ = insertMsg(topic.ID, SenderAgent, "agent-removed", "已移出猫", ChannelPublic, StatusComplete, "旧成员发言", nil)
	attMsg := insertMsg(topic.ID, SenderUser, "", "丰哥", ChannelPublic, StatusComplete, "", []Attachment{
		{ID: "att-1", Name: "bug-screen.png", MimeType: "image/png"},
	})
	emptySysMsg := insertMsg(topic.ID, SenderSystem, "", "", ChannelPublic, StatusComplete, "   ", nil)
	emptyWorkAgentMsg := insertMsg(topic.ID, SenderAgent, "agent-empty", "空消息猫", ChannelPublic, StatusComplete, "", nil)
	dmMsg := insertMsg(topic.ID, SenderAgent, "agent-dm", "私聊猫", ChannelDM, StatusComplete, "秘密DM绝对不能泄漏", nil)
	_ = insertMsg(otherTopic.ID, SenderUser, "", "丰哥", ChannelPublic, StatusComplete, "其他话题消息不能串台", nil)

	var userSeqs []int64
	for i := 5; i <= 74; i++ {
		if i%5 == 0 {
			m := insertMsg(topic.ID, SenderUser, "", "丰哥", ChannelPublic, StatusComplete, fmt.Sprintf("人类发言 #%d 讨论分页", i), nil)
			userSeqs = append(userSeqs, m.Seq)
		} else {
			insertMsg(topic.ID, SenderAgent, "agent-active", "主力猫", ChannelPublic, StatusComplete, fmt.Sprintf("回复 #%d", i), nil)
		}
	}
	streamingMsg := insertMsg(topic.ID, SenderAgent, "agent-active", "主力猫", ChannelPublic, StatusStreaming, "正在流式吐字中...", nil)

	// 1. Empty query + speaker aggregation on first page (beforeSeq == 0)
	res, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
		TopicID: topic.ID,
		Limit:   10,
	})
	if err != nil {
		t.Fatalf("SearchTopicMessages all: %v", err)
	}
	if !res.HasMore {
		t.Fatalf("expected hasMore=true")
	}
	if len(res.Hits) != 10 {
		t.Fatalf("expected 10 hits, got %d", len(res.Hits))
	}
	for _, h := range res.Hits {
		if h.MessageID == dmMsg.ID {
			t.Fatalf("DM leaked in hits")
		}
		if h.MessageID == streamingMsg.ID {
			t.Fatalf("streaming message leaked in hits")
		}
		if h.MessageID == emptySysMsg.ID || h.MessageID == emptyWorkAgentMsg.ID {
			t.Fatalf("empty non-attachment row leaked in hits: %s", h.MessageID)
		}
	}
	// Verify empty-only agent does not appear in speakers, and empty-content check covers full page.
	emptyRes, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
		TopicID: topic.ID,
		Limit:   100,
	})
	if err != nil {
		t.Fatalf("SearchTopicMessages full: %v", err)
	}
	for _, h := range emptyRes.Hits {
		if h.MessageID == emptySysMsg.ID || h.MessageID == emptyWorkAgentMsg.ID {
			t.Fatalf("empty non-attachment row leaked in full scan: %s", h.MessageID)
		}
	}
	speakerIDs := map[string]string{}
	for _, sp := range res.Speakers {
		speakerIDs[sp.AgentID] = sp.SenderName
	}
	if _, leaked := speakerIDs["agent-empty"]; leaked {
		t.Fatalf("empty-only agent leaked into speakers: %+v", res.Speakers)
	}
	if speakerIDs["agent-sparse"] != "早期稀疏猫" {
		t.Fatalf("missing sparse speaker in first page: %+v", res.Speakers)
	}
	if speakerIDs["agent-removed"] != "已移出猫" {
		t.Fatalf("missing removed speaker in first page: %+v", res.Speakers)
	}
	if _, leaked := speakerIDs["agent-dm"]; leaked {
		t.Fatalf("DM speaker leaked: %+v", res.Speakers)
	}

	// 2. Cursor pagination with no duplicates and no gaps for user messages
	var collected []int64
	var before int64
	for {
		page, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
			TopicID:    topic.ID,
			SenderType: string(SenderUser),
			BeforeSeq:  before,
			Limit:      4,
		})
		if err != nil {
			t.Fatalf("SearchTopicMessages user page: %v", err)
		}
		if before > 0 && len(page.Speakers) > 0 {
			t.Fatalf("speakers should be omitted on subsequent pages")
		}
		for _, h := range page.Hits {
			collected = append(collected, h.Seq)
		}
		if !page.HasMore || len(page.Hits) == 0 {
			break
		}
		before = page.Hits[len(page.Hits)-1].Seq
	}
	expectedUserCount := len(userSeqs) + 1 // + attMsg
	if len(collected) != expectedUserCount {
		t.Fatalf("user pagination count=%d, want %d", len(collected), expectedUserCount)
	}
	for i := 1; i < len(collected); i++ {
		if collected[i] >= collected[i-1] {
			t.Fatalf("not strictly descending at %d: %v", i, collected)
		}
	}

	// 3. Image-only attachment keeps recognizable snippet and summary
	attRes, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
		TopicID: topic.ID,
		Query:   "bug-screen.png",
		Limit:   10,
	})
	if err != nil {
		t.Fatalf("SearchTopicMessages att: %v", err)
	}
	if len(attRes.Hits) != 1 || attRes.Hits[0].MessageID != attMsg.ID {
		t.Fatalf("expected attMsg hit, got %+v", attRes.Hits)
	}
	if !strings.Contains(attRes.Hits[0].Snippet, "bug-screen.png") {
		t.Fatalf("expected attachment filename in snippet, got %q", attRes.Hits[0].Snippet)
	}
	if len(attRes.Hits[0].Attachments) != 1 || attRes.Hits[0].Attachments[0].Kind != "image" {
		t.Fatalf("unexpected attachment summary: %+v", attRes.Hits[0].Attachments)
	}

	// 4. Short Chinese query (LIKE fallback)
	shortRes, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
		TopicID: topic.ID,
		Query:   "分页",
		Limit:   20,
	})
	if err != nil {
		t.Fatalf("SearchTopicMessages short zh: %v", err)
	}
	if len(shortRes.Hits) == 0 {
		t.Fatalf("expected short Chinese hits")
	}

	// 5. Sparse agent deep history lookup
	sparseRes, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
		TopicID: topic.ID,
		AgentID: "agent-sparse",
		Limit:   10,
	})
	if err != nil {
		t.Fatalf("SearchTopicMessages sparse: %v", err)
	}
	if len(sparseRes.Hits) != 1 || sparseRes.Hits[0].MessageID != sparseMsg.ID {
		t.Fatalf("expected sparseMsg, got %+v", sparseRes.Hits)
	}

	// 6. Context around seq clears sender filter but excludes DM and streaming
	ctxRes, err := st.GetTopicMessageContext(ctx, TopicMessageContextOptions{
		TopicID:   topic.ID,
		AroundSeq: attMsg.Seq,
		Window:    3,
	})
	if err != nil {
		t.Fatalf("GetTopicMessageContext: %v", err)
	}
	if !ctxRes.HasNewer {
		t.Fatalf("expected hasNewer=true")
	}
	for _, m := range ctxRes.Messages {
		if m.MessageID == dmMsg.ID {
			t.Fatalf("DM leaked in context")
		}
		if m.MessageID == streamingMsg.ID {
			t.Fatalf("streaming leaked in context")
		}
	}
	if len(ctxRes.Messages) < 3 {
		t.Fatalf("expected context messages around seq %d, got %d", attMsg.Seq, len(ctxRes.Messages))
	}
}

func TestSearchTopicMessagesExplainPlan(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "plan.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	seedTopic := seedBenchmarkMessages(t, st, 2000)

	queries := []struct {
		name string
		sql  string
		args []any
	}{
		{
			name: "user_filter",
			sql:  `SELECT id, seq FROM messages WHERE topic_id = ? AND channel != 'dm' AND status != 'streaming' AND sender_type = 'user' AND agent_id = '' ORDER BY seq DESC LIMIT 31`,
			args: []any{seedTopic},
		},
		{
			name: "sparse_agent",
			sql:  `SELECT id, seq FROM messages WHERE topic_id = ? AND channel != 'dm' AND status != 'streaming' AND agent_id = 'agent-sparse' ORDER BY seq DESC LIMIT 31`,
			args: []any{seedTopic},
		},
		{
			name: "agent_with_sender_type",
			sql:  `SELECT id, seq FROM messages WHERE topic_id = ? AND channel != 'dm' AND status != 'streaming' AND sender_type = 'agent' AND agent_id = 'agent-sparse' ORDER BY seq DESC LIMIT 31`,
			args: []any{seedTopic},
		},
		{
			name: "around_older",
			sql:  `SELECT id, seq FROM messages WHERE topic_id = ? AND channel != 'dm' AND status != 'streaming' AND seq <= 100 ORDER BY seq DESC LIMIT 14`,
			args: []any{seedTopic},
		},
	}

	for _, q := range queries {
		rows, err := st.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+q.sql, q.args...)
		if err != nil {
			t.Fatalf("EXPLAIN %s: %v", q.name, err)
		}
		var lines []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				rows.Close()
				t.Fatalf("scan: %v", err)
			}
			lines = append(lines, detail)
		}
		rows.Close()
		t.Logf("[%s] %s", q.name, strings.Join(lines, " | "))
	}
}

func seedBenchmarkMessages(tb testing.TB, st *Store, count int) string {
	tb.Helper()
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, Topic{Title: "bench-topic"}, nil)
	if err != nil {
		tb.Fatalf("CreateTopic: %v", err)
	}
	tx, err := st.db.BeginTx(ctx, nil)
	if err != nil {
		tb.Fatalf("BeginTx: %v", err)
	}
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO messages (id, topic_id, seq, channel, sender_type, sender_name, agent_id, content, status, created_at)
		VALUES (?, ?, ?, 'public', ?, ?, ?, ?, 'complete', ?)`)
	if err != nil {
		tb.Fatalf("Prepare: %v", err)
	}
	base := time.Now().UTC().Add(-24 * time.Hour)
	for i := 1; i <= count; i++ {
		stType := "agent"
		aid := "agent-main"
		name := "MainCat"
		if i == 10 {
			aid = "agent-sparse"
			name = "SparseCat"
		} else if i%10 == 0 {
			stType = "user"
			aid = ""
			name = "Felix"
		}
		ts := base.Add(time.Duration(i) * time.Second).Format(time.RFC3339Nano)
		if _, err := stmt.ExecContext(ctx, fmt.Sprintf("m-%d", i), topic.ID, i, stType, name, aid, fmt.Sprintf("消息内容 %d pagination benchmark", i), ts); err != nil {
			tb.Fatalf("Exec: %v", err)
		}
	}
	stmt.Close()
	if err := tx.Commit(); err != nil {
		tb.Fatalf("Commit: %v", err)
	}
	return topic.ID
}

func BenchmarkSearchTopicMessages10k(b *testing.B) {
	benchmarkSearchTopicMessagesN(b, 10000)
}

func BenchmarkSearchTopicMessages100k(b *testing.B) {
	benchmarkSearchTopicMessagesN(b, 100000)
}

func benchmarkSearchTopicMessagesN(b *testing.B, n int) {
	ctx := context.Background()
	st, err := Open(filepath.Join(b.TempDir(), fmt.Sprintf("bench-%d.db", n)))
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	defer st.Close()

	tid := seedBenchmarkMessages(b, st, n)
	b.Run("user_first_page", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
				TopicID:    tid,
				SenderType: "user",
				Limit:      30,
			}); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("sparse_agent_with_senderType", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := st.SearchTopicMessages(ctx, TopicMessageSearchOptions{
				TopicID:    tid,
				SenderType: "agent",
				AgentID:    "agent-sparse",
				Limit:      30,
			}); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("around_seq_context", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := st.GetTopicMessageContext(ctx, TopicMessageContextOptions{
				TopicID:   tid,
				AroundSeq: 100,
				Window:    12,
			}); err != nil {
				b.Fatal(err)
			}
		}
	})
}
