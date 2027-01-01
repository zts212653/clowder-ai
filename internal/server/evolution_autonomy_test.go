package server

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func autoTestMessage(t *testing.T, env *evolutionEnv, topicID, content string, channel store.MessageChannel, sender store.SenderType, meta *store.EventMeta) store.Message {
	t.Helper()
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: topicID, Channel: channel, SenderType: sender, SenderName: "用户",
		Content: content, Status: store.StatusComplete, EventMeta: meta,
	})
	if err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}
	return msg
}

func autoApprovalPayload(base int64, targetType, targetID, field, after string, msg store.Message) map[string]any {
	p := map[string]any{
		"targetType": targetType, "targetId": targetID, "baseVersion": base,
		"evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	}
	if field != "" {
		p["field"] = field
	}
	p["afterText"] = after
	return p
}

func autoApprovalPayloadImplicit(base int64, targetType, targetID, field, after string) map[string]any {
	p := map[string]any{"targetType": targetType, "targetId": targetID, "baseVersion": base, "afterText": after}
	if field != "" {
		p["field"] = field
	}
	return p
}

func (e *evolutionEnv) proposeInTopic(topicID string, payload map[string]any) (int, store.Approval, []byte) {
	e.t.Helper()
	return e.proposeInTopicFrom(topicID, "", payload)
}

func (e *evolutionEnv) proposeInTopicFrom(topicID, sourceMessageID string, payload map[string]any) (int, store.Approval, []byte) {
	e.t.Helper()
	code, body := e.do(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": topicID, "sourceMessageId": sourceMessageID, "fromAgentId": "proposer", "kind": store.ApprovalKindAction,
		"actionType": engine.ActionEvolutionApply, "payload": payload,
	}, nil)
	var approval store.Approval
	if code == http.StatusCreated {
		_ = json.Unmarshal(body, &approval)
	}
	return code, approval, body
}

func autoTestAgentTrigger(t *testing.T, env *evolutionEnv, topicID, triggerID string) store.Message {
	t.Helper()
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: topicID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "proposer", SenderName: "提案者", Content: "Agent 回复",
		Status: store.StatusComplete, TriggerMessageID: triggerID,
	})
	if err != nil {
		t.Fatalf("create agent trigger: %v", err)
	}
	return msg
}

func autoTestAgentReport(t *testing.T, env *evolutionEnv, topicID, triggerID, content string) store.Message {
	t.Helper()
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: topicID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "proposer", SenderName: "提案者", Content: content,
		Status: store.StatusComplete, TriggerMessageID: triggerID,
	})
	if err != nil {
		t.Fatalf("create agent report: %v", err)
	}
	return msg
}

func autoTestReceipt(t *testing.T, env *evolutionEnv, topicID string) store.Message {
	t.Helper()
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: topicID, Channel: store.ChannelPublic, SenderType: store.SenderSystem, SenderName: "用户",
		Content: "【拍板回执】已选定「按方案推进」（针对「自动进化测试」）", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create receipt message: %v", err)
	}
	return msg
}

func assertStoredEvidence(t *testing.T, env *evolutionEnv, approvalID string, wantMessageIDs ...string) {
	t.Helper()
	rec, err := env.st.GetApproval(env.ctx, approvalID)
	if err != nil {
		t.Fatalf("GetApproval: %v", err)
	}
	var payload struct {
		Evidence []struct {
			MessageID string `json:"messageId"`
		} `json:"evidence"`
	}
	if err := json.Unmarshal([]byte(rec.PayloadJSON), &payload); err != nil {
		t.Fatalf("decode payload evidence: %v", err)
	}
	if len(payload.Evidence) != len(wantMessageIDs) {
		t.Fatalf("persisted evidence mismatch: got=%+v want=%v payload=%s", payload.Evidence, wantMessageIDs, rec.PayloadJSON)
	}
	for i, want := range wantMessageIDs {
		if payload.Evidence[i].MessageID != want {
			t.Fatalf("persisted evidence[%d]=%s want %s payload=%s", i, payload.Evidence[i].MessageID, want, rec.PayloadJSON)
		}
	}
}

func assertAutoSilent(t *testing.T, env *evolutionEnv, approval store.Approval) store.Approval {
	t.Helper()
	stored, err := env.st.GetApproval(env.ctx, approval.ID)
	if err != nil || stored.Status != store.ApprovalApproved || stored.ExecStatus != store.ApprovalExecSucceeded ||
		stored.DecidedBy != engine.EvolutionAutoDecider || stored.CardMessageID != "" {
		t.Fatalf("unexpected silent approval record: %+v err=%v", stored, err)
	}
	return stored
}

func assertNoPendingApprovals(t *testing.T, env *evolutionEnv) {
	t.Helper()
	pending, err := env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"})
	if err != nil {
		t.Fatalf("ListApprovals: %v", err)
	}
	if len(pending) != 0 {
		t.Fatalf("expected zero pending approval cards: %+v", pending)
	}
}

func findEvolutionMemory(t *testing.T, env *evolutionEnv, id string) companion.Memory {
	t.Helper()
	snap, err := env.mgr.Snapshot(env.ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	for _, m := range snap.Memories {
		if m.ID == id {
			return m
		}
	}
	return companion.Memory{}
}

func TestEvolutionZeroApprovalSilentApplyAndSwapScenarios(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "继续", store.ChannelPublic, store.SenderUser, nil)

	// Profile: short "继续" reply is valid evidence and applies silently.
	ag := env.setProfileField("member-pe", "cautions", "人工旧值", nil)
	payload := autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "", "", msg)
	delete(payload, "afterText")
	payload["changes"] = map[string]string{"cautions": "自动安全优先", "strengths": "核查"}
	code, first, body := env.propose(payload)
	if code != http.StatusCreated {
		t.Fatalf("silent profile propose failed: %d %s", code, body)
	}
	assertAutoSilent(t, env, first)
	after, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after.Profile.Cautions != "自动安全优先" {
		t.Fatalf("silent auto apply did not update profile: %+v", after.Profile)
	}
	if msgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0); len(msgs) != 1 {
		t.Fatalf("silent auto must not create card/receipt messages: %+v", msgs)
	}
	assertNoPendingApprovals(t, env)

	// Same UTC day same-field write is no longer limited; local agent reports are valid evidence.
	report := autoTestAgentReport(t, env, env.topic.ID, msg.ID, "已完成代码合入并跑通全部单测")
	code, second, body := env.propose(autoApprovalPayload(after.Profile.Version, "profile", "member-pe", "cautions", "同日再次静默更新", report))
	if code != http.StatusCreated {
		t.Fatalf("same-day same-field silent propose failed: %d %s", code, body)
	}
	assertAutoSilent(t, env, second)
	after2, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after2.Profile.Cautions != "同日再次静默更新" {
		t.Fatalf("same-day same-field update not applied: %+v", after2.Profile)
	}
	// Only the newest successful auto write for a target is undoable.
	code, firstDetail, firstDetailBody := env.evolutionDetail(first.ID, nil)
	if code != http.StatusOK || firstDetail["undoable"] != false || firstDetail["undoBlockedReason"] != "auto_rollback_not_latest" {
		t.Fatalf("older auto update must report not latest: %d %s", code, firstDetailBody)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+first.ID+"/undo", nil, nil); code != http.StatusConflict || !strings.Contains(string(body), "auto_rollback_not_latest") {
		t.Fatalf("older auto undo must conflict: %d %s", code, body)
	}
	code, secondDetail, secondDetailBody := env.evolutionDetail(second.ID, nil)
	if code != http.StatusOK || secondDetail["undoable"] != true {
		t.Fatalf("latest auto update should be undoable: %d %s", code, secondDetailBody)
	}

	// Memory: settled system approval receipt is valid evidence; clearing stale content is silent and undoable.
	receipt := autoTestReceipt(t, env, env.topic.ID)
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "自动记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, AutoUpdate: &autoOn, Content: "过时假设待清理",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	code, cleared, body := env.proposeInTopicFrom(env.topic.ID, receipt.ID, autoApprovalPayloadImplicit(mem.Version, "memory", mem.ID, "", ""))
	if code != http.StatusCreated {
		t.Fatalf("silent clear memory propose: %d %s", code, body)
	}
	clearedStored := assertAutoSilent(t, env, cleared)
	if got := findEvolutionMemory(t, env, mem.ID).Content; got != "" {
		t.Fatalf("silent clear did not empty memory content: %q", got)
	}
	hist, err := env.mgr.GetMemoryHistory(env.ctx, mem.ID)
	if err != nil || len(hist.History) == 0 || hist.History[len(hist.History)-1].Content != "过时假设待清理" {
		t.Fatalf("clear must snapshot previous content: %+v err=%v", hist, err)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+clearedStored.ID+"/undo", nil, nil); code != http.StatusOK {
		t.Fatalf("undo cleared memory: %d %s", code, body)
	}
	if got := findEvolutionMemory(t, env, mem.ID).Content; got != "过时假设待清理" {
		t.Fatalf("undo did not restore cleared content: %q", got)
	}
	assertNoPendingApprovals(t, env)
}

func TestEvolutionMixedEvidenceAndMarkerEscape(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	valid := autoTestMessage(t, env, env.topic.ID, "更新活记忆并保留参考链接", store.ChannelPublic, store.SenderUser, nil)
	friend, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "好友话题", ExternalKey: store.FriendTopicExternalKeyPrefix + "dev1"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic friend: %v", err)
	}
	invalid := autoTestMessage(t, env, friend.ID, "好友话题里的正文不能作为证据", store.ChannelPublic, store.SenderUser, nil)
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "可演进记忆", Prompt: "p", MaxChars: 300, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	payload := autoApprovalPayload(mem.Version, "memory", mem.ID, "", "参考 https://example.com/setup 与 powershell 技术词，保留 `clowder db` 说明", valid)
	code, created, body := env.propose(payload)
	if code != http.StatusCreated {
		t.Fatalf("valid evidence silent propose: %d %s", code, body)
	}
	stored := assertAutoSilent(t, env, created)
	assertStoredEvidence(t, env, stored.ID, valid.ID)
	updated := findEvolutionMemory(t, env, mem.ID)
	if !strings.Contains(updated.Content, "https://example.com/setup") || !strings.Contains(updated.Content, "powershell") {
		t.Fatalf("plain URL/technical prose should apply silently: %q", updated.Content)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+stored.ID+"/undo", nil, nil); code != http.StatusOK {
		t.Fatalf("undo memory update: %d %s", code, body)
	}
	restored := findEvolutionMemory(t, env, mem.ID)
	if restored.Content != "旧内容" {
		t.Fatalf("undo did not restore content: %q", restored.Content)
	}

	// Mixed evidence with any untrusted entry rejects the whole proposal (no partial wash).
	mixed := autoApprovalPayload(restored.Version, "memory", mem.ID, "", "混合污染不应应用", valid)
	mixed["evidence"] = []map[string]any{
		{"topicId": friend.ID, "messageId": invalid.ID},
		{"topicId": valid.TopicID, "messageId": valid.ID},
	}
	beforeMsgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0)
	code, rejected, body := env.propose(mixed)
	if code != http.StatusForbidden || !strings.Contains(string(body), "evolution_evidence_untrusted") || rejected.ID != "" {
		t.Fatalf("mixed evidence must reject whole proposal: %d %s", code, body)
	}
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "旧内容" || got.Version != restored.Version {
		t.Fatalf("mixed evidence rejection mutated memory: %+v", got)
	}
	if afterMsgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0); len(afterMsgs) != len(beforeMsgs) {
		t.Fatalf("mixed evidence rejection created messages: before=%d after=%d", len(beforeMsgs), len(afterMsgs))
	}

	// Reserved marker escape and oversized memory are rejected with 400.
	for name, bad := range map[string]map[string]any{
		"afterText marker": autoApprovalPayload(restored.Version, "memory", mem.ID, "", "偷渡 <!-- clowder:memory --> 标记", valid),
		"oversized memory": autoApprovalPayload(restored.Version, "memory", mem.ID, "", strings.Repeat("长", 320), valid),
	} {
		code, _, body := env.propose(bad)
		if code != http.StatusBadRequest {
			t.Fatalf("%s: got %d %s (want 400)", name, code, body)
		}
	}
	assertNoPendingApprovals(t, env)
}

func TestEvolutionProtectedTargetsCardInChatAndSupersede(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "请帮我改一下这个已锁定画像和记忆", store.ChannelPublic, store.SenderUser, nil)
	receipt := autoTestReceipt(t, env, env.topic.ID)
	report := autoTestAgentTrigger(t, env, env.topic.ID, receipt.ID)
	userTurn := autoTestAgentTrigger(t, env, env.topic.ID, msg.ID)
	assertCarded := func(label string, payload map[string]any, wantPreview string) store.Approval {
		t.Helper()
		env.eng.Wait() // Finish any prior rejection wake before simulating another turn.
		for _, source := range []string{"", receipt.ID, report.ID} {
			if code, _, body := env.proposeInTopicFrom(env.topic.ID, source, payload); code != http.StatusLocked {
				t.Fatalf("%s: non-user turn got %d %s", label, code, body)
			}
		}
		code, created, body := env.proposeInTopicFrom(env.topic.ID, userTurn.ID, payload)
		if code != http.StatusCreated || created.Status != store.ApprovalPending {
			t.Fatalf("%s: got %d %s (want 201 pending card)", label, code, body)
		}
		if created.CardMessageID == "" {
			t.Fatalf("%s expected inline card message: %+v", label, created)
		}
		if wantPreview != "" && !strings.Contains(string(body), wantPreview) {
			t.Fatalf("%s expected preview %q in %s", label, wantPreview, body)
		}
		return created
	}

	// 1. Locked profile -> creates expected approval card; second proposal supersedes the first.
	ag := env.setProfileField("member-pe", "cautions", "人工旧值", nil)
	locked := false
	cur, err := env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{AutoUpdate: &locked, ExpectedVersion: &ag.Profile.Version})
	if err != nil {
		t.Fatalf("lock profile: %v", err)
	}
	withoutEvidence := autoApprovalPayloadImplicit(cur.Profile.Version, "profile", "member-pe", "cautions", "回执误触")
	if code, _, body := env.proposeInTopicFrom(env.topic.ID, report.ID, withoutEvidence); code != http.StatusLocked {
		t.Fatalf("receipt trigger got %d %s", code, body)
	}
	assertNoPendingApprovals(t, env)
	first := assertCarded("locked profile #1", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "cautions", "当面改锁定第一次", msg), "目标已锁定")
	second := assertCarded("locked profile #2", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "cautions", "当面改锁定第二次", msg), "目标已锁定")
	if prev, err := env.st.GetApproval(env.ctx, first.ID); err != nil || prev.Status != store.ApprovalCanceled {
		t.Fatalf("older pending evolution card should be superseded/canceled: err=%v got=%+v", err, prev)
	}
	if pending, _ := env.st.ListApprovals(env.ctx, store.ApprovalFilter{TopicID: env.topic.ID, Status: "pending"}); len(pending) != 1 || pending[0].ID != second.ID {
		t.Fatalf("expected only latest pending card, got %+v", pending)
	}
	if _, err := env.eng.ResolveApproval(env.ctx, engine.ResolveApprovalInput{ApprovalID: second.ID, Decision: "approve", DecidedBy: "用户"}); err != nil {
		t.Fatalf("approve locked profile card: %v", err)
	}
	if after, _ := env.st.GetAgent(env.ctx, "member-pe"); after.Profile.Cautions != "当面改锁定第二次" {
		t.Fatalf("approved locked profile did not apply: %+v", after.Profile)
	}

	// 2. Pinned field & existing summary -> carded without mutating until approved.
	unlocked := true
	cur, _ = env.st.GetAgent(env.ctx, "member-pe")
	cur, _ = env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{AutoUpdate: &unlocked, ExpectedVersion: &cur.Profile.Version})
	pins := []string{"cautions"}
	cur, _ = env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{PinnedFields: &pins, ExpectedVersion: &cur.Profile.Version})
	pinnedCard := assertCarded("pinned field", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "cautions", "固定字段新值", msg), "目标已固定")
	if _, err := env.eng.ResolveApproval(env.ctx, engine.ResolveApprovalInput{ApprovalID: pinnedCard.ID, Decision: "reject", DecidedBy: "用户"}); err != nil {
		t.Fatalf("reject pinned card: %v", err)
	}

	env.setProfileField("member-pe", "summary", "人工分工", nil)
	cur, _ = env.st.GetAgent(env.ctx, "member-pe")
	sumCard := assertCarded("protected summary", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "summary", "自动分工", msg), "目标已固定")
	if after, _ := env.st.GetAgent(env.ctx, "member-pe"); after.Profile.Summary != "人工分工" {
		t.Fatalf("protected summary mutated before approval: %+v", after.Profile)
	}
	_, _ = env.eng.ResolveApproval(env.ctx, engine.ResolveApprovalInput{ApprovalID: sumCard.ID, Decision: "reject", DecidedBy: "用户"})

	// 3. Delete memory -> carded, stays intact until human approves deletion.
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "需授权删除记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, AutoUpdate: &autoOn, Content: "保留正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	delPayload := map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "delete": true,
		"evidence": []map[string]any{{"topicId": env.topic.ID, "messageId": msg.ID}},
	}
	delCard := assertCarded("delete memory", delPayload, "永久删除该活记忆")
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "保留正文" {
		t.Fatalf("delete mutated memory before approval: %+v", got)
	}
	if _, err := env.eng.ResolveApproval(env.ctx, engine.ResolveApprovalInput{ApprovalID: delCard.ID, Decision: "approve", DecidedBy: "用户"}); err != nil {
		t.Fatalf("approve delete card: %v", err)
	}
	if snap, _ := env.mgr.Snapshot(env.ctx); len(snap.Memories) > 0 {
		for _, m := range snap.Memories {
			if m.ID == mem.ID {
				t.Fatalf("approved delete did not remove memory %s", mem.ID)
			}
		}
	}
	if code, detail, body := env.evolutionDetail(delCard.ID, nil); code != http.StatusOK || detail["undoable"] != false || detail["undoBlockedReason"] != "delete_not_undoable" {
		t.Fatalf("deleted approval detail must block undo: %d %s", code, body)
	}
}

func TestEvolutionUntrustedEvidenceAnd409NoCards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	valid := autoTestMessage(t, env, env.topic.ID, "用户明确要求更新注意并保留回滚", store.ChannelPublic, store.SenderUser, nil)
	ag := env.setProfileField("member-pe", "cautions", "人工旧值", nil)

	eventMsg := autoTestMessage(t, env, env.topic.ID, "事件包装的用户正文", store.ChannelPublic, store.SenderUser, &store.EventMeta{SourceID: "github"})
	schedMsg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "定时消息里的正文",
		Status: store.StatusComplete, ScheduleMeta: &store.ScheduleMeta{ScheduleID: "sched-1"},
	})
	if err != nil {
		t.Fatalf("create schedule message: %v", err)
	}
	dmMsg := autoTestMessage(t, env, env.topic.ID, "私聊里的用户正文", store.ChannelDM, store.SenderUser, nil)
	streamingMsg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "未完成流式正文",
		Status: store.StatusStreaming,
	})
	if err != nil {
		t.Fatalf("create streaming message: %v", err)
	}
	eventSenderMsg := autoTestMessage(t, env, env.topic.ID, "外部事件发送者正文", store.ChannelPublic, store.SenderEvent, nil)
	scheduleSenderMsg := autoTestMessage(t, env, env.topic.ID, "定时发送者正文", store.ChannelPublic, store.SenderSchedule, nil)
	friend, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "好友话题", ExternalKey: store.FriendTopicExternalKeyPrefix + "dev1"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic friend: %v", err)
	}
	friendMsg := autoTestMessage(t, env, friend.ID, "好友话题里的用户正文", store.ChannelPublic, store.SenderUser, nil)
	group, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "群聊话题", ExternalKey: store.GroupTopicExternalKeyPrefix + "g1"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic group: %v", err)
	}
	groupMsg := autoTestMessage(t, env, group.ID, "群聊话题里的用户正文", store.ChannelPublic, store.SenderUser, nil)

	assertForbidden := func(label string, payload map[string]any) {
		t.Helper()
		code, created, body := env.propose(payload)
		if code != http.StatusForbidden || !strings.Contains(string(body), "evolution_evidence_untrusted") {
			t.Fatalf("%s: got %d %s (want 403)", label, code, body)
		}
		if created.ID != "" {
			t.Fatalf("%s must not create approval: %+v", label, created)
		}
	}
	for name, msg := range map[string]store.Message{
		"event meta":      eventMsg,
		"scheduled meta":  schedMsg,
		"dm channel":      dmMsg,
		"streaming":       streamingMsg,
		"event sender":    eventSenderMsg,
		"schedule sender": scheduleSenderMsg,
		"friend topic":    friendMsg,
		"group topic":     groupMsg,
	} {
		assertForbidden(name, autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "不应自动更新", msg))
	}
	// Friend/group proposal topics are always rejected even with local valid evidence.
	for name, topicID := range map[string]string{"friend proposal topic": friend.ID, "group proposal topic": group.ID} {
		code, _, body := env.proposeInTopic(topicID, autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "不应自动更新", valid))
		if code != http.StatusForbidden || !strings.Contains(string(body), "evolution_evidence_untrusted") {
			t.Fatalf("%s: got %d %s", name, code, body)
		}
	}
	// Missing implicit trigger source rejects without a card.
	code, _, body := env.proposeInTopic(env.topic.ID, autoApprovalPayloadImplicit(ag.Profile.Version, "profile", "member-pe", "personality", "空来源不应自动"))
	if code != http.StatusForbidden || !strings.Contains(string(body), "evolution_evidence_untrusted") {
		t.Fatalf("empty source propose: %d %s", code, body)
	}

	// Trigger-chain pollution: event/schedule/friend ancestors taint descendant agent reports.
	pollutedFromEvent := autoTestAgentReport(t, env, env.topic.ID, eventMsg.ID, "基于外部事件整理的进度汇报")
	assertForbidden("event trigger chain", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "污染证据", pollutedFromEvent))
	pollutedFromFriend := autoTestAgentReport(t, env, env.topic.ID, friendMsg.ID, "基于好友消息的汇报")
	assertForbidden("friend trigger chain", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "污染证据", pollutedFromFriend))
	pollutedFromSchedule := autoTestAgentReport(t, env, env.topic.ID, schedMsg.ID, "基于定时触发的汇报")
	assertForbidden("schedule trigger chain", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "污染证据", pollutedFromSchedule))

	// Six-hop ancestor chain is still tainted by an external event at the 6th hop.
	prev := eventMsg.ID
	for i := 0; i < 6; i++ {
		prev = autoTestAgentTrigger(t, env, env.topic.ID, prev).ID
	}
	assertForbidden("6-hop event chain", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "六跳污染证据", store.Message{ID: prev, TopicID: env.topic.ID}))

	// Originating turn (SourceMessageID) must exist, belong to the topic, and be unpolluted
	// even when explicit local evidence is supplied.
	assertForbiddenTurn := func(label, sourceID string) {
		t.Helper()
		code, created, body := env.proposeInTopicFrom(env.topic.ID, sourceID,
			autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "发起回合污染不应自动", valid))
		if code != http.StatusForbidden || !strings.Contains(string(body), "evolution_evidence_untrusted") || created.ID != "" {
			t.Fatalf("%s: got %d %s (want 403)", label, code, body)
		}
	}
	assertForbiddenTurn("event source turn", eventMsg.ID)
	assertForbiddenTurn("schedule source turn", schedMsg.ID)
	assertForbiddenTurn("missing source turn", "msg_missing_source_turn")
	assertForbiddenTurn("friend source turn", friendMsg.ID)
	orphanReport := autoTestAgentReport(t, env, env.topic.ID, "msg_missing_ancestor", "基于缺失祖先的成员汇报")
	assertForbidden("missing ancestor evidence", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "缺失祖先证据", orphanReport))
	assertForbiddenTurn("missing ancestor source turn", orphanReport.ID)

	// Normal long local A2A trigger chain (clean) keeps working.
	longChain := valid.ID
	for i := 0; i < 7; i++ {
		longChain = autoTestAgentTrigger(t, env, env.topic.ID, longChain).ID
	}
	code, chainCreated, body := env.propose(autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "长链本地汇报自动更新", store.Message{ID: longChain, TopicID: env.topic.ID}))
	if code != http.StatusCreated {
		t.Fatalf("clean long local chain should apply silently: %d %s", code, body)
	}
	assertAutoSilent(t, env, chainCreated)
	agAfterChain, _ := env.st.GetAgent(env.ctx, "member-pe")

	// Valid local report still works after all rejections (proof of no card side effects).
	validReport := autoTestAgentReport(t, env, env.topic.ID, valid.ID, "本地成员完成进展汇报并可自动沉淀")
	code, created, body := env.propose(autoApprovalPayload(agAfterChain.Profile.Version, "profile", "member-pe", "cautions", "合法汇报自动更新", validReport))
	if code != http.StatusCreated {
		t.Fatalf("valid report should apply silently: %d %s", code, body)
	}
	assertAutoSilent(t, env, created)
	assertNoPendingApprovals(t, env)

	// Stale baseline returns 409 and preserves manual edit, with zero pending cards.
	cur, _ := env.st.GetAgent(env.ctx, "member-pe")
	manual := env.setProfileField("member-pe", "cautions", "手改新值", &cur.Profile.Version)
	beforeMsgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0)
	code, _, body = env.propose(autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "cautions", "旧基线草案", valid))
	if code != http.StatusConflict || !strings.Contains(string(body), "profile_version_conflict") {
		t.Fatalf("stale baseline expected 409: %d %s", code, body)
	}
	after, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after.Profile.Cautions != "手改新值" || after.Profile.Version != manual.Profile.Version {
		t.Fatalf("stale baseline overwrote manual edit: %+v", after.Profile)
	}
	afterMsgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0)
	if len(afterMsgs) != len(beforeMsgs) {
		t.Fatalf("409 must not create card messages: before=%d after=%d", len(beforeMsgs), len(afterMsgs))
	}
	assertNoPendingApprovals(t, env)
}

func TestEvolutionOrganizeScopeBinding(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, dbPath := newMockTestServer(t,
		store.Agent{ID: "deepseek", Name: "DeepSeek", DisplayName: "DeepSeek", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	mgr := companion.NewManager(filepath.Join(filepath.Dir(dbPath), "companion"), st, eng, srv.runners)
	srv.SetCompanionManager(mgr)
	snap, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	companionTopicID := snap.Config.TopicID
	outside, err := st.CreateTopic(ctx, store.Topic{Title: "范围外话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic outside: %v", err)
	}
	outsideMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: outside.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "范围外话题里的历史用户长句说明", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("outside message: %v", err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	if _, err := mgr.OrganizeNow(ctx, true); err != nil {
		t.Fatalf("first OrganizeNow: %v", err)
	}
	inside, err := st.CreateTopic(ctx, store.Topic{Title: "本轮来源话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic inside: %v", err)
	}
	insideMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: inside.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "本轮整理范围内用户明确要求更新安全注意", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("inside message: %v", err)
	}
	cur, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
	var outsideErr, lateErr, lockedOrgErr, silentID string
	lockedOff := false
	lockedMem, err := mgr.CreateMemory(ctx, companion.CreateMemoryInput{
		Title: "后台锁定记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &lockedOff, Content: "锁住不变",
	})
	if err != nil {
		t.Fatalf("CreateMemory locked: %v", err)
	}
	propose := func(payload map[string]any) (store.Approval, error) {
		raw, _ := json.Marshal(payload)
		return eng.CreateApproval(ctx, engine.CreateApprovalInput{
			TopicID: companionTopicID, FromAgentID: "deepseek", Kind: store.ApprovalKindAction,
			ActionType: engine.ActionEvolutionApply, Payload: raw,
		})
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		if _, err := propose(autoApprovalPayload(lockedMem.Version, "memory", lockedMem.ID, "", "后台整理偷改锁定记忆", insideMsg)); err != nil {
			lockedOrgErr = err.Error()
		}
		if _, err := propose(autoApprovalPayload(cur.Profile.Version, "profile", "codex", "strengths", "范围外话题证据不应自动", outsideMsg)); err != nil {
			outsideErr = err.Error()
		}
		a2, err := propose(autoApprovalPayload(cur.Profile.Version, "profile", "codex", "cautions", "本轮整理范围内自动更新", insideMsg))
		if err != nil {
			t.Errorf("inside scope approval: %v", err)
			return
		}
		silentID = a2.ID
		if _, err := propose(autoApprovalPayload(0, "memory", "projects", "", "整理自动写入项目进展", insideMsg)); err != nil {
			t.Errorf("inside scope memory approval: %v", err)
			return
		}
		// Concurrent human manual edit during organize must stay reason=manual and be excluded from updatedIds.
		if rec := doReq(t, srv.Handler(), http.MethodPatch, "/api/v1/companion/memories/decisions", map[string]any{
			"content": "并发人工手动编辑",
		}, withLocal); rec.Code != http.StatusOK {
			t.Errorf("concurrent human patch failed: %d %s", rec.Code, rec.Body.String())
			return
		}
		late, err := st.CreateMessage(ctx, store.Message{
			TopicID: inside.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
			Content: "整理启动后新增的有效长句要求", Status: store.StatusComplete,
		})
		if err != nil {
			t.Errorf("late message: %v", err)
			return
		}
		fresh, gErr := st.GetAgent(ctx, "codex")
		if gErr != nil {
			t.Errorf("fresh codex: %v", gErr)
			return
		}
		if _, err := propose(autoApprovalPayload(fresh.Profile.Version, "profile", "codex", "personality", "后到消息不应混入本轮", late)); err != nil {
			lateErr = err.Error()
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	res2, err := mgr.OrganizeNow(ctx, true)
	if err != nil {
		t.Fatalf("second OrganizeNow: %v", err)
	}
	if strings.Join(res2.UpdatedIDs, ",") != "projects" || (!strings.Contains(res2.Summary, "1 条记忆") && !strings.Contains(res2.Summary, "1 memory")) {
		t.Fatalf("organizer memory count/exclusion mismatch: %+v", res2)
	}
	if projHist, err := mgr.GetMemoryHistory(ctx, "projects"); err != nil || len(projHist.History) != 1 || projHist.History[0].Reason != "agent" {
		t.Fatalf("organizer memory history should be agent: %+v err=%v", projHist, err)
	}
	if decHist, err := mgr.GetMemoryHistory(ctx, "decisions"); err != nil || len(decHist.History) != 1 || decHist.History[0].Reason != "manual" {
		t.Fatalf("concurrent human edit history should remain manual: %+v err=%v", decHist, err)
	}
	if !strings.Contains(lockedOrgErr, "后台整理已跳过") {
		t.Fatalf("background organize on locked memory must reject silently without card: %q", lockedOrgErr)
	}
	if !strings.Contains(outsideErr, "证据不在本轮整理范围内") {
		t.Fatalf("forged scope evidence must reject: %q", outsideErr)
	}
	if !strings.Contains(lateErr, "证据不在本轮整理范围内") {
		t.Fatalf("late message outside organizer scope must reject: %q", lateErr)
	}
	if silentID == "" {
		t.Fatal("inside scope proposal missing")
	}
	silentRec, err := st.GetApproval(ctx, silentID)
	if err != nil || silentRec.Status != store.ApprovalApproved || silentRec.ExecStatus != store.ApprovalExecSucceeded || silentRec.DecidedBy != engine.EvolutionAutoDecider {
		t.Fatalf("in-scope evidence should auto-apply: %+v err=%v", silentRec, err)
	}
	after, _ := st.GetAgent(ctx, "codex")
	if after.Profile.Cautions != "本轮整理范围内自动更新" || after.Profile.Strengths != "" || after.Profile.Personality != "" {
		t.Fatalf("scope enforcement mutated wrong fields: %+v", after.Profile)
	}
	pending, _ := st.ListApprovals(ctx, store.ApprovalFilter{Status: "pending"})
	if len(pending) != 0 {
		t.Fatalf("scope rejections must not create pending cards: %+v", pending)
	}
	// Advance watermark past late, then verify manual fallback pass (0 new messages) accepts fallback evidence.
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	if _, err := mgr.OrganizeNow(ctx, true); err != nil {
		t.Fatalf("advance watermark OrganizeNow: %v", err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		if _, err := propose(autoApprovalPayload(1, "memory", "projects", "", "二次手动回溯整理更新", insideMsg)); err != nil {
			t.Errorf("manual fallback memory approval: %v", err)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	}
	if res3, err := mgr.OrganizeNow(ctx, true); err != nil || strings.Join(res3.UpdatedIDs, ",") != "projects" {
		t.Fatalf("manual fallback organize should count memory update: %+v err=%v", res3, err)
	}
	if _, _, active := mgr.ActiveOrganizeScope(); active {
		t.Fatalf("organizer scope must be cleared after run")
	}
}

func TestEvolutionMemoryCreateLifecycleAndGates(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	userMsg := autoTestMessage(t, env, env.topic.ID, "帮我新开一条工程实践记忆，强调极致迭代速度", store.ChannelPublic, store.SenderUser, nil)
	agentMsg := autoTestAgentTrigger(t, env, env.topic.ID, userMsg.ID)
	createPayload := func(title, after string) map[string]any {
		return map[string]any{
			"targetType": "memory", "create": true, "title": title,
			"prompt": "提炼工程效率习惯", "maxChars": 300, "visibleAgents": []string{"*"},
			"afterText": after, "sources": []string{"效率复盘"},
		}
	}

	// 1. Background / non-user trigger is blocked with 423 (never auto-creates or cards).
	code, _, body := env.proposeInTopic(env.topic.ID, map[string]any{
		"targetType": "memory", "create": true, "title": "后台越权",
		"evidence": []map[string]any{{"topicId": userMsg.TopicID, "messageId": userMsg.ID}},
	})
	if code != http.StatusLocked || !strings.Contains(string(body), "evolution_create_forbidden") {
		t.Fatalf("non-user create must fail 423: code=%d body=%s", code, body)
	}

	// 2. External/friend topic is rejected with 403.
	friendTopic, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "好友", ExternalKey: "friend:dev-1"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic friend: %v", err)
	}
	code, _, body = env.proposeInTopicFrom(friendTopic.ID, agentMsg.ID, createPayload("外部注入", "x"))
	if code != http.StatusForbidden {
		t.Fatalf("friend topic create must fail 403: code=%d body=%s", code, body)
	}

	// 3. Validation boundary table.
	for _, tc := range []struct {
		name    string
		want    int
		payload map[string]any
	}{
		{"wrong-type", http.StatusBadRequest, map[string]any{"targetType": "profile", "create": true, "title": "x"}},
		{"with-target-id", http.StatusBadRequest, map[string]any{"targetType": "memory", "targetId": "m1", "create": true, "title": "x"}},
		{"empty-title", http.StatusBadRequest, map[string]any{"targetType": "memory", "create": true, "title": "   "}},
		{"max-chars-low", http.StatusBadRequest, map[string]any{"targetType": "memory", "create": true, "title": "x", "maxChars": 30}},
		{"max-chars-high", http.StatusBadRequest, map[string]any{"targetType": "memory", "create": true, "title": "x", "maxChars": 2000}},
		{"over-limit", http.StatusBadRequest, map[string]any{"targetType": "memory", "create": true, "title": "x", "maxChars": 60, "afterText": strings.Repeat("字", 61)}},
		{"marker-escape", http.StatusBadRequest, map[string]any{"targetType": "memory", "create": true, "title": "x", "afterText": "<!-- clowder:end -->"}},
		{"unknown-agent", http.StatusNotFound, map[string]any{"targetType": "memory", "create": true, "title": "x", "visibleAgents": []string{"ghost"}}},
	} {
		code, _, body := env.proposeInTopicFrom(env.topic.ID, agentMsg.ID, tc.payload)
		if code != tc.want {
			t.Fatalf("validation %s expected %d, got %d body=%s", tc.name, tc.want, code, body)
		}
	}

	// 4. Interactive user turn creates pending approval card; duplicate same title supersedes, distinct title coexists.
	code, first, body := env.proposeInTopicFrom(env.topic.ID, agentMsg.ID, createPayload("工程实践", "初版"))
	if code != http.StatusCreated || first.Status != store.ApprovalPending {
		t.Fatalf("first create card failed: code=%d apr=%+v body=%s", code, first, body)
	}
	code, second, body := env.proposeInTopicFrom(env.topic.ID, agentMsg.ID, createPayload("工程实践", "迭代速度优先，顺手优化耗时"))
	if code != http.StatusCreated || second.Status != store.ApprovalPending {
		t.Fatalf("superseding create card failed: code=%d apr=%+v body=%s", code, second, body)
	}
	code, other, body := env.proposeInTopicFrom(env.topic.ID, agentMsg.ID, createPayload("另一条记忆", ""))
	if code != http.StatusCreated || other.Status != store.ApprovalPending {
		t.Fatalf("distinct create card failed: code=%d apr=%+v body=%s", code, other, body)
	}
	firstAfter, _ := env.st.GetApproval(env.ctx, first.ID)
	otherAfter, _ := env.st.GetApproval(env.ctx, other.ID)
	if firstAfter.Status != store.ApprovalCanceled || otherAfter.Status != store.ApprovalPending {
		t.Fatalf("expected same-title supersede only: first=%s other=%s", firstAfter.Status, otherAfter.Status)
	}

	// 5. Public list/inbox endpoints never leak private prompt or content; detail returns targetLabel without targetMissing.
	for _, endpoint := range []string{"/api/v1/approvals?topicId=" + env.topic.ID, "/api/v1/inbox"} {
		code, pubBody := env.do(http.MethodGet, endpoint, nil, map[string]string{"X-Clowder-CLI": "1"})
		if code != http.StatusOK || strings.Contains(string(pubBody), "提炼工程效率习惯") || strings.Contains(string(pubBody), "迭代速度优先") {
			t.Fatalf("public %s leaked private prompt/content: code=%d body=%s", endpoint, code, pubBody)
		}
	}
	code, body = env.do(http.MethodGet, "/api/v1/approvals/"+second.ID+"/evolution", nil, nil)
	if code != http.StatusOK || !strings.Contains(string(body), "活记忆 · 工程实践") || !strings.Contains(string(body), "提炼工程效率习惯") || strings.Contains(string(body), `"targetMissing":true`) {
		t.Fatalf("pending create detail invalid: code=%d body=%s", code, body)
	}

	// 6. Approve creates memory with AutoUpdate=true, SyncCLI=false; restricted remote cannot undo (403); owned/local can undo.
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+second.ID+"/resolve", map[string]any{"decision": "approve", "expectedVersion": 0}, nil)
	if code != http.StatusOK {
		t.Fatalf("approve create failed: code=%d body=%s", code, body)
	}
	var resolved store.Approval
	_ = json.Unmarshal(body, &resolved)
	var execRes evolutionExecResult
	if err := json.Unmarshal([]byte(resolved.ExecResultJSON), &execRes); err != nil || !execRes.Created || execRes.TargetID == "" || execRes.AfterVersion != 1 {
		t.Fatalf("unexpected create exec result: %s err=%v", resolved.ExecResultJSON, err)
	}
	snap, _ := env.mgr.Snapshot(env.ctx)
	var createdMem *companion.Memory
	for i := range snap.Memories {
		if snap.Memories[i].ID == execRes.TargetID {
			createdMem = &snap.Memories[i]
		}
	}
	if createdMem == nil || createdMem.Title != "工程实践" || createdMem.MaxChars != 300 || !createdMem.AutoUpdate || createdMem.SyncCLI || createdMem.Content != "迭代速度优先，顺手优化耗时" {
		t.Fatalf("created memory mismatch: %+v", createdMem)
	}
	// Restricted mobile remote sees undoable=false + remote_delete_forbidden and gets 403 on undo without deleting.
	code, body = env.doRemote(http.MethodGet, "/api/v1/approvals/"+second.ID+"/evolution", nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"undoable":false`) || !strings.Contains(string(body), `"remote_delete_forbidden"`) {
		t.Fatalf("restricted remote create detail must block undo: code=%d body=%s", code, body)
	}
	code, body = env.doRemote(http.MethodPost, "/api/v1/approvals/"+second.ID+"/undo", nil)
	if code != http.StatusForbidden || !strings.Contains(string(body), "remote_delete_forbidden") {
		t.Fatalf("restricted remote undo of created memory must fail 403: code=%d body=%s", code, body)
	}
	// Same-sovereignty owned computer retains undo visibility.
	ownedRec := doReq(t, env.srv.Handler(), http.MethodGet, "/api/v1/approvals/"+second.ID+"/evolution", nil, func(r *http.Request) {
		*r = *r.WithContext(relay.WithOwnedNodeTunnel(relay.WithRemoteTunnel(r.Context())))
	})
	if ownedRec.Code != http.StatusOK || !strings.Contains(ownedRec.Body.String(), `"undoable":true`) {
		t.Fatalf("owned node create detail should allow undo: code=%d body=%s", ownedRec.Code, ownedRec.Body.String())
	}
	code, body = env.do(http.MethodGet, "/api/v1/approvals/"+second.ID+"/evolution", nil, nil)
	if code != http.StatusOK || !strings.Contains(string(body), `"undoable":true`) {
		t.Fatalf("created memory detail should be undoable: code=%d body=%s", code, body)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+second.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo created memory failed: code=%d body=%s", code, body)
	}
	snap, _ = env.mgr.Snapshot(env.ctx)
	for _, m := range snap.Memories {
		if m.ID == execRes.TargetID {
			t.Fatalf("undone created memory still exists: %+v", m)
		}
	}

	// 7. Approve empty-content create, edit to v2, then verify undo rejects with 409.
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+other.ID+"/resolve", map[string]any{"decision": "approve", "expectedVersion": 0}, nil)
	if code != http.StatusOK {
		t.Fatalf("approve other create failed: code=%d body=%s", code, body)
	}
	var otherRes store.Approval
	_ = json.Unmarshal(body, &otherRes)
	var otherExec evolutionExecResult
	_ = json.Unmarshal([]byte(otherRes.ExecResultJSON), &otherExec)
	edited := "手动编辑后不可直接删"
	v1 := int64(1)
	if _, err := env.mgr.UpdateMemory(env.ctx, otherExec.TargetID, companion.UpdateMemoryInput{Content: &edited, ExpectedVersion: &v1}); err != nil {
		t.Fatalf("manual edit after create: %v", err)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+other.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "undo_version_conflict") {
		t.Fatalf("undo after manual edit must conflict 409: code=%d body=%s", code, body)
	}
}
