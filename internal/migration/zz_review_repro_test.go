package migration

// zz_review_repro_test.go — reviewer-owned regression cases for the upstream
// blocking review on PR #2527 (liu-zhengdong, 2026-12-24 22:30 UTC). Written by
// the non-author reviewer; kept outside the author's branch. v1 (5 cases) was red
// on 9e8d3d6487 / 952fb2a9b0. v2 adapts lookups to the external_key contract
// (clowder:v1thread:<id>) the fix introduced; the protected invariants are unchanged,
// plus the atomic-abort, non-JSONL-sidecar and unread-pinned cases upstream listed.

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func twoTurnSession(t *testing.T, root, threadID string) {
	t.Helper()
	writeSessionDir(t, root, threadID, "mcode", "s-1", []string{
		v1EnvLine(threadID, "s-1", "inv-1", 1000, v1AssembledEvent(threadID, "0001792935051653-000054-cfbdc53b", "嗨")),
		v1EnvLine(threadID, "s-1", "inv-1", 1001, v1TextEvent("在", "replace")),
	}, nil)
}

func extKey(threadID string) string { return "clowder:v1thread:" + threadID }

func importedID(t *testing.T, st *store.Store, threadID string) string {
	t.Helper()
	topic, err := st.GetTopicByExternalKey(context.Background(), extKey(threadID))
	if err != nil {
		t.Fatalf("imported topic for %s not found by external_key: %v", threadID, err)
	}
	return topic.ID
}

func contents(t *testing.T, st *store.Store, topicID string) []string {
	t.Helper()
	msgs, err := st.ListMessages(context.Background(), topicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, m := range msgs {
		out = append(out, m.Content)
	}
	return out
}

// Upstream row 1: import 2, continue the chat in v2, re-import the same file.
// Also: imported history arrives read, and the topic identity is stable.
func TestReviewRerunKeepsV2FollowUp(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	twoTurnSession(t, root, "thr-A")
	st := openImportTestStore(t)
	ctx := context.Background()
	if _, err := ImportTranscripts(ctx, st, root); err != nil {
		t.Fatal(err)
	}
	id := importedID(t, st, "thr-A")
	topic, err := st.GetTopic(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if topic.LastReadSeq != 2 {
		t.Fatalf("imported history must arrive read (last_read_seq pinned to final seq): %+v", topic)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: id, SenderType: store.SenderUser, Content: "v2 续聊"}); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	if importedID(t, st, "thr-A") != id {
		t.Fatalf("topic identity changed on re-run: %+v", res)
	}
	got := contents(t, st, id)
	if len(got) != 3 || got[2] != "v2 续聊" {
		t.Fatalf("v2 follow-up lost on re-run: messages=%v result=%+v", got, res)
	}
}

// Upstream row 2: a normal v2 topic already owns the v1 thread ID; the source has more.
// It must survive untouched (the import goes to its own external_key topic).
func TestReviewRerunKeepsPreExistingTopic(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	twoTurnSession(t, root, "thr-P")
	st := openImportTestStore(t)
	ctx := context.Background()
	if _, err := st.CreateTopic(ctx, store.Topic{ID: "thr-P", Title: "existing"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: "thr-P", SenderType: store.SenderUser, Content: "existing"}); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatalf("import must not fail on a pre-existing plain topic: %v", err)
	}
	topic, err := st.GetTopic(ctx, "thr-P")
	if err != nil {
		t.Fatalf("pre-existing v2 topic deleted: %v result=%+v", err, res)
	}
	got := contents(t, st, "thr-P")
	if topic.Title != "existing" || len(got) != 1 || got[0] != "existing" {
		t.Fatalf("pre-existing v2 topic overwritten: title=%q messages=%v result=%+v", topic.Title, got, res)
	}
	if res.TopicsImported != 1 {
		t.Fatalf("v1 thread should land in its own external_key topic: %+v", res)
	}
}

// Upstream row 2b (reframed for external_key): a v2 topic that owns the same
// external_key but diverged content is left untouched on re-run.
func TestReviewDivergedTopicWithSameExternalKeyUntouched(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	twoTurnSession(t, root, "thr-E")
	st := openImportTestStore(t)
	ctx := context.Background()
	diverged, err := st.CreateTopic(ctx, store.Topic{ID: "diverged", Title: "diverged", ExternalKey: extKey("thr-E")}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"完全不同的甲", "完全不同的乙"} {
		if _, err := st.CreateMessage(ctx, store.Message{TopicID: diverged.ID, SenderType: store.SenderUser, Content: c}); err != nil {
			t.Fatal(err)
		}
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatalf("import must not fail on an existing external_key: %v", err)
	}
	if res.TopicsImported != 0 || res.MessagesImported != 0 {
		t.Fatalf("existing external_key re-imported: %+v", res)
	}
	if _, err := st.GetTopic(ctx, diverged.ID); err != nil {
		t.Fatalf("diverged v2 topic deleted on re-run: %v", err)
	}
	got := contents(t, st, diverged.ID)
	if len(got) != 2 || got[0] != "完全不同的甲" {
		t.Fatalf("diverged v2 topic overwritten: messages=%v result=%+v", got, res)
	}
}

// Upstream row 3: corrupt the source after a good import; the good copy survives.
func TestReviewCorruptSourceDoesNotShrinkTopic(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	twoTurnSession(t, root, "thr-C")
	st := openImportTestStore(t)
	ctx := context.Background()
	if _, err := ImportTranscripts(ctx, st, root); err != nil {
		t.Fatal(err)
	}
	id := importedID(t, st, "thr-C")
	file := filepath.Join(root, "threads", "thr-C", "mcode", "sessions", "s-1", "events.live.jsonl")
	good := v1EnvLine("thr-C", "s-1", "inv-1", 1000, v1AssembledEvent("thr-C", "0001792935051653-000054-cfbdc53b", "嗨"))
	if err := os.WriteFile(file, []byte(good+"\n{not json\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err == nil && len(res.SessionErrors) == 0 {
		t.Fatalf("corrupt source reported nothing: %+v", res)
	}
	got := contents(t, st, id)
	if len(got) != 2 || got[1] != "在" {
		t.Fatalf("good import shrunk after source corruption: messages=%v result=%+v", got, res)
	}
}

// Upstream blocking 2: a JSONL symlink pointing outside the root is not imported.
func TestReviewSymlinkOutsideRootIsNotImported(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.jsonl")
	line := v1EnvLine("thr-OUT", "s-9", "inv-9", 1000, v1AssembledEvent("thr-OUT", "0001792935051653-000054-outside1", "外部内容"))
	if err := os.WriteFile(outside, []byte(line+"\n"+v1EnvLine("thr-OUT", "s-9", "inv-9", 1001, v1TextEvent("外部回复", "replace"))+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	writeSessionDir(t, root, "thr-X", "mcode", "s-1", nil, nil)
	link := filepath.Join(root, "threads", "thr-X", "mcode", "sessions", "s-1", "events.live.jsonl")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	st := openImportTestStore(t)
	ctx := context.Background()
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Logf("import returned error (acceptable): %v", err)
	}
	if _, err := st.GetTopicByExternalKey(ctx, extKey("thr-OUT")); err == nil {
		t.Fatalf("content outside the import root was imported: %+v", res)
	}
	if res.TopicsImported != 0 {
		t.Fatalf("symlinked session produced topics: %+v", res)
	}
}

// Upstream row 1 (atomicity): a write aborted at seq=2 leaves no half topic and no
// orphan messages; once the fault is gone the same source imports cleanly.
func TestReviewAtomicAbortLeavesNoHalfTopic(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	twoTurnSession(t, root, "thr-T")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	raw, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if _, err := raw.Exec("CREATE TRIGGER review_abort_seq2 BEFORE INSERT ON messages WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'review: abort at seq 2'); END"); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	res, err := ImportTranscripts(ctx, st, root)
	if err == nil && len(res.SessionErrors) == 0 {
		t.Fatalf("aborted write reported nothing: %+v", res)
	}
	if _, err := st.GetTopicByExternalKey(ctx, extKey("thr-T")); err == nil {
		t.Fatalf("half-imported topic left behind after aborted write: %+v", res)
	}
	var n int
	if err := raw.QueryRow("SELECT count(*) FROM messages").Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("orphan messages left behind after aborted write: %d", n)
	}
	if _, err := raw.Exec("DROP TRIGGER review_abort_seq2"); err != nil {
		t.Fatal(err)
	}
	res, err = ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatalf("re-run after fault removed must import: %v", err)
	}
	if got := contents(t, st, importedID(t, st, "thr-T")); len(got) != 2 {
		t.Fatalf("re-run after fault removed did not import: messages=%v result=%+v", got, res)
	}
}

// Upstream blocking 2 (scope): a regular but non-JSONL sidecar in the session dir
// produces no messages and surfaces an error instead of being imported.
func TestReviewNonJsonlRegularFileIsNotImported(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeSessionDir(t, root, "thr-BIN", "mcode", "s-1", nil, nil)
	blob := []byte("SQLite format 3\x00" + strings.Repeat("\x00\x01\x02", 40) + "\n")
	if err := os.WriteFile(filepath.Join(root, "threads", "thr-BIN", "mcode", "sessions", "s-1", "events.live.jsonl"), blob, 0o644); err != nil {
		t.Fatal(err)
	}
	st := openImportTestStore(t)
	ctx := context.Background()
	res, err := ImportTranscripts(ctx, st, root)
	if err == nil && len(res.SessionErrors) == 0 {
		t.Fatalf("binary sidecar reported nothing: %+v", res)
	}
	if res.MessagesImported != 0 {
		t.Fatalf("binary sidecar produced messages: %+v", res)
	}
	if topic, err := st.GetTopicByExternalKey(ctx, extKey("thr-BIN")); err == nil {
		if got := contents(t, st, topic.ID); len(got) != 0 {
			t.Fatalf("binary sidecar content imported: messages=%v", got)
		}
	}
}
