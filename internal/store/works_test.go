package store

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
)

func TestPublishAndVersionWorks(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	dirA, dirB := t.TempDir(), t.TempDir()
	projA, err := st.EnsureProject(ctx, "clowder-ai", dirA)
	if err != nil {
		t.Fatal(err)
	}
	projB, err := st.EnsureProject(ctx, "heinote", dirB)
	if err != nil {
		t.Fatal(err)
	}
	tp1, err := st.CreateTopic(ctx, Topic{Title: "压测讨论"}, []string{projA.ID, projB.ID})
	if err != nil {
		t.Fatal(err)
	}
	tp2, err := st.CreateTopic(ctx, Topic{Title: "架构梳理"}, []string{projB.ID})
	if err != nil {
		t.Fatal(err)
	}
	srcV1 := filepath.Join(dirA, "perf.html")

	// Publish v1
	w1, v1, err := st.PublishWork(ctx, PublishWorkParams{
		Slug:        "perf-dashboard",
		Title:       "吞吐监控面板",
		Kind:        WorkKindHTML,
		TopicID:     tp1.ID,
		TopicTitle:  "压测讨论",
		ProjectName: "clowder-ai",
		AgentID:     "codex",
		AgentName:   "Codex",
		FileName:    "perf.html",
		MimeType:    "text/html; charset=utf-8",
		Note:        "初版基准",
		SourcePath:  srcV1,
	}, func(workID string, version int) (string, int64, error) {
		return fmt.Sprintf("%s/v%d/perf.html", workID, version), 1234, nil
	})
	if err != nil {
		t.Fatalf("publish v1: %v", err)
	}
	if w1.LatestVersion != 1 || v1.Version != 1 || v1.SizeBytes != 1234 {
		t.Fatalf("unexpected v1 result: w=%+v v=%+v", w1, v1)
	}

	// Publish v2 with same slug -> appends version 2
	w2, v2, err := st.PublishWork(ctx, PublishWorkParams{
		Slug:        "perf-dashboard",
		Title:       "吞吐监控面板（含延迟分位）",
		Kind:        WorkKindHTML,
		TopicID:     tp1.ID,
		TopicTitle:  "压测讨论",
		ProjectName: "clowder-ai",
		AgentID:     "claude",
		AgentName:   "Claude",
		FileName:    "perf-v2.html",
		MimeType:    "text/html; charset=utf-8",
		Note:        "新增 P95 曲线",
	}, func(workID string, version int) (string, int64, error) {
		if workID != w1.ID {
			t.Fatalf("expected reused workID %s, got %s", w1.ID, workID)
		}
		return fmt.Sprintf("%s/v%d/perf-v2.html", workID, version), 2345, nil
	})
	if err != nil {
		t.Fatalf("publish v2: %v", err)
	}
	if w2.ID != w1.ID || w2.LatestVersion != 2 || v2.Version != 2 {
		t.Fatalf("unexpected v2 result: w=%+v v=%+v", w2, v2)
	}

	// Snapshot failure rolls back version bump cleanly
	_, _, err = st.PublishWork(ctx, PublishWorkParams{
		Slug:     "perf-dashboard",
		FileName: "broken.html",
		Kind:     WorkKindHTML,
	}, func(workID string, version int) (string, int64, error) {
		return "", 0, errors.New("disk full")
	})
	if err == nil {
		t.Fatalf("expected error on snapshot failure")
	}

	got, err := st.GetWork(ctx, "perf-dashboard")
	if err != nil {
		t.Fatalf("get work by slug: %v", err)
	}
	if got.LatestVersion != 2 || len(got.Versions) != 2 {
		t.Fatalf("expected 2 versions after rollback, got latest=%d len=%d", got.LatestVersion, len(got.Versions))
	}
	if got.Versions[0].Version != 2 || got.Versions[1].Version != 1 {
		t.Fatalf("expected descending versions, got %+v", got.Versions)
	}

	// Publish a second doc work in another topic and verify filtering
	_, _, err = st.PublishWork(ctx, PublishWorkParams{
		Slug:        "arch-design",
		Title:       "架构设计书",
		Kind:        WorkKindDoc,
		TopicID:     tp2.ID,
		TopicTitle:  "架构梳理",
		ProjectName: "heinote",
		FileName:    "design.md",
		MimeType:    "text/markdown; charset=utf-8",
		Excerpt:     "统一机制替代特判",
	}, func(workID string, version int) (string, int64, error) {
		return fmt.Sprintf("%s/v%d/design.md", workID, version), 512, nil
	})
	if err != nil {
		t.Fatalf("publish doc: %v", err)
	}

	all, err := st.ListWorks(ctx, ListWorksFilter{})
	if err != nil || len(all) != 2 {
		t.Fatalf("list all works: len=%d err=%v", len(all), err)
	}
	onlyTopic1, err := st.ListWorks(ctx, ListWorksFilter{TopicID: tp1.ID})
	if err != nil || len(onlyTopic1) != 1 || onlyTopic1[0].ID != w1.ID {
		t.Fatalf("filter by topic: %+v err=%v", onlyTopic1, err)
	}
	onlyDoc, err := st.ListWorks(ctx, ListWorksFilter{Kind: WorkKindDoc, Query: "设计"})
	if err != nil || len(onlyDoc) != 1 || onlyDoc[0].Slug != "arch-design" {
		t.Fatalf("filter by kind+query: %+v err=%v", onlyDoc, err)
	}

	// Project filter (M:N topic_projects) + batch IncludeVersions
	listA, err := st.ListWorks(ctx, ListWorksFilter{ProjectID: projA.ID, IncludeVersions: true})
	if err != nil || len(listA) != 1 || listA[0].ID != w1.ID || len(listA[0].Versions) != 2 || listA[0].Versions[1].SourcePath != srcV1 {
		t.Fatalf("projectA list with versions mismatch: %+v err=%v", listA, err)
	}
	listB, err := st.ListWorks(ctx, ListWorksFilter{ProjectID: projB.ID})
	if err != nil || len(listB) != 2 || len(listB[0].Versions) != 0 {
		t.Fatalf("projectB list mismatch: %+v err=%v", listB, err)
	}

	// Rename & delete
	renamed, err := st.UpdateWorkTitle(ctx, w1.ID, "吞吐看板终稿")
	if err != nil || renamed.Title != "吞吐看板终稿" {
		t.Fatalf("rename failed: %+v err=%v", renamed, err)
	}
	if _, err := st.DeleteWork(ctx, w1.ID); err != nil {
		t.Fatalf("delete work: %v", err)
	}
	if _, err := st.GetWork(ctx, w1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}

func TestUpsertMessageWorkRefAndFinalizePreserves(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, Topic{Title: "作品归属测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderAgent,
		SenderName: "斑斑",
		AgentID:    "antigravity",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Publish v1 -> attaches 1 work ref
	u1, err := st.UpsertMessageWorkRef(ctx, msg.ID, WorkCardRef{
		WorkID:   "wk_1",
		Slug:     "proto-a",
		Title:    "架构原型",
		Kind:     WorkKindHTML,
		Version:  1,
		FileName: "proto.html",
		Note:     "v1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(u1.WorkRefs) != 1 || u1.WorkRefs[0].Version != 1 {
		t.Fatalf("expected 1 workRef v1, got %+v", u1.WorkRefs)
	}

	// Same turn v2 on same work -> replaces v1 in place
	u2, err := st.UpsertMessageWorkRef(ctx, msg.ID, WorkCardRef{
		WorkID:   "wk_1",
		Slug:     "proto-a",
		Title:    "架构原型",
		Kind:     WorkKindHTML,
		Version:  2,
		FileName: "proto.html",
		Note:     "v2",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(u2.WorkRefs) != 1 || u2.WorkRefs[0].Version != 2 || u2.WorkRefs[0].Note != "v2" {
		t.Fatalf("expected v1 replaced by v2 in place, got %+v", u2.WorkRefs)
	}

	// Different work in same turn -> appended
	u3, err := st.UpsertMessageWorkRef(ctx, msg.ID, WorkCardRef{
		WorkID:   "wk_2",
		Slug:     "notes-b",
		Title:    "说明文档",
		Kind:     WorkKindDoc,
		Version:  1,
		FileName: "notes.md",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(u3.WorkRefs) != 2 || u3.WorkRefs[1].WorkID != "wk_2" {
		t.Fatalf("expected 2 workRefs, got %+v", u3.WorkRefs)
	}

	// Another message created concurrently -> FinalizeMessage bumps seq and preserves WorkRefs!
	_, err = st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		SenderType: SenderUser,
		Content:    "插话",
	})
	if err != nil {
		t.Fatal(err)
	}
	msg.Content = "最终回复正文"
	msg.Status = StatusComplete
	finalized, err := st.FinalizeMessage(ctx, msg)
	if err != nil {
		t.Fatal(err)
	}
	if len(finalized.WorkRefs) != 2 || finalized.WorkRefs[0].Version != 2 {
		t.Fatalf("expected FinalizeMessage to preserve WorkRefs, got %+v", finalized.WorkRefs)
	}
	reloaded, err := st.GetMessage(ctx, msg.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(reloaded.WorkRefs) != 2 || reloaded.WorkRefs[0].Version != 2 {
		t.Fatalf("expected persisted WorkRefs after FinalizeMessage, got %+v", reloaded.WorkRefs)
	}
}
