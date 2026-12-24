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

// writeV1SessionDB materializes one v1 session database at
// threads/<threadID>/<adapter>/sessions/<sessionDir>/invocations.v1.sqlite,
// mirroring the on-disk v1 layout, and fills its canonical table with the
// given self-contained projections.
func writeV1SessionDB(t *testing.T, root, threadID, adapter, sessionDir string, projections []string) {
	t.Helper()
	dir := filepath.Join(root, "threads", threadID, adapter, "sessions", sessionDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, "invocations.v1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	schema := `CREATE TABLE canonical (
		logical_no INTEGER PRIMARY KEY,
		source INTEGER NOT NULL,
		seq INTEGER NOT NULL,
		event_no INTEGER NOT NULL,
		invocation_id TEXT NOT NULL,
		byte_offset INTEGER NOT NULL,
		byte_length INTEGER NOT NULL,
		projection TEXT NOT NULL
	)`
	if _, err := db.Exec(schema); err != nil {
		t.Fatal(err)
	}
	for i, p := range projections {
		_, err := db.Exec(
			`INSERT INTO canonical (logical_no, source, seq, event_no, invocation_id, byte_offset, byte_length, projection)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			i+1, 1, i+1, i+1, "", i*10, 1, p,
		)
		if err != nil {
			t.Fatal(err)
		}
	}
}

// v1Projection builds one self-contained v1 event envelope as stored in the
// canonical projection column. errVal may be a string or a structured value,
// mirroring both observed v1 error shapes.
func v1EventJSON(t *testing.T, ts int64, threadID, sessionID, invocationID, eventType, content, fragment string, errVal any) string {
	t.Helper()
	event := map[string]any{"type": eventType}
	if content != "" {
		event["content"] = content
	}
	if fragment != "" {
		event["assistantOutputFragment"] = fragment
	}
	if errVal != nil {
		event["error"] = errVal
	}
	env := map[string]any{
		"v":            1,
		"t":            ts,
		"threadId":     threadID,
		"catId":        "cat-a",
		"sessionId":    sessionID,
		"cliSessionId": "cli-1",
		"invocationId": invocationID,
		"eventNo":      ts,
		"event":        event,
	}
	b, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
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

func TestImportTranscriptsMapsV1EventsToMessages(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	writeV1SessionDB(t, root, "thr-main", "mcode", "s-1", []string{
		v1EventJSON(t, 1000, "thr-main", "sess-main", "inv-1", "text", "你好", "", nil),
		v1EventJSON(t, 1001, "thr-main", "sess-main", "inv-1", "text", "", "Hel", nil),
		v1EventJSON(t, 1002, "thr-main", "sess-main", "inv-1", "text", "", "lo", nil),
		v1EventJSON(t, 1003, "thr-main", "sess-main", "inv-1", "done", "", "", nil),
		v1EventJSON(t, 2000, "thr-main", "sess-main", "inv-2", "text", "再问一次", "", nil),
		v1EventJSON(t, 2001, "thr-main", "sess-main", "inv-2", "text", "", "O", nil),
		v1EventJSON(t, 2002, "thr-main", "sess-main", "inv-2", "text", "", "K", nil),
		v1EventJSON(t, 2003, "thr-main", "sess-main", "inv-2", "request_generation_terminal", "", "", nil),
	})
	// A second session under another thread/adapter proves the walk covers the
	// full nested layout and one session becomes one topic.
	writeV1SessionDB(t, root, "thr-other", "zcode", "s-2", []string{
		v1EventJSON(t, 3000, "thr-other", "sess-2", "inv-9", "text", "另一会话", "", nil),
		v1EventJSON(t, 3001, "thr-other", "sess-2", "inv-9", "text", "", "好", nil),
	})
	st := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.Sessions != 2 || res.TopicsImported != 2 || res.TopicsSkipped != 0 || res.MessagesImported != 6 || len(res.SessionErrors) != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}

	topic, err := st.GetTopic(context.Background(), "sess-main")
	if err != nil {
		t.Fatal(err)
	}
	if topic.Title != "thr-main" || topic.TitleSource != store.TitleSourceAuto {
		t.Fatalf("unexpected topic: %+v", topic)
	}

	msgs, err := st.ListMessages(context.Background(), "sess-main", 0)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		sender  store.SenderType
		content string
	}{
		{store.SenderUser, "你好"},
		{store.SenderAgent, "Hello"},
		{store.SenderUser, "再问一次"},
		{store.SenderAgent, "OK"},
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

	// Folded assistant output must be visible through the FTS index.
	hits, err := st.Search(context.Background(), store.SearchOptions{Query: "Hello", Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, h := range hits.Messages {
		if h.TopicID == "sess-main" {
			found = true
		}
	}
	if !found {
		t.Fatalf("FTS search for imported assistant content found nothing: %+v", hits)
	}
}

func TestImportTranscriptsIsIdempotent(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	writeV1SessionDB(t, root, "thr-main", "mcode", "s-1", []string{
		v1EventJSON(t, 1000, "thr-main", "sess-main", "inv-1", "text", "你好", "", nil),
		v1EventJSON(t, 1001, "thr-main", "sess-main", "inv-1", "text", "", "Hi", nil),
	})
	st := openImportTestStore(t)
	ctx := context.Background()

	if _, err := ImportTranscripts(ctx, st, root); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 0 || res.MessagesImported != 0 || res.TopicsSkipped != 1 {
		t.Fatalf("re-import should skip existing topics: %+v", res)
	}
	msgs, err := st.ListMessages(ctx, "sess-main", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 {
		t.Fatalf("re-import duplicated messages: %+v", msgs)
	}
}

func TestImportTranscriptsRecordsInvocationError(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	writeV1SessionDB(t, root, "thr-main", "mcode", "s-1", []string{
		v1EventJSON(t, 1000, "thr-main", "sess-main", "inv-1", "text", "问题", "", nil),
		v1EventJSON(t, 1001, "thr-main", "sess-main", "inv-1", "text", "", "par", nil),
		v1EventJSON(t, 1002, "thr-main", "sess-main", "inv-1", "error", "", "", "boom"),
		v1EventJSON(t, 2000, "thr-main", "sess-main", "inv-2", "text", "追问", "", nil),
		v1EventJSON(t, 2001, "thr-main", "sess-main", "inv-2", "error", "", "", map[string]any{"message": "bad", "code": float64(1)}),
	})
	st := openImportTestStore(t)

	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Fatal(err)
	}
	if res.MessagesImported != 4 {
		t.Fatalf("unexpected result: %+v", res)
	}
	msgs, err := st.ListMessages(context.Background(), "sess-main", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 4 {
		t.Fatalf("got %d messages, want 4: %+v", len(msgs), msgs)
	}
	if msgs[1].Status != store.StatusError || msgs[1].ErrorText != "boom" {
		t.Fatalf("string error not recorded: %+v", msgs[1])
	}
	if msgs[3].Status != store.StatusError || !strings.Contains(msgs[3].ErrorText, "bad") {
		t.Fatalf("structured error not recorded: %+v", msgs[3])
	}
	if msgs[0].Status != store.StatusComplete || msgs[0].ErrorText != "" {
		t.Fatalf("user message polluted by invocation error: %+v", msgs[0])
	}
}
