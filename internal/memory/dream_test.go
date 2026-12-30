package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestExtractContextAwareUpdateIsolationOptimisticLockAndRollback(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	projA := Actor{Agent: "cat-a", Project: filepath.Join(dir, "pa")}
	projB := Actor{Agent: "cat-b", Project: filepath.Join(dir, "pb")}

	var gotUser string
	var onExtract func()
	var reply string
	comp := func(_ context.Context, _, _, user string) (string, error) {
		gotUser = user
		if onExtract != nil {
			onExtract()
		}
		return reply, nil
	}
	svc := openSvc(t, dir, WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "cat-a"})
	must(t, err == nil, "set config: %v", err)

	gRule := save(t, svc, projA, Input{Scope: ScopeGlobal, Kind: KindRule, Key: "pr.merge", Text: "他人 PR 审过后等确认再合"})
	aFact := save(t, svc, projA, Input{Scope: ScopeProject, Kind: KindFact, Text: "项目 A 默认跑单测"})
	bSecret := save(t, svc, projB, Input{Scope: ScopeProject, Kind: KindFact, Text: "项目 B 机密架构"})
	bAgent := save(t, svc, projB, Input{Scope: ScopeAgent, Kind: KindFact, Text: "cat-b 私有笔记"})
	forgotten := save(t, svc, projA, Input{Scope: ScopeProject, Kind: KindFact, Text: "禁止复活的旧规则"})
	must(t, svc.Forget(ctx, projA, forgotten.ID) == nil, "forget")

	// 1) Extract sees only visible rows (global + projA + cat-a), updates visible row,
	//    rejects cross-project forged update ID, secret text, and forgotten text.
	reply = fmt.Sprintf(`{
		"updates":[
			{"id":%q,"text":"他人 PR 审查 LGTM 且 CI 全绿直接合入","kind":"preference","key":"pr.merge"},
			{"id":%q,"text":"被越权篡改的 B 项目内容"},
			{"id":%q,"text":"禁止复活的旧规则"}
		],
		"facts":[
			{"text":"项目 A 新增端到端校验","kind":"fact"},
			{"text":"token: sk-live-secret123456","kind":"fact"}
		]
	}`, gRule.ID, bSecret.ID, aFact.ID)
	err = svc.handleTurn(ctx, svc.Store, comp, Event{
		Kind: "turn", AgentID: projA.Agent, Project: projA.Project, Channel: "public",
		UserText: "以后他人 PR 过了 LGTM 和 CI 就直接合",
	})
	must(t, err == nil, "handleTurn: %v", err)
	must(t, strings.Contains(gotUser, gRule.ID) && strings.Contains(gotUser, aFact.ID), "visible existing missing: %s", gotUser)
	must(t, !strings.Contains(gotUser, bSecret.ID) && !strings.Contains(gotUser, bAgent.ID) && !strings.Contains(gotUser, "项目 B 机密"), "cross-scope leak: %s", gotUser)

	gotG, err := svc.GetVisible(ctx, projA, gRule.ID)
	must(t, err == nil && gotG.Text == "他人 PR 审查 LGTM 且 CI 全绿直接合入" && gotG.Kind == KindPreference && gotG.Scope == ScopeGlobal, "updated global: %+v %v", gotG, err)
	gotA, err := svc.GetVisible(ctx, projA, aFact.ID)
	must(t, err == nil && gotA.Text == "项目 A 默认跑单测", "forgotten fence should block update: %+v %v", gotA, err)
	gotB, err := svc.GetVisible(ctx, projB, bSecret.ID)
	must(t, err == nil && gotB.Text == "项目 B 机密架构", "forged cross-project update mutated B: %+v %v", gotB, err)
	itemsA, _ := svc.ListItems(ctx, "端到端校验", ScopeProject)
	must(t, len(itemsA) == 1, "new fact not saved: %+v", itemsA)

	// Correction run recorded with before/after detail and clean rollback.
	runs, err := svc.ListDreams(ctx)
	must(t, err == nil && len(runs) == 1 && runs[0].Reason == "correction" && runs[0].RestorableCount == 1, "runs: %+v %v", runs, err)
	detail, err := svc.GetDreamDetail(ctx, runs[0].ID)
	must(t, err == nil && len(detail.Changes) == 1 && detail.Changes[0].Action == "update" && detail.Changes[0].Before != nil && detail.Changes[0].After.Text == "他人 PR 审查 LGTM 且 CI 全绿直接合入" && detail.Changes[0].Restorable, "detail: %+v %v", detail, err)
	rb, err := svc.RollbackDream(ctx, runs[0].ID)
	must(t, err == nil && rb.Restored == 1 && rb.Skipped == 0, "rollback update: %+v %v", rb, err)
	gotG, _ = svc.GetVisible(ctx, projA, gRule.ID)
	must(t, gotG.Text == "他人 PR 审过后等确认再合" && gotG.Kind == KindRule, "rollback did not restore original: %+v", gotG)

	// 2) Concurrent human edit during extraction skips the stale update via optimistic lock.
	onExtract = func() {
		onExtract = nil
		must(t, svc.UpdateItem(ctx, aFact.ID, "人类手动修订版", KindFact) == nil, "concurrent edit")
	}
	reply = fmt.Sprintf(`{"updates":[{"id":%q,"text":"过期提炼覆盖"}]}`, aFact.ID)
	err = svc.handleTurn(ctx, svc.Store, comp, Event{
		Kind: "turn", AgentID: projA.Agent, Project: projA.Project, Channel: "public",
		UserText: "项目 A 补充说明",
	})
	must(t, err == nil, "concurrent handleTurn: %v", err)
	gotA, _ = svc.GetVisible(ctx, projA, aFact.ID)
	must(t, gotA.Text == "人类手动修订版", "stale extract overwrote user edit: %+v", gotA)
}

func TestDreamSmallDBDirectPassCrossKindMergeCrossScopeAndRollback(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	var nowMs atomic.Int64
	nowMs.Store(10_000)
	var dreamCalls atomic.Int32
	var lastPrompt, reply string
	comp := func(_ context.Context, _, _, user string) (string, error) {
		dreamCalls.Add(1)
		lastPrompt = user
		return reply, nil
	}
	svc := openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Add(10)) }), WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{AgentID: "cat-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)

	projA := Actor{Agent: "cat-a", Project: filepath.Join(dir, "clowder-ai")}
	projB := Actor{Agent: "cat-a", Project: filepath.Join(dir, "other-repo")}

	// 1) Low lexical overlap Chinese paraphrases & cross-kind within same scope.
	m54 := save(t, svc, projA, Input{Scope: ScopeProject, Kind: KindFact, Text: "手机端对齐桌面能力：活记忆、定时和画像都要可编辑"})
	m55 := save(t, svc, projA, Input{Scope: ScopeProject, Kind: KindRule, Text: "移动端边界：主猫活记忆、定时任务与成员画像直改开关"})

	// 2) Three complementary global fragments to be merged into one refined row.
	g1 := save(t, svc, projA, Input{Scope: ScopeGlobal, Kind: KindPreference, Text: "写代码倾向先删多余分支再改主路径"})
	g2 := save(t, svc, projA, Input{Scope: ScopeGlobal, Kind: KindPreference, Text: "发现连续补丁时优先建立机制性防线"})
	g3 := save(t, svc, projA, Input{Scope: ScopeGlobal, Kind: KindRule, Text: "评审他人 PR 时传播做减法理念"})

	// 3) Cross-scope staleness: old agent plan superseded by newer global decision.
	oldPlan := save(t, svc, projA, Input{Scope: ScopeAgent, Kind: KindFact, Text: "计划一万元内购置家用独显台式机"})
	newGlobal := save(t, svc, projA, Input{Scope: ScopeGlobal, Kind: KindFact, Text: "因硬件涨价放弃攒 PC，改在 NAS 上运行 Windows 11"})

	// 4) Isolated project B row + newer project A row to verify illegal cross-scope proposals/merges are rejected.
	pBOld := save(t, svc, projB, Input{Scope: ScopeProject, Kind: KindFact, Text: "项目 B 使用端口 8081"})
	pANew := save(t, svc, projA, Input{Scope: ScopeProject, Kind: KindFact, Text: "项目 A 使用端口 8082"})

	// Build a single response containing valid + intentionally illegal operations.
	reply = fmt.Sprintf(`{
		"proposals":[
			{"older":%q,"newer":%q,"reason":"superseded"},
			{"older":%q,"newer":%q,"reason":"superseded"},
			{"older":%q,"newer":%q,"reason":"superseded"},
			{"older":%q,"newer":%q,"reason":"superseded"}
		],
		"merges":[
			{"sources":[%q,%q,%q],"text":"研发与评审坚持做减法：优先删冗余分支、建机制防补丁劣化","kind":"preference","key":"dev.subtraction"},
			{"sources":[%q,%q],"text":"试图把项目 A 与全局混并","kind":"fact"}
		]
	}`,
		m54.ID, m55.ID, // valid: same project, cross-kind (fact -> rule)
		oldPlan.ID, newGlobal.ID, // valid: global supersedes older agent
		pBOld.ID, pANew.ID, // ILLEGAL: project A cannot supersede project B
		newGlobal.ID, pANew.ID, // ILLEGAL: project A cannot supersede global
		g1.ID, g2.ID, g3.ID, // valid: same global scope, cross-kind merge
		pANew.ID, newGlobal.ID, // ILLEGAL: cross-scope merge
	)

	runs, err := svc.Dream(ctx)
	must(t, err == nil && dreamCalls.Load() == 1 && len(runs) == 1, "single global pass expected: calls=%d runs=%+v err=%v", dreamCalls.Load(), runs, err)
	must(t, strings.Contains(lastPrompt, m54.ID) && strings.Contains(lastPrompt, oldPlan.ID) && strings.Contains(lastPrompt, pBOld.ID), "global pass missing rows")
	// Verify prompt anonymizes local paths & agent IDs (no raw filesystem path or agent ID leaked).
	must(t, strings.Contains(lastPrompt, `"project#1"`) && strings.Contains(lastPrompt, `"project#2"`) && strings.Contains(lastPrompt, `"agent#1"`),
		"expected anonymous owner labels in dream prompt: %s", lastPrompt)
	for _, rawOwner := range []string{dir, "clowder-ai", "other-repo", "cat-a"} {
		must(t, !strings.Contains(lastPrompt, rawOwner), "dream prompt leaked raw owner %q: %s", rawOwner, lastPrompt)
	}
	must(t, runs[0].Scope == "all" && strings.Contains(runs[0].Summary, "提纯合并 1 组") && strings.Contains(runs[0].Summary, "冲突消解 2 条"), "run summary/scope: %+v", runs[0])

	// Verify valid ops applied and illegal ops blocked.
	active, err := svc.ListItems(ctx, "", "")
	must(t, err == nil, "list active: %v", err)
	byID := map[string]ItemView{}
	for _, it := range active {
		byID[it.ID] = it
	}
	must(t, byID[m54.ID].ID == "" && byID[m55.ID].ID == m55.ID, "cross-kind supersede failed: %+v", byID)
	must(t, byID[oldPlan.ID].ID == "" && byID[newGlobal.ID].ID == newGlobal.ID, "global->agent supersede failed: %+v", byID)
	must(t, byID[pBOld.ID].ID == pBOld.ID && byID[pANew.ID].ID == pANew.ID, "illegal cross-project/global op not blocked: %+v", byID)
	must(t, byID[g1.ID].ID == "" && byID[g2.ID].ID == "" && byID[g3.ID].Text == "研发与评审坚持做减法：优先删冗余分支、建机制防补丁劣化" && byID[g3.ID].Kind == KindPreference, "merge failed: %+v", byID)

	// Verify FTS synced on merged text and archived sources removed from FTS.
	hits, err := svc.Search(ctx, projA, Query{Query: "减法 机制防补丁劣化"})
	must(t, err == nil && len(hits) == 1 && hits[0].ID == g3.ID, "FTS search merged row: %+v %v", hits, err)
	hits, err = svc.Search(ctx, projA, Query{Query: "家用独显台式机"})
	must(t, err == nil && len(hits) == 0, "archived agent row still searchable: %+v %v", hits, err)

	// Verify detail and ListDreams expose merge before/after + merged source->target + restorable counts.
	listed, err := svc.ListDreams(ctx)
	must(t, err == nil && len(listed) == 1 && listed[0].RestorableCount == 5, "listed dreams: %+v %v", listed, err)
	detail, err := svc.GetDreamDetail(ctx, runs[0].ID)
	must(t, err == nil && len(detail.Changes) == 5, "detail: %+v err=%v", detail, err)
	var sawMerge, sawMerged int
	for _, ch := range detail.Changes {
		must(t, ch.Restorable, "expected restorable: %+v", ch)
		if ch.Action == "merge" {
			sawMerge++
			must(t, ch.Before != nil && ch.Before.Text == g3.Text && ch.After.Text == "研发与评审坚持做减法：优先删冗余分支、建机制防补丁劣化", "merge detail: %+v", ch)
		}
		if ch.Action == "merged" {
			sawMerged++
			must(t, ch.Related != nil && ch.Related.ID == g3.ID, "merged related: %+v", ch)
		}
	}
	must(t, sawMerge == 1 && sawMerged == 2, "merge=%d merged=%d", sawMerge, sawMerged)

	// One-click rollback restores all 5 rows (including g3 back to original text + g1/g2 active).
	rb, err := svc.RollbackDream(ctx, runs[0].ID)
	must(t, err == nil && rb.Restored == 5 && rb.Skipped == 0 && rb.RolledBack, "rollback: %+v %v", rb, err)
	restored, err := svc.ListItems(ctx, "", "")
	must(t, err == nil && len(restored) == 9, "expected all 9 rows active after rollback, got %d", len(restored))
	gotG3, err := svc.GetVisible(ctx, projA, g3.ID)
	must(t, err == nil && gotG3.Text == g3.Text && gotG3.Kind == KindRule, "g3 not restored: %+v %v", gotG3, err)
}

func TestDreamMergeForgottenFenceAndConflictSafety(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	var svc *Service
	var onModel func()
	var reply string
	comp := func(_ context.Context, _, _, _ string) (string, error) {
		if onModel != nil {
			onModel()
		}
		return reply, nil
	}
	svc = openSvc(t, dir, WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{AgentID: "cat-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)

	dead := save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "已遗忘的合成文案"})
	must(t, svc.DeleteItem(ctx, dead.ID) == nil, "forget")
	m1 := save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "片段甲"})
	m2 := save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "片段乙"})

	// 1) Merge whose target text hits forgottenFence or contains a secret must abort the merge group (keep m1 & m2 active).
	reply = fmt.Sprintf(`{"merges":[{"sources":[%q,%q],"text":"已遗忘的合成文案","kind":"fact"},{"sources":[%q,%q],"text":"api key: sk-live-secret999999","kind":"fact"}]}`, m1.ID, m2.ID, m1.ID, m2.ID)
	runs, err := svc.Dream(ctx)
	must(t, err == nil && len(runs) == 0, "forgotten/secret merge should emit no empty run: %+v %v", runs, err)
	items, _ := svc.ListItems(ctx, "", ScopeGlobal)
	must(t, len(items) == 2, "sources archived despite fence/secret: %+v", items)

	// 2) Concurrent human edit to a merge source during model call rejects the whole pass with ErrDreamConflict.
	onModel = func() {
		onModel = nil
		must(t, svc.UpdateItem(ctx, m1.ID, "人类刚改过的片段甲", KindFact) == nil, "concurrent edit")
	}
	reply = fmt.Sprintf(`{"merges":[{"sources":[%q,%q],"text":"安全的新合成文案","kind":"fact"}]}`, m1.ID, m2.ID)
	_, err = svc.Dream(ctx)
	must(t, errors.Is(err, ErrDreamConflict), "expected ErrDreamConflict, got %v", err)
	gotM1, _ := svc.GetVisible(ctx, Actor{}, m1.ID)
	must(t, gotM1.Text == "人类刚改过的片段甲", "concurrent edit lost: %+v", gotM1)

	// 3) Forgetting a merged target cascades to its merged sources across ListDreams,
	//    GetDreamDetail, RollbackDream, and Search (zero resurrection).
	reply = fmt.Sprintf(`{"merges":[{"sources":[%q,%q],"text":"合并后的敏感总结","kind":"fact"}]}`, m1.ID, m2.ID)
	runs, err = svc.Dream(ctx)
	must(t, err == nil && len(runs) == 1 && strings.Contains(runs[0].Summary, "提纯合并"), "merge before forget: %+v %v", runs, err)
	mergeRunID := runs[0].ID
	// Forget the surviving merged target row itself.
	mergedActive, err := svc.ListItems(ctx, "合并后的敏感总结", ScopeGlobal)
	must(t, err == nil && len(mergedActive) == 1, "merged target active: %+v %v", mergedActive, err)
	must(t, svc.DeleteItem(ctx, mergedActive[0].ID) == nil, "forget merged target")

	listed, err := svc.ListDreams(ctx)
	must(t, err == nil && len(listed) >= 1, "list dreams: %+v %v", listed, err)
	var mergeRunView DreamRunView
	for _, r := range listed {
		if r.ID == mergeRunID {
			mergeRunView = r
			break
		}
	}
	must(t, mergeRunView.PreviewHidden && mergeRunView.Preview == "" && mergeRunView.RestorableCount == 0,
		"forgotten merged target must hide preview & mark 0 restorable: %+v", mergeRunView)

	detail, err := svc.GetDreamDetail(ctx, mergeRunID)
	must(t, err == nil && len(detail.Changes) == 2, "detail: %+v %v", detail, err)
	for _, ch := range detail.Changes {
		must(t, ch.Before == nil && ch.After.Text == "" && ch.Related == nil && ch.Unavailable == "forgotten" && !ch.Restorable,
			"merged source leaked or stayed restorable after target forgotten: %+v", ch)
	}
	rb, err := svc.RollbackDream(ctx, mergeRunID)
	must(t, err == nil && rb.Restored == 0 && rb.Skipped == 2 && rb.RolledBack, "rollback resurrected forgotten merge: %+v %v", rb, err)
	for _, q := range []string{"人类刚改过的片段甲", "片段乙", "合并后的敏感总结"} {
		hits, err := svc.Search(ctx, Actor{}, Query{Query: q})
		must(t, err == nil && len(hits) == 0, "search resurrected forgotten merge (%q): %+v %v", q, hits, err)
	}
}

func TestDreamIdleWatermarkSilentNoopConcurrentWriteAndManualRescan(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	var nowMs atomic.Int64
	nowMs.Store(1000) // frozen clock to verify monotonicity without clock drift
	var calls atomic.Int32
	var onModel func()
	comp := func(_ context.Context, _, _, _ string) (string, error) {
		calls.Add(1)
		if onModel != nil {
			onModel()
		}
		return `{"proposals":[],"merges":[]}`, nil
	}
	svc := openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }), WithCompleter(comp))
	cfg, err := svc.SetConfig(ctx, Config{Enabled: true, DreamEnabled: true, AgentID: "cat-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)

	m1 := save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "独立事实一"})
	save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "独立事实二"})

	// 1) First idle run invokes model, gets 0 changes -> writes NO "无需整理" dream_runs row, updates watermark.
	must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle1")
	must(t, calls.Load() == 1, "expected 1 idle call, got %d", calls.Load())
	runs, _ := svc.ListDreams(ctx)
	must(t, len(runs) == 0, "idle 0-change run must stay silent: %+v", runs)

	// 2) Second idle run with no active changes -> skips model completely (0 tokens).
	must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle2")
	must(t, calls.Load() == 1, "expected idle skip when clean, got %d", calls.Load())

	// 3) Manual Dream() MUST force a full rescan even when watermark is clean, and stays silent on 0 changes.
	manualRuns, err := svc.Dream(ctx)
	must(t, err == nil && calls.Load() == 2 && len(manualRuns) == 0,
		"manual rescan: calls=%d runs=%+v err=%v", calls.Load(), manualRuns, err)
	runs, _ = svc.ListDreams(ctx)
	must(t, len(runs) == 0, "manual 0-change run must not write empty row: %+v", runs)

	// 4) In-place edit wakes up idle dream; a concurrent new save arriving mid-dream is NOT swallowed by watermark.
	must(t, svc.UpdateItem(ctx, m1.ID, "独立事实一修订", KindFact) == nil, "edit m1")
	onModel = func() {
		onModel = nil
		save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "在途新增记忆"})
	}
	must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle3")
	must(t, calls.Load() == 3, "expected idle3 after edit, got %d", calls.Load())
	// Because "在途新增记忆" arrived mid-flight, next idle run MUST still run instead of skipping!
	must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle4")
	must(t, calls.Load() == 4, "concurrent mid-flight save was swallowed by watermark: calls=%d", calls.Load())
	// Now that no further writes happened, idle5 skips cleanly.
	must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle5")
	must(t, calls.Load() == 4, "expected idle5 skip, got %d", calls.Load())

	// 5) Extract correction runs (reason="correction") must NOT push loadDreamLastAt forward.
	nowMs.Store(5_000_000)
	beforeAnchor, err := loadDreamLastAt(ctx, svc.db)
	must(t, err == nil && beforeAnchor == 1000, "anchor before correction: %d %v", beforeAnchor, err)
	corrComp := func(context.Context, string, string, string) (string, error) {
		return fmt.Sprintf(`{"updates":[{"id":%q,"text":"写入时自动更新的正文"}]}`, m1.ID), nil
	}
	must(t, svc.handleTurn(ctx, svc.Store, corrComp, Event{Kind: "turn", AgentID: "cat-a", Channel: "public", UserText: "更新独立事实一"}) == nil, "correction turn")
	afterAnchor, err := loadDreamLastAt(ctx, svc.db)
	must(t, err == nil && afterAnchor == beforeAnchor, "correction run must not reset dream_last_at: %d -> %d", beforeAnchor, afterAnchor)
}

func TestDreamLargeDBShardingBudgetFillAndOversizedGuard(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	var batches [][]string
	comp := func(_ context.Context, _, _, user string) (string, error) {
		var rows []struct {
			ID   string `json:"id"`
			Text string `json:"text"`
		}
		must(t, json.Unmarshal([]byte(user), &rows) == nil, "unmarshal shard")
		ids := make([]string, len(rows))
		for i, r := range rows {
			ids[i] = r.ID
		}
		batches = append(batches, ids)
		return `{"proposals":[]}`, nil
	}
	// Budget cap 6 items: 8 rows in projA + 2 rows in projB triggers per-scope sharding
	// and paginates projA into 2 batches covering all 8/8 rows (no tail starvation).
	svc := openSvc(t, dir, WithCompleter(comp), withDreamBudget(6, 4000))
	_, err := svc.SetConfig(ctx, Config{AgentID: "cat-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)

	projA := Actor{Agent: "cat-a", Project: filepath.Join(dir, "pa")}
	projB := Actor{Agent: "cat-a", Project: filepath.Join(dir, "pb")}
	allIDs := map[string]bool{}
	for i := 0; i < 8; i++ {
		m := save(t, svc, projA, Input{Scope: ScopeProject, Text: fmt.Sprintf("独特词条%02d 完全不同内容", i)})
		allIDs[m.ID] = true
	}
	for _, txt := range []string{"项目B 甲", "项目B 乙"} {
		m := save(t, svc, projB, Input{Scope: ScopeProject, Text: txt})
		allIDs[m.ID] = true
	}

	runs, err := svc.Dream(ctx)
	must(t, err == nil && len(runs) == 0, "sharded dream: %+v %v", runs, err)
	must(t, len(batches) == 3, "expected 3 batches (2 for projA + 1 for projB), got %d (%+v)", len(batches), batches)
	seen := map[string]bool{}
	for _, b := range batches {
		must(t, len(b) <= 6, "batch exceeded cap 6: %d", len(b))
		for _, id := range b {
			seen[id] = true
		}
	}
	must(t, len(seen) == len(allIDs), "expected full 10/10 coverage, got %d/%d", len(seen), len(allIDs))

	// Oversized single pair exceeding rune budget skips model cleanly without livelock or error.
	var oversizedCalls atomic.Int32
	svc2 := openSvc(t, t.TempDir(), WithCompleter(func(context.Context, string, string, string) (string, error) {
		oversizedCalls.Add(1)
		return `{"proposals":[]}`, nil
	}), withDreamBudget(10, 500))
	_, err = svc2.SetConfig(ctx, Config{AgentID: "cat-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config2: %v", err)
	save(t, svc2, Actor{}, Input{Scope: ScopeGlobal, Text: strings.Repeat("甲", 300)})
	save(t, svc2, Actor{}, Input{Scope: ScopeGlobal, Text: strings.Repeat("乙", 300)})
	runs2, err := svc2.Dream(ctx)
	must(t, err == nil && oversizedCalls.Load() == 0 && len(runs2) == 0,
		"oversized guard: calls=%d runs=%+v err=%v", oversizedCalls.Load(), runs2, err)
}

func TestDreamLargeDBFullCoverage160RowsAndMidRunDeleteIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("single_scope_160_rows_full_coverage", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		var calls atomic.Int32
		seen := map[string]bool{}
		comp := func(_ context.Context, _, _, user string) (string, error) {
			calls.Add(1)
			var rows []struct {
				ID string `json:"id"`
			}
			must(t, json.Unmarshal([]byte(user), &rows) == nil, "unmarshal")
			must(t, len(rows) <= dreamMaxCandidates, "batch exceeded default cap: %d", len(rows))
			for _, r := range rows {
				seen[r.ID] = true
			}
			return `{"proposals":[],"merges":[]}`, nil
		}
		svc := openSvc(t, dir, WithCompleter(comp))
		cfg, err := svc.SetConfig(ctx, Config{DreamEnabled: true, AgentID: "cat-a", DreamIntervalMinutes: 60})
		must(t, err == nil, "config: %v", err)
		proj := Actor{Agent: "cat-a", Project: filepath.Join(dir, "big-repo")}
		for i := range 160 {
			save(t, svc, proj, Input{Scope: ScopeProject, Text: fmt.Sprintf("大库条目 %03d 独立说明", i)})
		}

		// Idle pass 1 covers all 160/160 rows in 2 batches.
		must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle1")
		must(t, calls.Load() == 2 && len(seen) == 160, "idle1 coverage=%d/160 calls=%d", len(seen), calls.Load())
		// Idle pass 2 with no new writes skips cleanly.
		must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "idle2")
		must(t, calls.Load() == 2, "idle2 should skip, calls=%d", calls.Load())
		// Manual Dream rescans all 160/160 rows again.
		seen = map[string]bool{}
		runs, err := svc.Dream(ctx)
		must(t, err == nil && len(runs) == 0 && calls.Load() == 4 && len(seen) == 160,
			"manual coverage=%d/160 calls=%d runs=%+v err=%v", len(seen), calls.Load(), runs, err)
	})

	t.Run("mid_run_delete_never_sent_in_subsequent_batch", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		var svc *Service
		var deletedCrossID, deletedTailID string
		var deletedCrossText, deletedTailText string
		var batchNum int
		var sentAfterDelete bool
		comp := func(_ context.Context, _, _, user string) (string, error) {
			batchNum++
			if batchNum == 1 {
				// Delete both an intra-group tail row (in batch 2) and a cross-group row (in group B).
				must(t, svc.DeleteItem(ctx, deletedTailID) == nil, "delete tail")
				must(t, svc.DeleteItem(ctx, deletedCrossID) == nil, "delete cross")
			} else {
				if strings.Contains(user, deletedTailText) || strings.Contains(user, deletedCrossText) ||
					strings.Contains(user, deletedTailID) || strings.Contains(user, deletedCrossID) {
					sentAfterDelete = true
				}
			}
			return `{"proposals":[],"merges":[]}`, nil
		}
		var nowMs atomic.Int64
		nowMs.Store(1000)
		svc = openSvc(t, dir, WithNow(func() time.Time { return time.UnixMilli(nowMs.Add(10)) }), WithCompleter(comp), withDreamBudget(4, 4000))
		_, err := svc.SetConfig(ctx, Config{AgentID: "cat-a", DreamIntervalMinutes: 60})
		must(t, err == nil, "config: %v", err)

		projB := Actor{Agent: "cat-a", Project: filepath.Join(dir, "pb-del")}
		projA := Actor{Agent: "cat-a", Project: filepath.Join(dir, "pa-del")}
		// Seed projB (older -> runs after projA) and projA (newer -> runs first, 6 rows -> 2 batches of 4).
		deletedCrossText = "CROSS_GROUP_DELETED_SECRET_TEXT"
		deletedCrossID = save(t, svc, projB, Input{Scope: ScopeProject, Text: deletedCrossText}).ID
		save(t, svc, projB, Input{Scope: ScopeProject, Text: "projB 存活一"})
		save(t, svc, projB, Input{Scope: ScopeProject, Text: "projB 存活二"})

		deletedTailText = "INTRA_GROUP_TAIL_DELETED_SECRET"
		deletedTailID = save(t, svc, projA, Input{Scope: ScopeProject, Text: deletedTailText}).ID
		for i := range 5 {
			save(t, svc, projA, Input{Scope: ScopeProject, Text: fmt.Sprintf("projA 较新条目 %d", i)})
		}

		_, err = svc.Dream(ctx)
		must(t, err == nil, "dream: %v", err)
		must(t, batchNum == 3, "expected 3 batches (2 projA + 1 projB), got %d", batchNum)
		must(t, !sentAfterDelete, "deleted memory was sent to model in a subsequent batch")
	})
}

func TestDreamIdleDisableInFlightAbortsCommit(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	var svc *Service
	comp := func(_ context.Context, _, _, user string) (string, error) {
		_, _ = svc.SetConfig(ctx, Config{Enabled: true, DreamEnabled: false, AgentID: "cat-a", DreamIntervalMinutes: 60})
		return mockDuplicateProposals(user, "ABORTPAIR"), nil
	}
	svc = openSvc(t, dir, WithCompleter(comp))
	cfg, err := svc.SetConfig(ctx, Config{Enabled: true, DreamEnabled: true, AgentID: "cat-a", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "ABORTPAIR alpha"})
	save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "ABORTPAIR alpha v2"})

	must(t, svc.autoDream(ctx, svc.Store, cfg, comp) == nil, "autoDream")
	items, err := svc.ListItems(ctx, "ABORTPAIR", ScopeGlobal)
	must(t, err == nil && len(items) == 2, "idle abort mutated rows: %+v %v", items, err)
	runs, err := svc.ListDreams(ctx)
	must(t, err == nil && len(runs) == 0, "idle abort logged run: %+v %v", runs, err)
}

func TestDreamLogAutoPrunesLegacyEmptyAndCapsHistory(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	svc := openSvc(t, dir)
	sampleChange, err := json.Marshal([]dreamChange{{
		Before: Memory{ID: "m-old", Scope: ScopeGlobal, Kind: KindFact, Text: "旧条目"},
		After:  Memory{ID: "m-old", Scope: ScopeGlobal, Kind: KindFact, Text: "旧条目", Archived: "duplicate", Version: 2},
		Action: "duplicate",
	}})
	must(t, err == nil, "marshal sample: %v", err)

	// Seed legacy zero-change rows (null / [] / empty) plus >100 real rows before reopen.
	err = svc.write(ctx, func(tx *sql.Tx) error {
		for _, empty := range []struct {
			id, reason, changes string
			at                  int64
		}{
			{"empty-idle-null", "idle", "null", 5_000_000},
			{"empty-manual-arr", "manual", "[]", 6_000_000},
			{"empty-blank", "idle", "", 4_000_000},
		} {
			if _, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES(?,?,?,?,?,?,?,0)",
				empty.id, ScopeGlobal, "", empty.at, empty.reason, "无需整理", empty.changes); err != nil {
				return err
			}
		}
		for i := range dreamLogKeepLimit + 5 {
			if _, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES(?,?,?,?,?,?,?,0)",
				fmt.Sprintf("real-%03d", i), ScopeGlobal, "", int64(1_000_000+i), "manual", "去重合并 1 条", string(sampleChange)); err != nil {
				return err
			}
		}
		return nil
	})
	must(t, err == nil, "seed runs: %v", err)
	must(t, svc.Close() == nil, "close")

	// Reopening the database auto-prunes legacy empty rows, preserves dream_last_at, and caps history to 100.
	svc2 := openSvc(t, dir)
	var total int
	must(t, svc2.db.QueryRow("SELECT COUNT(*) FROM dream_runs").Scan(&total) == nil, "count runs")
	must(t, total == dreamLogKeepLimit, "expected %d capped runs, got %d", dreamLogKeepLimit, total)
	runs, err := svc2.ListDreams(ctx)
	must(t, err == nil && len(runs) == dreamLogKeepLimit && runs[0].ID == fmt.Sprintf("real-%03d", dreamLogKeepLimit+4) && runs[len(runs)-1].ID == "real-005",
		"reopen pruned list mismatch: len=%d first=%v last=%v", len(runs), runs[0].ID, runs[len(runs)-1].ID)
	anchor, err := loadDreamLastAt(ctx, svc2.db)
	must(t, err == nil && anchor == 6_000_000, "dream_last_at must preserve pruned empty max timestamp: got %d err=%v", anchor, err)

	// Recording one more dream run keeps the table strictly capped at dreamLogKeepLimit.
	err = svc2.write(ctx, func(tx *sql.Tx) error {
		_, err := svc2.recordDream(ctx, tx, ScopeGlobal, "", "manual", "去重合并 1 条", []dreamChange{{
			Before: Memory{ID: "m-new", Scope: ScopeGlobal, Kind: KindFact, Text: "新条目"},
			After:  Memory{ID: "m-new", Scope: ScopeGlobal, Kind: KindFact, Text: "新条目", Archived: "duplicate", Version: 2},
			Action: "duplicate",
		}})
		return err
	})
	must(t, err == nil, "record extra dream: %v", err)
	must(t, svc2.db.QueryRow("SELECT COUNT(*) FROM dream_runs").Scan(&total) == nil, "count after extra")
	must(t, total == dreamLogKeepLimit, "expected table capped at %d after insert, got %d", dreamLogKeepLimit, total)
}
