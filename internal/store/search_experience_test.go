package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSearchExperienceSwapTestA_RenameAndLegacyReadOnly(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "swap_a.db")
	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	// Swap-Test A: non-works coding topic renamed multiple times.
	tp, err := s.CreateTopic(ctx, Topic{Title: "新话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	for _, title := range []string{
		"登录鉴权重构",
		"鉴权中间层拆分",
		"OAuth 回调修复",
		"OAuth2 状态校验",
		"回调签名优化",
		"会话刷新边界",
		"令牌过期清理",
		"最终鉴权定稿",
	} {
		tp.Title = title
		tp, err = s.UpdateTopic(ctx, tp)
		if err != nil {
			t.Fatalf("UpdateTopic(%s): %v", title, err)
		}
	}

	// Placeholder title "新话题" must not be recorded in title_history.
	var rawHist string
	if err := s.db.QueryRowContext(ctx, `SELECT title_history FROM topics WHERE id = ?`, tp.ID).Scan(&rawHist); err != nil {
		t.Fatalf("select title_history: %v", err)
	}
	if strings.Contains(rawHist, "新话题") {
		t.Fatalf("placeholder leaked into title_history: %q", rawHist)
	}
	lines := strings.Split(rawHist, "\n")
	if len(lines) > maxTitleHistoryEntries {
		t.Fatalf("title_history exceeded %d entries: %d (%q)", maxTitleHistoryEntries, len(lines), rawHist)
	}
	if lines[0] != "登录鉴权重构" {
		t.Fatalf("expected earliest non-placeholder title pinned at slot 0, got %q", rawHist)
	}

	// Searching old title matches topic and populates matchedOldTitle.
	res, err := s.Search(ctx, SearchOptions{Query: "登录鉴权重构", IncludeWorks: true})
	if err != nil {
		t.Fatalf("Search old title: %v", err)
	}
	if len(res.Topics) != 1 || res.Topics[0].TopicID != tp.ID {
		t.Fatalf("expected 1 topic hit, got %+v", res.Topics)
	}
	if res.Topics[0].MatchedOldTitle != "登录鉴权重构" {
		t.Fatalf("expected matchedOldTitle=登录鉴权重构, got %q", res.Topics[0].MatchedOldTitle)
	}

	// Ranking: current title hit beats old title hit beats group name hit.
	tpCur, err := s.CreateTopic(ctx, Topic{Title: "登录鉴权重构实战", GroupName: "常规"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic cur: %v", err)
	}
	tpGrp, err := s.CreateTopic(ctx, Topic{Title: "其他主题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic grp: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE topics SET group_name = ? WHERE id = ?`, "登录鉴权重构归档", tpGrp.ID); err != nil {
		t.Fatalf("set group_name: %v", err)
	}
	ranked, err := s.Search(ctx, SearchOptions{Query: "登录鉴权重构"})
	if err != nil {
		t.Fatalf("Search ranked: %v", err)
	}
	if len(ranked.Topics) < 3 {
		t.Fatalf("expected 3 ranked topics, got %+v", ranked.Topics)
	}
	if ranked.Topics[0].TopicID != tpCur.ID || ranked.Topics[1].TopicID != tp.ID || ranked.Topics[2].TopicID != tpGrp.ID {
		t.Fatalf("unexpected topic ranking: got [%s, %s, %s], want [%s, %s, %s]",
			ranked.Topics[0].TopicID, ranked.Topics[1].TopicID, ranked.Topics[2].TopicID,
			tpCur.ID, tp.ID, tpGrp.ID)
	}

	// Legacy read-only DB without title_history column must degrade cleanly without error.
	legacyPath := filepath.Join(t.TempDir(), "legacy_ro.db")
	legacy, err := Open(legacyPath)
	if err != nil {
		t.Fatalf("Open legacy: %v", err)
	}
	if _, err := legacy.CreateTopic(ctx, Topic{Title: "旧库会话"}, nil); err != nil {
		t.Fatalf("CreateTopic legacy: %v", err)
	}
	if _, err := legacy.db.ExecContext(ctx, `ALTER TABLE topics DROP COLUMN title_history`); err != nil {
		t.Fatalf("drop title_history: %v", err)
	}
	_ = legacy.Close()

	ro, err := OpenReadOnly(legacyPath)
	if err != nil {
		t.Fatalf("OpenReadOnly: %v", err)
	}
	defer ro.Close()
	if ro.hasTitleHistoryCol.Load() {
		t.Fatalf("expected hasTitleHistoryCol=false for legacy read-only DB")
	}
	roRes, err := ro.Search(ctx, SearchOptions{Query: "旧库会话"})
	if err != nil {
		t.Fatalf("legacy read-only Search failed: %v", err)
	}
	if len(roRes.Topics) != 1 || roRes.Topics[0].Title != "旧库会话" {
		t.Fatalf("unexpected legacy search result: %+v", roRes)
	}
}

func TestSearchExperienceSwapTestB_GroupedWorksAndFilters(t *testing.T) {
	ctx := context.Background()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	projA, err := s.EnsureProject(ctx, "projA", t.TempDir())
	if err != nil {
		t.Fatalf("EnsureProject A: %v", err)
	}
	projB, err := s.EnsureProject(ctx, "projB", t.TempDir())
	if err != nil {
		t.Fatalf("EnsureProject B: %v", err)
	}

	tSpam, err := s.CreateTopic(ctx, Topic{Title: "高频热帖"}, []string{projA.ID})
	if err != nil {
		t.Fatalf("CreateTopic spam: %v", err)
	}
	tOther, err := s.CreateTopic(ctx, Topic{Title: "隔壁会话"}, []string{projB.ID})
	if err != nil {
		t.Fatalf("CreateTopic other: %v", err)
	}
	tArch, err := s.CreateTopic(ctx, Topic{Title: "归档老帖", Archived: true}, []string{projA.ID})
	if err != nil {
		t.Fatalf("CreateTopic arch: %v", err)
	}

	// 40 hits in tSpam (one matches in BOTH content and attachment -> must count only once).
	for i := 1; i <= 40; i++ {
		msg := Message{
			TopicID:    tSpam.ID,
			SenderType: SenderUser,
			Content:    fmt.Sprintf("第%d条 无穷模式 needle_combo 测试", i),
			Status:     StatusComplete,
		}
		if i == 1 {
			msg.Attachments = []Attachment{{Name: "无穷模式-附件.png"}}
		}
		if _, err := s.CreateMessage(ctx, msg); err != nil {
			t.Fatalf("CreateMessage spam %d: %v", i, err)
		}
	}
	// Streaming draft must be excluded.
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:    tSpam.ID,
		SenderType: SenderAgent,
		AgentID:    "ag1",
		Content:    "无穷模式 流式草稿不应命中",
		Status:     StatusStreaming,
	}); err != nil {
		t.Fatalf("CreateMessage streaming: %v", err)
	}
	// Private DM message must respect ViewerAgentID.
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:          tSpam.ID,
		Channel:          ChannelDM,
		SenderType:       SenderAgent,
		AgentID:          "ag1",
		RecipientAgentID: "ag2",
		Content:          "无穷模式 私聊消息",
		Status:           StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage dm: %v", err)
	}
	// 1 hit in tOther & 1 hit in tArch.
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tOther.ID, SenderType: SenderUser, Content: "无穷模式 隔壁命中", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage other: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tArch.ID, SenderType: SenderUser, Content: "无穷模式 归档命中", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage arch: %v", err)
	}

	// Works: one active (projA), one archived (projA), one orphan (deleted topic).
	nowStr := formatSortableTimestamp(time.Now().UTC())
	for _, w := range []struct {
		id, slug, title, tid, ttitle, pname string
	}{
		{"w1", "w-active", "无穷模式活跃稿", tSpam.ID, "高频热帖", "projB"}, // deliberately wrong snapshot projectName
		{"w2", "w-arch", "无穷模式归档稿", tArch.ID, "归档老帖", "projA"},
		{"w3", "w-orphan", "无穷模式独立稿", "deleted-topic-id", "已删来源", "projA"},
	} {
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO works (id, slug, title, kind, topic_id, topic_title, project_name, latest_version, created_at, updated_at)
			VALUES (?, ?, ?, 'html', ?, ?, ?, 1, ?, ?)`,
			w.id, w.slug, w.title, w.tid, w.ttitle, w.pname, nowStr, nowStr,
		); err != nil {
			t.Fatalf("insert work %s: %v", w.id, err)
		}
	}

	// per_topic=1 with viewer filter hides DM from ag3 -> tSpam has 40 hits, all 3 topics fit in limit=3.
	g1, err := s.Search(ctx, SearchOptions{
		Query:         "无穷模式",
		PerTopic:      1,
		IncludeWorks:  true,
		ViewerAgentID: "ag3",
		Limit:         3,
	})
	if err != nil {
		t.Fatalf("Search per_topic=1: %v", err)
	}
	if len(g1.Messages) != 3 {
		t.Fatalf("expected 3 grouped messages across 3 topics, got %d", len(g1.Messages))
	}
	var foundSpam bool
	for _, m := range g1.Messages {
		if m.TopicID == tSpam.ID {
			foundSpam = true
			if m.TopicHitCount != 40 {
				t.Fatalf("expected tSpam topicHitCount=40 (content+att deduped, dm+streaming excluded), got %d", m.TopicHitCount)
			}
		}
	}
	if !foundSpam {
		t.Fatalf("expected tSpam in grouped results")
	}
	if len(g1.Works) != 3 {
		t.Fatalf("expected 3 works (including orphan) in all-projects search, got %+v", g1.Works)
	}

	// per_topic=2 returns 2 rows for tSpam when scoped to projA.
	g2, err := s.Search(ctx, SearchOptions{
		Query:         "无穷模式",
		ProjectID:     projA.ID,
		PerTopic:      2,
		IncludeWorks:  true,
		ViewerAgentID: "ag3",
		Limit:         30,
	})
	if err != nil {
		t.Fatalf("Search per_topic=2: %v", err)
	}
	var spamRows int
	for _, m := range g2.Messages {
		if m.TopicID == tSpam.ID {
			spamRows++
		}
	}
	if spamRows != 2 {
		t.Fatalf("expected 2 rows for tSpam with per_topic=2, got %d", spamRows)
	}
	// Project filter for works must trust topic_projects, NOT works.project_name snapshot.
	if len(g2.Works) != 2 {
		t.Fatalf("expected 2 projA works (w1+w2, excluding orphan w3), got %+v", g2.Works)
	}

	// archived=only returns only archived work w2; archived=exclude keeps active w1 + orphan w3.
	archOnly, err := s.Search(ctx, SearchOptions{Query: "无穷模式", Archived: "only", IncludeWorks: true})
	if err != nil {
		t.Fatalf("Search archived=only: %v", err)
	}
	if len(archOnly.Works) != 1 || archOnly.Works[0].WorkID != "w2" {
		t.Fatalf("expected only w2 for archived=only, got %+v", archOnly.Works)
	}
	archExcl, err := s.Search(ctx, SearchOptions{Query: "无穷模式", Archived: "exclude", IncludeWorks: true})
	if err != nil {
		t.Fatalf("Search archived=exclude: %v", err)
	}
	if len(archExcl.Works) != 2 {
		t.Fatalf("expected 2 works (active + orphan) for archived=exclude, got %+v", archExcl.Works)
	}

	// topic_id overrides per_topic and returns flat hits.
	drill, err := s.Search(ctx, SearchOptions{
		Query:         "无穷模式",
		TopicID:       tSpam.ID,
		PerTopic:      1,
		ViewerAgentID: "ag3",
		Limit:         100,
	})
	if err != nil {
		t.Fatalf("Search drill topic_id: %v", err)
	}
	if len(drill.Messages) != 40 {
		t.Fatalf("expected flat 40 hits for topic_id drill, got %d", len(drill.Messages))
	}

	// Mixed long + short term search (FTS + LIKE).
	mixed, err := s.Search(ctx, SearchOptions{Query: "无穷模式 第1", PerTopic: 1})
	if err != nil {
		t.Fatalf("Search mixed terms: %v", err)
	}
	if len(mixed.Messages) == 0 {
		t.Fatalf("expected mixed long+short term search to return hits")
	}
}

func TestSearchExplainQueryPlanEliminatesFullScan(t *testing.T) {
	ctx := context.Background()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "计划测试话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	for i := 0; i < 200; i++ {
		if _, err := s.CreateMessage(ctx, Message{
			TopicID:    tp.ID,
			SenderType: SenderUser,
			Content:    fmt.Sprintf("普通消息第 %d 条", i),
			Status:     StatusComplete,
		}); err != nil {
			t.Fatalf("seed msg %d: %v", i, err)
		}
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID:     tp.ID,
		SenderType:  SenderUser,
		Content:     "带附件",
		Attachments: []Attachment{{Name: "表情包.gif"}},
		Status:      StatusComplete,
	}); err != nil {
		t.Fatalf("seed att msg: %v", err)
	}
	_, _ = s.db.ExecContext(ctx, `ANALYZE`)

	unionSQL, unionArgs, _ := s.buildMessageRowIDUnionSQL(ctx, []string{"表情包"}, true)
	q := `EXPLAIN QUERY PLAN WITH ids AS (` + unionSQL + `)
		SELECT m.id FROM ids
		CROSS JOIN messages m ON m.rowid = ids.rid
		JOIN topics t ON t.id = m.topic_id
		WHERE m.status != 'streaming'
		LIMIT 30`
	rows, err := s.db.QueryContext(ctx, q, unionArgs...)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN: %v", err)
	}
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan plan: %v", err)
		}
		plan.WriteString(detail)
		plan.WriteByte('\n')
	}
	out := plan.String()
	t.Logf("EXPLAIN QUERY PLAN:\n%s", out)
	if !strings.Contains(out, "messages_fts") {
		t.Fatalf("expected plan to use messages_fts, got:\n%s", out)
	}
	if !strings.Contains(out, "idx_messages_with_attachments") {
		t.Fatalf("expected plan to use partial index idx_messages_with_attachments, got:\n%s", out)
	}
	if strings.Contains(out, "SCAN m\n") || strings.Contains(out, "SCAN messages\n") {
		t.Fatalf("unexpected full table scan on messages:\n%s", out)
	}
}

func BenchmarkSearchGroupedVsFlat_50k(b *testing.B) {
	ctx := context.Background()
	dbPath := filepath.Join(b.TempDir(), "bench50k.db")
	s, err := Open(dbPath)
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	defer s.Close()

	const topicsN = 50
	const msgsPerTopic = 1000
	topicIDs := make([]string, topicsN)
	for i := 0; i < topicsN; i++ {
		tp, err := s.CreateTopic(ctx, Topic{Title: fmt.Sprintf("基准话题 %d", i)}, nil)
		if err != nil {
			b.Fatalf("CreateTopic %d: %v", i, err)
		}
		topicIDs[i] = tp.ID
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		b.Fatalf("BeginTx: %v", err)
	}
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO messages (id, topic_id, seq, channel, sender_type, sender_name, content, attachments_json, status, created_at)
		VALUES (?, ?, ?, 'public', 'user', 'u', ?, ?, 'complete', ?)`)
	if err != nil {
		b.Fatalf("Prepare: %v", err)
	}
	baseTime := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for tIdx, tid := range topicIDs {
		for mIdx := 1; mIdx <= msgsPerTopic; mIdx++ {
			content := fmt.Sprintf("普通聊天内容 topic=%d seq=%d", tIdx, mIdx)
			att := "[]"
			if mIdx%50 == 0 {
				content = fmt.Sprintf("讨论 无穷模式 优化方案 topic=%d seq=%d", tIdx, mIdx)
			}
			if mIdx%250 == 0 {
				att = `[{"name":"表情包-测试.gif"}]`
			}
			ts := formatSortableTimestamp(baseTime.Add(time.Duration(tIdx*msgsPerTopic+mIdx) * time.Second))
			if _, err := stmt.ExecContext(ctx, fmt.Sprintf("m-%d-%d", tIdx, mIdx), tid, mIdx, content, att, ts); err != nil {
				b.Fatalf("insert: %v", err)
			}
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		b.Fatalf("Commit: %v", err)
	}
	_, _ = s.db.ExecContext(ctx, `ANALYZE`)

	b.Run("Flat_Union_Limit30", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			res, err := s.Search(ctx, SearchOptions{Query: "无穷模式", Limit: 30})
			if err != nil || len(res.Messages) != 30 {
				b.Fatalf("flat search: err=%v len=%d", err, len(res.Messages))
			}
		}
	})
	b.Run("Grouped_PerTopic1_Works_Limit30", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			res, err := s.Search(ctx, SearchOptions{Query: "无穷模式", PerTopic: 1, IncludeWorks: true, Limit: 30})
			if err != nil || len(res.Messages) != 30 {
				b.Fatalf("grouped search: err=%v len=%d", err, len(res.Messages))
			}
		}
	})
	b.Run("Attachment_PartialIndex_Limit30", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			res, err := s.Search(ctx, SearchOptions{Query: "表情包", PerTopic: 1, IncludeWorks: true, Limit: 30})
			if err != nil || len(res.Messages) == 0 {
				b.Fatalf("att search: err=%v len=%d", err, len(res.Messages))
			}
		}
	})
}
