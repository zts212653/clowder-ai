package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAskAndScheduleProposeCLI(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "cli-approvals.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cli",
		Name:        "mock-cli",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 审批测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. clowder ask --option ... --json
	var askOut bytes.Buffer
	err = runAskCLI([]string{
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--option", "方案A（推荐）::稳健快速",
		"--option", "方案B",
		"--json",
		"采用哪种架构？",
	}, dbPath, &askOut)
	if err != nil {
		t.Fatalf("runAskCLI failed: %v", err)
	}
	var askRes store.Approval
	if err := json.Unmarshal(askOut.Bytes(), &askRes); err != nil {
		t.Fatalf("decode ask JSON: %v (%s)", err, askOut.String())
	}
	if askRes.Kind != store.ApprovalKindDecision || len(askRes.Options) != 2 || !askRes.Options[0].Recommended {
		t.Fatalf("unexpected ask approval: %+v", askRes)
	}

	if askRes.Options[0].Label != "方案A" {
		t.Fatal(askRes.Options)
	}
	askOut.Reset()
	if err := runAskCLI([]string{"--api", ts.URL, "--topic", tp.ID, "--from", "mock-cli", "继续吗？", "--option", "A (Recommended)", "--risk", "无法撤回", "--risk", "盲区::未测", "--json"}, dbPath, &askOut); err != nil {
		t.Fatal(err)
	}
	var risk store.Approval
	if err := json.Unmarshal(askOut.Bytes(), &risk); err != nil || len(risk.Preview) != 2 || risk.Preview[0].Tone != "risk" || risk.Preview[1].Label != "盲区" || risk.Options[0].Recommended || risk.Options[0].Label != "A" {
		t.Fatal(askOut.String())
	}
	askOut.Reset()
	if err := runApproveCLI([]string{"audit", "--json"}, dbPath, &askOut); err != nil || strings.TrimSpace(askOut.String()) != "[]" {
		t.Fatal(err, askOut.String())
	}
	// 2. clowder schedule propose --silent --json
	var schedOut bytes.Buffer
	err = runScheduleCLI([]string{
		"propose",
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--name", "每日早报",
		"--cron", "30 8 * * 1-5",
		"--prompt", "拉取早报",
		"--silent",
		"--json",
	}, dbPath, &schedOut)
	if err != nil {
		t.Fatalf("runScheduleCLI propose failed: %v", err)
	}
	var schedProp store.Approval
	if err := json.Unmarshal(schedOut.Bytes(), &schedProp); err != nil {
		t.Fatalf("decode schedule propose JSON: %v", err)
	}
	if schedProp.ActionType != "schedule.create" || schedProp.Status != store.ApprovalPending {
		t.Fatalf("unexpected schedule proposal: %+v", schedProp)
	}

	// 3. clowder approve list -> shows both pending proposals.
	var listOut bytes.Buffer
	if err := runApproveCLI([]string{"list", "--api", ts.URL, "--status", "pending"}, dbPath, &listOut); err != nil {
		t.Fatalf("runApproveCLI list failed: %v", err)
	}
	if !strings.Contains(listOut.String(), askRes.ID) || !strings.Contains(listOut.String(), schedProp.ID) {
		t.Fatalf("expected both approvals in list output, got:\n%s", listOut.String())
	}

	// 4. clowder approve resolve <schedProp.ID> --approve -> executes schedule creation.
	var resOut bytes.Buffer
	if err := runApproveCLI([]string{"resolve", schedProp.ID, "--api", ts.URL, "--approve"}, dbPath, &resOut); err != nil {
		t.Fatalf("runApproveCLI resolve failed: %v", err)
	}
	list, err := st.ListSchedules(ctx)
	if err != nil || len(list) != 1 || list[0].Name != "每日早报" || !list[0].Silent {
		t.Fatalf("expected silent schedule created after CLI approve, got %+v (err=%v)", list, err)
	}
}

func TestAskCLIWorkAttachmentOrderAndPinning(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "cli-ask-works.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cli",
		Name:        "mock-cli",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 挂稿测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	publish := func(p store.PublishWorkParams) store.Work {
		t.Helper()
		p.Kind = store.WorkKindHTML
		p.MimeType = "text/html; charset=utf-8"
		if p.FileName == "" {
			p.FileName = "index.html"
		}
		w, _, err := st.PublishWork(ctx, p, func(string, int) (string, int64, error) {
			return "snapshot", 10, nil
		})
		if err != nil {
			t.Fatalf("publish %s: %v", p.Slug, err)
		}
		return w
	}
	publish(store.PublishWorkParams{Slug: "ask-ux", Title: "交互稿 v1", Note: "初版"})
	publish(store.PublishWorkParams{Slug: "ask-ux", Title: "交互稿 v2", FileName: "ux-v2.html", Note: "定稿"})
	spec := publish(store.PublishWorkParams{Slug: "ask-spec", Title: "方案文档"})

	decodeRefs := func(a store.Approval) []store.WorkCardRef {
		t.Helper()
		var obj map[string]json.RawMessage
		if err := json.Unmarshal([]byte(a.PayloadJSON), &obj); err != nil {
			t.Fatalf("decode payloadJson %q: %v", a.PayloadJSON, err)
		}
		if _, ok := obj["works"]; ok {
			t.Fatalf("works must not persist in payloadJson: %s", a.PayloadJSON)
		}
		var refs []store.WorkCardRef
		if raw, ok := obj["workRefs"]; ok {
			if err := json.Unmarshal(raw, &refs); err != nil {
				t.Fatalf("decode workRefs: %v", err)
			}
		}
		return refs
	}

	// Title appears before --work flags; reorderFlagsFirst must keep --work from
	// being swallowed into the question title.
	var askOut bytes.Buffer
	err = runAskCLI([]string{
		"这轮方案怎么定？",
		"--work", "ask-ux",
		"--work", spec.ID,
		"--work", "ask-ux",
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--option", "方案A（推荐）",
		"--option", "方案B",
		"--summary", "资料随卡",
		"--json",
	}, dbPath, &askOut)
	if err != nil {
		t.Fatalf("runAskCLI with --work failed: %v (%s)", err, askOut.String())
	}
	var askRes store.Approval
	if err := json.Unmarshal(askOut.Bytes(), &askRes); err != nil {
		t.Fatalf("decode ask JSON: %v (%s)", err, askOut.String())
	}
	if askRes.Title != "这轮方案怎么定？" || askRes.Kind != store.ApprovalKindDecision {
		t.Fatalf("unexpected title/kind after --work reorder: %+v", askRes)
	}
	refs := decodeRefs(askRes)
	if len(refs) != 2 {
		t.Fatalf("expected 2 deduped workRefs, got %+v", refs)
	}
	if refs[0].Slug != "ask-ux" || refs[0].Version != 2 || refs[0].Title != "交互稿 v2" || refs[0].FileName != "ux-v2.html" {
		t.Fatalf("expected first ref pinned to ask-ux v2, got %+v", refs[0])
	}
	if refs[1].WorkID != spec.ID || refs[1].Version != 1 || refs[1].Slug != "ask-spec" {
		t.Fatalf("expected second ref ask-spec v1, got %+v", refs[1])
	}

	// --work before the positional title also parses into the same payload contract.
	var preOut bytes.Buffer
	err = runAskCLI([]string{
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--option", "同意",
		"--work=ask-spec",
		"前置参数的问题",
		"--json",
	}, dbPath, &preOut)
	if err != nil {
		t.Fatalf("runAskCLI with leading --work failed: %v (%s)", err, preOut.String())
	}
	var preRes store.Approval
	if err := json.Unmarshal(preOut.Bytes(), &preRes); err != nil {
		t.Fatalf("decode leading --work JSON: %v (%s)", err, preOut.String())
	}
	if preRes.Title != "前置参数的问题" {
		t.Fatalf("unexpected title for leading --work: %+v", preRes)
	}
	preRefs := decodeRefs(preRes)
	if len(preRefs) != 1 || preRefs[0].WorkID != spec.ID || preRefs[0].Version != 1 {
		t.Fatalf("unexpected leading --work refs: %+v", preRefs)
	}

	// Without --work, existing plain decision cards keep no payload workRefs.
	var plainOut bytes.Buffer
	err = runAskCLI([]string{
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--option", "同意",
		"--json",
		"不挂稿的问题",
	}, dbPath, &plainOut)
	if err != nil {
		t.Fatalf("runAskCLI without --work failed: %v (%s)", err, plainOut.String())
	}
	var plainRes store.Approval
	if err := json.Unmarshal(plainOut.Bytes(), &plainRes); err != nil {
		t.Fatalf("decode plain ask JSON: %v (%s)", err, plainOut.String())
	}
	if plainRefs := decodeRefs(plainRes); len(plainRefs) != 0 {
		t.Fatalf("expected no workRefs without --work, got %+v", plainRefs)
	}

	// Unknown work slug must fail and not persist an approval.
	before, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	var badOut bytes.Buffer
	err = runAskCLI([]string{
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--option", "同意",
		"--work", "missing-slug-cli",
		"--json",
		"坏稿问题",
	}, dbPath, &badOut)
	if err == nil || !strings.Contains(err.Error(), "missing-slug-cli") {
		t.Fatalf("expected missing work error, got err=%v out=%s", err, badOut.String())
	}
	after, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != len(before) {
		t.Fatalf("failed ask must not persist approval: before=%d after=%d", len(before), len(after))
	}
}

func TestScheduleCheckCLIProposeTestAndRun(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "cli-sched-check.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cli",
		Name:        "mock-cli",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "条件定时测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. Propose schedule with --check and --check-timeout
	var propOut bytes.Buffer
	err = runScheduleCLI([]string{
		"propose",
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--name", "CI 告警巡检",
		"--cron", "*/5 * * * *",
		"--prompt", "处理失败的构建",
		"--check", "exit 1",
		"--check-timeout", "15",
		"--json",
	}, dbPath, &propOut)
	if err != nil {
		t.Fatalf("propose --check failed: %v", err)
	}
	var prop store.Approval
	if err := json.Unmarshal(propOut.Bytes(), &prop); err != nil {
		t.Fatalf("decode proposal: %v", err)
	}
	foundCheckPreview := false
	for _, row := range prop.Preview {
		if row.Label == "前置脚本" && row.Value == "exit 1" && row.Mono {
			foundCheckPreview = true
		}
	}
	if !foundCheckPreview {
		t.Fatalf("expected approval preview to display check script, got %+v", prop.Preview)
	}

	// 2. Approve proposal -> creates conditional schedule
	var resOut bytes.Buffer
	if err := runApproveCLI([]string{"resolve", prop.ID, "--api", ts.URL, "--approve"}, dbPath, &resOut); err != nil {
		t.Fatalf("approve resolve failed: %v", err)
	}
	list, err := st.ListSchedules(ctx)
	if err != nil || len(list) != 1 || list[0].CheckCmd != "exit 1" || list[0].CheckTimeoutSec != 15 {
		t.Fatalf("expected conditional schedule created, got %+v (err=%v)", list, err)
	}
	schedID := list[0].ID

	// 3. clowder schedule test <id>
	var testOut bytes.Buffer
	if err := runScheduleCLI([]string{"test", schedID, "--api", ts.URL}, dbPath, &testOut); err != nil {
		t.Fatalf("schedule test failed: %v", err)
	}
	if !strings.Contains(testOut.String(), "未命中") || !strings.Contains(testOut.String(), "exit=1") {
		t.Fatalf("unexpected schedule test output:\n%s", testOut.String())
	}

	// 4. clowder schedule run <id> (skipped) & --force (triggered)
	var runSkipOut bytes.Buffer
	if err := runScheduleCLI([]string{"run", schedID, "--api", ts.URL}, dbPath, &runSkipOut); err != nil {
		t.Fatalf("schedule run failed: %v", err)
	}
	if !strings.Contains(runSkipOut.String(), "未唤醒成员") {
		t.Fatalf("expected skipped output, got:\n%s", runSkipOut.String())
	}

	var runForceOut bytes.Buffer
	if err := runScheduleCLI([]string{"run", schedID, "--force", "--api", ts.URL}, dbPath, &runForceOut); err != nil {
		t.Fatalf("schedule run --force failed: %v", err)
	}
	if !strings.Contains(runForceOut.String(), "已触发唤醒") {
		t.Fatalf("expected triggered output, got:\n%s", runForceOut.String())
	}
	eng.Wait()

	// 5. Propose --update --clear-check and approve
	var updOut bytes.Buffer
	if err := runScheduleCLI([]string{
		"propose",
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--update", schedID,
		"--clear-check",
		"--json",
	}, dbPath, &updOut); err != nil {
		t.Fatalf("propose --clear-check failed: %v", err)
	}
	var updProp store.Approval
	_ = json.Unmarshal(updOut.Bytes(), &updProp)
	if err := runApproveCLI([]string{"resolve", updProp.ID, "--api", ts.URL, "--approve"}, dbPath, &resOut); err != nil {
		t.Fatalf("approve clear-check failed: %v", err)
	}
	updated, err := st.GetSchedule(ctx, schedID)
	if err != nil || updated.CheckCmd != "" {
		t.Fatalf("expected checkCmd cleared after update approval, got %+v (err=%v)", updated, err)
	}
}

func TestAskCLIDoubleDashPreservesDashTitle(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "cli-ask-dd.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock-cli", Name: "mock-cli", DisplayName: "斑斑",
		Adapter: "mock", Model: "mock-v1", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI -- 拍板测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	for _, want := range []string{"- 是否直接合入？", "--help"} {
		var out bytes.Buffer
		err := runAskCLI([]string{
			"--api", ts.URL,
			"--topic", tp.ID,
			"--from", "mock-cli",
			"--option", "是",
			"--option", "否",
			"--json",
			"--",
			want,
		}, dbPath, &out)
		if err != nil {
			t.Fatalf("runAskCLI(-- %q) failed: %v", want, err)
		}
		var res store.Approval
		if err := json.Unmarshal(out.Bytes(), &res); err != nil {
			t.Fatalf("decode ask JSON: %v (%s)", err, out.String())
		}
		if res.Title != want {
			t.Fatalf("ask title = %q, want %q", res.Title, want)
		}
	}
}

func TestApproveCLIRejectsUnknownActionAndSurfacesExecFailure(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "cli-approve-unregistered.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock-cli", Name: "mock-cli", DisplayName: "斑斑",
		Adapter: "mock", Model: "mock-v1", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 失败回执测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. approve propose with unregistered actionType must fail and list available types.
	var propOut bytes.Buffer
	err = runApproveCLI([]string{
		"propose",
		"--api", ts.URL,
		"--topic", tp.ID,
		"--from", "mock-cli",
		"--action", "nope.nope",
		"--title", "ghost action",
	}, dbPath, &propOut)
	if err == nil {
		t.Fatalf("expected error for unregistered actionType")
	}
	if !strings.Contains(err.Error(), "nope.nope") || !strings.Contains(err.Error(), "schedule.create") {
		t.Fatalf("expected error mentioning nope.nope and available types, got %v", err)
	}

	// 2. Resolving a legacy approval with missing handler reports failure in both resolve and list CLI outputs.
	legacy, err := st.CreateApproval(ctx, store.Approval{
		TopicID:     tp.ID,
		AgentID:     "mock-cli",
		AgentName:   "斑斑",
		Kind:        store.ApprovalKindAction,
		ActionType:  "legacy.cli",
		Title:       "旧审批单",
		PayloadJSON: "{}",
		Status:      store.ApprovalPending,
		ExecStatus:  store.ApprovalExecNone,
		WakePolicy:  store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatal(err)
	}

	var resolveOut bytes.Buffer
	if err := runApproveCLI([]string{"resolve", legacy.ID, "--api", ts.URL, "--approve"}, dbPath, &resolveOut); err != nil {
		t.Fatalf("approve resolve failed: %v", err)
	}
	if !strings.Contains(resolveOut.String(), "执行失败") || !strings.Contains(resolveOut.String(), "legacy.cli") {
		t.Fatalf("expected CLI resolve output to surface execution failure, got:\n%s", resolveOut.String())
	}

	var listOut bytes.Buffer
	if err := runApproveCLI([]string{"list", "--api", ts.URL, "--status", "handled"}, dbPath, &listOut); err != nil {
		t.Fatalf("approve list failed: %v", err)
	}
	if !strings.Contains(listOut.String(), "执行失败") || !strings.Contains(listOut.String(), "legacy.cli") {
		t.Fatalf("expected CLI list output to surface execution failure, got:\n%s", listOut.String())
	}
}
