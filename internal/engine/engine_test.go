package engine

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestLayer1HandoffAndPingHuman(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		callCount := len(calls)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch {
		case req.AgentID == "claude" && callCount == 1:
			if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "审校安全边界",
			}); err != nil {
				t.Errorf("queue handoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "实现完毕，请审校。"})
		case req.AgentID == "codex" && callCount == 2:
			if _, err := eng.PingHuman(context.Background(), PingHumanInput{
				TopicID: topicID, FromAgentID: "codex", Reason: "刷新窗口选 7 天还是 30 天？",
			}); err != nil {
				t.Errorf("ping human failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "发现一处取舍需要拍板：刷新窗口设 7 天还是 30 天？"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已按拍板落地。"})
		}
	})

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "鉴权改造")
	topicID = tp.ID
	if tp.Status != store.TopicIdle {
		t.Fatalf("new topic should start idle, got %q", tp.Status)
	}

	mustPostWait(t, eng, tp.ID, "@claude 改鉴权")

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages (user + claude + codex), got %d", len(msgs))
	}
	if msgs[1].Content != "实现完毕，请审校。" {
		t.Fatalf("unexpected claude visible text: %q", msgs[1].Content)
	}
	if msgs[2].PingReason != "刷新窗口选 7 天还是 30 天？" {
		t.Fatalf("expected pingReason on codex reply, got %q", msgs[2].PingReason)
	}

	tpAfter := mustGetTopic(t, st, tp.ID)
	if tpAfter.Status != store.TopicNeedsReply || !strings.Contains(tpAfter.NeedsReplyNote, "Codex @了你") || tpAfter.UnreadCount != 2 {
		t.Fatalf("unexpected topic state after ping: status=%q note=%q unread=%d", tpAfter.Status, tpAfter.NeedsReplyNote, tpAfter.UnreadCount)
	}

	// Reading the topic clears unreadCount, but does NOT clear active needs_reply.
	tpRead, err := eng.MarkTopicRead(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if tpRead.UnreadCount != 0 || tpRead.Status != store.TopicNeedsReply {
		t.Fatalf("unexpected state after mark read: unread=%d status=%q", tpRead.UnreadCount, tpRead.Status)
	}

	// Human replying clears needs_reply; subsequent normal reply without ping settles to idle!
	mustPostWait(t, eng, tp.ID, "@codex 选 7 天")

	tpDone := mustGetTopic(t, st, tp.ID)
	if tpDone.Status != store.TopicIdle || tpDone.NeedsReplyNote != "" || tpDone.UnreadCount != 1 {
		t.Fatalf("unexpected settled topic state: status=%q statusNote=%q needsReplyNote=%q unread=%d",
			tpDone.Status, tpDone.StatusNote, tpDone.NeedsReplyNote, tpDone.UnreadCount)
	}
}

func TestUnreadAndParallelPingPreservation(t *testing.T) {
	t.Parallel()
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			_, _ = eng.PingHuman(context.Background(), PingHumanInput{
				TopicID: topicID, FromAgentID: "claude", Reason: "确认数据库迁移策略",
			})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请确认迁移策略。"})
			return
		}
		time.Sleep(40 * time.Millisecond)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "前端检查无异常。"})
	})

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "并行 Ping 不丢")
	topicID = tp.ID

	mustPostWait(t, eng, tp.ID, "@claude @codex 分别看下")

	// Even though Codex finished last without calling ping, Claude's ping must survive!
	if after := mustGetTopic(t, st, tp.ID); after.Status != store.TopicNeedsReply {
		t.Fatalf("expected Claude's ping to be preserved as needs_reply, got %q", after.Status)
	}

	dismissed, err := eng.DismissNeedsReply(ctx, tp.ID)
	if err != nil {
		t.Fatalf("dismiss: %v", err)
	}
	if dismissed.Status != store.TopicIdle || dismissed.NeedsReplyNote != "" {
		t.Fatalf("expected idle with empty needsReplyNote after dismiss, got status=%q note=%q", dismissed.Status, dismissed.NeedsReplyNote)
	}

	// Peer DM must not create unread messages or needs_reply.
	if _, err := eng.MarkTopicRead(ctx, tp.ID, 0); err != nil {
		t.Fatalf("mark read: %v", err)
	}
	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "内部对齐下字段",
	}); err != nil {
		t.Fatalf("peer dm: %v", err)
	}
	eng.Wait()

	if afterDM := mustGetTopic(t, st, tp.ID); afterDM.Status != store.TopicIdle || afterDM.UnreadCount != 0 {
		t.Fatalf("quiet peer DM must stay idle with 0 unread, got status=%q unread=%d", afterDM.Status, afterDM.UnreadCount)
	}
}

func TestParallelSimultaneousFinishNeverLeavesWorking(t *testing.T) {
	t.Parallel()
	for i := 0; i < 20; i++ {
		i := i
		t.Run(fmt.Sprintf("iter_%02d", i), func(t *testing.T) {
			t.Parallel()
			var topicID string
			var startWG sync.WaitGroup
			startWG.Add(2)

			eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				startWG.Done()
				startWG.Wait()
				if req.AgentID == "claude" {
					_, _ = eng.PingHuman(context.Background(), PingHumanInput{
						TopicID: topicID, FromAgentID: "claude", Reason: "同步确认",
					})
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			})

			tp := mustTopicTitle(t, st, "并发同时收工")
			topicID = tp.ID
			mustPostWait(t, eng, tp.ID, "@claude @codex 一起看")

			if after := mustGetTopic(t, st, tp.ID); after.Status != store.TopicNeedsReply {
				t.Fatalf("iter %d: expected needs_reply after simultaneous finish, got %q (%q)", i, after.Status, after.StatusNote)
			}
		})
	}
}

func TestLayer1ParallelBarrier(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var order []string
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			time.Sleep(25 * time.Millisecond)
		}
		mu.Lock()
		order = append(order, req.AgentID)
		n := len(order)
		mu.Unlock()

		if req.AgentID == "claude" && n == 1 {
			if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex", "gemini"},
				Goal: "各自检查", ThenNotify: "claude", Parallel: true,
			}); err != nil {
				t.Errorf("queue parallel handoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "兵分两路"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: req.AgentID + " 完成"})
	})

	tp := mustTopicTitle(t, st, "并行屏障")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@claude 并行查一下")

	// Expect claude first, then codex & gemini in parallel, then claude notified last!
	if len(order) != 4 || order[0] != "claude" || order[3] != "claude" {
		t.Fatalf("unexpected barrier order: %v", order)
	}
}

func TestAutoHandoffNoSixHopLimit(t *testing.T) {
	t.Parallel()
	var turns int
	var mu sync.Mutex
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		turns++
		cur := turns
		mu.Unlock()
		if cur >= 8 {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成全部 8 轮接力"})
			return
		}
		next := "codex"
		if req.AgentID == "codex" {
			next = "claude"
		}
		if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
			TopicID: topicID, FromAgentID: req.AgentID, Targets: []string{next},
		}); err != nil {
			t.Errorf("queue handoff failed: %v", err)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "接力"})
	})

	tp := mustTopicTitle(t, st, "连续自动接力测试")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@claude 开始")

	msgs := mustMessages(t, st, tp.ID)
	if turns != 8 {
		t.Fatalf("expected 8 uninterrupted turns without 6-hop cap, got %d", turns)
	}
	if last := msgs[len(msgs)-1]; !strings.Contains(last.Content, "已完成全部 8 轮接力") {
		t.Fatalf("expected final turn completion message, got %+v", last)
	}
}

func TestLeadAgentContextPromptInjection(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "林深", Adapter: "claude", Model: "claude-opus-4-6", Available: true},
		{ID: "codex", Name: "codex", DisplayName: "老K", Adapter: "codex", Model: "gpt-5.3-codex", Available: true},
	}
	topic := store.Topic{Title: "方案设计", LeadAgentID: "claude"}

	leadPrompt := testBuildSystemPrompt(agents[0], topic, agents, true, nil)
	if strings.Contains(leadPrompt, "专长/备注") || strings.Contains(leadPrompt, "个性与风格") || strings.Contains(leadPrompt, "| 说明 |") {
		t.Fatalf("did not expect role/persona columns or lines in system prompt, got:\n%s", leadPrompt)
	}
	if !strings.Contains(leadPrompt, "统筹（主动协调与闭环责任人）") || !strings.Contains(leadPrompt, "主动拆解并用") {
		t.Fatalf("expected lead active coordination rules in lead prompt, got:\n%s", leadPrompt)
	}
	if !strings.Contains(leadPrompt, "peer send") {
		t.Fatalf("expected peer DM hint when peerEnabled=true, got:\n%s", leadPrompt)
	}

	peerPrompt := testBuildSystemPrompt(agents[1], topic, agents, false, nil)
	if !strings.Contains(peerPrompt, "统筹**是 **林深（`claude`）") || !strings.Contains(peerPrompt, "明确提出异议") {
		t.Fatalf("expected peer collaboration & objection rules in peer prompt, got:\n%s", peerPrompt)
	}
	if strings.Contains(peerPrompt, "peer send") {
		t.Fatalf("unexpected peer DM hint when peerEnabled=false")
	}
}

func TestParallelPeerLiveSteerDMAndHumanMidTurnSteer(t *testing.T) {
	t.Parallel()
	claudeReady, codexReady := make(chan struct{}), make(chan struct{})
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			close(claudeReady)
			<-codexReady
			res, err := engRef.SendPeerDM(ctx, PeerDMInput{
				TopicID: topicID, FromAgentID: "claude", ToAgentID: "codex", Content: "接口字段用 user_id 还是 uid？",
			})
			if err != nil || res.Delivered != "steered" {
				emit(runtime.Event{Kind: runtime.EventError, Err: "dm to codex failed: " + res.Delivered})
				return
			}
			var gotDM, gotHuman string
			deadline := time.After(3 * time.Second)
			for gotDM == "" || gotHuman == "" {
				select {
				case s := <-steerCh:
					if strings.Contains(s, "同伴私聊") {
						gotDM = s
					}
					if strings.Contains(s, "人类中途补充") {
						gotHuman = s
					}
				case <-deadline:
					emit(runtime.Event{Kind: runtime.EventError, Err: "claude timed out waiting for steers"})
					return
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "对齐完成：" + gotDM + " / " + gotHuman})
			return
		}
		if req.AgentID == "codex" {
			close(codexReady)
			select {
			case s := <-steerCh:
				if !strings.Contains(s, "user_id") {
					emit(runtime.Event{Kind: runtime.EventError, Err: "unexpected steer: " + s})
					return
				}
				res, err := engRef.SendPeerDM(ctx, PeerDMInput{
					TopicID: topicID, FromAgentID: "codex", ToAgentID: "claude", Content: "统一用 user_id",
				})
				if err != nil || res.Delivered != "steered" {
					emit(runtime.Event{Kind: runtime.EventError, Err: "dm back failed"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "后端已按 user_id 落盘"})
			case <-time.After(3 * time.Second):
				emit(runtime.Event{Kind: runtime.EventError, Err: "codex timed out waiting for peer DM"})
			}
		}
	})
	engRef = eng

	tp := mustTopicTitle(t, st, "前后端并行联调")
	topicID = tp.ID

	mustPost(t, eng, tp.ID, "@claude @codex 并行开发用户模块")
	<-claudeReady
	<-codexReady

	steerRes := mustPostInput(t, eng, PostInput{TopicID: tp.ID, SenderName: "政东", Content: "@claude 记得兼容旧字段"})
	if len(steerRes.Routing.SteeredAgentIDs) != 1 || steerRes.Routing.SteeredAgentIDs[0] != "claude" {
		t.Fatalf("expected human message to steer claude, got routing: %+v", steerRes.Routing)
	}
	eng.Wait()

	var dmCount, publicAgentCount int
	var claudeReply string
	msgs := mustMessages(t, st, tp.ID)
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			dmCount++
		} else if m.SenderType == store.SenderAgent {
			publicAgentCount++
			if m.AgentID == "claude" {
				claudeReply = m.Content
			}
		}
	}
	if dmCount != 2 {
		t.Fatalf("expected 2 DM messages in dm channel, got %d (msgs=%+v)", dmCount, msgs)
	}
	if publicAgentCount != 2 {
		t.Fatalf("expected 2 public agent replies (zero duplicate turns), got %d", publicAgentCount)
	}
	if !strings.Contains(claudeReply, "统一用 user_id") || !strings.Contains(claudeReply, "兼容旧字段") {
		t.Fatalf("expected claude reply to reflect both peer DM and human steer, got: %q", claudeReply)
	}
}

func TestPeerDMFallbackQueueQuotaAndPrivacy(t *testing.T) {
	t.Parallel()
	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok:" + req.AgentID})
	})

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "降级与配额")

	// 1. Start non-steerable agent (gemini), then send DM while busy -> should degrade to "queued".
	mustPost(t, eng, tp.ID, "@gemini 先跑一个耗时任务")
	deadline := time.Now().Add(500 * time.Millisecond)
	for len(eng.ActiveAgents(tp.ID)) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	dmRes, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "gemini", Content: "按钮圆角多少？",
	})
	if err != nil {
		t.Fatalf("dm to busy non-steerable agent failed: %v", err)
	}
	if dmRes.Delivered != "queued" && dmRes.Delivered != "woken" {
		t.Fatalf("expected queued/woken fallback for non-steerable adapter, got %q", dmRes.Delivered)
	}
	eng.Wait()

	msgs := mustMessages(t, st, tp.ID)
	var dmCount int
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			dmCount++
		}
	}
	if dmCount < 2 {
		t.Fatalf("expected DM request + quiet DM reply in dm channel, got %d", dmCount)
	}

	// 2. Verify privacy: codex (uninvolved third agent) must NOT see claude<->gemini DMs in its turn prompt.
	codexPrompt := testBuildTurnPrompt(
		store.Agent{ID: "codex", DisplayName: "Codex"},
		map[string]string{"claude": "Claude", "gemini": "Gemini", "codex": "Codex"},
		msgs, nil, true,
		store.Message{SenderType: store.SenderUser, Content: "查下状态"},
		false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil,
	).Prompt
	if strings.Contains(codexPrompt, "按钮圆角多少") {
		t.Fatalf("third-party agent leaked peer DM content:\n%s", codexPrompt)
	}

	// 3. Verify peer DMs are no longer capped by a per-turn counter.
	for i := 1; i <= 12; i++ {
		if _, err := eng.SendPeerDM(ctx, PeerDMInput{
			TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "ping",
		}); err != nil {
			t.Fatalf("unexpected error on DM #%d: %v", i, err)
		}
		eng.Wait()
	}
}

func TestMentionRenamedAgentFollowsNewName(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "宪宪", DisplayName: "宪宪", Adapter: "claude", Available: true},
		{ID: "claude2", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true},
	}

	gotRenamed := resolveExplicitOrFallbackFromMessages("@宪宪 帮忙看看这段代码", store.Topic{}, agents, nil, false)
	if !gotRenamed.Explicit || len(gotRenamed.TargetAgentIDs) != 1 || gotRenamed.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected @宪宪 to match renamed agent, got %+v", gotRenamed)
	}
	gotOther := resolveExplicitOrFallbackFromMessages("@Claude 看下另一个问题", store.Topic{}, agents, nil, false)
	if !gotOther.Explicit || len(gotOther.TargetAgentIDs) != 1 || gotOther.TargetAgentIDs[0] != "claude2" {
		t.Fatalf("expected @Claude to match only Claude without colliding on renamed agent's old ID, got %+v", gotOther)
	}
}

func TestFormatCommonsSchema(t *testing.T) {
	t.Parallel()
	if got := formatCommonsSchema(nil, maxCommonsSchemaChars); got != "" {
		t.Fatalf("expected empty for nil, got %q", got)
	}
	if got := formatCommonsSchema([]string{"  ", "\n"}, maxCommonsSchemaChars); got != "" {
		t.Fatalf("expected empty for blank entries, got %q", got)
	}

	normal := formatCommonsSchema([]string{
		`CREATE TABLE user_profile (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d', 'now', 'localtime')), -- inline comment
			tags TEXT CHECK (json_valid(tags)),
			FOREIGN KEY (key) REFERENCES other(id),
			CONSTRAINT uniq_key UNIQUE (key)
		)`,
		"CREATE VIEW brief AS SELECT * FROM user_profile",
		"CREATE VIEW named_view(a, b) AS SELECT key, value FROM user_profile",
		"CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)",
	}, maxCommonsSchemaChars)
	for _, want := range []string{
		"- `user_profile`(key, value, tags)",
		"- view `brief`",
		"- view `named_view`(a, b)",
		"- CREATE VIRTUAL TABLE docs_fts USING fts5(title, body)",
	} {
		if !strings.Contains(normal, want) {
			t.Fatalf("unexpected normal schema formatting (missing %q):\n%s", want, normal)
		}
	}
	for _, unwanted := range []string{"PRIMARY KEY", "FOREIGN KEY", "CONSTRAINT", "strftime"} {
		if strings.Contains(normal, unwanted) {
			t.Fatalf("expected DDL constraint %q stripped from compact summary:\n%s", unwanted, normal)
		}
	}

	// Budget overflow after first table reports remaining count.
	ddls := []string{"CREATE TABLE t1 (id INT)", "CREATE TABLE t2 (id INT, note TEXT)", "CREATE TABLE t3 (id INT, body TEXT)"}
	truncated := formatCommonsSchema(ddls, 16)
	if !strings.Contains(truncated, "`t1`(id)") || strings.Contains(truncated, "`t2`") || !strings.Contains(truncated, "还有 2 项结构未展开") {
		t.Fatalf("unexpected truncated schema formatting:\n%s", truncated)
	}

	// Single oversized UTF-8 table summary truncates safely on rune boundaries.
	giant := "CREATE TABLE 用户画像 (" + strings.Repeat("甲乙丙丁", 10) + " TEXT, 说明 TEXT)"
	giantOut := formatCommonsSchema([]string{giant}, 24)
	if !utf8.ValidString(giantOut) || !strings.Contains(giantOut, "...") || !strings.Contains(giantOut, "部分结构已截断") {
		t.Fatalf("unexpected giant DDL formatting:\n%s", giantOut)
	}

	// Quoted identifiers with spaces or SQL keywords are preserved cleanly.
	quoted := formatCommonsSchema([]string{`CREATE TABLE "my table" ("check" TEXT, [primary] INT, ` + "`note`" + ` TEXT)`}, maxCommonsSchemaChars)
	if quoted != "- `my table`(check, primary, note)" {
		t.Fatalf("unexpected quoted identifier summary: %q", quoted)
	}
}

func TestSharedWorkspacePromptAndEnv(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "solo", Available: true}
	prompt := testBuildSystemPrompt(self, store.Topic{}, []store.Agent{self}, true, nil)
	wantDB := `"$CLOWDER_BIN" db`
	if goruntime.GOOS == "windows" {
		wantDB = `& "$env:CLOWDER_BIN" db`
	}
	if !strings.Contains(prompt, wantDB) || !strings.Contains(prompt, "私聊、凭证") || !strings.Contains(prompt, "peer list") || !strings.Contains(prompt, "peer send <成员ID> --topic") {
		t.Fatalf("unexpected solo CLI instructions: %s", prompt)
	}
	if strings.Contains(prompt, "本话题私聊") {
		t.Fatalf("did not expect same-topic peer hint when solo agent has no teammates: %s", prompt)
	}
	if strings.Contains(prompt, "当前共享库表清单") {
		t.Fatalf("unexpected schema section when schema is empty: %s", prompt)
	}

	data := filepath.Join(t.TempDir(), "instance.db")
	runs := make(chan runtime.RunRequest, 3)
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		runs <- req
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/bin/clowder", data)

	runInProject := func(projName, topicTitle, agent string) (store.Project, runtime.RunRequest) {
		proj, err := st.EnsureProject(t.Context(), projName, t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		tp := mustTopic(t, st, store.Topic{Title: topicTitle}, proj.ID)
		mustPostWait(t, eng, tp.ID, "@"+agent+" hello")
		select {
		case req := <-runs:
			return proj, req
		default:
			t.Fatal("agent did not run")
			return store.Project{}, runtime.RunRequest{}
		}
	}

	for _, agent := range []string{"claude", "codex"} {
		proj, req := runInProject(agent, agent, agent)
		if req.Env["CLOWDER_DATA_PATH"] != data || req.Env["CLOWDER_BIN"] != "/bin/clowder" || req.Cwd != proj.Path || !strings.Contains(req.SystemPrompt, "sqlite_schema") {
			t.Fatalf("missing workspace CLI in %s: %v", req.Cwd, req.Env)
		}
		if strings.Contains(req.SystemPrompt, "当前共享库表清单") {
			t.Fatalf("expected no schema listing before workspace exists, got:\n%s", req.SystemPrompt)
		}
	}
	if _, err := os.Stat(data + ".commons"); !os.IsNotExist(err) {
		t.Fatalf("expected .commons not to be created by prompt building, err=%v", err)
	}

	var out bytes.Buffer
	if err := store.RunCommons(t.Context(), data, "CREATE TABLE user_profile (key TEXT PRIMARY KEY, value TEXT)", false, &out); err != nil {
		t.Fatalf("RunCommons: %v", err)
	}
	_, req := runInProject("profile-check", "schema", "claude")
	if !strings.Contains(req.Prompt, "<environment>") || !strings.Contains(req.Prompt, "共享库已有表") || !strings.Contains(req.Prompt, "- `user_profile`(key, value)") {
		t.Fatalf("expected shared workspace schema in initial environment prompt, got:\n%s", req.Prompt)
	}
	if strings.Contains(req.SystemPrompt, "user_profile") {
		t.Fatalf("volatile shared workspace schema must not mutate L0 system prompt:\n%s", req.SystemPrompt)
	}
}

func TestConcurrentCompletionOrderingAndWatermarks(t *testing.T) {
	t.Parallel()
	claudeStarted, releaseClaude, codexDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var claudeTurn2Prompt, codexTurn2Prompt string
	var claudeCalls, codexCalls int

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				close(claudeStarted)
				<-releaseClaude
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 的晚到回复"})
			} else {
				mu.Lock()
				claudeTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 第二轮收到"})
			}
		case "codex":
			mu.Lock()
			codexCalls++
			call := codexCalls
			mu.Unlock()
			if call == 1 {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 先回你好呀"})
				close(codexDone)
			} else {
				mu.Lock()
				codexTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 第二轮收到"})
			}
		}
	})

	tp := mustTopicTitle(t, st, "并发收口顺序")
	res1 := mustPost(t, eng, tp.ID, "@claude 现在你的系统提示词里有啥？")
	<-claudeStarted

	res2 := mustPost(t, eng, tp.ID, "@codex 你好呀")
	<-codexDone
	waitAgentComplete(t, st, tp.ID, "codex")

	close(releaseClaude)
	eng.Wait()

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 4 {
		t.Fatalf("expected 4 messages, got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].ID != res1.Message.ID || msgs[1].ID != res2.Message.ID || msgs[2].AgentID != "codex" || msgs[3].AgentID != "claude" {
		t.Fatalf("unexpected timeline order: [%s, %s, %s(%s), %s(%s)]",
			msgs[0].SenderType, msgs[1].SenderType, msgs[2].SenderType, msgs[2].AgentID, msgs[3].SenderType, msgs[3].AgentID)
	}
	if msgs[3].TriggerMessageID != res1.Message.ID || msgs[2].TriggerMessageID != res2.Message.ID {
		t.Fatalf("unexpected triggerMessageIds: codex=%s claude=%s", msgs[2].TriggerMessageID, msgs[3].TriggerMessageID)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.UnreadCount != 2 {
		t.Fatalf("expected unreadCount=2, got %d", tpAfter.UnreadCount)
	}

	mustPostWait(t, eng, tp.ID, "@codex 看到 Claude 说的了吗？")
	mustPostWait(t, eng, tp.ID, "@claude 看到 Codex 说的了吗？")

	mu.Lock()
	gotCodexPrompt, gotClaudePrompt := codexTurn2Prompt, claudeTurn2Prompt
	mu.Unlock()
	if !strings.Contains(gotCodexPrompt, "Claude 的晚到回复") {
		t.Fatalf("expected codex turn 2 to see claude's finalized reply, got:\n%s", gotCodexPrompt)
	}
	if !strings.Contains(gotClaudePrompt, "Codex 先回你好呀") {
		t.Fatalf("expected claude turn 2 to see codex's concurrent reply, got:\n%s", gotClaudePrompt)
	}
}

func TestSteerAndHistoryCarryAttachments(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	steered := make(chan string, 1)
	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			close(started)
			select {
			case msg := <-steerCh:
				steered <- msg
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "看到了补充截图"})
			case <-time.After(3 * time.Second):
			}
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ok"})
	})
	runner, _ := eng.runners.Get("mock")
	mock := runner.(*runtime.MockRunner)
	tp := mustTopicTitle(t, st, "steer-att")

	mustPost(t, eng, tp.ID, "@claude 开始排查")
	<-started

	// A skip must leave the next live delivery for the human interjection below.
	ctx := context.Background()
	card, err := st.CreateApproval(ctx, store.Approval{TopicID: tp.ID, AgentID: "claude", Kind: store.ApprovalKindDecision, ActionType: "decision.choice", Title: "继续？"})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: card.ID, Decision: "skip", Reason: "draft"}); err != nil || got.Status != store.ApprovalSkipped || got.DecisionReason != "" {
		t.Fatalf("skip: %+v, %v", got, err)
	}
	att := store.Attachment{
		ID: "att-12345678", Name: "bug-screen.png", MimeType: "image/png",
		Size: 1024, Path: "/tmp/bug-screen.png", IsImage: true,
	}
	res := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "", Attachments: []store.Attachment{att}})
	if len(res.Routing.SteeredAgentIDs) != 1 || res.Routing.SteeredAgentIDs[0] != "claude" {
		t.Fatalf("expected steered claude, got %+v", res.Routing)
	}
	if steerMsg := <-steered; !strings.Contains(steerMsg, "bug-screen.png") || !strings.Contains(steerMsg, "/tmp/bug-screen.png") {
		t.Fatalf("expected steer text to include attachment info, got %q", steerMsg)
	}
	eng.Wait()

	if len(mock.SteerAttachments) != 1 || len(mock.SteerAttachments[0]) != 1 || mock.SteerAttachments[0][0].Path != "/tmp/bug-screen.png" {
		t.Fatalf("expected runtime Steer to receive attachment struct, got %+v", mock.SteerAttachments)
	}

	mock.SteerHandler = nil
	var codexPrompt string
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		codexPrompt = req.Prompt
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	mustPostWait(t, eng, tp.ID, "@codex 帮我看前面那张图")
	if !strings.Contains(codexPrompt, "bug-screen.png") {
		t.Fatalf("expected unseen history for codex to preserve attachment-only message, got:\n%s", codexPrompt)
	}
}

func TestSteerDoesNotSkipConcurrentPeerReply(t *testing.T) {
	t.Parallel()
	claudeStarted, codexDone := make(chan struct{}), make(chan struct{})
	var codexOnce sync.Once
	var mu sync.Mutex
	var claudeCalls, codexCalls int
	var claudeTurn2Prompt string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				close(claudeStarted)
				select {
				case <-steerCh:
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 收到插话并完成"})
				case <-time.After(3 * time.Second):
					emit(runtime.Event{Kind: runtime.EventError, Err: "timed out waiting for steer"})
				}
			} else {
				mu.Lock()
				claudeTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 第二轮看到 Codex 啦"})
			}
		case "codex":
			mu.Lock()
			codexCalls++
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 的关键方案结论"})
			codexOnce.Do(func() { close(codexDone) })
		}
	})

	tp := mustTopicTitle(t, st, "steer不吞同伴发言")
	mustPost(t, eng, tp.ID, "@claude 开始分析")
	<-claudeStarted

	mustPost(t, eng, tp.ID, "@codex 你先给一个结论")
	<-codexDone
	waitUntil(t, 3*time.Second, func() bool {
		msgs, _ := st.ListMessages(context.Background(), tp.ID, 0)
		for _, m := range msgs {
			if m.AgentID == "codex" && m.Status == store.StatusComplete {
				return !eng.isAgentActive(tp.ID, "codex")
			}
		}
		return false
	}, "codex finalize and leave active slots")

	steerRes := mustPost(t, eng, tp.ID, "顺便补充一个约束条件XYZ")
	if len(steerRes.Routing.SteeredAgentIDs) != 1 || steerRes.Routing.SteeredAgentIDs[0] != "claude" {
		t.Fatalf("expected live steer to claude, got %+v", steerRes.Routing)
	}
	eng.Wait()

	mustPostWait(t, eng, tp.ID, "@claude 评价一下 Codex 刚才的方案")

	mu.Lock()
	gotPrompt, gotCodexCalls := claudeTurn2Prompt, codexCalls
	mu.Unlock()
	if gotCodexCalls != 1 {
		t.Fatalf("expected codex to run exactly once, got %d", gotCodexCalls)
	}
	if !strings.Contains(gotPrompt, "Codex 的关键方案结论") {
		t.Fatalf("expected claude turn 2 to include codex's concurrent reply (not skipped by steer), got:\n%s", gotPrompt)
	}
	if strings.Contains(gotPrompt, "顺便补充一个约束条件XYZ") {
		t.Fatalf("expected already-steered user message NOT to be duplicated in prompt, got:\n%s", gotPrompt)
	}
}

func TestConcurrentStreamingPresenceHintAndLateDelivery(t *testing.T) {
	t.Parallel()
	claudeStarted, releaseClaude, codexTurn1Done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var codexTurn1Prompt, codexTurn2Prompt string
	codexCalls := 0

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			close(claudeStarted)
			<-releaseClaude
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 的完整回答内容"})
		case "codex":
			mu.Lock()
			codexCalls++
			call := codexCalls
			if call == 1 {
				codexTurn1Prompt = req.Prompt
			} else {
				codexTurn2Prompt = req.Prompt
			}
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex ok"})
			if call == 1 {
				close(codexTurn1Done)
			}
		}
	})

	tp := mustTopicTitle(t, st, "并发在场感知")
	mustPost(t, eng, tp.ID, "@claude 帮我查一下")
	<-claudeStarted
	mustPost(t, eng, tp.ID, "@codex 你好")
	<-codexTurn1Done

	close(releaseClaude)
	eng.Wait()
	mustPostWait(t, eng, tp.ID, "@codex 现在看到 Claude 了吗")

	mu.Lock()
	p1, p2 := codexTurn1Prompt, codexTurn2Prompt
	mu.Unlock()
	if !strings.Contains(p1, "[本话题并发状态]") || !strings.Contains(p1, "Claude（`claude`） 正在回复中") {
		t.Fatalf("expected codex turn 1 to see streaming presence hint for Claude, got:\n%s", p1)
	}
	if !strings.Contains(p2, "Claude 的完整回答内容") {
		t.Fatalf("expected codex turn 2 to receive Claude's finalized reply, got:\n%s", p2)
	}
	if strings.Contains(p2, "[本话题并发状态]") {
		t.Fatalf("expected no streaming presence hint once Claude finished, got:\n%s", p2)
	}
}

func TestSessionExpiredRebuildsFullHistoryAndOwnReplies(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	expireNextCodexResume := false
	var rebuiltPrompt, rebuiltSessionID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "claude-s1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 第一轮提出的架构方案"})
		case "codex":
			mu.Lock()
			if expireNextCodexResume && req.SessionID == "" {
				rebuiltPrompt = req.Prompt
				rebuiltSessionID = req.SessionID
			}
			sid := "codex-s1"
			if expireNextCodexResume {
				sid = "codex-s2-fresh"
			}
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: sid})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 第一轮的补充意见"})
		}
	})
	runner, _ := eng.runners.Get("mock")
	runner.(*runtime.MockRunner).BeforeRun = func(req runtime.RunRequest) error {
		mu.Lock()
		shouldExpire := expireNextCodexResume && req.AgentID == "codex" && req.SessionID != ""
		mu.Unlock()
		if shouldExpire {
			return fmt.Errorf("%w: thread missing", runtime.ErrSessionExpired)
		}
		return nil
	}

	tp := mustTopicTitle(t, st, "过期会话自动重灌")
	mustPostWait(t, eng, tp.ID, "@claude 先出架构")
	mustPostWait(t, eng, tp.ID, "@codex 补充一下")

	mu.Lock()
	expireNextCodexResume = true
	mu.Unlock()
	mustPostWait(t, eng, tp.ID, "@codex 总结一下前面所有人说的")

	mu.Lock()
	gotPrompt, gotSID := rebuiltPrompt, rebuiltSessionID
	mu.Unlock()
	if gotSID != "" {
		t.Fatalf("expected fresh retry with empty SessionID, got %q", gotSID)
	}
	if !strings.Contains(gotPrompt, "Claude 第一轮提出的架构方案") {
		t.Fatalf("expected rebuilt full history to contain Claude's earlier reply, got:\n%s", gotPrompt)
	}
	if !strings.Contains(gotPrompt, "Codex（你之前的发言）") || !strings.Contains(gotPrompt, "Codex 第一轮的补充意见") {
		t.Fatalf("expected rebuilt full history to preserve Codex's own earlier reply, got:\n%s", gotPrompt)
	}
	if sess, _ := st.GetAgentSession(context.Background(), tp.ID, "codex"); sess.CLISessionID != "codex-s2-fresh" {
		t.Fatalf("expected persisted session to update to fresh id, got %+v", sess)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status == store.TopicError {
		t.Fatalf("expected topic not to end in error after automatic session rebuild, got %+v", tpAfter)
	}
}

func TestAsyncResumeErrorFallbackRetriesWithFullHistory(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	claudeCalls := 0
	var retryPrompt string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "codex-s1"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 的基准测试数据"})
			return
		}
		mu.Lock()
		claudeCalls++
		call := claudeCalls
		mu.Unlock()
		switch call {
		case 1:
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "claude-old"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 首轮回答"})
		case 2:
			emit(runtime.Event{Kind: runtime.EventError, Err: "No conversation found with session ID: claude-old"})
		case 3:
			mu.Lock()
			retryPrompt = req.Prompt
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "claude-new"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Claude 重建会话后成功回答"})
		}
	})

	tp := mustTopicTitle(t, st, "异步resume重建")
	mustPostWait(t, eng, tp.ID, "@claude 先聊一句")
	mustPostWait(t, eng, tp.ID, "@codex 跑一下数据")
	mustPostWait(t, eng, tp.ID, "@claude 综合一下")

	mu.Lock()
	calls, gotRetry := claudeCalls, retryPrompt
	mu.Unlock()
	if calls != 3 {
		t.Fatalf("expected 3 claude runs (initial + failed resume + fresh retry), got %d", calls)
	}
	if !strings.Contains(gotRetry, "Claude 首轮回答") || !strings.Contains(gotRetry, "Codex 的基准测试数据") {
		t.Fatalf("expected async retry prompt to rebuild full history, got:\n%s", gotRetry)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status == store.TopicError {
		t.Fatalf("expected clean idle status after async resume recovery, got %+v", tpAfter)
	}
}

func TestTurnPromptRuneBudgetAndExplicitTruncationNotice(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "codex", DisplayName: "Codex"}
	agentNames := map[string]string{"claude": "Claude", "codex": "Codex"}
	longCN := func(ch string, n int) string { return strings.Repeat(ch, n) }

	msgs := []store.Message{
		{ID: "m1", Seq: 1, SenderType: store.SenderAgent, AgentID: "claude", Content: "早期甲" + longCN("甲", 997), Status: store.StatusComplete},
		{ID: "m2", Seq: 2, SenderType: store.SenderAgent, AgentID: "claude", Content: "中期乙" + longCN("乙", 997), Status: store.StatusComplete},
		{ID: "m3", Seq: 3, SenderType: store.SenderAgent, AgentID: "claude", Content: "近期丙" + longCN("丙", 997), Status: store.StatusComplete},
	}
	trig := store.Message{ID: "m4", Seq: 4, SenderType: store.SenderUser, Content: "@codex 看一下"}

	res := testBuildTurnPrompt(self, agentNames, msgs, nil, true, trig, false, "", 2500, 1200, i18n.LocaleZhCN, nil)
	if res.OmittedHistoryCount != 1 {
		t.Fatalf("expected exactly 1 omitted message under 2500-rune budget, got %d", res.OmittedHistoryCount)
	}
	if !strings.Contains(res.Prompt, "另有 1 条更早消息因篇幅未展开") || !strings.Contains(res.Prompt, `session read "clowder:$CLOWDER_TOPIC_ID"`) {
		t.Fatalf("expected truncation notice and lookup command hint, got:\n%s", res.Prompt)
	}
	if strings.Contains(res.Prompt, "早期甲") || !strings.Contains(res.Prompt, "中期乙") || !strings.Contains(res.Prompt, "近期丙") {
		t.Fatalf("expected oldest omitted and recent 2 included under 2500-rune budget")
	}

	oversized := []store.Message{
		{ID: "m-big", Seq: 1, SenderType: store.SenderAgent, AgentID: "claude", Content: longCN("文", 500), Status: store.StatusComplete},
	}
	resBig := testBuildTurnPrompt(self, agentNames, oversized, nil, true, trig, false, "", 2500, 100, i18n.LocaleZhCN, nil)
	if !strings.Contains(resBig.Prompt, "中间省略 400 字") {
		t.Fatalf("expected per-message dropped rune count notice, got:\n%s", resBig.Prompt)
	}
}

func TestTurnPromptHistoryFormatting(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "antigravity", DisplayName: "斑斑"}
	agentNames := map[string]string{"antigravity": "斑斑", "codex": "砚砚", "claude": "宪宪"}
	base := time.Date(2026, 12, 15, 11, 20, 0, 0, time.Local)
	prevDay := base.Add(-24 * time.Hour)

	msgs := []store.Message{
		{ID: "m1", Seq: 1, SenderType: store.SenderUser, Content: "之前的提问", Status: store.StatusComplete, CreatedAt: prevDay},
		{
			ID: "m2", Seq: 2, SenderType: store.SenderUser, Content: "看看这张截图\n```txt\nline1\n```",
			Attachments: []store.Attachment{{Name: "shot.png", MimeType: "image/png", Size: 2048, IsImage: true, Path: "/tmp/shot.png"}},
			Status:      store.StatusComplete, CreatedAt: base.Add(2 * time.Minute),
		},
		{
			ID: "m3", Seq: 3, SenderType: store.SenderAgent, AgentID: "codex", TriggerMessageID: "m1",
			Content: "第一段结论\n\n第二段补充", WorkRefs: []store.WorkCardRef{{Title: "架构全景", Slug: "arch", Version: 2}},
			Action: &store.ActionIntent{Action: "handoff", Targets: []string{"claude"}}, Status: store.StatusComplete, CreatedAt: base.Add(5 * time.Minute),
		},
	}
	trig := store.Message{ID: "m4", Seq: 4, SenderType: store.SenderUser, Content: "继续", CreatedAt: base.Add(6 * time.Minute)}

	res := testBuildTurnPrompt(self, agentNames, msgs, map[string]bool{"m1": true}, true, trig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	p := res.Prompt
	if !strings.Contains(p, "[对话历史 - 本轮补充 2 条消息]") {
		t.Fatalf("expected updated delta history header, got:\n%s", p)
	}
	wantM2Header := fmt.Sprintf("[#2 · %s · 用户]", msgs[1].CreatedAt.Local().Format("15:04"))
	if !strings.Contains(p, wantM2Header+"\n看看这张截图\n```txt\nline1\n```\n[附件: shot.png (image/png, 2.0KB, path: /tmp/shot.png)]") {
		t.Fatalf("expected m2 header, body, and separate attachment line, got:\n%s", p)
	}
	wantM3Header := fmt.Sprintf("[#3 · %s · 砚砚 · 回复 #1 用户 · 交接→宪宪]", msgs[2].CreatedAt.Local().Format("15:04"))
	wantBetween := "\n[附件: shot.png (image/png, 2.0KB, path: /tmp/shot.png)]\n\n" + wantM3Header + "\n第一段结论\n\n第二段补充\n[发布作品：架构全景（slug=arch, v2）]"
	if !strings.Contains(p, wantBetween) {
		t.Fatalf("expected blank-line separation, reply link, handoff tag, and separate work line, got:\n%s", p)
	}

	cold := testBuildTurnPrompt(self, agentNames, msgs, nil, false, trig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil)
	wantM1Header := fmt.Sprintf("[#1 · %s · 用户]", prevDay.Local().Format("01-02 15:04"))
	if !strings.Contains(cold.Prompt, "[对话历史 - 本话题此前 3 条消息]\n"+wantM1Header) {
		t.Fatalf("expected cross-day date prefix in cold session header, got:\n%s", cold.Prompt)
	}
}

func TestEnginePreservesInterleavedThinkingAndToolTrace(t *testing.T) {
	t.Parallel()
	exitTwo := 2
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "第一段"})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "思考"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"rg foo"}`})
		time.Sleep(25 * time.Millisecond)
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Bash", ToolOutput: "err", ToolStatus: "error", ToolExitCode: &exitTwo})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "第二段思考"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "最终回答"})
	})

	tp := mustTopicTitle(t, st, "时间线测试")
	mustPost(t, eng, tp.ID, "@claude 测试")
	agentMsg := waitAgentComplete(t, st, tp.ID, "claude")

	if agentMsg.Thinking != "第一段思考第二段思考" {
		t.Fatalf("expected combined Thinking for backward compat, got %q", agentMsg.Thinking)
	}
	if len(agentMsg.ToolEvents) != 4 {
		t.Fatalf("expected 4 interleaved trace events (think, tool_use, tool_result, think), got %d: %#v", len(agentMsg.ToolEvents), agentMsg.ToolEvents)
	}
	if agentMsg.ToolEvents[0].Type != "thinking" || agentMsg.ToolEvents[0].Output != "第一段思考" {
		t.Fatalf("unexpected event[0]: %#v", agentMsg.ToolEvents[0])
	}
	if agentMsg.ToolEvents[1].Type != "tool_use" || agentMsg.ToolEvents[1].ID != "t1" {
		t.Fatalf("unexpected event[1]: %#v", agentMsg.ToolEvents[1])
	}
	if agentMsg.ToolEvents[2].Type != "tool_result" || agentMsg.ToolEvents[2].ExitCode == nil || *agentMsg.ToolEvents[2].ExitCode != 2 || agentMsg.ToolEvents[2].DurationMS <= 0 {
		t.Fatalf("unexpected event[2]: %#v", agentMsg.ToolEvents[2])
	}
	if agentMsg.ToolEvents[3].Type != "thinking" || agentMsg.ToolEvents[3].Output != "第二段思考" {
		t.Fatalf("unexpected event[3]: %#v", agentMsg.ToolEvents[3])
	}
}

func TestRoutingIgnoresMixedCaseURLMentions(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", Adapter: "mock", Available: true},
	}
	got := resolveExplicitOrFallbackFromMessages("HTTPS://a.test/@claude?q=@all#ideate @codex", store.Topic{}, agents, nil, true)
	if !got.Explicit || got.Mode != ModeExecute || len(got.TargetAgentIDs) != 1 || got.TargetAgentIDs[0] != "codex" {
		t.Fatalf("expected only the standalone mention, got %+v", got)
	}
}

func TestFallbackRoutingLeadFirstAndSingleTarget(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
		{ID: "offline", Name: "Offline", DisplayName: "Offline", Adapter: "mock", Available: false},
	}
	multiMentionHistory := []store.Message{
		{ID: "m1", SenderType: store.SenderUser, Content: "@codex @gemini 一起看看这个设计"},
		{ID: "m2", SenderType: store.SenderAgent, AgentID: "gemini", Status: store.StatusComplete, Content: "gemini 回复"},
	}
	cases := []struct {
		name         string
		content      string
		topic        store.Topic
		history      []store.Message
		wantExplicit bool
		wantLayer    string
		wantMode     RoutingMode
		wantTargets  []string
	}{
		{"lead first", "继续推进吧", store.Topic{LeadAgentID: "claude"}, multiMentionHistory, false, "fallback", ModeExecute, []string{"claude"}},
		{"explicit overrides lead", "@gemini 你来写单测", store.Topic{LeadAgentID: "claude"}, multiMentionHistory, true, "layer1_explicit", ModeExecute, []string{"gemini"}},
		{"offline lead degrades to prior @", "继续", store.Topic{LeadAgentID: "offline"}, multiMentionHistory, false, "fallback", ModeExecute, []string{"codex"}},
		{"multi-@ without lead picks first", "补充一句", store.Topic{}, multiMentionHistory, false, "fallback", ModeExecute, []string{"codex"}},
		{"skip unavailable first @", "继续", store.Topic{}, []store.Message{{ID: "m1", SenderType: store.SenderUser, Content: "@offline @gemini @codex 帮忙看下"}}, false, "fallback", ModeExecute, []string{"gemini"}},
		{"after @all picks first available", "再补充一点", store.Topic{}, []store.Message{{ID: "m1", SenderType: store.SenderUser, Content: "@all 各自发表意见"}}, false, "fallback", ModeExecute, []string{"claude"}},
		{"latest completed public replier", "那接着做吧", store.Topic{}, []store.Message{
			{ID: "m1", SenderType: store.SenderUser, Content: "开场白无提及"},
			{ID: "m2", SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusComplete, Content: "公开回复"},
			{ID: "m3", Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "gemini", Status: store.StatusComplete, Content: "私聊内容"},
			{ID: "m4", SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusStreaming, Content: "未完成流"},
		}, false, "fallback", ModeExecute, []string{"codex"}},
		{"preferred first available", "你好", store.Topic{PreferredAgentIDs: []string{"offline", "gemini", "codex"}}, nil, false, "fallback", ModeExecute, []string{"gemini"}},
		{"global first available", "你好", store.Topic{}, nil, false, "fallback", ModeExecute, []string{"claude"}},
		{"ideate fans out preferred", "#ideate 发散下方案", store.Topic{LeadAgentID: "claude", PreferredAgentIDs: []string{"codex", "gemini"}}, multiMentionHistory, false, "fallback", ModeIdeate, []string{"codex", "gemini"}},
	}
	for _, tc := range cases {
		got := resolveExplicitOrFallbackFromMessages(tc.content, tc.topic, agents, tc.history, true)
		if got.Explicit != tc.wantExplicit || got.Layer != tc.wantLayer || got.Mode != tc.wantMode || len(got.TargetAgentIDs) != len(tc.wantTargets) {
			t.Fatalf("%s: got %+v, want explicit=%v layer=%s mode=%s targets=%v", tc.name, got, tc.wantExplicit, tc.wantLayer, tc.wantMode, tc.wantTargets)
		}
		for i, wantID := range tc.wantTargets {
			if got.TargetAgentIDs[i] != wantID {
				t.Fatalf("%s: target[%d]=%q, want %q (got=%+v)", tc.name, i, got.TargetAgentIDs[i], wantID, got)
			}
		}
	}
}

func TestPostUserMessageFallbackAfterMultiMention(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	checkCase := func(topic store.Topic, firstMsg, followUp, wantAgent string) {
		t.Helper()
		tp := mustTopic(t, st, topic)
		mustPostWait(t, eng, tp.ID, firstMsg)
		mu.Lock()
		calls = nil
		mu.Unlock()

		preview, err := eng.PreviewRouting(context.Background(), tp.ID, followUp)
		if err != nil {
			t.Fatalf("preview routing: %v", err)
		}
		if len(preview.TargetAgentIDs) != 1 || preview.TargetAgentIDs[0] != wantAgent {
			t.Fatalf("expected preview [%s], got %+v", wantAgent, preview)
		}
		res := mustPostWait(t, eng, tp.ID, followUp)
		if len(res.Routing.TargetAgentIDs) != 1 || res.Routing.TargetAgentIDs[0] != wantAgent {
			t.Fatalf("expected routing [%s], got %+v", wantAgent, res.Routing)
		}
		mu.Lock()
		gotCalls := append([]string(nil), calls...)
		calls = nil
		mu.Unlock()
		if len(gotCalls) != 1 || gotCalls[0] != wantAgent {
			t.Fatalf("expected only %s invoked, got %v", wantAgent, gotCalls)
		}
	}

	checkCase(store.Topic{Title: "无统筹多猫"}, "@codex @gemini 先看一眼", "补一句不带提及", "codex")
	checkCase(store.Topic{Title: "有统筹多猫", LeadAgentID: "claude"}, "@codex @gemini 讨论下方案", "请收口", "claude")
}

func TestSanitizeTopicTitle(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   \n  ", ""},
		{"新话题", ""},
		{"未命名话题", ""},
		{"  「话题标题自动命名」\n第二行忽略 ", "话题标题自动命名"},
		{"**Fix   login\tbug**", "Fix login bug"},
		{strings.Repeat("字", 40), strings.Repeat("字", 36) + "…"},
	}
	for _, tc := range cases {
		if got := sanitizeTopicTitle(tc.in); got != tc.want {
			t.Fatalf("sanitizeTopicTitle(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestAutoTopicTitleLifecycleAndManualLock(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var prompts []string
	turn := 0
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		turn++
		curTurn := turn
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch curTurn {
		case 1:
			if _, applied, err := eng.SetTopicTitle(context.Background(), topicID, req.AgentID, "排查登录接口报错"); err != nil || !applied {
				t.Errorf("turn 1 SetTopicTitle failed: applied=%v err=%v", applied, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "我先帮你查一下。"})
		case 2:
			if _, applied, err := eng.SetTopicTitle(context.Background(), topicID, req.AgentID, "重构 OAuth 鉴权流程"); err != nil || !applied {
				t.Errorf("turn 2 SetTopicTitle failed: applied=%v err=%v", applied, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已切到 OAuth 改造。"})
		case 3:
			if _, _, err := eng.SetTopicTitle(context.Background(), topicID, req.AgentID, "DM 不该改标题"); err == nil {
				t.Errorf("turn 3 DM SetTopicTitle should be rejected")
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "DM 回复。"})
		default:
			if _, applied, err := eng.SetTopicTitle(context.Background(), topicID, req.AgentID, "不该覆盖手动标题"); err != nil || applied {
				t.Errorf("turn 4 SetTopicTitle should be ignored after manual lock: applied=%v err=%v", applied, err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已处理。"})
		}
		emit(runtime.Event{Kind: runtime.EventDone})
	})

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "")
	topicID = tp.ID
	if tp.Title != "新话题" || tp.TitleSource != store.TitleSourceAuto {
		t.Fatalf("expected auto default topic title, got %+v", tp)
	}

	mustPostWait(t, eng, tp.ID, "@claude 帮我看看这个报错")
	if after1 := mustGetTopic(t, st, tp.ID); after1.Title != "排查登录接口报错" || after1.TitleSource != store.TitleSourceAgent {
		t.Fatalf("expected agent-set title after turn 1, got title=%q source=%q", after1.Title, after1.TitleSource)
	}

	mustPostWait(t, eng, tp.ID, "@claude 我们干脆把 OAuth 鉴权整套重构吧")
	if after2 := mustGetTopic(t, st, tp.ID); after2.Title != "重构 OAuth 鉴权流程" || after2.TitleSource != store.TitleSourceAgent {
		t.Fatalf("expected refreshed title after turn 2, got title=%q source=%q", after2.Title, after2.TitleSource)
	}

	if _, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "私聊对一下细节",
	}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	afterDM := mustGetTopic(t, st, tp.ID)
	if afterDM.Title != "重构 OAuth 鉴权流程" {
		t.Fatalf("DM turn must not alter topic title, got %q", afterDM.Title)
	}

	afterDM.Title = "人类定名"
	afterDM.TitleSource = store.TitleSourceManual
	if _, err := st.UpdateTopic(ctx, afterDM); err != nil {
		t.Fatal(err)
	}
	mustPostWait(t, eng, tp.ID, "@claude 继续")
	if after3 := mustGetTopic(t, st, tp.ID); after3.Title != "人类定名" || after3.TitleSource != store.TitleSourceManual {
		t.Fatalf("manual title must stay locked, got title=%q source=%q", after3.Title, after3.TitleSource)
	}

	mu.Lock()
	gotPrompts := append([]string(nil), prompts...)
	mu.Unlock()
	if len(gotPrompts) != 4 {
		t.Fatalf("expected 4 prompts recorded, got %d", len(gotPrompts))
	}
	if !strings.Contains(gotPrompts[0], "（自动占位）") {
		t.Fatalf("expected turn 1 prompt to contain auto placeholder hint, got:\n%s", gotPrompts[0])
	}
	if strings.Contains(gotPrompts[1], "[话题标题]") {
		t.Fatalf("expected turn 2 prompt to omit topic title hint once already named, got:\n%s", gotPrompts[1])
	}
	if strings.Contains(gotPrompts[2], "[话题标题]") || strings.Contains(gotPrompts[3], "[话题标题]") {
		t.Fatalf("expected DM/locked prompts to omit topic title hint:\nDM=%s\nLocked=%s", gotPrompts[2], gotPrompts[3])
	}
}

func TestHumanMidTurnSteerSealsSegmentAndContinuesAfterInterjection(t *testing.T) {
	t.Parallel()
	firstTextEmitted, dmSent := make(chan struct{}), make(chan struct{})
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "🚀 已推送分支。"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Bash", ToolInput: `{"command":"git push"}`})
			exit0 := 0
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "Bash", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
			close(firstTextEmitted)

			var gotHuman, gotDM bool
			deadline := time.After(3 * time.Second)
			for !gotHuman || !gotDM {
				select {
				case s := <-steerCh:
					if strings.Contains(s, "顺便更新 README") {
						gotHuman = true
					}
					if strings.Contains(s, "私聊对齐") {
						gotDM = true
					}
				case <-deadline:
					emit(runtime.Event{Kind: runtime.EventError, Err: "timed out waiting for steers"})
					return
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已顺便更新 README。"})
			return
		}
		if req.AgentID == "codex" {
			<-firstTextEmitted
			res, err := engRef.SendPeerDM(ctx, PeerDMInput{
				TopicID: topicID, FromAgentID: "codex", ToAgentID: "claude", Content: "私聊对齐：不用改 CHANGELOG",
			})
			if err != nil || res.Delivered != "steered" {
				emit(runtime.Event{Kind: runtime.EventError, Err: "dm steer failed"})
				return
			}
			close(dmSent)
		}
	})
	engRef = eng

	tp := mustTopicTitle(t, st, "插话时间线测试")
	topicID = tp.ID
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	mustPost(t, eng, tp.ID, "@claude @codex 开始干活")
	<-firstTextEmitted
	waitForAgentSSE(t, evCh, "tool_event", "claude")
	waitForAgentSSE(t, evCh, "tool_event", "claude")
	<-dmSent

	steerRes := mustPostInput(t, eng, PostInput{TopicID: tp.ID, SenderName: "政东", Content: "@claude 顺便更新 README"})
	eng.Wait()

	var claudeMsgs []store.Message
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.Channel != store.ChannelDM && m.SenderType == store.SenderAgent && m.AgentID == "claude" {
			claudeMsgs = append(claudeMsgs, m)
		}
	}
	if len(claudeMsgs) != 2 {
		t.Fatalf("expected 2 claude public segments (sealed before steer + continuation after steer), got %d: %+v", len(claudeMsgs), claudeMsgs)
	}
	seg1, seg2 := claudeMsgs[0], claudeMsgs[1]
	if seg1.Content != "🚀 已推送分支。" || seg1.Status != store.StatusComplete || seg2.Content != "已顺便更新 README。" || seg2.Status != store.StatusComplete {
		t.Fatalf("unexpected segments: seg1=%+v seg2=%+v", seg1, seg2)
	}
	if !(seg1.Seq < steerRes.Message.Seq && steerRes.Message.Seq < seg2.Seq) || seg2.TriggerMessageID != steerRes.Message.ID {
		t.Fatalf("unexpected segment seq/trigger: seg1=%d steer=%d seg2=%d trig=%s", seg1.Seq, steerRes.Message.Seq, seg2.Seq, seg2.TriggerMessageID)
	}
	for _, m := range claudeMsgs {
		for _, ev := range m.ToolEvents {
			if ev.Type == "steer" {
				t.Fatalf("segmented timeline must not emit redundant steer ToolEvents: %+v", ev)
			}
			if strings.Contains(ev.Output, "私聊对齐") {
				t.Fatalf("quiet peer DM must never leak into public ToolEvents: %+v", ev)
			}
		}
	}
}

func TestConcurrentPublicInterjectionSplitsRunningAgentInPlace(t *testing.T) {
	t.Parallel()
	claudeSeg1Ready, releaseClaudeSeg2 := make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var claudeTurn2Prompt string
	claudeCalls := 0

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "前半段进展"})
				emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t-pending", ToolName: "Bash", ToolInput: `{"command":"sleep 1"}`})
				close(claudeSeg1Ready)
				<-releaseClaudeSeg2
				exit0 := 0
				emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t-pending", ToolName: "Bash", ToolOutput: "ok", ToolStatus: "ok", ToolExitCode: &exit0})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "后半段结论"})
			} else {
				mu.Lock()
				claudeTurn2Prompt = req.Prompt
				mu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第二轮已看到插话"})
			}
		case "codex":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Codex 插话回复"})
		}
	})

	tp := mustTopicTitle(t, st, "并发旁路分段测试")
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	u1 := mustPost(t, eng, tp.ID, "@claude 开始长任务")
	<-claudeSeg1Ready
	waitForAgentSSE(t, evCh, "tool_event", "claude")

	u2 := mustPost(t, eng, tp.ID, "@codex 旁路问一句")
	waitAgentComplete(t, st, tp.ID, "codex")

	close(releaseClaudeSeg2)
	eng.Wait()

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 5 {
		t.Fatalf("expected 5 messages, got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].ID != u1.Message.ID || msgs[1].AgentID != "claude" || msgs[2].ID != u2.Message.ID || msgs[3].AgentID != "codex" || msgs[4].AgentID != "claude" {
		t.Fatalf("unexpected order: [%s, %s, %s, %s, %s]",
			msgs[0].SenderType, msgs[1].AgentID, msgs[2].SenderType, msgs[3].AgentID, msgs[4].AgentID)
	}
	seg1, seg2 := msgs[1], msgs[4]
	if seg1.Content != "前半段进展" || len(seg1.ToolEvents) != 2 {
		t.Fatalf("expected seg1 to retain pre-output and paired tool_result, got content=%q tools=%+v", seg1.Content, seg1.ToolEvents)
	}
	if seg2.Content != "后半段结论" || seg2.TriggerMessageID != seg1.ID {
		t.Fatalf("expected seg2 continuation referencing seg1(%s), got content=%q trig=%s", seg1.ID, seg2.Content, seg2.TriggerMessageID)
	}

	mustPostWait(t, eng, tp.ID, "@claude 下一步")
	mu.Lock()
	gotPrompt := claudeTurn2Prompt
	mu.Unlock()
	if !strings.Contains(gotPrompt, "旁路问一句") || !strings.Contains(gotPrompt, "Codex 插话回复") {
		t.Fatalf("expected turn 2 prompt to include concurrent u2 and codex reply, got:\n%s", gotPrompt)
	}
}

func TestConcurrentPublicInterjectionPreservesCompletedPreOutput(t *testing.T) {
	t.Parallel()
	claudePreDone, releaseClaudeExit := make(chan struct{}), make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		if req.AgentID == "claude" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "14:25 的输出"})
			close(claudePreDone)
			<-releaseClaudeExit
			return
		}
		if req.AgentID == "codex" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "14:51 的回复"})
		}
	})

	tp := mustTopicTitle(t, st, "前段输出不瞬移")
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	u1 := mustPost(t, eng, tp.ID, "@claude 先跑")
	<-claudePreDone
	waitForAgentSSE(t, evCh, "delta", "claude")

	u2 := mustPost(t, eng, tp.ID, "@codex 你来说")
	waitAgentComplete(t, st, tp.ID, "codex")

	close(releaseClaudeExit)
	eng.Wait()

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 4 {
		t.Fatalf("expected 4 messages, got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].ID != u1.Message.ID || msgs[1].AgentID != "claude" || msgs[2].ID != u2.Message.ID || msgs[3].AgentID != "codex" {
		t.Fatalf("expected claude to stay anchored before u2, got [%s, %s, %s, %s]",
			msgs[0].SenderType, msgs[1].AgentID, msgs[2].SenderType, msgs[3].AgentID)
	}
}

func TestClowderActionTextBlocksArePlainProse(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		emit(runtime.Event{
			Kind: runtime.EventTextDelta,
			Text: "协议说明：正文里的 ```clowder-action` 或代码块不再触发动作。\n\n```clowder-action\n{\"action\":\"handoff\",\"targets\":[\"codex\"],\"title\":\"不应生效\"}\n```\n\n后续正文完整保留。",
		})
	})

	tp := mustTopicTitle(t, st, "纯正文验证")
	mustPostWait(t, eng, tp.ID, "@claude 说明一下")

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 1 || gotCalls[0] != "claude" {
		t.Fatalf("expected inline/fenced clowder-action text NOT to trigger handoff, got calls=%v", gotCalls)
	}
	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 2 || !strings.Contains(msgs[1].Content, "```clowder-action") || !strings.Contains(msgs[1].Content, "后续正文完整保留。") {
		t.Fatalf("expected message prose preserved verbatim, got %+v", msgs)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Title != "纯正文验证" {
		t.Fatalf("expected title untouched by text block, got %q", tpAfter.Title)
	}
}

func TestQueueHandoffMidTurnAndLoop(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var calls []string
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		step := len(calls)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		switch {
		case req.AgentID == "claude" && step == 1:
			if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "审校改动", Title: "双猫接力验证",
			}); err != nil {
				t.Errorf("QueueHandoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一轮实验方案已写完。"})
		case req.AgentID == "codex" && step == 2:
			if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topicID, FromAgentID: "codex", Targets: []string{"claude"}, Goal: "按审校意见跑第二轮",
			}); err != nil {
				t.Errorf("QueueHandoff back failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已抓出两条问题，退回继续改。"})
		default:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "全部核验通过，收口。"})
		}
	})

	tp := mustTopicTitle(t, st, "新话题")
	topicID = tp.ID

	if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
		TopicID: tp.ID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "invalid",
	}); err == nil {
		t.Fatal("expected QueueHandoff outside active turn to fail")
	}

	mustPostWait(t, eng, tp.ID, "@claude 开始协作")

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 3 || gotCalls[0] != "claude" || gotCalls[1] != "codex" || gotCalls[2] != "claude" {
		t.Fatalf("expected claude -> codex -> claude loop, got %v", gotCalls)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Title != "双猫接力验证" {
		t.Fatalf("expected title preserved from handoff CLI flag, got %q", tpAfter.Title)
	}
	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 4 {
		t.Fatalf("expected 4 messages (user + 3 agent turns), got %d", len(msgs))
	}
	if msgs[1].Action == nil || msgs[1].Action.Action != "handoff" || msgs[1].Action.Targets[0] != "codex" {
		t.Fatalf("expected claude turn to persist handoff action, got %+v", msgs[1].Action)
	}
	if msgs[2].Action == nil || msgs[2].Action.Action != "handoff" || msgs[2].Action.Targets[0] != "claude" {
		t.Fatalf("expected codex turn to persist handoff action, got %+v", msgs[2].Action)
	}
}

func TestSteerPreservesSealedSegmentHandoffOnEmptyTail(t *testing.T) {
	t.Parallel()
	claudePreDone, releaseClaudeExit := make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var calls []string
	var engRef *Engine
	var topicID string

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		calls = append(calls, req.AgentID)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-" + req.AgentID})
		if req.AgentID == "claude" {
			if _, err := engRef.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "复核",
			}); err != nil {
				t.Errorf("QueueHandoff failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成。"})
			close(claudePreDone)
			<-steerCh
			<-releaseClaudeExit
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已接手复核。"})
	})
	engRef = eng

	tp := mustTopicTitle(t, st, "分段保留交接")
	topicID = tp.ID
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	mustPost(t, eng, tp.ID, "@claude 开始")
	<-claudePreDone
	waitForAgentSSE(t, evCh, "delta", "claude")

	mustPost(t, eng, tp.ID, "顺便注意边界")
	close(releaseClaudeExit)
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 2 || gotCalls[0] != "claude" || gotCalls[1] != "codex" {
		t.Fatalf("expected codex woken by preserved segment handoff, got %v", gotCalls)
	}
}

func TestAntigravityQueuesUserAndDMWithoutPrematureSeen(t *testing.T) {
	t.Parallel()
	testAntigravityBusyDM(t, "1.4.0")
}

func TestAntigravitySteersBusyDM(t *testing.T) {
	t.Parallel()
	testAntigravityBusyDM(t, "1.6.1")
}

func testAntigravityBusyDM(t *testing.T, version string) {
	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake agy binary")
	}
	dir := t.TempDir()
	fakeAgy := filepath.Join(dir, "agy")
	startedFile := filepath.Join(dir, "turn1.started")
	gateFile := filepath.Join(dir, "turn1.release")

	script := fmt.Sprintf(`#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server","version":"%s"},"agentCapabilities":{"loadSession":true,"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"sessionId":"conv-agy-1","models":{"currentModelId":"gemini-helium","availableModels":[{"modelId":"gemini-helium"}]}}}\n' "$id"
      ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"sessionId":"conv-agy-1","models":{"currentModelId":"gemini-helium","availableModels":[{"modelId":"gemini-helium"}]}}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      if [ ! -f %q ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"conv-agy-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"first-turn"}}}}\n'
        touch %q
        while [ ! -f %q ]; do
          sleep 0.02
        done
        printf '{"jsonrpc":"2.0","id":%%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      else
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"conv-agy-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"resumed-turn"}}}}\n'
        printf '{"jsonrpc":"2.0","id":%%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      fi
      ;;
  esac
done
`, version, startedFile, startedFile, gateFile)
	if err := os.WriteFile(fakeAgy, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	st := openTestStore(t, filepath.Join(dir, "agy-queue.db"))
	seedAgents(t, st,
		store.Agent{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Aliases: []string{"antigravity"}, Available: true},
		store.Agent{ID: "codex", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Aliases: []string{"codex"}, Available: true},
	)

	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", &runtime.AntigravityRunner{Binary: fakeAgy})
	eng := New(st, reg)
	t.Cleanup(func() { _ = os.WriteFile(gateFile, nil, 0600); eng.Wait() })
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", "/tmp/test-clowder.db")

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "斑斑私聊排队与人类插话打断")
	mustPost(t, eng, tp.ID, "@斑斑 先跑第一轮")
	waitUntil(t, 3*time.Second, func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	}, "fake agy turn 1 to start")

	dmRes, err := eng.SendPeerDM(ctx, PeerDMInput{
		TopicID: tp.ID, FromAgentID: "codex", ToAgentID: "antigravity", Content: "本地实测更快，先看状态",
	})
	if err != nil {
		t.Fatalf("send peer dm: %v", err)
	}
	if version == "1.6.1" {
		if dmRes.Delivered != "steered" {
			t.Fatalf("DM delivery: %s", dmRes.Delivered)
		}
		if err := os.WriteFile(gateFile, nil, 0600); err != nil {
			t.Fatal(err)
		}
		eng.Wait()
		for _, m := range mustMessages(t, st, tp.ID) {
			if m.AgentID == "antigravity" && strings.Contains(m.Content, "first-turn") && m.Status == store.StatusComplete {
				return
			}
		}
		t.Fatalf("first turn did not complete")
	}
	if dmRes.Delivered != "queued" {
		t.Fatalf("expected antigravity DM to queue instead of steering, got %q", dmRes.Delivered)
	}

	seenBeforeExit, err := st.ListSeenMessageIDs(ctx, tp.ID, "antigravity")
	if err != nil || seenBeforeExit[dmRes.Message.ID] {
		t.Fatalf("expected queued DM NOT marked seen before turn 1 ends, got %+v err=%v", seenBeforeExit, err)
	}

	u2 := mustPost(t, eng, tp.ID, "@斑斑 别等了，直接改用新方案")
	if len(u2.Routing.InterruptedAgentIDs) != 1 || u2.Routing.InterruptedAgentIDs[0] != "antigravity" || !strings.Contains(u2.Message.RoutingNote, "已打断 斑斑") {
		t.Fatalf("expected antigravity interrupt routing, got routing=%+v note=%q", u2.Routing, u2.Message.RoutingNote)
	}

	waitDone := make(chan struct{})
	go func() {
		eng.Wait()
		close(waitDone)
	}()
	waitSignalTimeout(t, waitDone, 6*time.Second, "timed out waiting for interrupted turn1 and replacement turns to finish")

	var agyPublic, agyDM []store.Message
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.AgentID != "antigravity" {
			continue
		}
		if m.Channel == store.ChannelDM {
			agyDM = append(agyDM, m)
		} else {
			agyPublic = append(agyPublic, m)
		}
	}
	if len(agyPublic) != 2 || agyPublic[0].Status != store.StatusInterrupted || agyPublic[0].Content != "first-turn" ||
		agyPublic[1].Status != store.StatusComplete || agyPublic[1].Content != "resumed-turn" {
		t.Fatalf("unexpected agy public replies: %+v", agyPublic)
	}
	if len(agyDM) != 1 || agyDM[0].Content != "resumed-turn" {
		t.Fatalf("expected queued DM to still run after prioritized human replacement, got %+v", agyDM)
	}
	seenAfter, err := st.ListSeenMessageIDs(ctx, tp.ID, "antigravity")
	if err != nil || !seenAfter[dmRes.Message.ID] || !seenAfter[u2.Message.ID] {
		t.Fatalf("expected DM and replacement user message marked seen after processing, got %+v err=%v", seenAfter, err)
	}
}

func TestConcurrentStreamingAgentsDoNotFragmentEachOther(t *testing.T) {
	t.Parallel()
	claudeTurn1, codexTurn1, claudeTurn2 := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var stRef *store.Store
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-" + req.AgentID})
		switch req.AgentID {
		case "claude":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一段："})
			close(claudeTurn1)
			<-codexTurn1
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第二段："})
			close(claudeTurn2)
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				msgs, _ := stRef.ListMessages(context.Background(), topicID, 0)
				codexCompleted := false
				for _, m := range msgs {
					if m.SenderType == store.SenderAgent && m.AgentID == "codex" && m.Status == store.StatusComplete {
						codexCompleted = true
						break
					}
				}
				if codexCompleted {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收尾结论。"})
		case "codex":
			<-claudeTurn1
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A1|"})
			close(codexTurn1)
			<-claudeTurn2
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A2|"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A3"})
		}
	})
	stRef = st

	tp := mustTopicTitle(t, st, "双猫并发不碎片化")
	topicID = tp.ID
	u1 := mustPostWait(t, eng, tp.ID, "@claude @codex 各自同步结论")

	msgs := mustMessages(t, st, tp.ID)
	if len(msgs) != 3 || msgs[0].ID != u1.Message.ID {
		t.Fatalf("expected 3 public messages starting with u1, got %d: %+v", len(msgs), msgs)
	}
	byAgent := map[string]store.Message{}
	for _, m := range msgs[1:] {
		byAgent[m.AgentID] = m
	}
	if byAgent["claude"].Content != "第一段：第二段：收尾结论。" || byAgent["codex"].Content != "A1|A2|A3" {
		t.Fatalf("unexpected unfragmented replies: claude=%q codex=%q", byAgent["claude"].Content, byAgent["codex"].Content)
	}
}

func TestTopicAgentEffortOverrideAndCodexStickyReset(t *testing.T) {
	t.Parallel()
	st := openTestStore(t, filepath.Join(t.TempDir(), "effort-engine.db"))
	seedAgents(t, st,
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "codex", Model: "gpt-6.3-astra", Available: true},
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "high", Available: true},
	)

	var mu sync.Mutex
	var gotEfforts []string
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		gotEfforts = append(gotEfforts, req.AgentID+":"+req.ReasoningEffort)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "thr-" + req.AgentID})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	reg.Register("codex", mock)

	eng := New(st, reg)
	eng.SetDefaultEffortLookup(func(_ context.Context, adapter, model string) string {
		if adapter == "codex" && model == "gpt-6.3-astra" {
			return "medium"
		}
		return ""
	})

	tpA := mustTopic(t, st, store.Topic{Title: "长实验", AgentEfforts: map[string]string{"codex": "persistent"}})
	tpB := mustTopicTitle(t, st, "普通话题")

	mustPostWait(t, eng, tpA.ID, "@codex 跑实验")
	mustPostWait(t, eng, tpB.ID, "@codex @claude 普通讨论")

	tpA.AgentEfforts = map[string]string{}
	if _, err := st.UpdateTopic(context.Background(), tpA); err != nil {
		t.Fatalf("clear topic A effort: %v", err)
	}
	mustPostWait(t, eng, tpA.ID, "@codex 恢复默认再跑一次")
	mustPostWait(t, eng, tpA.ID, "@codex 再聊一句")

	mu.Lock()
	defer mu.Unlock()
	if len(gotEfforts) != 5 || gotEfforts[0] != "codex:persistent" {
		t.Fatalf("unexpected gotEfforts: %v", gotEfforts)
	}
	bSet := map[string]bool{gotEfforts[1]: true, gotEfforts[2]: true}
	if !bSet["codex:"] || !bSet["claude:high"] {
		t.Fatalf("topic B concurrent efforts = %v, want codex: and claude:high", gotEfforts[1:3])
	}
	if gotEfforts[3] != "codex:medium" || gotEfforts[4] != "codex:" {
		t.Fatalf("unexpected sticky reset sequence: %v", gotEfforts)
	}
}

func TestHumanInterjectionInterruptsDuringStartupAndPreservesEndless(t *testing.T) {
	t.Parallel()
	st := openTestStore(t, filepath.Join(t.TempDir(), "startup-interrupt.db"))
	seedAgents(t, st, store.Agent{
		ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Aliases: []string{"antigravity"}, Available: true,
	})

	var mu sync.Mutex
	var prompts []string
	turn1Entered, turn1Block, turn2Done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var turn2Once sync.Once

	mockAgy := &runtime.MockRunner{
		BeforeRun: func(req runtime.RunRequest) error {
			mu.Lock()
			idx := len(prompts)
			prompts = append(prompts, req.Prompt)
			mu.Unlock()
			if idx == 0 {
				close(turn1Entered)
				<-turn1Block
			}
			return nil
		},
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			count := len(prompts)
			mu.Unlock()
			if count == 1 {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-replace-1"})
				<-runCtx.Done()
				return
			}
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-replace-2"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "replaced-ok"})
			turn2Once.Do(func() { close(turn2Done) })
		},
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("antigravity", mockAgy)
	eng := New(st, reg)
	eng.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 200*time.Millisecond, 5*time.Millisecond, 3)

	tp := mustTopic(t, st, store.Topic{Title: "启动中隐式插话", EndlessMode: true, LeadAgentID: "antigravity"})
	mustPost(t, eng, tp.ID, "@斑斑 先开始")
	<-turn1Entered

	go func() {
		time.Sleep(50 * time.Millisecond)
		close(turn1Block)
	}()
	u2 := mustPost(t, eng, tp.ID, "等下，直接按 B 方案来")
	if u2.Routing.Layer != "layer1_steer" || len(u2.Routing.InterruptedAgentIDs) != 1 || u2.Routing.InterruptedAgentIDs[0] != "antigravity" {
		t.Fatalf("expected layer1_steer interrupt for antigravity, got %+v", u2.Routing)
	}
	waitSignalTimeout(t, turn2Done, 6*time.Second, "timed out waiting for startup interrupt & replacement")

	if freshTP := mustGetTopic(t, st, tp.ID); !freshTP.EndlessMode {
		t.Fatalf("expected EndlessMode preserved across interrupt-and-replace")
	}
	eng.Cancel(tp.ID, "")
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(prompts) < 2 || !strings.Contains(prompts[1], "先开始") || !strings.Contains(prompts[1], "直接按 B 方案来") {
		t.Fatalf("unexpected replacement prompts: %q", prompts)
	}
}

func TestFastNoticeOncePerSession(t *testing.T) {
	t.Parallel()
	observed := "priority"
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.CodexServiceTier != "priority" {
			t.Error(req.CodexServiceTier)
		}
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "thread", ServiceTier: &observed})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	ctx := t.Context()
	a, err := st.GetAgent(ctx, "codex")
	if err != nil {
		t.Fatal(err)
	}
	a.CodexServiceTier = "priority"
	if _, err := st.UpdateAgent(ctx, a); err != nil {
		t.Fatal(err)
	}
	tp := mustTopicTitle(t, st, "fast")
	mustPostWait(t, eng, tp.ID, "@codex hello")
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem {
			t.Fatal("unexpected notice for active Fast")
		}
	}
	observed = "default"
	for range 2 {
		mustPostWait(t, eng, tp.ID, "@codex hello")
	}
	notices := 0
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem {
			notices++
		}
	}
	if notices != 1 {
		t.Fatalf("system notices: %d", notices)
	}
}

func TestClaudeCacheTTLForwardedToRunner(t *testing.T) {
	t.Parallel()
	var gotTTL string
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		gotTTL = req.ClaudeCacheTTL
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	ctx := t.Context()
	a, err := st.GetAgent(ctx, "claude")
	if err != nil {
		t.Fatal(err)
	}
	a.ClaudeCacheTTL = "1h"
	if _, err := st.UpdateAgent(ctx, a); err != nil {
		t.Fatal(err)
	}
	tp := mustTopicTitle(t, st, "cache-ttl")
	mustPostWait(t, eng, tp.ID, "@claude hi")
	if gotTTL != "1h" {
		t.Fatalf("RunRequest.ClaudeCacheTTL = %q, want %q", gotTTL, "1h")
	}
}

func TestWorkRefsOnlyMessageIncludedInPromptAndEndlessTrigger(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var seenPromptMu sync.Mutex
	var seenPrompts []string
	var stRef *store.Store
	var topicID string
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		seenPromptMu.Lock()
		seenPrompts = append(seenPrompts, req.Prompt)
		seenPromptMu.Unlock()
		if stRef != nil && topicID != "" {
			_, _ = stRef.SetTopicEndlessMode(ctx, topicID, false)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	stRef = st
	tp := mustTopic(t, st, store.Topic{Title: "WorkRefs Prompt & Endless", LeadAgentID: "claude", EndlessMode: true})
	topicID = tp.ID
	workMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderSystem, SenderName: "砚砚", AgentID: "codex",
		WorkRefs: []store.WorkCardRef{
			{WorkID: "wk-1", Slug: "proto-a", Title: "原型 A", Kind: store.WorkKindHTML, Version: 1, FileName: "a.html"},
			{WorkID: "wk-2", Slug: "proto-b", Title: "原型 B", Kind: store.WorkKindHTML, Version: 2, FileName: "b.html"},
		},
		Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	gotTrig, ok := eng.latestPublicTrigger(ctx, tp.ID)
	if !ok || gotTrig.ID != workMsg.ID {
		t.Fatalf("expected latestPublicTrigger to return work-only message %s, got ok=%v msg=%+v", workMsg.ID, ok, gotTrig)
	}

	self := store.Agent{ID: "claude", Name: "claude", DisplayName: "宪宪"}
	agentNames := map[string]string{"claude": "宪宪", "codex": "砚砚"}
	trig := store.Message{ID: "m-next", Seq: 2, SenderType: store.SenderUser, Content: "点评下", CreatedAt: time.Now().UTC()}
	for _, res := range []TurnPromptResult{
		testBuildTurnPrompt(self, agentNames, []store.Message{workMsg}, nil, false, trig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil),
		testBuildTurnPrompt(self, agentNames, []store.Message{workMsg}, nil, false, gotTrig, false, "", maxHistoryRunes, maxPerMsgRunes, i18n.LocaleZhCN, nil),
	} {
		if !strings.Contains(res.Prompt, "[发布作品：原型 A（slug=proto-a, v1）]") || !strings.Contains(res.Prompt, "[发布作品：原型 B（slug=proto-b, v2）]") {
			t.Fatalf("expected prompt to include all WorkRefs lines, got:\n%s", res.Prompt)
		}
	}

	if started, err := eng.StartEndlessTopic(ctx, tp.ID); err != nil || !started {
		t.Fatalf("expected StartEndlessTopic to schedule a round, got started=%v err=%v", started, err)
	}
	eng.Wait()

	seenPromptMu.Lock()
	prompts := append([]string(nil), seenPrompts...)
	seenPromptMu.Unlock()
	if len(prompts) == 0 || !strings.Contains(prompts[0], "proto-a") || !strings.Contains(prompts[0], "proto-b") {
		t.Fatalf("expected StartEndlessTopic runner prompt to include proto-a and proto-b, got: %+v", prompts)
	}
}

func TestSteerEmptySplitTailRecoversUnansweredHumanSteer(t *testing.T) {
	t.Parallel()
	turn1Emitted, releaseTurn1 := make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var prompts []string
	var turnCount int

	eng, st := setupSteerTestEngine(t, func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		mu.Lock()
		turnCount++
		turn := turnCount
		prompts = append(prompts, req.Prompt)
		mu.Unlock()

		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-recover-1"})
		if turn == 1 {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "第一轮先完成了。"})
			close(turn1Emitted)
			<-steerCh
			<-steerCh
			<-releaseTurn1
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已补回两条插话的答复。"})
	})

	tp := mustTopicTitle(t, st, "收尾插话自动续跑")
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	mustPost(t, eng, tp.ID, "@claude 开始做任务")
	<-turn1Emitted
	waitForAgentSSE(t, evCh, "delta", "claude")

	steer1 := mustPost(t, eng, tp.ID, "插话A：补充条件一")
	steer2 := mustPost(t, eng, tp.ID, "插话B：再确认一下结论")
	if len(steer1.Routing.SteeredAgentIDs) != 1 || len(steer2.Routing.SteeredAgentIDs) != 1 {
		t.Fatalf("expected both messages steered, got %+v / %+v", steer1.Routing, steer2.Routing)
	}
	close(releaseTurn1)
	eng.Wait()

	mu.Lock()
	gotTurns, gotPrompts := turnCount, append([]string(nil), prompts...)
	mu.Unlock()
	if gotTurns != 2 || !strings.Contains(gotPrompts[1], "插话A：补充条件一") || !strings.Contains(gotPrompts[1], "插话B：再确认一下结论") {
		t.Fatalf("unexpected recovery turn: count=%d prompts=%+v", gotTurns, gotPrompts)
	}

	var agentReplies []store.Message
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderAgent && m.Channel == store.ChannelPublic {
			agentReplies = append(agentReplies, m)
		}
	}
	if len(agentReplies) != 2 || agentReplies[0].Content != "第一轮先完成了。" || agentReplies[1].Content != "已补回两条插话的答复。" {
		t.Fatalf("unexpected agent replies: %+v", agentReplies)
	}
	if agentReplies[1].Seq <= steer2.Message.Seq {
		t.Fatalf("expected recovery reply seq(%d) > steer2 seq(%d)", agentReplies[1].Seq, steer2.Message.Seq)
	}
}

func TestEmptySplitTailDiscardPreservesHandoffReturnAndHooks(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	emitted, release := make(chan struct{}), make(chan struct{})
	var claudeReturned atomic.Bool
	var successCount atomic.Int32

	eng, st := setupSteerTestEngine(t, func(_ context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			claudeReturned.Store(true)
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已验收"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex已完成。"})
		close(emitted)
		<-steerCh
		<-release
	})
	eng.SetPublicTurnCompletedObserver(func(string) { successCount.Add(1) })

	tp := mustTopic(t, st, store.Topic{Title: "空尾丢弃保留回传", LeadAgentID: "claude"})
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	trig, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "claude", Content: "请codex处理", Status: store.StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"codex"}, mode: ModeExecute, trigger: trig, handoffGoal: "处理", thenNotify: "claude"}); err != nil {
		t.Fatal(err)
	}
	<-emitted
	waitForAgentSSE(t, evCh, "delta", "codex")

	// A non-human event steer right at EOF opens an empty split tail that must be discarded
	// without dropping turn-success hooks or the single-handoff --then return to claude.
	if _, err := eng.IngestEvent(ctx, EventInput{SourceID: "ci", DefaultTopicID: tp.ID, DefaultTargets: []string{"codex"}, Body: "ci-ping", Mode: store.EventModeWake}); err != nil {
		t.Fatal(err)
	}
	close(release)
	eng.Wait()

	if !claudeReturned.Load() {
		t.Fatal("expected single-handoff --then return to claude after empty split tail discard")
	}
	if successCount.Load() != 2 {
		t.Fatalf("expected turn success hook for both codex (discarded empty tail) and claude, got %d", successCount.Load())
	}
}
