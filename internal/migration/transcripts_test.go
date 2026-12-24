package migration

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// v1EnvLine builds one JSONL event envelope line with real v1 shapes.
func v1EnvLine(threadID, sessionID, invocationID string, ts int64, event map[string]any) string {
	env := map[string]any{
		"v": 1, "t": ts, "threadId": threadID, "catId": "cat-x",
		"sessionId": sessionID, "cliSessionId": "cli-1",
		"invocationId": invocationID, "eventNo": ts, "event": event,
	}
	b, err := json.Marshal(env)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// v1AssembledEvent mirrors the real assembled envelope: the message channel
// body tail carries the conversation-history block with the user message,
// anchored by a sourceRefs message id.
func v1AssembledEvent(threadID, msgID, userText string) map[string]any {
	return v1AssembledEventFrom(threadID, msgID, "测试员", userText)
}

func v1AssembledEventFrom(threadID, msgID, speaker, userText string) map[string]any {
	body := "Identity: test agent\n\n---\n\n" +
		"[对话历史增量 - 智能窗口: 0 条已摘要, 1 条详细]\n" +
		"[" + msgID + "] [2026-10-25 13:30 UTC " + speaker + "] " + userText + "\n" +
		"[/对话历史]"
	return map[string]any{
		"type": "request_generation_assembled",
		"envelope": map[string]any{
			"channels": []any{
				map[string]any{
					"channel":    "message",
					"accuracy":   "exact",
					"sourceRefs": []any{map[string]any{"owner": "message", "ref": threadID + ":" + msgID}},
					"body":       body,
				},
			},
		},
	}
}

func v1TextEvent(content, mode string) map[string]any {
	e := map[string]any{"type": "text", "content": content}
	if mode != "" {
		e["outputMessage"] = map[string]any{"textMode": mode}
	}
	return e
}

// writeSessionDir materializes one session directory. liveLines feed
// events.live.jsonl; canonicalRows fill the canonical table. At minimum the
// marker sqlite file is created so the walker finds the directory.
func writeSessionDir(t *testing.T, root, threadID, adapter, sessionDir string, liveLines, canonicalRows []string) {
	t.Helper()
	dir := filepath.Join(root, "threads", threadID, adapter, "sessions", sessionDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	createCanonicalDB(t, filepath.Join(dir, "invocations.v1.sqlite"), canonicalRows)
	if liveLines != nil {
		if err := os.WriteFile(filepath.Join(dir, "events.live.jsonl"), []byte(strings.Join(liveLines, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func createCanonicalDB(t *testing.T, path string, projections []string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	schema := `CREATE TABLE canonical (
		logical_no INTEGER PRIMARY KEY,
		projection TEXT NOT NULL
	)`
	if _, err := db.Exec(schema); err != nil {
		t.Fatal(err)
	}
	for i, p := range projections {
		if _, err := db.Exec(`INSERT INTO canonical (logical_no, projection) VALUES (?, ?)`, i+1, p); err != nil {
			t.Fatal(err)
		}
	}
}

func v1CanonicalRow(threadID, sessionID, invocationID string, ts int64, event map[string]any) string {
	b, err := json.Marshal(map[string]any{
		"v": 1, "t": ts, "threadId": threadID, "sessionId": sessionID,
		"invocationId": invocationID, "eventNo": ts, "event": event,
	})
	if err != nil {
		panic(err)
	}
	return string(b)
}

func openImportTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestImportTranscriptsThreadTopicFromJsonl(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeSessionDir(t, root, "thr-A", "mcode", "s-1", []string{
		v1EnvLine("thr-A", "s-1", "inv-1", 1000, v1AssembledEvent("thr-A", "0001792935051653-000054-cfbdc53b", "你好呀")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1001, v1TextEvent("我来看看", "replace")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1002, map[string]any{"type": "done"}),
	}, nil)
	// Same thread, different adapter and later session: both fold into one topic.
	writeSessionDir(t, root, "thr-A", "zcode", "s-2", []string{
		v1EnvLine("thr-A", "s-2", "inv-2", 2000, v1AssembledEvent("thr-A", "0001792935059999-000099-deadbeef", "再问一个")),
		v1EnvLine("thr-A", "s-2", "inv-2", 2001, v1TextEvent("好", "append")),
		v1EnvLine("thr-A", "s-2", "inv-2", 2002, v1TextEvent("的", "append")),
	}, nil)
	st := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 2 || res.TopicsImported != 1 || res.TopicsSkipped != 0 || res.MessagesImported != 4 || res.AssistantOnlySessions != 0 || res.EmptySessions != 0 || len(res.SessionErrors) != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}
	topic, err := st.GetTopic(context.Background(), "thr-A")
	if err != nil {
		t.Fatal(err)
	}
	if topic.Title != "你好呀" || topic.TitleSource != store.TitleSourceAuto {
		t.Fatalf("unexpected topic: %+v", topic)
	}
	msgs, err := st.ListMessages(context.Background(), "thr-A", 0)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		sender  store.SenderType
		content string
	}{
		{store.SenderUser, "你好呀"},
		{store.SenderAgent, "我来看看"},
		{store.SenderUser, "再问一个"},
		{store.SenderAgent, "好的"},
	}
	if len(msgs) != len(want) {
		t.Fatalf("got %d messages, want %d: %+v", len(msgs), len(want), msgs)
	}
	for i, m := range msgs {
		if m.Seq != int64(i+1) {
			t.Fatalf("message %d has seq %d, want %d", i, m.Seq, i+1)
		}
		if m.SenderType != want[i].sender || m.Content != want[i].content {
			t.Fatalf("message %d = (%s, %q), want (%s, %q)", i, m.SenderType, m.Content, want[i].sender, want[i].content)
		}
	}
}

func TestImportTranscriptsFoldTextModesAndError(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeSessionDir(t, root, "thr-F", "mcode", "s-1", []string{
		v1EnvLine("thr-F", "s-1", "inv-1", 1000, v1TextEvent("第一段", "replace")),
		v1EnvLine("thr-F", "s-1", "inv-1", 1001, v1TextEvent("续", "append")),
		v1EnvLine("thr-F", "s-1", "inv-1", 1002, v1TextEvent("第二段", "replace")),
		v1EnvLine("thr-F", "s-1", "inv-2", 2000, map[string]any{"type": "error", "error": "boom"}),
	}, nil)
	st := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 1 || res.MessagesImported != 2 || res.AssistantOnlySessions != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	msgs, err := st.ListMessages(context.Background(), "thr-F", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 {
		t.Fatalf("got %d messages, want 2: %+v", len(msgs), msgs)
	}
	if msgs[0].SenderType != store.SenderAgent || msgs[0].Content != "第一段续\n第二段" || msgs[0].Status != store.StatusComplete {
		t.Fatalf("fold wrong: %+v", msgs[0])
	}
	if msgs[1].Status != store.StatusError || msgs[1].ErrorText != "boom" || msgs[1].Content != "" {
		t.Fatalf("error turn wrong: %+v", msgs[1])
	}
}

func TestImportTranscriptsCanonicalFallbackAssistantOnly(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	// Canonical-only session: projections carry assistant text and the mode
	// inside the fragment object, never the user prompt.
	writeSessionDir(t, root, "thr-C", "mcode", "s-1", nil, []string{
		v1CanonicalRow("thr-C", "s-1", "inv-9", 3000, map[string]any{
			"type": "text", "content": "助手回复一",
			"assistantOutputFragment": map[string]any{"mode": "append", "complete": true, "byteLength": 15, "unavailable": false},
		}),
		v1CanonicalRow("thr-C", "s-1", "inv-9", 3001, map[string]any{
			"type": "text", "content": "助手回复二",
			"assistantOutputFragment": map[string]any{"mode": "replace", "complete": true, "byteLength": 15, "unavailable": false},
		}),
		v1CanonicalRow("thr-C", "s-1", "inv-9", 3002, map[string]any{"type": "done"}),
	})
	st := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 1 || res.MessagesImported != 1 || res.AssistantOnlySessions != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	msgs, err := st.ListMessages(context.Background(), "thr-C", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || msgs[0].SenderType != store.SenderAgent || msgs[0].Content != "助手回复一\n助手回复二" {
		t.Fatalf("canonical fallback wrong: %+v", msgs)
	}
}

func TestImportTranscriptsSkipsTrashIdempotentAndRebuilds(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeSessionDir(t, root, "thr-A", "mcode", "s-1", []string{
		v1EnvLine("thr-A", "s-1", "inv-1", 1000, v1AssembledEvent("thr-A", "0001792935051653-000054-cfbdc53b", "嗨")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1001, v1TextEvent("在", "replace")),
	}, nil)
	writeSessionDir(t, root, "thr-T", "mcode", "s-2", []string{
		v1EnvLine("thr-T", "s-2", "inv-1", 1000, v1AssembledEvent("thr-T", "0001792935051653-0000aa-aabbccdd", "trash")),
	}, nil)
	// Move the second thread under storage-trash: it must be skipped entirely.
	if err := os.Rename(filepath.Join(root, "threads", "thr-T"), filepath.Join(root, "threads", "storage-trash")); err != nil {
		t.Fatal(err)
	}
	// Canonical-empty session without jsonl: counted as empty, not an error.
	writeSessionDir(t, root, "thr-B", "zcode", "s-3", nil, nil)
	st := openImportTestStore(t)
	ctx := context.Background()

	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 2 || res.TopicsImported != 1 || res.MessagesImported != 2 || res.EmptySessions != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}

	res, err = ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsSkipped != 1 || res.TopicsImported != 0 || res.MessagesImported != 0 {
		t.Fatalf("re-run should skip: %+v", res)
	}

	// Simulate an interrupted import: topic exists with only half the
	// messages. The next run must rebuild to the planned count.
	if err := st.DeleteTopic(ctx, "thr-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateTopic(ctx, store.Topic{ID: "thr-A", Title: "partial"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: "thr-A", SenderType: store.SenderUser, Content: "partial"}); err != nil {
		t.Fatal(err)
	}
	res, err = ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 1 || res.MessagesImported != 2 {
		t.Fatalf("rebuild did not run: %+v", res)
	}
	msgs, err := st.ListMessages(ctx, "thr-A", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 || msgs[0].Content != "嗨" {
		t.Fatalf("rebuild result wrong: %+v", msgs)
	}
}

func TestImportTranscriptsJsonlOnlyDirsWithQuotePrefix(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	// jsonl-only session directory without invocations.v1.sqlite: the
	// in-memory variant of v1 installs must not be silently skipped.
	dir := filepath.Join(root, "threads", "thr-J", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		v1EnvLine("thr-J", "s-1", "inv-1", 1000, v1AssembledEventFrom("thr-J", "0001792935051653-000045-aabbccdd", "测试猫", "[↩ 测试员: 上一句] 帮我看看二")),
		v1EnvLine("thr-J", "s-1", "inv-1", 1001, v1TextEvent("来了", "replace")),
	}
	if err := os.WriteFile(filepath.Join(dir, "events.live.jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 1 || res.TopicsImported != 1 || res.MessagesImported != 2 || res.AssistantOnlySessions != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}
	msgs, err := st.ListMessages(context.Background(), "thr-J", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 {
		t.Fatalf("got %d messages: %+v", len(msgs), msgs)
	}
	if msgs[0].SenderType != store.SenderUser || msgs[0].SenderName != "测试猫" || msgs[0].Content != "帮我看看二" {
		t.Fatalf("user message wrong: %+v", msgs[0])
	}
	if msgs[1].SenderType != store.SenderAgent || msgs[1].Content != "来了" {
		t.Fatalf("assistant message wrong: %+v", msgs[1])
	}
}
