package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSearchLegacyDBUpgradeAddsAttachmentIndexAndTitleHistory(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-search.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "旧库升级话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:     tp.ID,
		SenderType:  SenderUser,
		Content:     "旧库附件消息关键词 legacyattach",
		Attachments: []Attachment{{Name: "表情包.gif"}},
		Status:      StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}
	// Simulate pre-attachments_json / pre-title_history databases.
	for _, stmt := range []string{
		`DROP INDEX IF EXISTS idx_messages_with_attachments`,
		`ALTER TABLE messages DROP COLUMN attachments_json`,
		`ALTER TABLE topics DROP COLUMN title_history`,
	} {
		if _, err := st.db.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("prepare legacy db (%s): %v", stmt, err)
		}
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close legacy: %v", err)
	}

	upgraded, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen legacy DB failed: %v", err)
	}
	defer upgraded.Close()
	var idxCount int
	if err := upgraded.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_with_attachments'`).Scan(&idxCount); err != nil {
		t.Fatalf("check attachment index: %v", err)
	}
	if idxCount != 1 {
		t.Fatalf("expected idx_messages_with_attachments after upgrade, got %d", idxCount)
	}
	if !upgraded.hasTitleHistoryCol.Load() {
		t.Fatalf("expected hasTitleHistoryCol=true after upgrade")
	}
	res, err := upgraded.Search(ctx, SearchOptions{Query: "legacyattach"})
	if err != nil {
		t.Fatalf("Search after upgrade: %v", err)
	}
	if len(res.Messages) != 1 || res.Messages[0].Snippet == "" {
		t.Fatalf("expected legacy message after upgrade, got %+v", res.Messages)
	}
	// Newly recorded history works after upgrade.
	got, err := upgraded.UpdateTopic(ctx, Topic{ID: tp.ID, Title: "升级后新标题", Status: tp.Status})
	if err != nil {
		t.Fatalf("UpdateTopic after upgrade: %v", err)
	}
	oldRes, err := upgraded.Search(ctx, SearchOptions{Query: "旧库升级话题"})
	if err != nil {
		t.Fatalf("Search old title after upgrade: %v", err)
	}
	if len(oldRes.Topics) != 1 || oldRes.Topics[0].TopicID != got.ID || oldRes.Topics[0].MatchedOldTitle != "旧库升级话题" {
		t.Fatalf("expected matchedOldTitle after upgrade, got %+v", oldRes.Topics)
	}
}

func TestSearchBackfillWorksTopicTitleOnce(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-backfill.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "猫咖Q版动态表情包制作"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	nowStr := formatSortableTimestamp(time.Now().UTC())
	if _, err := st.db.ExecContext(ctx, `
		INSERT INTO works (id, slug, title, kind, topic_id, topic_title, project_name, latest_version, created_at, updated_at)
		VALUES ('w-backfill', 'w-backfill', '表情包作品', 'html', ?, ?, 'proj', 1, ?, ?)`,
		tp.ID, "猫咖Q版动态表情包制作", nowStr, nowStr); err != nil {
		t.Fatalf("insert work snapshot: %v", err)
	}
	// Simulate a legacy database: topic already renamed, no title_history, migration flag absent.
	if _, err := st.db.ExecContext(ctx, `UPDATE topics SET title = ?, title_history = '' WHERE id = ?`, "作品库图集实施（PR3）", tp.ID); err != nil {
		t.Fatalf("set legacy renamed topic: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, settingTopicTitleHistoryBackfillV1); err != nil {
		t.Fatalf("clear backfill setting: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen for backfill: %v", err)
	}
	flag, err := reopened.GetSetting(ctx, settingTopicTitleHistoryBackfillV1)
	if err != nil || flag != "1" {
		t.Fatalf("expected backfill setting=1, got %q err=%v", flag, err)
	}
	res, err := reopened.Search(ctx, SearchOptions{Query: "表情包"})
	if err != nil {
		t.Fatalf("Search old works title: %v", err)
	}
	if len(res.Topics) != 1 || res.Topics[0].TopicID != tp.ID || res.Topics[0].MatchedOldTitle != "猫咖Q版动态表情包制作" {
		t.Fatalf("expected backfilled matchedOldTitle, got %+v", res.Topics)
	}
	// Once migrated, clearing history and reopening must NOT rerun the one-time backfill.
	if _, err := reopened.db.ExecContext(ctx, `UPDATE topics SET title_history = '' WHERE id = ?`, tp.ID); err != nil {
		t.Fatalf("clear history: %v", err)
	}
	if err := reopened.Close(); err != nil {
		t.Fatalf("Close reopened: %v", err)
	}
	again, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen again: %v", err)
	}
	defer again.Close()
	var history string
	if err := again.db.QueryRowContext(ctx, `SELECT title_history FROM topics WHERE id = ?`, tp.ID).Scan(&history); err != nil {
		t.Fatalf("read history: %v", err)
	}
	if history != "" {
		t.Fatalf("one-time backfill reran unexpectedly: %q", history)
	}
}

func TestSearchTitleHistoryBoundsAndStrictMatch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, placeholder := range []string{"", " 新话题 ", "New Topic", "新子话题", "未命名子话题", "Untitled Subtopic"} {
		if !IsPlaceholderTopicTitle(placeholder) {
			t.Fatalf("expected placeholder %q to be recognized", placeholder)
		}
	}
	history := ""
	titles := []string{"标题零", "标题一", "标题二", "标题三", "标题四", "标题五", "标题六", "标题七", "标题八", "标题九"}
	for i := 1; i < len(titles); i++ {
		history = appendTitleHistory(history, titles[i-1], titles[i])
	}
	lines := strings.Split(history, "\n")
	if len(lines) != maxTitleHistoryEntries || lines[0] != titles[0] || lines[len(lines)-1] != titles[len(titles)-2] {
		t.Fatalf("unexpected bounded history: %q", history)
	}
	if got := appendTitleHistory("旧标题\n", "新标题\n换行", "当前"); strings.Contains(got, "\n\n") {
		t.Fatalf("history lines must be flattened: %q", got)
	}
	longA := strings.Repeat("长", 400)
	longB := strings.Repeat("短", 300)
	capped := appendTitleHistory(longA, longB, "当前")
	if utf8.RuneCountInString(capped) > maxTitleHistoryRunes {
		t.Fatalf("history exceeded rune cap: %d", utf8.RuneCountInString(capped))
	}

	st, err := Open(filepath.Join(t.TempDir(), "strict-match.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	crossLine, err := st.CreateTopic(ctx, Topic{Title: "跨行误拼测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic cross: %v", err)
	}
	singleLine, err := st.CreateTopic(ctx, Topic{Title: "单行命中测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic single: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `UPDATE topics SET title_history = ? WHERE id = ?`, "AlphaBeta\nGammaDelta", crossLine.ID); err != nil {
		t.Fatalf("set cross history: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `UPDATE topics SET title_history = ? WHERE id = ?`, "AlphaBeta GammaDelta", singleLine.ID); err != nil {
		t.Fatalf("set single history: %v", err)
	}
	res, err := st.Search(ctx, SearchOptions{Query: "AlphaBeta GammaDelta"})
	if err != nil {
		t.Fatalf("Search strict: %v", err)
	}
	if len(res.Topics) != 1 || res.Topics[0].TopicID != singleLine.ID || res.Topics[0].MatchedOldTitle != "AlphaBeta GammaDelta" {
		t.Fatalf("strict single-line history match failed: %+v", res.Topics)
	}
}

func TestSearchSwapTestA_RenameAndLegacyReadOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "swap_a.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	tp, err := s.CreateTopic(ctx, Topic{Title: "新话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	for _, title := range []string{
		"登录鉴权重构", "鉴权中间层拆分", "OAuth 回调修复", "OAuth2 状态校验",
		"回调签名优化", "会话刷新边界", "令牌过期清理", "最终鉴权定稿",
	} {
		tp.Title = title
		tp, err = s.UpdateTopic(ctx, tp)
		if err != nil {
			t.Fatalf("UpdateTopic(%s): %v", title, err)
		}
	}
	var rawHist string
	if err := s.db.QueryRowContext(ctx, `SELECT title_history FROM topics WHERE id = ?`, tp.ID).Scan(&rawHist); err != nil {
		t.Fatalf("select title_history: %v", err)
	}
	if strings.Contains(rawHist, "新话题") {
		t.Fatalf("placeholder leaked into title_history: %q", rawHist)
	}
	lines := strings.Split(rawHist, "\n")
	if len(lines) > maxTitleHistoryEntries || lines[0] != "登录鉴权重构" {
		t.Fatalf("unexpected history bounds/order: %q", rawHist)
	}
	res, err := s.Search(ctx, SearchOptions{Query: "登录鉴权重构"})
	if err != nil {
		t.Fatalf("Search old title: %v", err)
	}
	if len(res.Topics) != 1 || res.Topics[0].TopicID != tp.ID || res.Topics[0].MatchedOldTitle != "登录鉴权重构" {
		t.Fatalf("expected old-title hit, got %+v", res.Topics)
	}
	curRes, err := s.Search(ctx, SearchOptions{Query: "最终鉴权定稿"})
	if err != nil {
		t.Fatalf("Search current title: %v", err)
	}
	if len(curRes.Topics) != 1 || curRes.Topics[0].MatchedOldTitle != "" {
		t.Fatalf("current title hit must not set matchedOldTitle: %+v", curRes.Topics)
	}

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
	if err != nil || len(roRes.Topics) != 1 || roRes.Topics[0].Title != "旧库会话" {
		t.Fatalf("legacy read-only Search failed: res=%+v err=%v", roRes, err)
	}
}

func TestSearchSwapTestB_GroupedWorksAndFilters(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "swap_b.db"))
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
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tSpam.ID, SenderType: SenderAgent, AgentID: "ag1",
		Content: "无穷模式 流式草稿不应命中", Status: StatusStreaming,
	}); err != nil {
		t.Fatalf("CreateMessage streaming: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tSpam.ID, Channel: ChannelDM, SenderType: SenderAgent,
		AgentID: "ag1", RecipientAgentID: "ag2", Content: "无穷模式 私聊消息", Status: StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage dm: %v", err)
	}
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
	nowStr := formatSortableTimestamp(time.Now().UTC())
	for _, w := range []struct{ id, slug, title, tid, ttitle, pname string }{
		{"w1", "w-active", "无穷模式活跃稿", tSpam.ID, "高频热帖", "projB"},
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

	def, err := s.Search(ctx, SearchOptions{Query: "无穷模式", ViewerAgentID: "ag3", Limit: 30})
	if err != nil {
		t.Fatalf("Search default: %v", err)
	}
	if len(def.Works) != 0 || len(def.Messages) != 30 || def.HasMoreMessages {
		t.Fatalf("default flat contract broken: works=%d messages=%d", len(def.Works), len(def.Messages))
	}

	g1, err := s.Search(ctx, SearchOptions{Query: "无穷模式", PerTopic: 1, IncludeWorks: true, ViewerAgentID: "ag3", Limit: 3})
	if err != nil {
		t.Fatalf("Search per_topic=1: %v", err)
	}
	if len(g1.Messages) != 3 || len(g1.Works) != 3 {
		t.Fatalf("expected 3 grouped messages and 3 works, got %d/%d", len(g1.Messages), len(g1.Works))
	}
	for _, m := range g1.Messages {
		if m.TopicID == tSpam.ID && m.TopicHitCount != 40 {
			t.Fatalf("expected deduped topicHitCount=40, got %d", m.TopicHitCount)
		}
	}

	g2, err := s.Search(ctx, SearchOptions{Query: "无穷模式", ProjectID: projA.ID, PerTopic: 2, IncludeWorks: true, ViewerAgentID: "ag3", Limit: 30})
	if err != nil {
		t.Fatalf("Search per_topic=2: %v", err)
	}
	spamRows := 0
	for _, m := range g2.Messages {
		if m.TopicID == tSpam.ID {
			spamRows++
		}
	}
	if spamRows != 2 || len(g2.Works) != 2 {
		t.Fatalf("expected 2 spam rows + 2 projA works, got rows=%d works=%+v", spamRows, g2.Works)
	}
	clamped, err := s.Search(ctx, SearchOptions{Query: "无穷模式", PerTopic: 99, ViewerAgentID: "ag3", Limit: 50})
	if err != nil {
		t.Fatalf("Search per_topic clamp: %v", err)
	}
	clampedSpam := 0
	for _, m := range clamped.Messages {
		if m.TopicID == tSpam.ID {
			clampedSpam++
		}
	}
	if clampedSpam != 5 {
		t.Fatalf("expected per_topic clamp to 5, got %d", clampedSpam)
	}

	archOnly, err := s.Search(ctx, SearchOptions{Query: "无穷模式", Archived: "only", IncludeWorks: true})
	if err != nil || len(archOnly.Works) != 1 || archOnly.Works[0].WorkID != "w2" {
		t.Fatalf("archived=only works unexpected: %+v err=%v", archOnly.Works, err)
	}
	archExcl, err := s.Search(ctx, SearchOptions{Query: "无穷模式", Archived: "exclude", IncludeWorks: true})
	if err != nil || len(archExcl.Works) != 2 {
		t.Fatalf("archived=exclude works unexpected: %+v err=%v", archExcl.Works, err)
	}
	drill, err := s.Search(ctx, SearchOptions{Query: "无穷模式", TopicID: tSpam.ID, PerTopic: 1, ViewerAgentID: "ag3", Limit: 100})
	if err != nil || len(drill.Messages) != 40 || len(drill.Works) != 0 {
		t.Fatalf("topic_id drill unexpected: msgs=%d works=%d err=%v", len(drill.Messages), len(drill.Works), err)
	}
	mixed, err := s.Search(ctx, SearchOptions{Query: "无穷模式 第1", PerTopic: 1})
	if err != nil || len(mixed.Messages) == 0 {
		t.Fatalf("mixed long+short search failed: %+v err=%v", mixed.Messages, err)
	}
}

func TestSearchSingleTopicOffsetPagination105(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "paging105.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()
	tp, err := s.CreateTopic(ctx, Topic{Title: "分页测试话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	created := map[string]bool{}
	for i := 1; i <= 105; i++ {
		m, err := s.CreateMessage(ctx, Message{
			TopicID: tp.ID, SenderType: SenderUser, Status: StatusComplete,
			Content: fmt.Sprintf("第%d条 分页检索needle 内容", i),
		})
		if err != nil {
			t.Fatalf("CreateMessage %d: %v", i, err)
		}
		created[m.ID] = true
	}
	seen := map[string]bool{}
	checkPage := func(offset, wantLen int, wantMore bool) {
		t.Helper()
		res, err := s.Search(ctx, SearchOptions{Query: "分页检索needle", TopicID: tp.ID, Limit: 50, Offset: offset})
		if err != nil {
			t.Fatalf("Search offset=%d: %v", offset, err)
		}
		if len(res.Messages) != wantLen || res.HasMoreMessages != wantMore {
			t.Fatalf("offset=%d: got len=%d hasMore=%v, want len=%d hasMore=%v", offset, len(res.Messages), res.HasMoreMessages, wantLen, wantMore)
		}
		for _, m := range res.Messages {
			if seen[m.MessageID] {
				t.Fatalf("duplicate message across pages: %s", m.MessageID)
			}
			if !created[m.MessageID] {
				t.Fatalf("unexpected message id: %s", m.MessageID)
			}
			seen[m.MessageID] = true
		}
	}
	checkPage(0, 50, true)
	checkPage(50, 50, true)
	checkPage(100, 5, false)
	if len(seen) != 105 {
		t.Fatalf("expected 105 unique messages across pages, got %d", len(seen))
	}
	// Default flat global path keeps legacy budget/no hasMore flag at offset 0.
	def, err := s.Search(ctx, SearchOptions{Query: "分页检索needle", Limit: 50})
	if err != nil || len(def.Messages) != 50 || def.HasMoreMessages {
		t.Fatalf("default flat contract changed: len=%d hasMore=%v err=%v", len(def.Messages), def.HasMoreMessages, err)
	}
}

func TestSearchTopicsEarlyLimitReleasesConnection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "topic_limit_release.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()
	proj, err := s.EnsureProject(ctx, "proj-limit", t.TempDir())
	if err != nil {
		t.Fatalf("EnsureProject: %v", err)
	}
	for i := 0; i < 10; i++ {
		if _, err := s.CreateTopic(ctx, Topic{Title: fmt.Sprintf("连接释放回归话题 %02d", i)}, []string{proj.ID}); err != nil {
			t.Fatalf("CreateTopic %d: %v", i, err)
		}
	}
	check := func(name string, limit, want int) {
		t.Helper()
		callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		res, err := s.Search(callCtx, SearchOptions{Query: "连接释放回归话题", Limit: limit})
		if err != nil {
			t.Fatalf("%s: Search failed: %v", name, err)
		}
		if len(res.Topics) != want {
			t.Fatalf("%s: got %d topics, want %d", name, len(res.Topics), want)
		}
		for _, hit := range res.Topics {
			if len(hit.Projects) != 1 || hit.Projects[0].ID != proj.ID {
				t.Fatalf("%s: topic %s projects incomplete: %+v", name, hit.TopicID, hit.Projects)
			}
		}
	}
	check("exact10", 30, 10)
	if _, err := s.CreateTopic(ctx, Topic{Title: "连接释放回归话题 11"}, []string{proj.ID}); err != nil {
		t.Fatalf("CreateTopic 11: %v", err)
	}
	check("eleven", 30, 10)
	check("limit1", 1, 1)
}

func TestSearchGroupedHasMoreFirstAndLastPage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "grouped_pages.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()
	for i := 0; i < 31; i++ {
		tp, err := s.CreateTopic(ctx, Topic{Title: fmt.Sprintf("聚合分页话题 %02d", i)}, nil)
		if err != nil {
			t.Fatalf("CreateTopic %d: %v", i, err)
		}
		if _, err := s.CreateMessage(ctx, Message{
			TopicID: tp.ID, SenderType: SenderUser, Status: StatusComplete,
			Content: fmt.Sprintf("聚合分页检查 needle 第%d条", i),
		}); err != nil {
			t.Fatalf("CreateMessage %d: %v", i, err)
		}
	}
	first, err := s.Search(ctx, SearchOptions{Query: "聚合分页检查", PerTopic: 1, Limit: 30})
	if err != nil {
		t.Fatalf("Search first page: %v", err)
	}
	if len(first.Messages) != 30 || !first.HasMoreMessages {
		t.Fatalf("first page: len=%d hasMore=%v", len(first.Messages), first.HasMoreMessages)
	}
	seen := map[string]bool{}
	for _, m := range first.Messages {
		if seen[m.MessageID] {
			t.Fatalf("duplicate message in first page: %s", m.MessageID)
		}
		seen[m.MessageID] = true
	}
	last, err := s.Search(ctx, SearchOptions{Query: "聚合分页检查", PerTopic: 1, Limit: 30, Offset: 30})
	if err != nil {
		t.Fatalf("Search last page: %v", err)
	}
	if len(last.Messages) != 1 || last.HasMoreMessages {
		t.Fatalf("last page: len=%d hasMore=%v", len(last.Messages), last.HasMoreMessages)
	}
	if seen[last.Messages[0].MessageID] {
		t.Fatalf("duplicate message across grouped pages: %s", last.Messages[0].MessageID)
	}
}

func TestSearchProductionExplainPlans(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "explain.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	tp, err := s.CreateTopic(ctx, Topic{Title: "计划测试话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	// Seed in a single transaction so SQLite does not fsync 1,200 separate commits under -race.
	otherIDs := make([]string, 20)
	for i := range otherIDs {
		other, err := s.CreateTopic(ctx, Topic{Title: fmt.Sprintf("其他话题 %d", i)}, nil)
		if err != nil {
			t.Fatalf("CreateTopic filler %d: %v", i, err)
		}
		otherIDs[i] = other.ID
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO messages (id, topic_id, seq, channel, sender_type, content, status, created_at)
		VALUES (?, ?, ?, 'public', 'user', ?, 'complete', ?)`)
	if err != nil {
		_ = tx.Rollback()
		t.Fatalf("Prepare: %v", err)
	}
	for i := 0; i < 200; i++ {
		if _, err := stmt.ExecContext(ctx,
			fmt.Sprintf("plan-msg-%d", i), tp.ID, int64(i+1), fmt.Sprintf("普通消息第 %d 条", i),
			formatSortableTimestamp(time.Date(2026, 1, 1, 0, 0, i, 0, time.UTC))); err != nil {
			stmt.Close()
			_ = tx.Rollback()
			t.Fatalf("seed msg %d: %v", i, err)
		}
	}
	// Add unrelated topics so the topic_id predicate is selectively indexed under ANALYZE.
	for i, otherID := range otherIDs {
		for j := 0; j < 50; j++ {
			if _, err := stmt.ExecContext(ctx,
				fmt.Sprintf("filler-%d-%d", i, j), otherID, int64(j+1), fmt.Sprintf("填充消息 %d-%d", i, j),
				formatSortableTimestamp(time.Date(2026, 1, 1, 0, 0, j, 0, time.UTC))); err != nil {
				stmt.Close()
				_ = tx.Rollback()
				t.Fatalf("seed filler %d-%d: %v", i, j, err)
			}
		}
	}
	stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	if _, err := s.CreateMessage(ctx, Message{
		TopicID: tp.ID, SenderType: SenderUser, Content: "带附件", Status: StatusComplete,
		Attachments: []Attachment{{Name: "表情包.gif"}},
	}); err != nil {
		t.Fatalf("seed att msg: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `ANALYZE`); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}
	qlog := wrapStoreWithQueryCounter(t, s)
	assertNoFullMessageScan := func(plan string) {
		t.Helper()
		for _, line := range strings.Split(plan, "\n") {
			u := strings.ToUpper(strings.TrimSpace(line))
			indexedScan := strings.Contains(u, " USING INDEX ")
			if u == "SCAN M" || strings.HasPrefix(u, "SCAN M ") || strings.HasPrefix(u, "SCAN M2") ||
				u == "SCAN MESSAGES" || (strings.HasPrefix(u, "SCAN MESSAGES ") && !indexedScan) {
				t.Fatalf("plan full-scans messages:\n%s", plan)
			}
		}
	}
	findQuery := func(needle string) sqlQueryRecord {
		t.Helper()
		for _, rec := range qlog.snapshotRecords() {
			if strings.Contains(rec.query, needle) {
				return rec
			}
		}
		t.Fatalf("no captured production SQL containing %q; got %d queries", needle, len(qlog.snapshotRecords()))
		return sqlQueryRecord{}
	}

	qlog.reset()
	if _, err := s.Search(ctx, SearchOptions{Query: "表情包", Limit: 30}); err != nil {
		t.Fatalf("global FTS search: %v", err)
	}
	for _, rec := range qlog.snapshotRecords() {
		if strings.Contains(strings.ToUpper(rec.query), "PRAGMA") {
			t.Fatalf("search hot path leaked PRAGMA: %s", rec.query)
		}
	}
	global := findQuery("WITH ids AS")
	plan := explainQueryPlan(t, s, global.query, global.args...)
	t.Logf("global FTS+attachment plan:\n%s", plan)
	if !strings.Contains(plan, "messages_fts") || !strings.Contains(plan, "idx_messages_with_attachments") {
		t.Fatalf("global plan must use messages_fts + attachment partial index:\n%s", plan)
	}
	assertNoFullMessageScan(plan)

	qlog.reset()
	if _, err := s.Search(ctx, SearchOptions{Query: "表情包", PerTopic: 1, Limit: 30}); err != nil {
		t.Fatalf("grouped FTS search: %v", err)
	}
	grouped := findQuery("ROW_NUMBER() OVER")
	plan = explainQueryPlan(t, s, grouped.query, grouped.args...)
	t.Logf("grouped window plan:\n%s", plan)
	if !strings.Contains(plan, "messages_fts") || !strings.Contains(plan, "idx_messages_with_attachments") {
		t.Fatalf("grouped window plan must use messages_fts + attachment partial index:\n%s", plan)
	}
	assertNoFullMessageScan(plan)

	qlog.reset()
	if _, err := s.Search(ctx, SearchOptions{Query: "表情", TopicID: tp.ID, Limit: 30}); err != nil {
		t.Fatalf("single-topic short search: %v", err)
	}
	single := findQuery("m.topic_id = ?")
	plan = explainQueryPlan(t, s, single.query, single.args...)
	t.Logf("single-topic short-term plan:\n%s", plan)
	if strings.Contains(plan, "TEMP B-TREE") || !strings.Contains(plan, "idx_messages_topic_seq") {
		t.Fatalf("single-topic short search must use idx_messages_topic_seq:\n%s", plan)
	}
	assertNoFullMessageScan(plan)

	qlog.reset()
	if _, err := s.Search(ctx, SearchOptions{TopicID: tp.ID, SenderType: "user", Channel: "public", Limit: 30}); err != nil {
		t.Fatalf("Search by sender: %v", err)
	}
	finder := findQuery("ORDER BY m.seq DESC")
	plan = explainQueryPlan(t, s, finder.query, finder.args...)
	t.Logf("Empty keyword sender plan:\n%s", plan)
	if strings.Contains(plan, "TEMP B-TREE") || !strings.Contains(plan, "idx_messages_topic_sender_seq") {
		t.Fatalf("sender search needs ordered topic index:\n%s", plan)
	}
	assertNoFullMessageScan(plan)

	if _, err := s.db.ExecContext(ctx, "UPDATE messages SET channel='',content='旧库' WHERE topic_id=? AND seq=1", tp.ID); err != nil {
		t.Fatal(err)
	}
	res, err := s.Search(ctx, SearchOptions{TopicID: tp.ID, Channel: "public", Query: "旧库"})
	if err != nil || len(res.Messages) != 1 || res.Messages[0].Seq != 1 {
		t.Fatalf("legacy public message: %+v, %v", res.Messages, err)
	}
}
