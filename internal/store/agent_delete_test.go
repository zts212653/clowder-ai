package store

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
)

func TestDeleteAgentWithCleanupAtomicallyClearsActiveRefsAndPreservesHistory(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "agents-delete.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	// Use prefix-overlapping IDs ("cat" vs "cat-2") to ensure exact matching without substring collateral damage.
	if _, err := st.CreateAgent(ctx, Agent{ID: "cat", Name: "Cat", DisplayName: "Cat", Adapter: "mock", Available: true}); err != nil {
		t.Fatalf("create cat: %v", err)
	}
	if _, err := st.CreateAgent(ctx, Agent{ID: "cat-2", Name: "Cat2", DisplayName: "Cat2", Adapter: "mock", Available: true}); err != nil {
		t.Fatalf("create cat-2: %v", err)
	}

	parentTopic, err := st.CreateTopic(ctx, Topic{
		Title:             "Parent Topic",
		LeadAgentID:       "cat",
		EndlessMode:       true,
		EndlessRounds:     3,
		PreferredAgentIDs: []string{"cat", "cat-2"},
		AgentEfforts:      map[string]string{"cat": "high", "cat-2": "medium"},
	}, nil)
	if err != nil {
		t.Fatalf("create parentTopic: %v", err)
	}

	childTopic, err := st.CreateTopic(ctx, Topic{
		Title:             "Child Topic",
		LeadAgentID:       "cat-2",
		EndlessMode:       true,
		EndlessRounds:     2,
		SourceTopicID:     parentTopic.ID,
		ReturnTopicID:     parentTopic.ID,
		ReturnAgentID:     "cat",
		PreferredAgentIDs: []string{"cat-2"},
		AgentEfforts:      map[string]string{"cat-2": "xhigh"},
	}, nil)
	if err != nil {
		t.Fatalf("create childTopic: %v", err)
	}

	// Historical messages, works, approvals must remain intact.
	histMsg, err := st.CreateMessage(ctx, Message{
		TopicID:    parentTopic.ID,
		SenderType: SenderAgent,
		SenderName: "Cat",
		AgentID:    "cat",
		Content:    "historical agent reply",
		Status:     StatusComplete,
	})
	if err != nil {
		t.Fatalf("create historical message: %v", err)
	}
	if err := st.UpsertAgentSession(ctx, AgentSession{TopicID: parentTopic.ID, AgentID: "cat", CLISessionID: "sess-cat", LastSeenSeq: histMsg.Seq}); err != nil {
		t.Fatalf("upsert cat session: %v", err)
	}
	if err := st.UpsertAgentSession(ctx, AgentSession{TopicID: parentTopic.ID, AgentID: "cat-2", CLISessionID: "sess-cat-2", LastSeenSeq: histMsg.Seq}); err != nil {
		t.Fatalf("upsert cat-2 session: %v", err)
	}
	if err := st.MarkMessagesSeen(ctx, parentTopic.ID, "cat", []string{histMsg.ID}); err != nil {
		t.Fatalf("mark seen cat: %v", err)
	}
	if err := st.MarkMessagesSeen(ctx, parentTopic.ID, "cat-2", []string{histMsg.ID}); err != nil {
		t.Fatalf("mark seen cat-2: %v", err)
	}

	work, ver, err := st.PublishWork(ctx, PublishWorkParams{
		Slug:      "cat-artifact",
		Title:     "Cat Artifact",
		Kind:      WorkKindDoc,
		TopicID:   parentTopic.ID,
		AgentID:   "cat",
		AgentName: "Cat",
		FileName:  "report.md",
		MimeType:  "text/markdown",
	}, func(workID string, version int) (string, int64, error) {
		return "cat-artifact/v1/report.md", 12, nil
	})
	if err != nil {
		t.Fatalf("publish work: %v", err)
	}
	// Settled historical approval must remain intact as audit history;
	// pending approval by deleted cat must be auto-canceled;
	// pending approval by prefix-overlapping cat-2 must remain pending.
	settledApr, err := st.CreateApproval(ctx, Approval{
		TopicID:    parentTopic.ID,
		AgentID:    "cat",
		AgentName:  "Cat",
		Kind:       ApprovalKindDecision,
		ActionType: "decision.choice",
		Title:      "Keep settled approval history",
	})
	if err != nil {
		t.Fatalf("create settled approval: %v", err)
	}
	if _, _, err := st.ResolveApprovalCAS(ctx, settledApr.ID, ApprovalApproved, "Yes", "audit note", "用户", ""); err != nil {
		t.Fatalf("resolve settled approval: %v", err)
	}
	pendingCatApr, err := st.CreateApproval(ctx, Approval{
		TopicID:    parentTopic.ID,
		AgentID:    "cat",
		AgentName:  "Cat",
		Kind:       ApprovalKindAction,
		ActionType: "schedule.create",
		Title:      "Cancel pending cat approval",
	})
	if err != nil {
		t.Fatalf("create pending cat approval: %v", err)
	}
	pendingCat2Apr, err := st.CreateApproval(ctx, Approval{
		TopicID:    childTopic.ID,
		AgentID:    "cat-2",
		AgentName:  "Cat2",
		Kind:       ApprovalKindDecision,
		ActionType: "decision.choice",
		Title:      "Keep cat-2 pending approval",
	})
	if err != nil {
		t.Fatalf("create pending cat-2 approval: %v", err)
	}

	schedSolo, err := st.CreateSchedule(ctx, Schedule{
		Name:     "Solo Schedule",
		CronExpr: "0 9 * * *",
		Prompt:   "ping",
		AgentIDs: []string{"cat"},
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create solo schedule: %v", err)
	}
	schedShared, err := st.CreateSchedule(ctx, Schedule{
		Name:     "Shared Schedule",
		CronExpr: "0 10 * * *",
		Prompt:   "ping",
		AgentIDs: []string{"cat", "cat-2"},
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create shared schedule: %v", err)
	}
	schedOther, err := st.CreateSchedule(ctx, Schedule{
		Name:     "Other Schedule",
		CronExpr: "0 11 * * *",
		Prompt:   "ping",
		AgentIDs: []string{"cat-2"},
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create other schedule: %v", err)
	}

	ingSrc, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:             "hook-cat",
			Name:           "Hook",
			DefaultTargets: []string{"cat", "cat-2"},
			DefaultMode:    EventModeWake,
			Enabled:        true,
		},
	})
	if err != nil {
		t.Fatalf("create ingress source: %v", err)
	}

	// Queue entries: one solo (must be deleted), one shared with thenNotify=cat (must drop cat & clear thenNotify),
	// one belonging to cat-2 with thenNotify=human (must remain untouched).
	if _, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        parentTopic.ID,
		Content:        "solo cat task",
		PendingTargets: []string{"cat"},
	}); err != nil {
		t.Fatalf("enqueue solo: %v", err)
	}
	sharedQ, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        parentTopic.ID,
		Content:        "shared task",
		PendingTargets: []string{"cat", "cat-2"},
		ThenNotify:     "cat",
	})
	if err != nil {
		t.Fatalf("enqueue shared: %v", err)
	}
	humanQ, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
		TopicID:        childTopic.ID,
		Content:        "cat-2 task",
		PendingTargets: []string{"cat-2"},
		ThenNotify:     "human",
	})
	if err != nil {
		t.Fatalf("enqueue human: %v", err)
	}
	qsBefore, err := st.GetTopicQueueState(ctx, parentTopic.ID)
	if err != nil {
		t.Fatalf("queue state before: %v", err)
	}

	cleanup, err := st.DeleteAgentWithCleanup(ctx, "cat")
	if err != nil {
		t.Fatalf("DeleteAgentWithCleanup: %v", err)
	}
	if _, err := st.DeleteAgentWithCleanup(ctx, "cat"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}
	if !cleanup.SchedulesAffected || !cleanup.IngressAffected {
		t.Fatalf("expected SchedulesAffected & IngressAffected true, got %+v", cleanup)
	}
	if len(cleanup.EndlessDisabledIDs) != 1 || cleanup.EndlessDisabledIDs[0] != parentTopic.ID {
		t.Fatalf("expected EndlessDisabledIDs=[%s], got %+v", parentTopic.ID, cleanup.EndlessDisabledIDs)
	}
	if len(cleanup.UpdatedQueueTopicIDs) != 1 || cleanup.UpdatedQueueTopicIDs[0] != parentTopic.ID {
		t.Fatalf("expected UpdatedQueueTopicIDs=[%s], got %+v", parentTopic.ID, cleanup.UpdatedQueueTopicIDs)
	}
	if !reflect.DeepEqual(cleanup.CanceledApprovalIDs, []string{pendingCatApr.ID}) {
		t.Fatalf("expected CanceledApprovalIDs=[%s], got %+v", pendingCatApr.ID, cleanup.CanceledApprovalIDs)
	}
	if !reflect.DeepEqual(cleanup.UpdatedApprovalTopicIDs, []string{parentTopic.ID}) {
		t.Fatalf("expected UpdatedApprovalTopicIDs=[%s], got %+v", parentTopic.ID, cleanup.UpdatedApprovalTopicIDs)
	}

	// Verify parentTopic cleaned while cat-2 settings remain intact.
	gotParent, err := st.GetTopic(ctx, parentTopic.ID)
	if err != nil {
		t.Fatalf("get parentTopic: %v", err)
	}
	if gotParent.LeadAgentID != "" || gotParent.EndlessMode || gotParent.EndlessRounds != 3 {
		t.Fatalf("expected lead cleared and endless disabled with rounds preserved, got lead=%q endless=%v rounds=%d", gotParent.LeadAgentID, gotParent.EndlessMode, gotParent.EndlessRounds)
	}
	if !reflect.DeepEqual(gotParent.PreferredAgentIDs, []string{"cat-2"}) {
		t.Fatalf("expected preferred=[cat-2], got %v", gotParent.PreferredAgentIDs)
	}
	if !reflect.DeepEqual(gotParent.AgentEfforts, map[string]string{"cat-2": "medium"}) {
		t.Fatalf("expected efforts={cat-2:medium}, got %v", gotParent.AgentEfforts)
	}

	// Verify childTopic return hook cleared without disturbing cat-2 lead/endless/effort or source lineage.
	gotChild, err := st.GetTopic(ctx, childTopic.ID)
	if err != nil {
		t.Fatalf("get childTopic: %v", err)
	}
	if gotChild.ReturnAgentID != "" || gotChild.ReturnTopicID != "" {
		t.Fatalf("expected child return hook cleared, got returnTopic=%q returnAgent=%q", gotChild.ReturnTopicID, gotChild.ReturnAgentID)
	}
	if gotChild.SourceTopicID != parentTopic.ID || gotChild.LeadAgentID != "cat-2" || !gotChild.EndlessMode || gotChild.EndlessRounds != 2 {
		t.Fatalf("expected child cat-2 & source lineage preserved, got %+v", gotChild)
	}
	if !reflect.DeepEqual(gotChild.AgentEfforts, map[string]string{"cat-2": "xhigh"}) {
		t.Fatalf("expected child cat-2 effort preserved, got %v", gotChild.AgentEfforts)
	}

	// Verify schedules cleaned without touching cat-2.
	gotSolo, _ := st.GetSchedule(ctx, schedSolo.ID)
	if len(gotSolo.AgentIDs) != 0 {
		t.Fatalf("expected solo schedule agentIds=[], got %v", gotSolo.AgentIDs)
	}
	gotShared, _ := st.GetSchedule(ctx, schedShared.ID)
	if !reflect.DeepEqual(gotShared.AgentIDs, []string{"cat-2"}) {
		t.Fatalf("expected shared schedule agentIds=[cat-2], got %v", gotShared.AgentIDs)
	}
	gotOther, _ := st.GetSchedule(ctx, schedOther.ID)
	if !reflect.DeepEqual(gotOther.AgentIDs, []string{"cat-2"}) {
		t.Fatalf("expected other schedule untouched, got %v", gotOther.AgentIDs)
	}

	// Verify ingress_sources cleaned.
	gotIng, err := st.GetIngressSource(ctx, ingSrc.ID)
	if err != nil {
		t.Fatalf("get ingress: %v", err)
	}
	if !reflect.DeepEqual(gotIng.DefaultTargets, []string{"cat-2"}) {
		t.Fatalf("expected ingress defaultTargets=[cat-2], got %v", gotIng.DefaultTargets)
	}

	// Verify agent_sessions & agent_seen_messages cleaned for cat, preserved for cat-2.
	catSess, _ := st.GetAgentSession(ctx, parentTopic.ID, "cat")
	if catSess.CLISessionID != "" || catSess.LastSeenSeq != 0 {
		t.Fatalf("expected cat session deleted, got %+v", catSess)
	}
	cat2Sess, _ := st.GetAgentSession(ctx, parentTopic.ID, "cat-2")
	if cat2Sess.CLISessionID != "sess-cat-2" {
		t.Fatalf("expected cat-2 session preserved, got %+v", cat2Sess)
	}
	catSeen, _ := st.ListSeenMessageIDs(ctx, parentTopic.ID, "cat")
	if len(catSeen) != 0 {
		t.Fatalf("expected cat seen messages deleted, got %+v", catSeen)
	}
	cat2Seen, _ := st.ListSeenMessageIDs(ctx, parentTopic.ID, "cat-2")
	if !cat2Seen[histMsg.ID] {
		t.Fatalf("expected cat-2 seen messages preserved, got %+v", cat2Seen)
	}

	// Verify queue_entries cleaned and revision bumped.
	qsAfter, err := st.GetTopicQueueState(ctx, parentTopic.ID)
	if err != nil {
		t.Fatalf("queue state after: %v", err)
	}
	if qsAfter.Revision <= qsBefore.Revision {
		t.Fatalf("expected queue revision bumped: before=%d after=%d", qsBefore.Revision, qsAfter.Revision)
	}
	if len(qsAfter.Items) != 1 || qsAfter.Items[0].ID != sharedQ.ID {
		t.Fatalf("expected only shared queue entry remaining, got %+v", qsAfter.Items)
	}
	if !reflect.DeepEqual(qsAfter.Items[0].PendingTargets, []string{"cat-2"}) || qsAfter.Items[0].ThenNotify != "" {
		t.Fatalf("expected shared queue entry targets=[cat-2] thenNotify='', got %+v", qsAfter.Items[0])
	}
	qsChild, err := st.GetTopicQueueState(ctx, childTopic.ID)
	if err != nil || len(qsChild.Items) != 1 || qsChild.Items[0].ID != humanQ.ID || qsChild.Items[0].ThenNotify != "human" {
		t.Fatalf("expected child queue untouched, err=%v qs=%+v", err, qsChild)
	}

	// Verify historical records remain intact.
	msgs, _ := st.ListMessages(ctx, parentTopic.ID, 0)
	if len(msgs) != 1 || msgs[0].AgentID != "cat" || msgs[0].SenderName != "Cat" {
		t.Fatalf("expected historical message preserved, got %+v", msgs)
	}
	gotWork, err := st.GetWork(ctx, work.ID)
	if err != nil || gotWork.AgentID != "cat" || ver.AgentID != "cat" {
		t.Fatalf("expected historical work preserved, err=%v work=%+v", err, gotWork)
	}
	gotSettledApr, err := st.GetApproval(ctx, settledApr.ID)
	if err != nil || gotSettledApr.Status != ApprovalApproved || gotSettledApr.AgentID != "cat" || gotSettledApr.AgentName != "Cat" || gotSettledApr.DecisionReason != "audit note" {
		t.Fatalf("expected historical settled approval preserved, err=%v apr=%+v", err, gotSettledApr)
	}
	gotPendingCatApr, err := st.GetApproval(ctx, pendingCatApr.ID)
	if err != nil || gotPendingCatApr.Status != ApprovalCanceled || gotPendingCatApr.DecisionReason != ApprovalDeletedAgentCancelReason || gotPendingCatApr.DecidedAt == nil {
		t.Fatalf("expected pending cat approval auto-canceled, err=%v apr=%+v", err, gotPendingCatApr)
	}
	gotPendingCat2Apr, err := st.GetApproval(ctx, pendingCat2Apr.ID)
	if err != nil || gotPendingCat2Apr.Status != ApprovalPending {
		t.Fatalf("expected cat-2 pending approval untouched, err=%v apr=%+v", err, gotPendingCat2Apr)
	}
}
