package store

import (
	"context"
	"path/filepath"
	"reflect"
	"testing"
)

func TestNativeTopicLineageRelationsDetachAndSubtreeArchive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	root, err := s.CreateTopic(ctx, Topic{Title: "复杂度重构"}, nil)
	if err != nil {
		t.Fatalf("create root: %v", err)
	}
	c1, err := s.CreateTopic(ctx, Topic{
		Title:           "拆分冷 ADR",
		SourceTopicID:   root.ID,
		SourceMessageID: "msg-1",
		SpawnDepth:      1,
	}, nil)
	if err != nil {
		t.Fatalf("create c1: %v", err)
	}
	c2, err := s.CreateTopic(ctx, Topic{
		Title:         "瘦身 plugins bridge",
		SourceTopicID: root.ID,
		SpawnDepth:    1,
	}, nil)
	if err != nil {
		t.Fatalf("create c2: %v", err)
	}
	grand, err := s.CreateTopic(ctx, Topic{
		Title:         "验证健康检查",
		SourceTopicID: c1.ID,
		SpawnDepth:    2,
	}, nil)
	if err != nil {
		t.Fatalf("create grand: %v", err)
	}
	solo, err := s.CreateTopic(ctx, Topic{Title: "独立话题"}, nil)
	if err != nil {
		t.Fatalf("create solo: %v", err)
	}

	if root.IsSubtopic || !c1.IsSubtopic || !grand.IsSubtopic {
		t.Fatal(root, c1, grand)
	}
	// Relations from c1: parent=root, child=grand, sibling=c2 (solo excluded)
	rels, err := s.ListRelatedTopics(ctx, c1)
	if err != nil {
		t.Fatalf("list relations: %v", err)
	}
	gotRoles := map[string]TopicRelationRole{}
	for _, r := range rels {
		gotRoles[r.Topic.ID] = r.Role
	}
	wantRoles := map[string]TopicRelationRole{
		root.ID:  TopicRelParent,
		grand.ID: TopicRelChild,
		c2.ID:    TopicRelSibling,
	}
	if !reflect.DeepEqual(gotRoles, wantRoles) {
		t.Fatalf("unexpected c1 relations: got %#v want %#v", gotRoles, wantRoles)
	}

	// Relations from root: direct children c1 and c2
	rootRels, err := s.ListRelatedTopics(ctx, root)
	if err != nil {
		t.Fatalf("list root relations: %v", err)
	}
	if len(rootRels) != 2 {
		t.Fatalf("expected 2 direct children for root, got %#v", rootRels)
	}

	// Subtree archive from root collects root + c1 + c2 + grand (not solo)
	archiveIDs, err := s.ListSubtreeArchiveTargets(ctx, root.ID)
	if err != nil {
		t.Fatalf("list subtree archive targets: %v", err)
	}
	archiveSet := map[string]bool{}
	for _, id := range archiveIDs {
		archiveSet[id] = true
	}
	for _, id := range []string{root.ID, c1.ID, c2.ID, grand.ID} {
		if !archiveSet[id] {
			t.Fatalf("expected %s in subtree archive targets, got %#v", id, archiveIDs)
		}
	}
	if archiveSet[solo.ID] {
		t.Fatalf("solo topic should not be archived with root")
	}

	// Cycle guard: cannot reparent root beneath its own descendant grand
	if _, err := s.SetTopicParent(ctx, root.ID, grand.ID); err == nil {
		t.Fatalf("expected cycle error when reparenting root under descendant")
	}
	if _, err := s.SetTopicParent(ctx, root.ID, root.ID); err == nil {
		t.Fatalf("expected self-parent error")
	}

	// Detach c1 -> becomes root (depth 0) and grand updates to depth 1
	detached, err := s.SetTopicParent(ctx, c1.ID, "")
	if err != nil {
		t.Fatalf("detach c1: %v", err)
	}
	if detached.IsSubtopic || detached.SourceTopicID != "" || detached.SourceMessageID != "" || detached.SpawnDepth != 0 {
		t.Fatalf("unexpected detached c1 state: %+v", detached)
	}
	grandAfter, err := s.GetTopic(ctx, grand.ID)
	if err != nil {
		t.Fatalf("get grand after detach: %v", err)
	}
	if grandAfter.SpawnDepth != 1 || grandAfter.SourceTopicID != c1.ID {
		t.Fatalf("expected grand depth=1 under c1, got %+v", grandAfter)
	}

	// Now archiving root only archives root + c2
	afterDetachIDs, err := s.ListSubtreeArchiveTargets(ctx, root.ID)
	if err != nil {
		t.Fatalf("list subtree archive after detach: %v", err)
	}
	if len(afterDetachIDs) != 2 {
		t.Fatalf("expected 2 topics in root subtree after detaching c1, got %#v", afterDetachIDs)
	}
}

func TestSubtopicAttention(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "attention.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	create := func(tp Topic) Topic {
		v, err := s.CreateTopic(ctx, tp, nil)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	for _, key := range []string{CompanionTopicExternalKey, FriendTopicExternalKeyPrefix + "peer", GroupTopicExternalKeyPrefix + "team"} {
		parent := create(Topic{Title: "转派来源", ExternalKey: key})
		if child := create(Topic{Title: "工作话题", SourceTopicID: parent.ID}); child.IsSubtopic {
			t.Fatal(key, child)
		}
	}
	parent := create(Topic{Title: "主话题"})
	child := create(Topic{Title: "跨项目", SourceTopicID: parent.ID, Status: TopicError})
	pinned := create(Topic{Title: "置顶", SourceTopicID: parent.ID, Status: TopicNeedsReply, Pinned: true})
	if list, err := s.ListAttentionTopics(ctx); err != nil || len(list) != 1 || list[0].ID != pinned.ID || !child.IsSubtopic {
		t.Fatal(err, list, child)
	}
	parent.Archived = true
	if _, err = s.UpdateTopic(ctx, parent); err != nil {
		t.Fatal(err)
	}
	if list, err := s.ListAttentionTopics(ctx); err != nil || len(list) != 2 || list[1].IsSubtopic {
		t.Fatal(err, list)
	}
}

func TestConsumeTopicReturnHookAtomicAndPreservedAcrossUpdateTopic(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "return-hook.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer s.Close()

	src, err := s.CreateTopic(ctx, Topic{Title: "源话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	sub, err := s.CreateTopic(ctx, Topic{
		Title:         "独立子话题",
		ReturnTopicID: src.ID,
		ReturnAgentID: "claude",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if sub.SourceTopicID != "" || sub.ReturnTopicID != src.ID || sub.ReturnAgentID != "claude" {
		t.Fatalf("unexpected created subtopic return fields: %+v", sub)
	}

	// UpdateTopic (e.g. rename) must preserve pending return hook.
	sub.Title = "重命名独立子话题"
	if updated, err := s.UpdateTopic(ctx, sub); err != nil {
		t.Fatalf("UpdateTopic: %v", err)
	} else if updated.ReturnTopicID != src.ID || updated.ReturnAgentID != "claude" {
		t.Fatalf("UpdateTopic clobbered pending return hook: %+v", updated)
	}

	// First consume succeeds and clears both columns atomically.
	retTopic, retAgent, ok, err := s.ConsumeTopicReturnHook(ctx, sub.ID)
	if err != nil || !ok || retTopic != src.ID || retAgent != "claude" {
		t.Fatalf("first consume failed: topic=%q agent=%q ok=%v err=%v", retTopic, retAgent, ok, err)
	}
	// Second consume returns ok=false.
	if _, _, ok2, err := s.ConsumeTopicReturnHook(ctx, sub.ID); err != nil || ok2 {
		t.Fatalf("expected second consume to return ok=false, got ok=%v err=%v", ok2, err)
	}
	// Stale UpdateTopic must NOT resurrect the consumed hook.
	if updated2, err := s.UpdateTopic(ctx, sub); err != nil {
		t.Fatalf("stale UpdateTopic: %v", err)
	} else if updated2.ReturnTopicID != "" || updated2.ReturnAgentID != "" {
		t.Fatalf("stale UpdateTopic resurrected cleared return hook: %+v", updated2)
	}
}
