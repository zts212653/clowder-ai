package migration

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func v1EnvLine(threadID, sessionID, invocationID string, ts int64, event map[string]any) string {
	b, err := json.Marshal(map[string]any{
		"v": 1, "t": ts, "threadId": threadID, "catId": "cat-x",
		"sessionId": sessionID, "cliSessionId": "cli-1",
		"invocationId": invocationID, "eventNo": ts, "event": event,
	})
	if err != nil {
		panic(err)
	}
	return string(b)
}

func v1AssembledEventFrom(threadID, msgID, speaker, userText string) map[string]any {
	return v1AssembledHistoryEvent(
		[]string{threadID + ":" + msgID},
		[]string{"[" + msgID + "] [2026-10-25 13:30 UTC " + speaker + "] " + userText},
	)
}

func v1AssembledEvent(threadID, msgID, userText string) map[string]any {
	return v1AssembledEventFrom(threadID, msgID, "测试员", userText)
}

func v1AssembledHistoryEvent(msgRefs, historyLines []string) map[string]any {
	sourceRefs := make([]any, 0, len(msgRefs))
	for _, ref := range msgRefs {
		sourceRefs = append(sourceRefs, map[string]any{"owner": "message", "ref": ref})
	}
	body := "Identity: test agent\n\n---\n\n" +
		"[对话历史增量 - 智能窗口: 0 条已摘要, 1 条详细]\n" +
		strings.Join(historyLines, "\n") + "\n" +
		"[/对话历史]"
	return map[string]any{
		"type": "request_generation_assembled",
		"envelope": map[string]any{
			"channels": []any{map[string]any{
				"channel":    "message",
				"accuracy":   "exact",
				"sourceRefs": sourceRefs,
				"body":       body,
			}},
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

func writeSessionDir(t *testing.T, root, threadID, adapter, sessionDir string, liveLines, canonicalRows []string) string {
	t.Helper()
	dir := filepath.Join(root, "threads", threadID, adapter, "sessions", sessionDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, v1InvocationDBName))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE canonical (logical_no INTEGER PRIMARY KEY, projection TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	for i, p := range canonicalRows {
		if _, err := db.Exec(`INSERT INTO canonical (logical_no, projection) VALUES (?, ?)`, i+1, p); err != nil {
			t.Fatal(err)
		}
	}
	if liveLines != nil {
		if err := os.WriteFile(filepath.Join(dir, v1LiveFile), []byte(strings.Join(liveLines, "\n")+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func openImportTestStore(t *testing.T) (*store.Store, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, dbPath
}

func importedTopic(t *testing.T, st *store.Store, threadID string) store.Topic {
	t.Helper()
	tp, err := st.GetTopicByExternalKey(context.Background(), "clowder:v1thread:"+threadID)
	if err != nil {
		t.Fatalf("topic %s not found by external_key: %v", threadID, err)
	}
	return tp
}

func TestImportTranscriptsThreadMergeOrderAndDedup(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	// Interleaved sessions across adapters plus a replayed msgID in a later session.
	writeSessionDir(t, root, "thr-A", "mcode", "s-1", []string{
		v1EnvLine("thr-A", "s-1", "inv-1", 1000, v1AssembledEvent("thr-A", "0001792935051653-000001-aaaa0001", "甲一")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1001, map[string]any{"type": "tool_use", "toolName": "read_file", "content": "ignored"}),
		v1EnvLine("thr-A", "s-1", "inv-1", 1002, v1TextEvent("回复甲", "replace")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1003, map[string]any{"type": "done"}),
	}, nil)
	writeSessionDir(t, root, "thr-A", "zcode", "s-2", []string{
		v1EnvLine("thr-A", "s-2", "inv-2", 1500, v1AssembledEvent("thr-A", "0001792935051653-000001-aaaa0001", "甲一")),
		v1EnvLine("thr-A", "s-2", "inv-2", 1501, v1TextEvent("重放回复", "replace")),
	}, nil)
	writeSessionDir(t, root, "thr-A", "mcode", "s-3", []string{
		v1EnvLine("thr-A", "s-3", "inv-3", 1200, v1AssembledEvent("thr-A", "0001792935051653-000002-aaaa0002", "乙一")),
		v1EnvLine("thr-A", "s-3", "inv-3", 1201, v1TextEvent("好", "append")),
		v1EnvLine("thr-A", "s-3", "inv-3", 1202, v1TextEvent("的", "append")),
	}, nil)
	st, _ := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 3 || res.TopicsImported != 1 || res.MessagesImported != 5 || len(res.SessionErrors) != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}
	tp := importedTopic(t, st, "thr-A")
	if tp.Title != "甲一" || tp.TitleSource != store.TitleSourceAuto || tp.LastReadSeq != 5 || tp.UnreadCount != 0 {
		t.Fatalf("unexpected topic metadata/unread: %+v", tp)
	}
	msgs, err := st.ListMessages(context.Background(), tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		sender  store.SenderType
		content string
	}{
		{store.SenderUser, "甲一"},
		{store.SenderAgent, "回复甲"},
		{store.SenderUser, "乙一"},
		{store.SenderAgent, "好的"},
		{store.SenderAgent, "重放回复"},
	}
	if len(msgs) != len(want) {
		t.Fatalf("got %d messages, want %d: %+v", len(msgs), len(want), msgs)
	}
	for i, m := range msgs {
		if m.Seq != int64(i+1) || m.SenderType != want[i].sender || m.Content != want[i].content {
			t.Fatalf("msg[%d] = (seq=%d %s %q), want (seq=%d %s %q)", i, m.Seq, m.SenderType, m.Content, i+1, want[i].sender, want[i].content)
		}
	}
}

func TestImportTranscriptsMultiSourceRefsAndFallback(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	// 1) Multi-ref prompt: older context message + actual triggering message -> must pick triggering message.
	oldID := "0001792935051653-000010-11111111"
	newID := "0001792935051653-000020-22222222"
	writeSessionDir(t, root, "thr-R", "mcode", "s-1", []string{
		v1EnvLine("thr-R", "s-1", "inv-1", 1000, v1AssembledHistoryEvent(
			[]string{"thr-R:" + oldID, "thr-R:" + newID},
			[]string{
				"[" + oldID + "] [2026-10-25 13:20 UTC 张三] 之前的旧问题",
				"[" + newID + "] [2026-10-25 13:30 UTC 李四] 真正触发的新问题",
			},
		)),
		v1EnvLine("thr-R", "s-1", "inv-1", 1001, v1TextEvent("收到新问题", "replace")),
		// 2) Missing sourceRef: fallback grabs last line, keeps speaker, and does NOT bind the missing msgID
		//    (so a second turn with the same missing ref is not falsely deduplicated).
		v1EnvLine("thr-R", "s-1", "inv-2", 2000, v1AssembledHistoryEvent(
			[]string{"thr-R:0001792935051653-000099-missing0"},
			[]string{
				"[0001792935051653-000030-33333333] [2026-10-25 13:35 UTC 王五] 兜底问题一",
			},
		)),
		v1EnvLine("thr-R", "s-1", "inv-2", 2001, v1TextEvent("兜底回复一", "replace")),
		v1EnvLine("thr-R", "s-1", "inv-3", 3000, v1AssembledHistoryEvent(
			[]string{"thr-R:0001792935051653-000099-missing0"},
			[]string{
				"[0001792935051653-000040-44444444] [2026-10-25 13:40 UTC 赵六] 兜底问题二",
			},
		)),
		v1EnvLine("thr-R", "s-1", "inv-3", 3001, v1TextEvent("兜底回复二", "replace")),
	}, nil)
	st, _ := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 1 || res.MessagesImported != 6 || len(res.SessionErrors) != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}
	tp := importedTopic(t, st, "thr-R")
	msgs, err := st.ListMessages(context.Background(), tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if msgs[0].Content != "真正触发的新问题" || msgs[0].SenderName != "李四" {
		t.Fatalf("multi-ref picked wrong message: %+v", msgs[0])
	}
	if msgs[2].Content != "兜底问题一" || msgs[2].SenderName != "王五" {
		t.Fatalf("fallback #1 lost content or speaker: %+v", msgs[2])
	}
	if msgs[4].Content != "兜底问题二" || msgs[4].SenderName != "赵六" {
		t.Fatalf("fallback #2 wrongly deduped on missing ref or lost speaker: %+v", msgs[4])
	}
}

func TestImportTranscriptsIsolatesMismatchedThreadEvents(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeSessionDir(t, root, "thr-A", "mcode", "s-1", []string{
		v1EnvLine("thr-A", "s-1", "inv-1", 1000, v1AssembledEvent("thr-A", "0001792935051653-000010-aaaa0001", "属于A的问题")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1001, v1TextEvent("属于A的回复", "replace")),
		// Mixed-in event from another thread in the same session file must be isolated, not silently merged into thr-A.
		v1EnvLine("thr-B", "s-1", "inv-2", 1100, v1AssembledEvent("thr-B", "0001792935051653-000011-bbbb0001", "混入的B问题")),
		v1EnvLine("thr-B", "s-1", "inv-2", 1101, v1TextEvent("混入的B回复", "replace")),
	}, nil)
	st, _ := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.SessionErrors) != 1 || !strings.Contains(res.SessionErrors[0], "mismatched threadId") || !strings.Contains(res.SessionErrors[0], "thr-B") {
		t.Fatalf("expected mismatched threadId error, got: %+v", res.SessionErrors)
	}
	if res.TopicsImported != 1 || res.MessagesImported != 2 {
		t.Fatalf("only thr-A messages should import: %+v", res)
	}
	tpA := importedTopic(t, st, "thr-A")
	msgs, err := st.ListMessages(context.Background(), tpA.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 || msgs[0].Content != "属于A的问题" || msgs[1].Content != "属于A的回复" {
		t.Fatalf("thr-B leaked into thr-A: %+v", msgs)
	}
	if _, err := st.GetTopicByExternalKey(context.Background(), "clowder:v1thread:thr-B"); err == nil {
		t.Fatal("isolated thr-B events must not silently spawn a topic")
	}
}

func TestImportTranscriptsTextModesAndErrorRedaction(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	nativeID1 := map[string]any{"provider": "codex", "runtimeSessionId": "r1", "turnId": "t1", "nativeId": "item-1"}
	nativeID2 := map[string]any{"provider": "codex", "runtimeSessionId": "r1", "turnId": "t1", "nativeId": "item-2"}
	withMode := func(base map[string]any, mode string) map[string]any {
		out := map[string]any{"textMode": mode}
		for k, v := range base {
			out[k] = v
		}
		return out
	}

	writeSessionDir(t, root, "thr-F", "mcode", "s-1", []string{
		// Top-level replace overwrites the whole bubble (A -> replace AB => AB).
		v1EnvLine("thr-F", "s-1", "inv-1", 1000, map[string]any{"type": "text", "textMode": "append", "content": "A"}),
		v1EnvLine("thr-F", "s-1", "inv-1", 1001, map[string]any{"type": "text", "textMode": "replace", "content": "AB"}),
		// Native outputMessage: same identity replaces current run; distinct segments join with newline.
		v1EnvLine("thr-F", "s-1", "inv-2", 2000, map[string]any{"type": "text", "content": "段一", "outputMessage": withMode(nativeID1, "append")}),
		v1EnvLine("thr-F", "s-1", "inv-2", 2001, map[string]any{"type": "text", "content": "段一完整", "outputMessage": withMode(nativeID1, "replace")}),
		v1EnvLine("thr-F", "s-1", "inv-2", 2002, map[string]any{"type": "text", "content": "段二", "outputMessage": withMode(nativeID2, "replace")}),
		// Anonymous outputMessage replace segments.
		v1EnvLine("thr-F", "s-1", "inv-3", 3000, v1TextEvent("第一段", "replace")),
		v1EnvLine("thr-F", "s-1", "inv-3", 3001, v1TextEvent("续", "append")),
		v1EnvLine("thr-F", "s-1", "inv-3", 3002, v1TextEvent("第二段", "replace")),
		// Error secret redaction.
		v1EnvLine("thr-F", "s-1", "inv-4", 4000, map[string]any{
			"type":  "error",
			"error": `headers: {"Authorization": "Bearer sk-secret123", "Api-Key": "ak-999"} 失败`,
		}),
	}, nil)
	st, _ := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 1 || res.MessagesImported != 4 || res.AssistantOnlySessions != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	msgs, err := st.ListMessages(context.Background(), importedTopic(t, st, "thr-F").ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if msgs[0].Content != "AB" {
		t.Fatalf("top-level A -> replace AB got %q, want %q", msgs[0].Content, "AB")
	}
	if msgs[1].Content != "段一完整\n段二" {
		t.Fatalf("native identity replace + new run got %q, want %q", msgs[1].Content, "段一完整\n段二")
	}
	if msgs[2].Content != "第一段续\n第二段" {
		t.Fatalf("anonymous outputMessage segments got %q, want %q", msgs[2].Content, "第一段续\n第二段")
	}
	if msgs[3].Status != store.StatusError || strings.Contains(msgs[3].ErrorText, "sk-secret123") || strings.Contains(msgs[3].ErrorText, "ak-999") || !strings.Contains(msgs[3].ErrorText, "[redacted]") {
		t.Fatalf("error redaction wrong: %+v", msgs[3])
	}
}

func TestImportTranscriptsCanonicalAndJsonlOnlyWithQuotePrefix(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	// Canonical-only fallback (no JSONL sidecar).
	writeSessionDir(t, root, "thr-C", "mcode", "s-1", nil, []string{
		v1EnvLine("thr-C", "s-1", "inv-9", 3000, map[string]any{
			"type": "text", "content": "助手回复一",
			"assistantOutputFragment": map[string]any{"mode": "append", "complete": true},
		}),
		v1EnvLine("thr-C", "s-1", "inv-9", 3001, map[string]any{
			"type": "text", "content": "助手回复二",
			"assistantOutputFragment": map[string]any{"mode": "replace", "complete": true},
		}),
	})
	// JSONL-only in-memory dir (no invocations.v1.sqlite) with cross-post quote prefix.
	jDir := filepath.Join(root, "threads", "thr-J", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(jDir, 0o755); err != nil {
		t.Fatal(err)
	}
	jLines := []string{
		v1EnvLine("thr-J", "s-1", "inv-1", 1000, v1AssembledEventFrom("thr-J", "0001792935051653-000045-aabbccdd", "测试猫", "[↩ 测试员: 上一句] 帮我看看二")),
		v1EnvLine("thr-J", "s-1", "inv-1", 1001, v1TextEvent("来了", "replace")),
	}
	if err := os.WriteFile(filepath.Join(jDir, v1LiveFile), []byte(strings.Join(jLines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, _ := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 2 || res.TopicsImported != 2 || res.MessagesImported != 3 || res.AssistantOnlySessions != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	cMsgs, err := st.ListMessages(context.Background(), importedTopic(t, st, "thr-C").ID, 0)
	if err != nil || len(cMsgs) != 1 || cMsgs[0].Content != "助手回复一\n助手回复二" {
		t.Fatalf("canonical fallback wrong: %+v err=%v", cMsgs, err)
	}
	jMsgs, err := st.ListMessages(context.Background(), importedTopic(t, st, "thr-J").ID, 0)
	if err != nil || len(jMsgs) != 2 || jMsgs[0].SenderName != "测试猫" || jMsgs[0].Content != "帮我看看二" || jMsgs[1].Content != "来了" {
		t.Fatalf("jsonl-only quote strip wrong: %+v err=%v", jMsgs, err)
	}
}

func TestImportTranscriptsIdempotencyTrashAndV2Protection(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	ctx := context.Background()
	writeSessionDir(t, root, "thr-A", "mcode", "s-1", []string{
		v1EnvLine("thr-A", "s-1", "inv-1", 1000, v1AssembledEvent("thr-A", "0001792935051653-000054-cfbdc53b", "嗨")),
		v1EnvLine("thr-A", "s-1", "inv-1", 1001, v1TextEvent("在", "replace")),
	}, nil)
	writeSessionDir(t, root, "thr-T", "mcode", "s-2", []string{
		v1EnvLine("thr-T", "s-2", "inv-1", 1000, v1AssembledEvent("thr-T", "0001792935051653-0000aa-aabbccdd", "trash")),
	}, nil)
	if err := os.Rename(filepath.Join(root, "threads", "thr-T"), filepath.Join(root, "threads", v1TrashDirName)); err != nil {
		t.Fatal(err)
	}
	// Empty canonical-only session.
	writeSessionDir(t, root, "thr-Empty", "zcode", "s-3", nil, nil)

	st, _ := openImportTestStore(t)
	// Pre-existing v2 plain topic sharing the v1 threadID must survive untouched.
	if _, err := st.CreateTopic(ctx, store.Topic{ID: "thr-A", Title: "plain v2"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: "thr-A", SenderType: store.SenderUser, Content: "plain msg"}); err != nil {
		t.Fatal(err)
	}
	// Pre-existing topic already owning another thread's external_key must be skipped untouched.
	writeSessionDir(t, root, "thr-P", "mcode", "s-4", []string{
		v1EnvLine("thr-P", "s-4", "inv-1", 1000, v1AssembledEvent("thr-P", "0001792935051653-0000pp-00000001", "源消息")),
	}, nil)
	preExt, err := st.CreateTopic(ctx, store.Topic{Title: "已有v2话题", ExternalKey: "clowder:v1thread:thr-P"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: preExt.ID, SenderType: store.SenderUser, Content: "v2 原话"}); err != nil {
		t.Fatal(err)
	}

	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 3 || res.TopicsImported != 1 || res.TopicsSkipped != 1 || res.MessagesImported != 2 || res.EmptySessions != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	plainMsgs, _ := st.ListMessages(ctx, "thr-A", 0)
	if len(plainMsgs) != 1 || plainMsgs[0].Content != "plain msg" {
		t.Fatalf("plain v2 topic with colliding ID damaged: %+v", plainMsgs)
	}
	preMsgs, _ := st.ListMessages(ctx, preExt.ID, 0)
	if len(preMsgs) != 1 || preMsgs[0].Content != "v2 原话" {
		t.Fatalf("pre-existing external_key topic damaged: %+v", preMsgs)
	}

	// Continue chatting in v2, then corrupt source and re-run: v2 follow-up and history stay intact.
	tpA := importedTopic(t, st, "thr-A")
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: tpA.ID, SenderType: store.SenderUser, Content: "v2 续聊"}); err != nil {
		t.Fatal(err)
	}
	livePath := filepath.Join(root, "threads", "thr-A", "mcode", "sessions", "s-1", v1LiveFile)
	if err := os.WriteFile(livePath, []byte(v1EnvLine("thr-A", "s-1", "inv-1", 1000, v1AssembledEvent("thr-A", "0001792935051653-000054-cfbdc53b", "嗨"))+"\n{bad json\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err = ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsSkipped != 2 || res.TopicsImported != 0 || len(res.SessionErrors) == 0 {
		t.Fatalf("re-run with corrupt source should skip existing and report parse error: %+v", res)
	}
	if msgs, _ := st.ListMessages(ctx, tpA.ID, 0); len(msgs) != 3 || msgs[2].Content != "v2 续聊" {
		t.Fatalf("v2 follow-up lost on re-run: %+v", msgs)
	}
}

func TestImportTranscriptsAtomicRollbackSecurityAndEmptyRoot(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// Empty root emits warning.
	stEmpty, _ := openImportTestStore(t)
	emptyRes, err := ImportTranscripts(ctx, stEmpty, t.TempDir())
	if err != nil || emptyRes.Sessions != 0 || len(emptyRes.Warnings) == 0 {
		t.Fatalf("empty root must warn: res=%+v err=%v", emptyRes, err)
	}

	// Binary non-JSONL sidecar yields error and zero imported messages.
	binRoot := t.TempDir()
	binDir := writeSessionDir(t, binRoot, "thr-BIN", "mcode", "s-1", nil, nil)
	if err := os.WriteFile(filepath.Join(binDir, v1LiveFile), []byte("SQLite format 3\x00\x01\x02\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	binRes, err := ImportTranscripts(ctx, stEmpty, binRoot)
	if err != nil || len(binRes.SessionErrors) == 0 || binRes.MessagesImported != 0 {
		t.Fatalf("binary sidecar should report error and import nothing: res=%+v err=%v", binRes, err)
	}

	// Atomic rollback on mid-write failure leaves zero half topics or orphan messages.
	atomRoot := t.TempDir()
	writeSessionDir(t, atomRoot, "thr-T", "mcode", "s-1", []string{
		v1EnvLine("thr-T", "s-1", "inv-1", 1000, v1AssembledEvent("thr-T", "0001792935051653-000054-cfbdc53b", "嗨")),
		v1EnvLine("thr-T", "s-1", "inv-1", 1001, v1TextEvent("在", "replace")),
	}, nil)
	stAtom, dbPath := openImportTestStore(t)
	raw, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if _, err := raw.Exec(`CREATE TRIGGER abort_seq2 BEFORE INSERT ON messages WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'abort at seq 2'); END`); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, stAtom, atomRoot)
	if err != nil || len(res.SessionErrors) == 0 {
		t.Fatalf("aborted write must record sessionError: res=%+v err=%v", res, err)
	}
	if _, err := stAtom.GetTopicByExternalKey(ctx, "clowder:v1thread:thr-T"); err == nil {
		t.Fatal("half-imported topic leaked after rollback")
	}
	var count int
	if err := raw.QueryRow(`SELECT count(*) FROM messages`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("orphan messages leaked after rollback: count=%d err=%v", count, err)
	}
	if _, err := raw.Exec(`DROP TRIGGER abort_seq2`); err != nil {
		t.Fatal(err)
	}
	res, err = ImportTranscripts(ctx, stAtom, atomRoot)
	if err != nil || res.TopicsImported != 1 || res.MessagesImported != 2 {
		t.Fatalf("retry after fault cleared should succeed: res=%+v err=%v", res, err)
	}

	// Symlink escaping root is ignored.
	symRoot := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.jsonl")
	outLine := v1EnvLine("thr-OUT", "s-9", "inv-9", 1000, v1AssembledEvent("thr-OUT", "0001792935051653-0000aa-bbbbcccc", "越狱数据"))
	if err := os.WriteFile(outside, []byte(outLine+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	symDir := filepath.Join(symRoot, "threads", "thr-S", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(symDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(symDir, v1LiveFile)); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("symlink creation requires privileges on Windows: %v", err)
		}
		t.Fatal(err)
	}
	symRes, err := ImportTranscripts(ctx, stEmpty, symRoot)
	if err != nil || symRes.Sessions != 0 || symRes.TopicsImported != 0 {
		t.Fatalf("escaping symlink must be ignored: res=%+v err=%v", symRes, err)
	}
}

func TestImportTranscriptsCorruptSourceBlocksPartialTopicUntilRepaired(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := t.TempDir()

	// 1) Truncated JSONL tail in single-session thread must NOT create a partial topic.
	line1 := v1EnvLine("thr-C1", "s-1", "inv-1", 1000, v1AssembledEvent("thr-C1", "0001792935051653-000010-c1000001", "问题一"))
	line2 := v1EnvLine("thr-C1", "s-1", "inv-1", 1001, v1TextEvent("首段", "replace"))
	line3 := v1EnvLine("thr-C1", "s-1", "inv-1", 1002, v1TextEvent("关键结论", "replace"))
	dir1 := writeSessionDir(t, root, "thr-C1", "mcode", "s-1", []string{line1, line2, line3[:len(line3)/2]}, nil)

	// 2) Cross-session thread where s-1 is healthy and s-2 is unreadable: whole thread is held back.
	writeSessionDir(t, root, "thr-C2", "mcode", "s-1", []string{
		v1EnvLine("thr-C2", "s-1", "inv-1", 1000, v1AssembledEvent("thr-C2", "0001792935051653-000020-c2000001", "跨会话一")),
		v1EnvLine("thr-C2", "s-1", "inv-1", 1001, v1TextEvent("回复一", "replace")),
	}, nil)
	s2Line1 := v1EnvLine("thr-C2", "s-2", "inv-2", 2000, v1AssembledEvent("thr-C2", "0001792935051653-000021-c2000002", "跨会话二"))
	s2Line2 := v1EnvLine("thr-C2", "s-2", "inv-2", 2001, v1TextEvent("回复二", "replace"))
	dir2 := writeSessionDir(t, root, "thr-C2", "zcode", "s-2", []string{"{truncated"}, nil)

	// 3) Unrelated healthy thread still imports cleanly on the same run.
	writeSessionDir(t, root, "thr-OK", "mcode", "s-1", []string{
		v1EnvLine("thr-OK", "s-1", "inv-1", 1000, v1AssembledEvent("thr-OK", "0001792935051653-000030-ok000001", "正常问题")),
		v1EnvLine("thr-OK", "s-1", "inv-1", 1001, v1TextEvent("正常回复", "replace")),
	}, nil)

	st, _ := openImportTestStore(t)
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 1 || len(res.SessionErrors) != 2 {
		t.Fatalf("only thr-OK should import while corrupt threads are held back: %+v", res)
	}
	for _, tid := range []string{"thr-C1", "thr-C2"} {
		if _, err := st.GetTopicByExternalKey(ctx, "clowder:v1thread:"+tid); err == nil {
			t.Fatalf("corrupt thread %s must not create a partial topic", tid)
		}
	}

	// Repair both broken session files and re-run: thr-OK skips, thr-C1 & thr-C2 import completely.
	if err := os.WriteFile(filepath.Join(dir1, v1LiveFile), []byte(strings.Join([]string{line1, line2, line3}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir2, v1LiveFile), []byte(strings.Join([]string{s2Line1, s2Line2}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err = ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 2 || res.TopicsSkipped != 1 || len(res.SessionErrors) != 0 {
		t.Fatalf("repaired re-run should import both complete threads: %+v", res)
	}
	c1Msgs, _ := st.ListMessages(ctx, importedTopic(t, st, "thr-C1").ID, 0)
	if len(c1Msgs) != 2 || c1Msgs[1].Content != "首段\n关键结论" {
		t.Fatalf("repaired thr-C1 missing tail: %+v", c1Msgs)
	}
	c2Msgs, _ := st.ListMessages(ctx, importedTopic(t, st, "thr-C2").ID, 0)
	if len(c2Msgs) != 4 || c2Msgs[3].Content != "回复二" {
		t.Fatalf("repaired thr-C2 missing second session: %+v", c2Msgs)
	}
}

func TestImportTranscriptsSQLiteFallbackFullFragmentPointerCacheAndTruncation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := t.TempDir()
	full4096 := "0:" + strings.Repeat("x", 4094)
	clip140 := full4096[:140]
	frag := func(content string, byteLen int) map[string]any {
		f := map[string]any{
			"identity": map[string]any{"provider": "private", "runtimeSessionId": "r1", "turnId": "t1", "nativeId": "out-0"},
			"channel":  "final", "complete": true, "mode": "append", "byteLength": byteLen,
		}
		if content != "" {
			f["content"] = content
		}
		return f
	}

	// 1) 0fc7e37473 wide-cache SQLite only: event.content clipped to 140, full 4096 in assistantOutputFragment.content.
	writeSessionDir(t, root, "thr-Wide", "mcode", "s-1", nil, []string{
		v1EnvLine("thr-Wide", "s-1", "inv-1", 1000, map[string]any{
			"type": "text", "content": clip140, "assistantOutputFragment": frag(full4096, len(full4096)),
		}),
	})

	// 2) v1-final pointer-cache SQLite only: canonical.projection == "" pointing to source_events(source, seq).
	ptrDir := filepath.Join(root, "threads", "thr-Ptr", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(ptrDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ptrProj := v1EnvLine("thr-Ptr", "s-1", "inv-1", 1000, map[string]any{
		"type": "text", "content": clip140, "assistantOutputFragment": frag(full4096, len(full4096)),
	})
	writePointerCanonicalDB(t, filepath.Join(ptrDir, v1InvocationDBName), []string{ptrProj})

	// 3) SQLite-only unrecoverable truncation (>4096 bytes, no fragment.content): must error & skip topic creation.
	over5000 := "big:" + strings.Repeat("y", 4996)
	truncProj := v1EnvLine("thr-Trunc", "s-1", "inv-1", 1000, map[string]any{
		"type": "text", "content": over5000[:140], "assistantOutputFragment": frag("", len(over5000)),
	})
	truncDir := filepath.Join(root, "threads", "thr-Trunc", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(truncDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writePointerCanonicalDB(t, filepath.Join(truncDir, v1InvocationDBName), []string{truncProj})

	// 4) Same >4096 reply WITH JSONL present: JSONL takes precedence and imports full 5000 bytes with zero error.
	jsonlDir := filepath.Join(root, "threads", "thr-JsonlBig", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(jsonlDir, 0o755); err != nil {
		t.Fatal(err)
	}
	jsonlLine := v1EnvLine("thr-JsonlBig", "s-1", "inv-1", 1000, map[string]any{"type": "text", "content": over5000})
	if err := os.WriteFile(filepath.Join(jsonlDir, v1LiveFile), []byte(jsonlLine+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	writePointerCanonicalDB(t, filepath.Join(jsonlDir, v1InvocationDBName), []string{
		v1EnvLine("thr-JsonlBig", "s-1", "inv-1", 1000, map[string]any{
			"type": "text", "content": over5000[:140], "assistantOutputFragment": frag("", len(over5000)),
		}),
	})

	st, _ := openImportTestStore(t)
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 3 || len(res.SessionErrors) != 1 || !strings.Contains(res.SessionErrors[0], "truncated canonical text") {
		t.Fatalf("unexpected result: %+v", res)
	}
	for _, tc := range []struct {
		tid  string
		want string
	}{
		{"thr-Wide", full4096},
		{"thr-Ptr", full4096},
		{"thr-JsonlBig", over5000},
	} {
		msgs, err := st.ListMessages(ctx, importedTopic(t, st, tc.tid).ID, 0)
		if err != nil || len(msgs) != 1 || msgs[0].Content != tc.want {
			t.Fatalf("%s content len=%d, want %d (err=%v)", tc.tid, len(msgs[0].Content), len(tc.want), err)
		}
	}
	if _, err := st.GetTopicByExternalKey(ctx, "clowder:v1thread:thr-Trunc"); err == nil {
		t.Fatal("unrecoverably truncated SQLite-only thread must not silently create partial topic")
	}

	// 5) Active v1-final session: canonical.source=2 points to in-memory buffer while JSONL is intact.
	//    Must import cleanly (exit 0); whereas a dangling disk pointer (source=1) or SQLite-only
	//    source=2 without JSONL must still be flagged as corrupt.
	activeRoot := t.TempDir()
	activeDir := filepath.Join(activeRoot, "threads", "thr-Active", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(activeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(activeDir, v1LiveFile), []byte(
		v1EnvLine("thr-Active", "s-1", "inv-1", 1000, v1AssembledEvent("thr-Active", "0001792935051653-000010-act00001", "活跃提问"))+"\n"+
			v1EnvLine("thr-Active", "s-1", "inv-1", 1001, map[string]any{"type": "text", "content": full4096})+"\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	writeRawPointerCanonicalDB(t, filepath.Join(activeDir, v1InvocationDBName), nil, [][2]int{{2, 0}})

	danglingDiskDir := filepath.Join(activeRoot, "threads", "thr-DangleDisk", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(danglingDiskDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(danglingDiskDir, v1LiveFile), []byte(
		v1EnvLine("thr-DangleDisk", "s-1", "inv-1", 1000, map[string]any{"type": "text", "content": "ok"})+"\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	writeRawPointerCanonicalDB(t, filepath.Join(danglingDiskDir, v1InvocationDBName), nil, [][2]int{{1, 0}})

	memOnlyDir := filepath.Join(activeRoot, "threads", "thr-MemOnly", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(memOnlyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeRawPointerCanonicalDB(t, filepath.Join(memOnlyDir, v1InvocationDBName), nil, [][2]int{{2, 0}})

	stActive, _ := openImportTestStore(t)
	aRes, err := ImportTranscripts(ctx, stActive, activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	if aRes.TopicsImported != 1 || aRes.MessagesImported != 2 || len(aRes.SessionErrors) != 2 {
		t.Fatalf("active source=2 with JSONL should import while dangling disk & mem-only fail: %+v", aRes)
	}
	aMsgs, err := stActive.ListMessages(ctx, importedTopic(t, stActive, "thr-Active").ID, 0)
	if err != nil || len(aMsgs) != 2 || aMsgs[1].Content != full4096 {
		t.Fatalf("active session content mismatch: %+v err=%v", aMsgs, err)
	}
}

func writePointerCanonicalDB(t *testing.T, path string, projections []string) {
	t.Helper()
	ptrs := make([][2]int, len(projections))
	for i := range projections {
		ptrs[i] = [2]int{1, i}
	}
	writeRawPointerCanonicalDB(t, path, projections, ptrs)
}

func writeRawPointerCanonicalDB(t *testing.T, path string, source1Projections []string, canonicalPtrs [][2]int) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`
		CREATE TABLE source_events (source INTEGER NOT NULL, seq INTEGER NOT NULL, projection TEXT NOT NULL, PRIMARY KEY(source, seq));
		CREATE TABLE canonical (logical_no INTEGER PRIMARY KEY, source INTEGER NOT NULL, seq INTEGER NOT NULL, projection TEXT NOT NULL);
	`); err != nil {
		t.Fatal(err)
	}
	for i, p := range source1Projections {
		if _, err := db.Exec(`INSERT INTO source_events (source, seq, projection) VALUES (1, ?, ?)`, i, p); err != nil {
			t.Fatal(err)
		}
	}
	for i, ptr := range canonicalPtrs {
		if _, err := db.Exec(`INSERT INTO canonical (logical_no, source, seq, projection) VALUES (?, ?, ?, '')`, i, ptr[0], ptr[1]); err != nil {
			t.Fatal(err)
		}
	}
}
