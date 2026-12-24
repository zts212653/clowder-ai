package memory

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestSearchQueryOnlyRanksExactAboveNewerNoise(t *testing.T) {
	t.Parallel()
	var nowMs int64
	nowMs = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	svc := openSvc(t, t.TempDir(), WithNow(func() time.Time { nowMs++; return time.UnixMilli(nowMs) }))
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "pa")}

	// Exact CJK phrase must stay first even when 33 newer records mention Windows.
	exact := save(t, svc, actor, Input{Text: "Windows 静默运行约束说明", Scope: ScopeProject})
	for i := 0; i < 33; i++ {
		save(t, svc, actor, Input{Text: fmt.Sprintf("Windows 新记录 %d 仅提到环境", i), Scope: ScopeProject})
	}
	got := searchIDs(t, svc, actor, Query{Query: "Windows 静默", Limit: 5})
	must(t, len(got) > 0 && got[0] == exact.ID, "Windows 静默 exact first %v", got)

	// Exact GitHub PR record must stay first even when 80 newer records only mention PR.
	gh := save(t, svc, actor, Input{Text: "提交 GitHub PR 前先跑单测与静态门禁", Scope: ScopeProject})
	for i := 0; i < 80; i++ {
		save(t, svc, actor, Input{Text: fmt.Sprintf("PR 流程记录 %d", i), Scope: ScopeProject})
	}
	got = searchIDs(t, svc, actor, Query{Query: "GitHub PR", Limit: 5})
	must(t, len(got) > 0 && got[0] == gh.ID, "GitHub PR exact first %v", got)
}

func TestSearchQueryOnlyBigramRecall(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "pa")}

	want := save(t, svc, actor, Input{Text: "记忆系统的召回质量说明", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "配置中心说明", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "记忆只有一半", Scope: ScopeProject})
	got := searchIDs(t, svc, actor, Query{Query: "记忆召回率", Limit: 10})
	must(t, len(got) == 1 && got[0] == want.ID, "bigram recall %v", got)

	// Glued Han and digits split into 于/13860210/启用 and find the spaced fact.
	got = searchIDs(t, svc, actor, Query{Query: "已于13860210启用", Limit: 10})
	must(t, len(got) == 0, "no unrelated hits %v", got)
	spaced := save(t, svc, actor, Input{Text: "该规则已于 13860210 启用", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "已于13860210启用", Limit: 10})
	must(t, len(got) == 1 && got[0] == spaced.ID, "glued query split %v", got)

	// Zero lexical overlap is allowed to return empty (query-only boundary).
	got = searchIDs(t, svc, actor, Query{Query: "量子纠缠", Limit: 10})
	must(t, len(got) == 0, "no lexical overlap %v", got)
}

func TestSearchQueryOnlyWordBoundariesAndLiterals(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "pa")}

	utf := save(t, svc, actor, Input{Text: "后端统一输出 UTF-8 无 BOM 文本", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "4080 SUPER 显卡评测", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "UTF-80 编码试验", Scope: ScopeProject})
	got := searchIDs(t, svc, actor, Query{Query: "UTF-8", Limit: 10})
	must(t, len(got) == 1 && got[0] == utf.ID, "UTF-8 only exact %v", got)

	pr := save(t, svc, actor, Input{Text: "提交 PR 前先跑单测", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "project prompt 说明", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "PR", Limit: 10})
	must(t, len(got) == 1 && got[0] == pr.ID, "PR whole-word boundary %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "PR.", Limit: 10})
	must(t, len(got) == 1 && got[0] == pr.ID, "trailing dot is punctuation %v", got)

	num := save(t, svc, actor, Input{Text: "Ruleset 13860210 已授权", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "Ruleset 138602100 已授权", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "13860210", Limit: 10})
	must(t, len(got) == 1 && got[0] == num.ID, "13860210 whole number %v", got)

	eff := save(t, svc, actor, Input{Text: "派单使用 --effort high 参数", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "effort 成本评估记录", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "--effort", Limit: 10})
	must(t, len(got) == 1 && got[0] == eff.ID, "--effort literal %v", got)
}

func TestSearchQueryOnlyVisibilityArchiveIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	svc := openSvc(t, dir)
	projA, projB := filepath.Join(dir, "pa"), filepath.Join(dir, "pb")
	a := Actor{Agent: "agent-a", Project: projA}
	b := Actor{Agent: "agent-b", Project: projB}
	mine := save(t, svc, a, Input{Text: "Windows 静默 项目甲规则", Scope: ScopeProject})
	other := save(t, svc, b, Input{Text: "Windows 静默 项目乙规则", Scope: ScopeProject})
	agentMem := save(t, svc, Actor{Agent: "agent-a"}, Input{Text: "Windows 静默 成员专属", Scope: ScopeAgent})

	got := searchIDs(t, svc, a, Query{Query: "Windows 静默", Limit: 10})
	must(t, len(got) == 2 && containsID(got, mine.ID) && containsID(got, agentMem.ID) && !containsID(got, other.ID), "project/agent visible %v", got)
	got = searchIDs(t, svc, b, Query{Query: "Windows 静默", Limit: 10})
	must(t, len(got) == 1 && got[0] == other.ID, "project isolation %v", got)
	got = searchIDs(t, svc, Actor{Agent: "agent-b"}, Query{Query: "Windows 静默", Limit: 10})
	must(t, len(got) == 0, "unbound actor leaked %v", got)

	must(t, svc.Forget(ctx, a, mine.ID) == nil, "forget")
	got = searchIDs(t, svc, a, Query{Query: "Windows 静默", Limit: 10})
	must(t, len(got) == 1 && got[0] == agentMem.ID, "forgotten hidden %v", got)
	_ = projB
}

func TestSearchQueryOnlyLeavesDatabaseUntouched(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: "pa"}
	save(t, svc, actor, Input{Text: "稳定记录：记忆召回率说明", Scope: ScopeProject})
	var before, after string
	var uv, uvAfter int
	_ = svc.db.QueryRow("SELECT group_concat(sql, ';') FROM sqlite_schema").Scan(&before)
	_ = svc.db.QueryRow("PRAGMA user_version").Scan(&uv)
	searchIDs(t, svc, actor, Query{Query: "记忆召回率", Limit: 5})
	searchIDs(t, svc, actor, Query{Query: "UTF-8", Limit: 5})
	_ = svc.db.QueryRow("SELECT group_concat(sql, ';') FROM sqlite_schema").Scan(&after)
	_ = svc.db.QueryRow("PRAGMA user_version").Scan(&uvAfter)
	must(t, before == after && uv == 4 && uvAfter == 4, "search mutated schema/user_version")
}

func BenchmarkSearchMemory10k(b *testing.B) {
	ctx := context.Background()
	svc, err := NewService(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	defer svc.Close()
	actor, err := normalizeActor(Actor{Agent: "agent-a", Project: b.TempDir()})
	if err != nil {
		b.Fatal(err)
	}
	err = svc.write(ctx, func(tx *sql.Tx) error {
		for i := 0; i < 10000; i++ {
			var text string
			switch i % 25 {
			case 0:
				text = fmt.Sprintf("第%d条工程记录：Windows 静默运行约束，服务部署采用容器编排与灰度发布说明。", i)
			case 1:
				text = fmt.Sprintf("第%d条工程记录：仅在数据库迁移时检查 SQLite 表结构，UTF-8 编码无 BOM。", i)
			case 2:
				text = fmt.Sprintf("第%d条工程记录：记忆系统的召回质量依赖索引与排序，避免重复条目。", i)
			default:
				text = fmt.Sprintf("第%d条工程记录：配置管理与发布流程说明，团队协作与主题复盘记录，代码审查通过后合入。", i)
			}
			if i == 1234 {
				text = "用户偏好用 Go 写后端，在数据库迁移时严禁随意新建多余的 SQLite 表。"
			}
			if _, err := svc.saveTx(ctx, tx, actor, Memory{Text: text, Scope: ScopeProject}, false); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		b.Fatal(err)
	}
	for _, tc := range []struct{ name, query string }{
		{"CJKMultiTerm", "数据库 迁移"},
		{"Mixed", "Windows 静默"},
		{"LongHan", "记忆召回率"},
		{"UTF8", "UTF-8"},
		{"Miss", "量子纠缠"},
	} {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := svc.Search(ctx, actor, Query{Query: tc.query, Limit: 10}); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
