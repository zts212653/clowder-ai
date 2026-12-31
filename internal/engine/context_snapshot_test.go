package engine

import (
	"context"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestDynamicEnvironmentSnapshot(t *testing.T) {
	t.Parallel()
	a := store.Agent{ID: "self", Name: "A", DisplayName: "A", Available: true}
	tp := store.Topic{ID: "t1", Title: "初始标题"}
	build := func(in environmentInput) environmentSnapshot { return BuildEnvironmentSnapshot(in) }
	baseIn := environmentInput{self: a, topic: tp, companionMemory: "memory", fallbackInstructions: "fallback", loc: i18n.LocaleZhCN}
	old := build(baseIn)
	// UpdatedAt metadata does not churn hash.
	a2 := a
	a2.Profile.UpdatedAt = "later"
	in2 := baseIn
	in2.self = a2
	if build(in2).hash != old.hash {
		t.Fatal("volatile metadata churned hash")
	}
	// Self profile changes hot-update every CLI (NativeMutable and default) without touching SystemPrompt.
	a2.Profile.Personality = "new tone"
	in2.self = a2
	next := build(in2)
	for _, mode := range []runtime.SystemPromptMode{runtime.SystemPromptNativeMutable, ""} {
		d := next.forResumeTurn(old.hash, i18n.LocaleZhCN, mode)
		if !strings.Contains(d, "<environment_update>") || !strings.Contains(d, "new tone") || strings.Contains(d, "fallback") || next.forResumeTurn("", i18n.LocaleZhCN, mode) != "" || next.forResumeTurn(next.hash, i18n.LocaleZhCN, mode) != "" {
			t.Fatalf("mode %q missing self profile update: %s", mode, d)
		}
	}
	cleared := in2
	cleared.self.Profile.Personality = ""
	if d := build(cleared).forResumeTurn(next.hash, i18n.LocaleZhCN, ""); !strings.Contains(d, "画像已清空") {
		t.Fatal(d)
	}
	// Legacy v1/v2 hash migrates silently for static items while still surfacing live quota/concurrent alerts.
	inLive := in2
	inLive.exhaustedPeers = []ExhaustedPeerHint{{AgentID: "feng", DisplayName: "丰", Reason: "额度耗尽"}}
	liveSnap := build(inLive)
	if got := next.forResumeTurn("v1:self=deadbeef;lead=0", i18n.LocaleZhCN, ""); got != "" {
		t.Fatalf("expected silent v1 migration without live alerts, got %q", got)
	}
	if got := liveSnap.forResumeTurn("v2:self=deadbeef", i18n.LocaleZhCN, ""); !strings.Contains(got, "[同伴额度提醒]") || strings.Contains(got, "fallback") {
		t.Fatalf("expected v2 migration to surface live quota alert only, got %q", got)
	}

	// Volatile environment updates (title, relations, teammate, schema, memory, quota, concurrent)
	// apply uniformly to ALL CLIs including Codex/Pi (SystemPromptNativeMutable).
	self := store.Agent{ID: "peer", Name: "peer", DisplayName: "小猫", Available: true}
	lead := store.Agent{ID: "lead", Name: "lead", DisplayName: "统筹猫", Adapter: "codex", Model: "m1", Available: true, Profile: store.AgentProfile{Summary: "统筹", Strengths: "LEAD_STR", Cautions: "LEAD_CAU"}}
	other := store.Agent{ID: "other", Name: "other", DisplayName: "队友猫", Adapter: "deepseek", Model: "v3", Available: true, Profile: store.AgentProfile{Summary: "助手", Strengths: "OTHER_STR", Cautions: "OTHER_CAU"}}
	nonLeadTopic := store.Topic{ID: "t2", Title: "旧标题", LeadAgentID: "lead", AgentEfforts: map[string]string{"other": "medium"}}
	memOld := "# 关于用户（活记忆）\n说明\n- **人物画像**：不变内容\n- **近期项目**：旧进度\n"
	memNew := "# 关于用户（活记忆）\n说明\n- **人物画像**：不变内容\n- **近期项目**：新进度\n"

	envIn := environmentInput{
		self: self, topic: nonLeadTopic, allAgents: []store.Agent{self, lead, other},
		commonsSchema:   []string{"CREATE TABLE notes(id INT)"},
		companionMemory: memOld,
		exhaustedPeers:  []ExhaustedPeerHint{{AgentID: "other", DisplayName: "队友猫", Reason: "额度已耗尽"}},
		concurrentPeers: []ConcurrentPeerHint{{TopicID: "t-other", Title: "并发话题", ActiveAgents: []ActiveAgentSnapshot{{AgentID: "lead", DisplayName: "统筹猫", Activity: "编译中"}}}},
		loc:             i18n.LocaleZhCN,
	}
	baseSnap := build(envIn)
	initBlock := baseSnap.forInitialTurn(i18n.LocaleZhCN)
	for _, want := range []string{"<environment>", "旧标题", "队友猫", "`notes`(id)", "人物画像", "[同伴额度提醒]", "[同项目并发提醒]"} {
		if !strings.Contains(initBlock, want) {
			t.Fatalf("initial environment missing %q:\n%s", want, initBlock)
		}
	}
	// Unchanged quota & concurrent peers emit 0 bytes on resume!
	if got := baseSnap.forResumeTurn(baseSnap.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); got != "" {
		t.Fatalf("unchanged environment must emit empty update, got %q", got)
	}
	// Non-lead must ignore teammate caution updates.
	other.Profile.Cautions = "UPDATED_PRIVATE_CAUTION"
	envIn.allAgents = []store.Agent{self, lead, other}
	if got := build(envIn).forResumeTurn(baseSnap.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); got != "" {
		t.Fatalf("non-lead must ignore teammate caution updates, got %q", got)
	}
	// Updating title, 1 teammate effort, 1 schema table, 1 memory item, and clearing quota/concurrent:
	// - Regular (non-daily) topics never re-push living memory on resume, never emit concurrent cleared notices,
	//   and suppress Activity / agent-handoff churn on already-announced concurrent sibling topics.
	envIn.topic.Title = "新标题"
	envIn.topic.AgentEfforts = map[string]string{"other": "high"}
	envIn.commonsSchema = []string{"CREATE TABLE notes(id INT)", "CREATE TABLE lessons(id INT, tip TEXT)"}
	envIn.companionMemory = memNew
	envIn.exhaustedPeers = nil
	envIn.concurrentPeers = nil
	changedSnap := build(envIn)
	diff := changedSnap.forResumeTurn(baseSnap.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable)
	for _, want := range []string{"<environment_update>", "新标题", "队友猫", "(high)", "`lessons`(id, tip)", "全部同伴额度已恢复正常"} {
		if !strings.Contains(diff, want) {
			t.Fatalf("expected %q in incremental env diff:\n%s", want, diff)
		}
	}
	for _, omit := range []string{"统筹猫", "LEAD_STR", "UPDATED_PRIVATE_CAUTION", "人物画像", "不变内容", "新进度", "`notes`(id)", "当前无其他同项目活跃话题", "编译中", "peer peek"} {
		if strings.Contains(diff, omit) {
			t.Fatalf("unexpected unchanged/noisy/private content %q in diff:\n%s", omit, diff)
		}
	}
	// Daily companion topic (liveCompanionMemory=true) still diffs living memory item-by-item on resume.
	dailyOld := envIn
	dailyOld.liveCompanionMemory = true
	dailyOld.companionMemory = memOld
	dailyNew := dailyOld
	dailyNew.companionMemory = memNew
	dailyDiff := build(dailyNew).forResumeTurn(build(dailyOld).hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable)
	if !strings.Contains(dailyDiff, "新进度") || strings.Contains(dailyDiff, "人物画像") {
		t.Fatalf("daily topic living memory diff mismatch:\n%s", dailyDiff)
	}
	// Removing a teammate emits only the removal note.
	envIn.allAgents = []store.Agent{self, lead}
	removedDiff := build(envIn).forResumeTurn(changedSnap.commitHash(baseSnap.hash), i18n.LocaleZhCN, runtime.SystemPromptNativeMutable)
	if !strings.Contains(removedDiff, "`other`（已不可用/已移除）") || strings.Contains(removedDiff, "统筹猫") {
		t.Fatalf("unexpected removal diff:\n%s", removedDiff)
	}

	// Leadless topics keep teammates compact (ignoring detail edits) and expand details once self becomes lead.
	leadlessIn := environmentInput{self: self, topic: store.Topic{ID: "t3", Title: "无统筹"}, allAgents: []store.Agent{self, lead}, loc: i18n.LocaleZhCN}
	leadlessSnap := build(leadlessIn)
	if init := leadlessSnap.forInitialTurn(i18n.LocaleZhCN); !strings.Contains(init, "统筹猫") || strings.Contains(init, "LEAD_STR") || strings.Contains(init, "LEAD_CAU") {
		t.Fatalf("leadless initial env must omit teammate details:\n%s", init)
	}
	leadEdited := lead
	leadEdited.Profile.Strengths = "NEW_LEAD_STR"
	leadlessIn.allAgents = []store.Agent{self, leadEdited}
	if diff := build(leadlessIn).forResumeTurn(leadlessSnap.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); diff != "" {
		t.Fatalf("leadless topic must ignore teammate detail edits, got:\n%s", diff)
	}
	leadlessIn.topic.LeadAgentID = self.ID
	if diff := build(leadlessIn).forResumeTurn(leadlessSnap.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); !strings.Contains(diff, "NEW_LEAD_STR") || !strings.Contains(diff, "LEAD_CAU") {
		t.Fatalf("promoting self to lead must expand teammate details in delta:\n%s", diff)
	}
}

func TestEngineContextRefreshAndStaticSystemPromptCache(t *testing.T) {
	t.Parallel()
	for _, adapter := range []string{"claude", "pi", "codex"} {
		t.Run(adapter, func(t *testing.T) {
			ctx := context.Background()
			eng, st := setupTestEngine(t, nil)
			a, err := st.GetAgent(ctx, "claude")
			if err != nil {
				t.Fatal(err)
			}
			a.Adapter = adapter
			if _, err = st.UpdateAgent(ctx, a); err != nil {
				t.Fatal(err)
			}
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "初始标题"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tp.ID, AgentID: a.ID, CLISessionID: "existing"}); err != nil {
				t.Fatal(err)
			}
			libText := "LIBRARY_SENTINEL"
			eng.SetFallbackInstructionsResolver(func(string) string { return libText })
			memText := "# 关于用户（活记忆）\n- **偏好**：旧偏好"
			liveMemory := false
			eng.SetCompanionPromptResolver(func(string, string) (string, bool) { return memText, liveMemory })

			mock := runtime.NewMockRunner()
			eng.runners.Register(adapter, mock)
			var req runtime.RunRequest
			var fail bool
			mock.Handler = func(_ context.Context, r runtime.RunRequest, emit func(runtime.Event)) {
				req = r
				if fail {
					emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "ephemeral-failed"})
					emit(runtime.Event{Kind: runtime.EventError, Err: "invalid request"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "existing"})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			}
			turn := func(wantUpdate bool) (string, string) {
				t.Helper()
				if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude hello"}); err != nil {
					t.Fatal(err)
				}
				eng.Wait()
				if req.SessionID != "existing" || strings.Contains(req.Prompt, "<environment_update>") != wantUpdate || strings.Contains(req.Prompt, "LIBRARY_SENTINEL") {
					t.Fatalf("unexpected prompt %s session %s", req.Prompt, req.SessionID)
				}
				sess, err := st.GetAgentSession(ctx, tp.ID, a.ID)
				if err != nil || sess.LastContextHash == "" {
					t.Fatalf("missing hash: %v", err)
				}
				return sess.LastContextHash, req.SystemPrompt
			}

			// Turn 1 establishes v3 baseline; Turn 2 with no changes emits 0 update.
			oldHash, sys1 := turn(false)
			_, sys2 := turn(false)
			if sys1 != sys2 {
				t.Fatalf("system prompt drifted with no changes")
			}

			// Volatile environment changes (topic rename) MUST NOT mutate SystemPrompt
			// (preserving Codex/Pi KV prefix cache) and MUST arrive via <environment_update>,
			// while living memory updates stay silent on resumed regular topics.
			tp.Title = "已改名的新标题"
			if _, err := st.UpdateTopic(ctx, tp); err != nil {
				t.Fatal(err)
			}
			memText = "# 关于用户（活记忆）\n- **偏好**：新偏好"
			fail = true
			if gotHash, _ := turn(true); gotHash != oldHash {
				t.Fatal("zero-progress failure mutated saved hash")
			}
			fail = false
			nextHash, sys3 := turn(true)
			if nextHash == oldHash {
				t.Fatal("successful turn did not commit updated hash")
			}
			if sys3 != sys1 {
				t.Fatalf("volatile title/memory mutated SystemPrompt (cache bust!)")
			}
			if !strings.Contains(req.Prompt, "已改名的新标题") || strings.Contains(req.Prompt, "新偏好") {
				t.Fatalf("expected title delta without regular-topic memory push in <environment_update>:\n%s", req.Prompt)
			}
			// Next turn with another background living memory tweak emits no update on regular topic.
			memText = "# 关于用户（活记忆）\n- **偏好**：后台微调"
			turn(false)
			// Daily companion topic (liveMemory=true) receives living memory deltas on resume while keeping SystemPrompt identical.
			liveMemory = true
			_, sysDaily := turn(true)
			if !strings.Contains(req.Prompt, "后台微调") || sysDaily != sys1 {
				t.Fatalf("daily topic must receive living memory update without busting SystemPrompt:\n%s", req.Prompt)
			}
			liveMemory = false

			// Self personality update goes via <environment_update> for every CLI while SystemPrompt stays byte-identical.
			tone := "PROFILE_SENTINEL"
			if _, err := st.UpdateAgentProfile(ctx, a.ID, store.AgentProfilePatch{Personality: &tone}); err != nil {
				t.Fatal(err)
			}
			_, sys4 := turn(true)
			if !strings.Contains(req.Prompt, tone) || sys4 != sys1 {
				t.Fatalf("profile update must inject delta only for %s:\n%s", adapter, req.Prompt)
			}
			// Next turn with no new changes emits no update again.
			turn(false)
		})
	}
}

func TestEnvironmentSnapshotQuotaRecovery(t *testing.T) {
	t.Parallel()
	all := []store.Agent{{ID: "self", Name: "self", DisplayName: "Self", Available: true}, {ID: "lead", Name: "lead", DisplayName: "Lead", Available: true}, {ID: "p2", Name: "p2", DisplayName: "P2", Available: true}, {ID: "p1", Name: "p1", DisplayName: "P1", Available: true}}
	build := func(agents []store.Agent, peers ...ExhaustedPeerHint) environmentSnapshot {
		return BuildEnvironmentSnapshot(environmentInput{self: all[0], topic: store.Topic{ID: "t1", Title: "quota", LeadAgentID: "lead"}, allAgents: agents, exhaustedPeers: peers, loc: i18n.LocaleZhCN})
	}
	h1, h2 := ExhaustedPeerHint{AgentID: "p1", DisplayName: "P1", Reason: "limit"}, ExhaustedPeerHint{AgentID: "p2", DisplayName: "P2", Reason: "limit"}
	base, partial := build(all, h1, h2), build(all, h2)
	if got := partial.forResumeTurn(base.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); !strings.Contains(got, "`p1`（额度已恢复可用）") || !strings.Contains(got, "P2") || strings.Contains(got, "`p2`（额度已恢复可用）") {
		t.Fatalf("partial recovery diff wrong:\n%s", got)
	}
	if got := build(all).forResumeTurn(partial.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); !strings.Contains(got, "全部同伴额度已恢复正常") || !strings.Contains(got, "`p2`（额度已恢复可用）") {
		t.Fatalf("full recovery diff wrong:\n%s", got)
	}
	if got := build(all[:3], h2).forResumeTurn(base.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable); strings.Contains(got, "额度已恢复可用") || !strings.Contains(got, "`p1`（已不可用/已移除）") {
		t.Fatalf("removed exhausted member reported recovery:\n%s", got)
	}
}

func TestEnvironmentUpdateLongSessionNoiseReduction(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "self", Name: "self", DisplayName: "丰", Available: true}
	tp := store.Topic{ID: "t-long", Title: "长程探索"}
	baseMem := "# 关于用户（活记忆）\n- **人物画像**：固定底色\n- **近期项目与看法**："
	peerA := func(agent, act string) ConcurrentPeerHint {
		return ConcurrentPeerHint{TopicID: "t-peer-a", Title: "隔壁话题A", ActiveAgents: []ActiveAgentSnapshot{{AgentID: agent, DisplayName: agent, Activity: act}}}
	}
	peerNew := ConcurrentPeerHint{TopicID: "t-peer-new", Title: "新并发任务", ActiveAgents: []ActiveAgentSnapshot{{AgentID: "codex", DisplayName: "砚砚", Activity: "独立 worktree (wt-new)"}}}
	makeRelations := func(status store.TopicStatus) TopicLineageContext {
		rels := make([]store.TopicRelation, 18)
		for i := range rels {
			st := store.TopicIdle
			if i == 0 {
				st = status
			}
			rels[i] = store.TopicRelation{Role: store.TopicRelSibling, Topic: store.Topic{ID: "rel-" + string(rune('a'+i)), Title: "同族子话题", Status: st}}
		}
		return TopicLineageContext{Relations: rels}
	}

	initSnap := BuildEnvironmentSnapshot(environmentInput{
		self:            self,
		topic:           tp,
		lineage:         makeRelations(store.TopicWorking),
		companionMemory: baseMem + strings.Repeat("初", 380),
		concurrentPeers: []ConcurrentPeerHint{peerA("antigravity", "独立 worktree (wt-a)")},
		loc:             i18n.LocaleZhCN,
	})
	initBlock := initSnap.forInitialTurn(i18n.LocaleZhCN)
	if !strings.Contains(initBlock, "固定底色") || !strings.Contains(initBlock, "隔壁话题A") || strings.Contains(initBlock, "独立 worktree") || strings.Contains(initBlock, "$CLOWDER_BIN") {
		t.Fatalf("unexpected initial environment:\n%s", initBlock)
	}

	prevHash := initSnap.hash
	updates, totalRunes := 0, 0
	var newPeerUpdate string
	for round := 1; round <= 100; round++ {
		var peers []ConcurrentPeerHint
		switch {
		case round == 50:
			peers = []ConcurrentPeerHint{peerA("codex", "Bash: go test"), peerNew}
		case round%2 == 1:
			agent := "antigravity"
			if round%4 == 1 {
				agent = "codex"
			}
			peers = []ConcurrentPeerHint{peerA(agent, "step-"+strings.Repeat("x", round%5))}
		}
		memVer := baseMem + strings.Repeat("新", 360) + "v" + strings.Repeat("1", round%45+1)
		relStatus := store.TopicIdle
		if round%2 == 1 {
			relStatus = store.TopicWorking
		}
		snap := BuildEnvironmentSnapshot(environmentInput{
			self:            self,
			topic:           tp,
			lineage:         makeRelations(relStatus),
			companionMemory: memVer,
			concurrentPeers: peers,
			loc:             i18n.LocaleZhCN,
		})
		upd := snap.forResumeTurn(prevHash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable)
		prevHash = snap.commitHash(prevHash)
		if upd != "" {
			updates++
			totalRunes += len([]rune(upd))
			if round == 50 {
				newPeerUpdate = upd
			}
		}
	}
	if updates != 1 {
		t.Fatalf("expected exactly 1 <environment_update> (for genuinely new sibling topic) over 100 noisy rounds, got %d (totalRunes=%d)", updates, totalRunes)
	}
	if !strings.Contains(newPeerUpdate, "新并发任务") || strings.Contains(newPeerUpdate, "隔壁话题A") || strings.Contains(newPeerUpdate, "独立 worktree") || strings.Contains(newPeerUpdate, "$CLOWDER_BIN") || len([]rune(newPeerUpdate)) > 120 {
		t.Fatalf("new sibling topic update should be concise and noise-free, got (%d runes):\n%s", len([]rune(newPeerUpdate)), newPeerUpdate)
	}
}
