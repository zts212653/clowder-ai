package store

import (
	"bytes"
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestSearchTopicsAndMessages(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()
	if err := st.SeedDefaultAgents(ctx); err != nil {
		t.Fatalf("seed agents: %v", err)
	}

	projA, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatalf("projA: %v", err)
	}
	projB, err := st.EnsureProject(ctx, "heinote", t.TempDir())
	if err != nil {
		t.Fatalf("projB: %v", err)
	}

	topicA, err := st.CreateTopic(ctx, Topic{Title: "猫咖搜索重构"}, []string{projA.ID})
	if err != nil {
		t.Fatalf("topicA: %v", err)
	}
	topicB, err := st.CreateTopic(ctx, Topic{Title: "小黑笔记同步"}, []string{projB.ID})
	if err != nil {
		t.Fatalf("topicB: %v", err)
	}

	m1, err := st.CreateMessage(ctx, Message{
		TopicID:    topicA.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		SenderName: "你",
		Content:    "我们用 SQLite FTS5 trigram 给猫咖做全文检索，支持 foo-bar 和 100% 精度",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("m1: %v", err)
	}

	// Simulate streaming message then UpdateMessage (verifies FTS UPDATE trigger).
	m2, err := st.CreateMessage(ctx, Message{
		TopicID:    topicA.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		SenderName: "Claude",
		AgentID:    "claude",
		Content:    "",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatalf("m2 create: %v", err)
	}
	m2.Content = "已经把跨 CLI 会话读取器封装在 internal/runtime 里了。"
	m2.Status = StatusComplete
	if err := st.UpdateMessage(ctx, m2); err != nil {
		t.Fatalf("m2 update: %v", err)
	}

	// DM between claude and codex (should be hidden from gemini when ViewerAgentID="gemini").
	_, err = st.CreateMessage(ctx, Message{
		TopicID:          topicA.ID,
		Channel:          ChannelDM,
		SenderType:       SenderAgent,
		SenderName:       "Claude",
		AgentID:          "claude",
		RecipientAgentID: "codex",
		Content:          "私下同步一个秘密代号 omega-secret",
		Status:           StatusComplete,
	})
	if err != nil {
		t.Fatalf("dm: %v", err)
	}

	_, err = st.CreateMessage(ctx, Message{
		TopicID:    topicB.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		SenderName: "你",
		Content:    "另一个项目的猫咖迁移说明",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("m3: %v", err)
	}

	// 1. Short Chinese query (2 runes -> LIKE fallback) matches topic title + messages.
	res, err := st.Search(ctx, SearchOptions{Query: "猫咖"})
	if err != nil {
		t.Fatalf("search 猫咖: %v", err)
	}
	if len(res.Topics) != 1 || res.Topics[0].TopicID != topicA.ID {
		t.Fatalf("expected 1 topic hit for 猫咖, got %+v", res.Topics)
	}
	if len(res.Messages) != 2 {
		t.Fatalf("expected 2 message hits for 猫咖, got %d", len(res.Messages))
	}

	// 2. 3+ rune trigram query + special chars ("foo-bar 100%") hits m1.
	res, err = st.Search(ctx, SearchOptions{Query: `foo-bar 100%`})
	if err != nil {
		t.Fatalf("search special chars: %v", err)
	}
	if len(res.Messages) != 1 || res.Messages[0].MessageID != m1.ID {
		t.Fatalf("expected m1 hit for special chars, got %+v", res.Messages)
	}

	// 3. Updated streaming message must be searchable via FTS5 trigger.
	res, err = st.Search(ctx, SearchOptions{Query: "internal/runtime"})
	if err != nil {
		t.Fatalf("search updated msg: %v", err)
	}
	if len(res.Messages) != 1 || res.Messages[0].MessageID != m2.ID {
		t.Fatalf("expected m2 hit after UpdateMessage, got %+v", res.Messages)
	}

	// 4. Multi-term mixed short + long query ("猫咖 trigram").
	res, err = st.Search(ctx, SearchOptions{Query: "猫咖 trigram"})
	if err != nil {
		t.Fatalf("search mixed: %v", err)
	}
	if len(res.Messages) != 1 || res.Messages[0].MessageID != m1.ID {
		t.Fatalf("expected m1 for mixed query, got %+v", res.Messages)
	}

	// 5. Project filter restricts scope.
	res, err = st.Search(ctx, SearchOptions{Query: "猫咖", ProjectID: projB.ID})
	if err != nil {
		t.Fatalf("search projB: %v", err)
	}
	if len(res.Messages) != 1 || res.Messages[0].TopicID != topicB.ID {
		t.Fatalf("expected only topicB hit under projB, got %+v", res.Messages)
	}

	// 6. ViewerAgentID isolates unrelated DMs.
	res, err = st.Search(ctx, SearchOptions{Query: "omega-secret", ViewerAgentID: "gemini"})
	if err != nil {
		t.Fatalf("search dm viewer gemini: %v", err)
	}
	if len(res.Messages) != 0 {
		t.Fatalf("expected 0 hits for unrelated agent gemini, got %+v", res.Messages)
	}
	res, err = st.Search(ctx, SearchOptions{Query: "omega-secret", ViewerAgentID: "codex"})
	if err != nil {
		t.Fatalf("search dm viewer codex: %v", err)
	}
	if len(res.Messages) != 1 {
		t.Fatalf("expected 1 hit for DM recipient codex, got %+v", res.Messages)
	}

	// 7. Read-only open works concurrently and exposes ListAllCLISessionIDs.
	if err := st.UpsertAgentSession(ctx, AgentSession{
		TopicID:      topicA.ID,
		AgentID:      "claude",
		CLISessionID: "sess-xyz-123",
		LastSeenSeq:  2,
	}); err != nil {
		t.Fatalf("upsert session: %v", err)
	}
	ro, err := OpenReadOnly(dbPath)
	if err != nil {
		t.Fatalf("open read-only: %v", err)
	}
	defer ro.Close()
	sids, err := ro.ListAllCLISessionIDs(ctx)
	if err != nil {
		t.Fatalf("list cli session ids: %v", err)
	}
	if sids["sess-xyz-123"] != topicA.ID {
		t.Fatalf("expected cli session id mapping, got %+v", sids)
	}
	roRes, err := ro.Search(ctx, SearchOptions{Query: "trigram", Since: time.Now().Add(-time.Hour)})
	if err != nil || len(roRes.Messages) != 1 {
		t.Fatalf("expected read-only search hit, got res=%+v err=%v", roRes, err)
	}

	// 8. Archive keeps topic searchable, excluded from ListTopics, included in ListArchivedTopics and archived filters.
	topicA.Archived = true
	if _, err := st.UpdateTopic(ctx, topicA); err != nil {
		t.Fatalf("archive topicA: %v", err)
	}
	activeTopics, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("list active topics: %v", err)
	}
	for _, tp := range activeTopics {
		if tp.ID == topicA.ID {
			t.Fatalf("archived topicA should be excluded from ListTopics")
		}
	}
	archivedTopics, err := st.ListArchivedTopics(ctx)
	if err != nil || len(archivedTopics) != 1 || archivedTopics[0].ID != topicA.ID || !archivedTopics[0].Archived {
		t.Fatalf("expected topicA in ListArchivedTopics, got %+v err=%v", archivedTopics, err)
	}
	resAll, err := st.Search(ctx, SearchOptions{Query: "trigram"})
	if err != nil || len(resAll.Messages) != 1 || !resAll.Messages[0].Archived {
		t.Fatalf("expected archived message hit in default search with Archived=true, got %+v err=%v", resAll, err)
	}
	resOnly, err := st.Search(ctx, SearchOptions{Query: "trigram", Archived: "only"})
	if err != nil || len(resOnly.Messages) != 1 || !resOnly.Messages[0].Archived {
		t.Fatalf("expected archived message hit with Archived=only, got %+v err=%v", resOnly, err)
	}
	resExclude, err := st.Search(ctx, SearchOptions{Query: "trigram", Archived: "exclude"})
	if err != nil || len(resExclude.Messages) != 0 {
		t.Fatalf("expected 0 hits with Archived=exclude, got %+v err=%v", resExclude, err)
	}

	// 9. DeleteTopic cleans up FTS index via ON DELETE CASCADE + AFTER DELETE trigger.
	if err := st.DeleteTopic(ctx, topicA.ID); err != nil {
		t.Fatalf("delete topicA: %v", err)
	}
	res, err = st.Search(ctx, SearchOptions{Query: "trigram"})
	if err != nil {
		t.Fatalf("search after delete: %v", err)
	}
	if len(res.Messages) != 0 {
		t.Fatalf("expected 0 hits after topic deletion, got %+v", res.Messages)
	}
}

func TestSearchSpawnSender(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "search.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for id, name := range map[string]string{"": "猫 (Delegated)", "dispatcher": "猫 (Delegated)", "system:agent-spawn": "你"} {
		tp, err := s.CreateTopic(ctx, Topic{Title: "dispatch"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range []Message{{AgentID: id, SenderName: name}, {SenderName: "你"}} {
			m.TopicID, m.SenderType, m.Content, m.Status = tp.ID, SenderUser, "派单验收", StatusComplete
			if _, err := s.CreateMessage(ctx, m); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.db.ExecContext(ctx, "UPDATE messages SET channel='' WHERE topic_id=? AND seq=1 AND agent_id=''", tp.ID); err != nil {
			t.Fatal(err)
		}
		res, err := s.Search(ctx, SearchOptions{TopicID: tp.ID, SenderType: "user", IncludeSpeakers: true})
		if err != nil || len(res.Messages) != 1 || res.Messages[0].Seq != 2 || len(res.Speakers) != 0 && id != "dispatcher" {
			t.Fatalf("self %q: %+v %v", id, res, err)
		}
		if id == "dispatcher" {
			if len(res.Speakers) != 1 || res.Speakers[0].AgentID != id {
				t.Fatalf("speakers: %+v", res.Speakers)
			}
			res, err = s.Search(ctx, SearchOptions{TopicID: tp.ID, Query: "派单验收", SenderType: "agent", AgentID: id})
			if err != nil || len(res.Messages) != 1 || res.Messages[0].Seq != 1 {
				t.Fatalf("dispatcher: %+v %v", res, err)
			}
		}
	}
}

func TestSearchUnicodeCaseFolding(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "unicode.db")
	st, err := OpenTest(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, Topic{Title: "Привет Über Αθήνα"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, Message{
		TopicID: tp.ID, Channel: ChannelPublic, SenderType: SenderUser, SenderName: "你",
		Content: "Привет мир и Über и École", Attachments: []Attachment{{Name: "Москва.pdf"}}, Status: StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	work, _, err := st.PublishWork(ctx, PublishWorkParams{
		Slug: "uber-spec", Title: "Привет Über Αθήνα Report", Kind: WorkKindDoc,
		TopicID: tp.ID, TopicTitle: tp.Title, FileName: "report.md",
	}, func(string, int) (string, int64, error) { return "v1/report.md", 12, nil })
	if err != nil {
		t.Fatal(err)
	}
	ro, err := OpenReadOnly(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()

	for _, q := range []string{"Привет", "привет", "Über", "über", "Αθήνα", "αθήνα"} {
		for _, reader := range []*Store{st, ro} {
			res, err := reader.Search(ctx, SearchOptions{Query: q, IncludeWorks: true})
			if err != nil || len(res.Topics) != 1 || res.Topics[0].TopicID != tp.ID || len(res.Works) != 1 || res.Works[0].WorkID != work.ID {
				t.Fatalf("topic/work search %q: topics=%+v works=%+v err=%v", q, res.Topics, res.Works, err)
			}
		}
		if works, err := st.ListWorks(ctx, ListWorksFilter{Query: q}); err != nil || len(works) != 1 || works[0].ID != work.ID {
			t.Fatalf("ListWorks %q: res=%+v err=%v", q, works, err)
		}
	}
	for _, opts := range []SearchOptions{
		{Query: "Üb"},
		{Query: "Üb", TopicID: tp.ID},
		{Query: "üb", PerTopic: 1},
		{Query: "Привет Üb", PerTopic: 1},
		{Query: "Москва"},
		{Query: "москва", TopicID: tp.ID},
	} {
		if res, err := st.Search(ctx, opts); err != nil || len(res.Messages) != 1 || res.Messages[0].MessageID != msg.ID {
			t.Fatalf("message search %+v: res=%+v err=%v", opts, res.Messages, err)
		}
	}
	var out bytes.Buffer
	if err := RunCommons(ctx, dbPath, `CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('Привет Über');`, false, &out); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{"привет", "Привет", "über", "Über"} {
		if page, err := ReadCommonsTableRows(ctx, dbPath, "notes", CommonsRowsOptions{Query: q}); err != nil || page.TotalRows != 1 {
			t.Fatalf("commons search %q: page=%+v err=%v", q, page, err)
		}
	}
}
