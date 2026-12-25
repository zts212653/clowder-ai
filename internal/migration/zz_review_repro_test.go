package migration

// zz_review_repro_test.go — reviewer-owned regression cases for the upstream
// blocking review on PR #2527 (liu-zhengdong, 2026-12-24 22:30 UTC). Written by
// the non-author reviewer; kept outside the author's branch. Every test here
// fails on 9e8d3d6487 and must pass once the importer preserves v2-side data.

import (
	"context"
	"os"
	"path/filepath"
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
func TestReviewRerunKeepsV2FollowUp(t *testing.T) {
	root := t.TempDir()
	twoTurnSession(t, root, "thr-A")
	st := openImportTestStore(t)
	ctx := context.Background()
	if _, err := ImportTranscripts(ctx, st, root); err != nil {
		t.Fatal(err)
	}
	// The imported topic carries a store-generated ID; the v1 identity lives
	// in external_key, so the v2 follow-up lands on the real topic.
	tpA := importedTopic(t, st, "thr-A")
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: tpA.ID, SenderType: store.SenderUser, Content: "v2 续聊"}); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Fatal(err)
	}
	got := contents(t, st, tpA.ID)
	if len(got) != 3 || got[2] != "v2 续聊" {
		t.Fatalf("v2 follow-up lost on re-run: messages=%v result=%+v", got, res)
	}
}

// Upstream row 2: a normal v2 topic already owns the ID; the source has more.
func TestReviewRerunKeepsPreExistingTopic(t *testing.T) {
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
		t.Logf("import returned error (acceptable if nothing was deleted): %v", err)
	}
	topic, err := st.GetTopic(ctx, "thr-P")
	if err != nil {
		t.Fatalf("pre-existing v2 topic deleted: %v result=%+v", err, res)
	}
	got := contents(t, st, "thr-P")
	if topic.Title != "existing" || len(got) != 1 || got[0] != "existing" {
		t.Fatalf("pre-existing v2 topic overwritten: title=%q messages=%v result=%+v", topic.Title, got, res)
	}
}

// Upstream row 2b: equal count, completely different content — not a clean skip.
func TestReviewEqualCountDifferentContentIsNotASkip(t *testing.T) {
	root := t.TempDir()
	twoTurnSession(t, root, "thr-E")
	st := openImportTestStore(t)
	ctx := context.Background()
	if _, err := ImportTranscripts(ctx, st, root); err != nil {
		t.Fatal(err)
	}
	tpE := importedTopic(t, st, "thr-E")
	if err := st.DeleteTopic(ctx, tpE.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateTopic(ctx, store.Topic{ID: tpE.ID, Title: "diverged"}, nil); err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"完全不同的甲", "完全不同的乙"} {
		if _, err := st.CreateMessage(ctx, store.Message{TopicID: tpE.ID, SenderType: store.SenderUser, Content: c}); err != nil {
			t.Fatal(err)
		}
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err != nil {
		t.Logf("import returned error (acceptable): %v", err)
	}
	got := contents(t, st, tpE.ID)
	if len(got) != 2 || got[0] != "完全不同的甲" {
		t.Fatalf("diverged v2 topic overwritten: messages=%v result=%+v", got, res)
	}
	if res.TopicsSkipped == 1 && len(res.SessionErrors) == 0 {
		t.Fatalf("equal count but different content reported as a clean skip: %+v", res)
	}
}

// Upstream row 3: corrupt the source after a good import; the good copy survives.
func TestReviewCorruptSourceDoesNotShrinkTopic(t *testing.T) {
	root := t.TempDir()
	twoTurnSession(t, root, "thr-C")
	st := openImportTestStore(t)
	ctx := context.Background()
	if _, err := ImportTranscripts(ctx, st, root); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "threads", "thr-C", "mcode", "sessions", "s-1", "events.live.jsonl")
	good := v1EnvLine("thr-C", "s-1", "inv-1", 1000, v1AssembledEvent("thr-C", "0001792935051653-000054-cfbdc53b", "嗨"))
	if err := os.WriteFile(file, []byte(good+"\n{not json\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := ImportTranscripts(ctx, st, root)
	if err == nil && len(res.SessionErrors) == 0 {
		t.Fatalf("corrupt source reported nothing: %+v", res)
	}
	tpC := importedTopic(t, st, "thr-C")
	got := contents(t, st, tpC.ID)
	if len(got) != 2 || got[1] != "在" {
		t.Fatalf("good import shrunk after source corruption: messages=%v result=%+v", got, res)
	}
}

// Upstream blocking 2: a JSONL symlink pointing outside the root is not imported.
func TestReviewSymlinkOutsideRootIsNotImported(t *testing.T) {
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
	res, err := ImportTranscripts(context.Background(), st, root)
	if err != nil {
		t.Logf("import returned error (acceptable): %v", err)
	}
	if _, err := st.GetTopic(context.Background(), "thr-OUT"); err == nil {
		t.Fatalf("content outside the import root was imported: %+v", res)
	}
}
