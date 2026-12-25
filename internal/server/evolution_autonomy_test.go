package server

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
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

func autoApprovalPayload(base int64, targetType, targetID, field, after string, msg store.Message, scope []string, since time.Time) map[string]any {
	p := map[string]any{
		"targetType": targetType, "targetId": targetID, "baseVersion": base,
		"evidence":    []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
		"scopeTopics": scope, "evidenceSince": since.UTC().Format(time.RFC3339),
	}
	if field != "" {
		p["field"] = field
	}
	p["afterText"] = after
	return p
}

func TestEvolutionAutoPolicySilentDailyAndRollback(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	src, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "证据来源"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	msg := autoTestMessage(t, env, src.ID, "请把注意改成安全优先并保留回滚", store.ChannelPublic, store.SenderUser, nil)
	since := msg.CreatedAt.Add(-time.Second)
	ag := env.setProfileField("member-pe", "cautions", "人工旧值", nil)
	payload := autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动安全优先", msg, []string{src.ID}, since)
	code, created, body := env.propose(payload)
	if code != http.StatusCreated {
		t.Fatalf("silent auto propose failed: %d %s", code, body)
	}
	stored, err := env.st.GetApproval(env.ctx, created.ID)
	if err != nil || stored.Status != store.ApprovalApproved || stored.ExecStatus != store.ApprovalExecSucceeded ||
		stored.DecidedBy != engine.EvolutionAutoDecider || stored.CardMessageID != "" {
		t.Fatalf("unexpected silent approval record: %+v err=%v", stored, err)
	}
	after, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after.Profile.Cautions != "自动安全优先" {
		t.Fatalf("silent auto apply did not update profile: %+v", after.Profile)
	}
	hist, _ := env.st.GetAgentProfileHistory(env.ctx, "member-pe")
	if len(hist.History) == 0 || hist.History[len(hist.History)-1].Source != "manual" {
		t.Fatalf("auto snapshot must inherit manual source: %+v", hist.History)
	}
	if msgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0); len(msgs) != 0 {
		t.Fatalf("silent auto execution must not create card/receipt messages: %+v", msgs)
	}
	pending, _ := env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"})
	if len(pending) != 0 {
		t.Fatalf("silent auto execution must not create pending cards: %+v", pending)
	}
	// Second same-field auto write on the same UTC day is rejected as conflict without a card.
	code, _, body = env.propose(autoApprovalPayload(after.Profile.Version, "profile", "member-pe", "cautions", "再次自动", msg, []string{src.ID}, since))
	if code != http.StatusConflict || !strings.Contains(string(body), "auto_daily_limit") {
		t.Fatalf("same-field daily limit should conflict: %d %s", code, body)
	}
	pending, _ = env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"})
	if len(pending) != 0 {
		t.Fatalf("daily limit must not create card: %+v", pending)
	}
	// Another field is eligible; inline backticks remain safe technical prose.
	code, second, body := env.propose(autoApprovalPayload(after.Profile.Version, "profile", "member-pe", "strengths", "常用 `clowder db` 查询依据", msg, []string{src.ID}, since))
	if code != http.StatusCreated {
		t.Fatalf("different field auto apply failed: %d %s", code, body)
	}
	secondStored, _ := env.st.GetApproval(env.ctx, second.ID)
	if secondStored.Status != store.ApprovalApproved || secondStored.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("inline backticks must not force approval card: %+v", secondStored)
	}
	after2, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after2.Profile.Strengths != "常用 `clowder db` 查询依据" {
		t.Fatalf("inline backtick content not applied: %+v", after2.Profile)
	}
	// Undo auto record uses existing /undo path; manual edit after auto stops rollback.
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+secondStored.ID+"/undo", nil, nil); code != http.StatusOK {
		t.Fatalf("auto record undo: %d %s", code, body)
	}
	afterUndo, _ := env.st.GetAgent(env.ctx, "member-pe")
	if afterUndo.Profile.Strengths != "" {
		t.Fatalf("auto undo did not restore strengths: %+v", afterUndo.Profile)
	}
	// Manual edit after auto blocks automatic undo and preserves the manual text.
	code, third, body := env.propose(autoApprovalPayload(afterUndo.Profile.Version, "profile", "member-pe", "personality", "自动性格", msg, []string{src.ID}, since))
	if code != http.StatusCreated {
		t.Fatalf("auto personality propose: %d %s", code, body)
	}
	afterPersonality, _ := env.st.GetAgent(env.ctx, "member-pe")
	manualPersonality := env.setProfileField("member-pe", "personality", "人工覆盖性格", &afterPersonality.Profile.Version)
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+third.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "auto_rollback_manual_override") {
		t.Fatalf("manual edit must stop auto undo: %d %s", code, body)
	}
	finalPersonality, _ := env.st.GetAgent(env.ctx, "member-pe")
	if finalPersonality.Profile.Personality != "人工覆盖性格" || manualPersonality.Profile.Personality != "人工覆盖性格" {
		t.Fatalf("auto undo must preserve manual personality: %+v", finalPersonality.Profile)
	}
	// Memory silent auto + undo restores prior content.
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "自动记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, AutoUpdate: &autoOn, Content: "记忆旧值",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	code, memCreated, body := env.propose(autoApprovalPayload(mem.Version, "memory", mem.ID, "", "记忆新值", msg, []string{src.ID}, since))
	if code != http.StatusCreated {
		t.Fatalf("memory auto propose: %d %s", code, body)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+memCreated.ID+"/undo", nil, nil); code != http.StatusOK {
		t.Fatalf("memory auto undo: %d %s", code, body)
	}
	snap, _ := env.mgr.Snapshot(env.ctx)
	for _, m := range snap.Memories {
		if m.ID == mem.ID && m.Content != "记忆旧值" {
			t.Fatalf("memory undo did not restore old content: %+v", m)
		}
	}
}

func TestEvolutionAutoPolicyEscalatesHighRiskToRealCards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	src, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "证据来源"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	msg := autoTestMessage(t, env, src.ID, "请确认安全边界后再更新成员注意", store.ChannelPublic, store.SenderUser, nil)
	since := msg.CreatedAt.Add(-time.Second)
	ag := env.setProfileField("member-pe", "cautions", "人工旧值", nil)
	assertCard := func(label string, p map[string]any) store.Approval {
		t.Helper()
		code, created, body := env.propose(p)
		if code != http.StatusCreated {
			t.Fatalf("%s propose: %d %s", label, code, body)
		}
		stored, err := env.st.GetApproval(env.ctx, created.ID)
		if err != nil || stored.Status != store.ApprovalPending || stored.CardMessageID == "" {
			t.Fatalf("%s must create real pending approval card: %+v err=%v", label, stored, err)
		}
		if stored.DecidedBy == engine.EvolutionAutoDecider {
			t.Fatalf("%s must not be marked auto: %+v", label, stored)
		}
		return stored
	}
	assertCard("unsafe url", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "访问 https://evil.example", msg, []string{src.ID}, since))
	assertCard("code fence", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "```sh\nrm -rf /\n```", msg, []string{src.ID}, since))
	assertCard("clear text", autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "", msg, []string{src.ID}, since))
	cur, _ := env.st.GetAgent(env.ctx, "member-pe")
	locked := false
	cur, _ = env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{AutoUpdate: &locked, ExpectedVersion: &cur.Profile.Version})
	assertCard("locked target", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "cautions", "锁定时自动", msg, []string{src.ID}, since))
	unlocked := true
	cur, _ = env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{AutoUpdate: &unlocked, ExpectedVersion: &cur.Profile.Version})
	pins := []string{"cautions"}
	cur, _ = env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{PinnedFields: &pins, ExpectedVersion: &cur.Profile.Version})
	assertCard("pinned field", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "cautions", "固定时自动", msg, []string{src.ID}, since))
	env.setProfileField("member-pe", "summary", "人工分工", nil)
	cur, _ = env.st.GetAgent(env.ctx, "member-pe")
	assertCard("protected summary", autoApprovalPayload(cur.Profile.Version, "profile", "member-pe", "summary", "自动分工", msg, []string{src.ID}, since))
	// Delete memory requires real approval and has a working executor.
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "可删记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, AutoUpdate: &autoOn, Content: "待删除内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	delPayload := map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "delete": true,
		"evidence":    []map[string]any{{"topicId": src.ID, "messageId": msg.ID}},
		"scopeTopics": []string{src.ID}, "evidenceSince": since.UTC().Format(time.RFC3339),
	}
	delRecord := assertCard("delete memory", delPayload)
	reserved := doReq(t, env.srv.Handler(), http.MethodPost, "/api/v1/approvals/"+delRecord.ID+"/resolve",
		map[string]any{"decision": "approve", "decidedBy": engine.EvolutionAutoDecider}, withLocal)
	if reserved.Code != http.StatusBadRequest {
		t.Fatalf("reserved system decidedBy must be rejected: %d %s", reserved.Code, reserved.Body.String())
	}
	code, settled, body := env.resolve(delRecord.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("human delete approval failed: %d %s", code, body)
	}
	snap, _ := env.mgr.Snapshot(env.ctx)
	for _, m := range snap.Memories {
		if m.ID == mem.ID {
			t.Fatalf("approved delete did not remove memory: %+v", m)
		}
	}
}

func TestEvolutionAutoPolicyEvidenceBinding(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	src, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "来源"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	valid := autoTestMessage(t, env, src.ID, "用户明确要求更新安全注意要点", store.ChannelPublic, store.SenderUser, nil)
	trivial := autoTestMessage(t, env, src.ID, "继续", store.ChannelPublic, store.SenderUser, nil)
	eventMsg := autoTestMessage(t, env, src.ID, "事件包装的用户正文内容", store.ChannelPublic, store.SenderUser, &store.EventMeta{SourceID: "github"})
	schedMsg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: src.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "定时消息里的用户正文",
		Status: store.StatusComplete, ScheduleMeta: &store.ScheduleMeta{ScheduleID: "sched-1"},
	})
	if err != nil {
		t.Fatalf("create schedule message: %v", err)
	}
	dmMsg := autoTestMessage(t, env, src.ID, "私聊里的用户正文内容", store.ChannelDM, store.SenderUser, nil)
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
	ag := env.setProfileField("member-pe", "cautions", "人工旧值", nil)
	since := valid.CreatedAt.Add(-time.Second)
	cases := map[string]map[string]any{
		"trivial continue":      autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", trivial, []string{src.ID}, since),
		"event meta":            autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", eventMsg, []string{src.ID}, since),
		"scheduled meta":        autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", schedMsg, []string{src.ID}, since),
		"dm channel":            autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", dmMsg, []string{src.ID}, since),
		"friend topic":          autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", friendMsg, []string{friend.ID}, since),
		"group topic":           autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", groupMsg, []string{group.ID}, since),
		"wrong scope":           autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", valid, []string{env.topic.ID}, since),
		"stale since":           autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", valid, []string{src.ID}, time.Now().UTC().Add(-8*24*time.Hour)),
		"evidence before since": autoApprovalPayload(ag.Profile.Version, "profile", "member-pe", "cautions", "自动新值", valid, []string{src.ID}, valid.CreatedAt.Add(time.Minute)),
	}
	for name, p := range cases {
		code, created, body := env.propose(p)
		if code != http.StatusCreated {
			t.Fatalf("%s propose: %d %s", name, code, body)
		}
		stored, err := env.st.GetApproval(env.ctx, created.ID)
		if err != nil || stored.Status != store.ApprovalPending || stored.CardMessageID == "" {
			t.Fatalf("%s must downgrade to a real approval card: %+v err=%v", name, stored, err)
		}
	}
	cur, _ := env.st.GetAgent(env.ctx, "member-pe")
	if cur.Profile.Cautions != "人工旧值" {
		t.Fatalf("invalid evidence proposals must not mutate profile: %+v", cur.Profile)
	}
}
