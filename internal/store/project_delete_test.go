package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestDeleteProjectUnbindsTopicsAndClearsIngressDefaultWithoutDataLoss(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "projects.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	pA, err := st.EnsureProject(ctx, "alpha", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project A: %v", err)
	}
	pB, err := st.EnsureProject(ctx, "beta", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project B: %v", err)
	}

	singleTopic, err := st.CreateTopic(ctx, Topic{Title: "Single Project Topic"}, []string{pA.ID})
	if err != nil {
		t.Fatalf("create single topic: %v", err)
	}
	multiTopic, err := st.CreateTopic(ctx, Topic{Title: "Multi Project Topic"}, []string{pA.ID, pB.ID})
	if err != nil {
		t.Fatalf("create multi topic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    singleTopic.ID,
		SenderType: SenderUser,
		SenderName: "User",
		Content:    "keep this message",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}

	if _, err := st.ChangeGroups(ctx, pA.ID, GroupOperation{
		GroupChanges: GroupChanges{
			Add: []string{"Sprint"},
			Assignments: []Assignment{
				{TopicID: singleTopic.ID, GroupName: "Sprint"},
				{TopicID: multiTopic.ID, GroupName: "Sprint"},
			},
		},
	}); err != nil {
		t.Fatalf("assign groups: %v", err)
	}

	src, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:               "webhook-a",
			Name:             "Webhook A",
			DefaultProjectID: pA.ID,
			DefaultMode:      EventModeWake,
			Enabled:          true,
		},
	})
	if err != nil {
		t.Fatalf("create ingress source: %v", err)
	}
	if src.DefaultProjectID != pA.ID {
		t.Fatalf("expected default project %q, got %q", pA.ID, src.DefaultProjectID)
	}

	if err := st.DeleteProject(ctx, pA.ID); err != nil {
		t.Fatalf("delete project A: %v", err)
	}
	if err := st.DeleteProject(ctx, pA.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}

	// Single-project topic remains intact with its messages, unbound and group cleared.
	gotSingle, err := st.GetTopic(ctx, singleTopic.ID)
	if err != nil {
		t.Fatalf("get single topic after delete: %v", err)
	}
	if len(gotSingle.Projects) != 0 || gotSingle.GroupName != "" {
		t.Fatalf("expected single topic unbound & group cleared, got projects=%+v group=%q", gotSingle.Projects, gotSingle.GroupName)
	}
	msgs, err := st.ListMessages(ctx, singleTopic.ID, 0)
	if err != nil || len(msgs) != 1 || msgs[0].Content != "keep this message" {
		t.Fatalf("expected single topic message preserved, err=%v msgs=%+v", err, msgs)
	}

	// Multi-project topic promotes remaining project B to primary and clears old project A group.
	gotMulti, err := st.GetTopic(ctx, multiTopic.ID)
	if err != nil {
		t.Fatalf("get multi topic after delete: %v", err)
	}
	if len(gotMulti.Projects) != 1 || gotMulti.Projects[0].ID != pB.ID || gotMulti.GroupName != "" {
		t.Fatalf("expected multi topic promoted to B & group cleared, got projects=%+v group=%q", gotMulti.Projects, gotMulti.GroupName)
	}

	// Ingress source default_project_id must be cleared instead of dangling.
	gotSrc, err := st.GetIngressSource(ctx, src.ID)
	if err != nil {
		t.Fatalf("get ingress source after delete: %v", err)
	}
	if gotSrc.DefaultProjectID != "" {
		t.Fatalf("expected ingress default_project_id cleared, got %q", gotSrc.DefaultProjectID)
	}
}
