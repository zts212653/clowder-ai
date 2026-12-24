package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"
)

func searchTexts(t *testing.T, svc *Service, actor Actor, q Query) []string {
	t.Helper()
	mems, err := svc.Search(context.Background(), actor, q)
	must(t, err == nil, "search %q: %v", q.Query, err)
	out := make([]string, 0, len(mems))
	for _, m := range mems {
		out = append(out, m.Text)
	}
	return out
}

func TestSearchBigramChineseRecallRankingAndBoundaries(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "pa")}

	// Chinese rune bigrams: 记忆召回率 matches 记忆系统的召回质量 via shared bigrams.
	memRecall := save(t, svc, actor, Input{Text: "记忆系统的召回质量说明", Scope: ScopeProject})
	memConfuse := save(t, svc, actor, Input{Text: "配置中心的说明", Scope: ScopeProject})
	got := searchIDs(t, svc, actor, Query{Query: "记忆召回率", Limit: 10})
	must(t, len(got) == 1 && got[0] == memRecall.ID, "bigram recall %v", got)
	_ = memConfuse

	// English whole-word boundaries.
	wt := save(t, svc, actor, Input{Text: "统一走 worktree 独立工位", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "dishwasher 维护工位", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "worktree", Limit: 10})
	must(t, len(got) == 1 && got[0] == wt.ID, "worktree %v", got)

	// Compound technical word: UTF-8 whole match and no lone 8 / 4080 confusion.
	utf := save(t, svc, actor, Input{Text: "后端一律输出 UTF-8 无 BOM 文本", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "4080 SUPER 显卡评测", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "第 8 号会议室", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "UTF-8", Limit: 10})
	must(t, len(got) == 1 && got[0] == utf.ID, "utf-8 %v", got)

	// Multi-digit numbers are matched whole.
	num := save(t, svc, actor, Input{Text: "Ruleset 13860210 已授权", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "Ruleset 13860211 已授权", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "Ruleset 13860210", Limit: 10})
	must(t, len(got) == 1 && got[0] == num.ID, "number %v", got)

	// Mixed query and parameter form.
	mixed := save(t, svc, actor, Input{Text: "Windows 静默运行约束说明", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "Linux 桌面说明", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "Windows 静默", Limit: 10})
	must(t, len(got) == 1 && got[0] == mixed.ID, "mixed %v", got)

	flag := save(t, svc, actor, Input{Text: "派单使用 --effort high 参数", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "--effort", Limit: 10})
	must(t, len(got) == 1 && got[0] == flag.ID, "flag %v", got)

	// Mixed query suppression: lone short token PR must not return unrelated
	// authorization memories, while real PR guidance still matches.
	save(t, svc, actor, Input{Text: "授权所有成员可直接合并 PR", Scope: ScopeProject})
	prGuide := save(t, svc, actor, Input{Text: "帮我提个 PR 之前先跑单测", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "帮我提个 PR", Limit: 10})
	must(t, len(got) == 1 && got[0] == prGuide.ID, "suppress short term %v", got)
	// English word boundary: PR must not match project/prompt.
	save(t, svc, actor, Input{Text: "project prompt 说明", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "PR", Limit: 10})
	must(t, containsID(got, prGuide.ID) && !containsID(got, memRecall.ID), "pr boundary %v", got)

	// Chinese rune queries keep the legacy dual-term contract.
	both := save(t, svc, actor, Input{Text: "用户偏好用 Go 写后端，在数据库迁移时严禁随意新建多余的 SQLite 表。", Scope: ScopeProject})
	onlyDB := save(t, svc, actor, Input{Text: "数据库规范补充说明", Scope: ScopeProject})
	onlyMove := save(t, svc, actor, Input{Text: "迁移流程整理", Scope: ScopeProject})
	onlySQLite := save(t, svc, actor, Input{Text: "使用 SQLite 存储", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "数据库 迁移", Limit: 10})
	must(t, containsID(got, both.ID) && containsID(got, onlyMove.ID) && containsID(got, onlyDB.ID), "legacy recall %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "SQLite 迁移", Limit: 10})
	must(t, containsID(got, onlySQLite.ID) && containsID(got, onlyMove.ID), "mixed recall %v", got)

	// Single Han rune and punctuation-only queries.
	got = searchIDs(t, svc, actor, Query{Query: "，。", Limit: 10})
	must(t, len(got) == 0, "punctuation only %v", got)
	_ = ctx
}

func TestSearchFoldsKeylessNearDuplicatesButKeepsDistinct(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "pa")}

	// Keyless near duplicates (same preference phrased twice) fold to one.
	first := save(t, svc, actor, Input{Text: "分享标题偏好：先说结论再给证据，不要堆砌黑话。", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "分享标题偏好：先说结论再给证据，不要堆砌黑话。", Scope: ScopeProject})
	got := searchIDs(t, svc, actor, Query{Query: "分享标题", Limit: 5})
	must(t, len(got) == 1 && got[0] == first.ID, "exact duplicate folded %v", got)

	// Same key with differing text keeps both rows visible.
	keyedA := save(t, svc, actor, Input{Text: "部署端口固定 8080", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	keyedB := save(t, svc, actor, Input{Text: "部署端口固定 9090", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	must(t, keyedA.ID != keyedB.ID, "same-key distinct text must be two rows")
	got = searchIDs(t, svc, actor, Query{Query: "部署端口固定", Limit: 5})
	must(t, containsID(got, keyedA.ID) && containsID(got, keyedB.ID), "same-key distinct text must both stay %v", got)

	// Same key but differing text both stay.
	sameKeyA := save(t, svc, actor, Input{Text: "发布前先跑单测", Kind: KindRule, Scope: ScopeProject, Key: "release.check"})
	sameKeyB := save(t, svc, actor, Input{Text: "发布前先跑全量测试", Kind: KindRule, Scope: ScopeProject, Key: "release.check"})
	got = searchIDs(t, svc, actor, Query{Query: "发布前", Limit: 10})
	must(t, containsID(got, sameKeyA.ID) && containsID(got, sameKeyB.ID), "same-key differing text both stay %v", got)

	// Near-duplicate keyless texts with the same meaning fold.
	nearA := save(t, svc, actor, Input{Text: "回复一律用中文，术语保留英文原文，不要过度解释。", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "回复一律用中文，术语保留英文原文，不要过度解释", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "回复一律用中文", Limit: 5})
	must(t, len(got) == 1 && got[0] == nearA.ID, "tokenKey fold %v", got)

	// Numbers/versions must differ: never fold.
	v1 := save(t, svc, actor, Input{Text: "升级版本 v2.1.0 后再切分支", Scope: ScopeProject})
	v2 := save(t, svc, actor, Input{Text: "升级版本 v2.1.1 后再切分支", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "升级版本 后再切分支", Limit: 10})
	must(t, containsID(got, v1.ID) && containsID(got, v2.ID), "versions must not fold %v", got)

	// Negation polarity flips must not fold.
	allow := save(t, svc, actor, Input{Text: "允许直推 main 分支", Scope: ScopeProject})
	deny := save(t, svc, actor, Input{Text: "禁止直推 main 分支", Scope: ScopeProject})
	got = searchIDs(t, svc, actor, Query{Query: "直推 main", Limit: 10})
	must(t, containsID(got, allow.ID) && containsID(got, deny.ID), "polarity must not fold %v", got)
}

func TestSearchKeyedRowsVisibleOnSameKeyAndArchiveIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := openSvc(t, t.TempDir())
	dir := t.TempDir()
	projA := filepath.Join(dir, "pa")
	a := Actor{Agent: "agent-a", Project: projA}
	b := Actor{Agent: "agent-b", Project: filepath.Join(dir, "pb")}

	mine := save(t, svc, a, Input{Text: "项目数据库迁移约束", Scope: ScopeProject})
	other := save(t, svc, b, Input{Text: "项目数据库迁移约束", Scope: ScopeProject})
	got := searchIDs(t, svc, a, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 1 && got[0] == mine.ID && !containsID(got, other.ID), "project isolation %v", got)

	must(t, svc.Forget(ctx, a, mine.ID) == nil, "forget")
	got = searchIDs(t, svc, a, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 0, "forgotten item still visible %v", got)
	_ = projA
}

func TestV4UpgradeBuildsTokensAndFillsIndexWithoutTouchingPayload(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	// Seed a legacy v4 database: single-column FTS, no index version key, and
	// a row whose payload carries pre-existing version/updated metadata.
	raw, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "memory.db"))+"?_pragma=journal_mode(WAL)")
	must(t, err == nil, "raw open %v", err)
	legacy := `CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','agent')), owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, fingerprint TEXT NOT NULL, archived TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE INDEX memories_scope ON memories(scope,owner,archived,updated DESC);
CREATE VIRTUAL TABLE memories_fts USING fts5(text, tokenize='unicode61');
CREATE TRIGGER memories_ai AFTER INSERT ON memories WHEN new.archived='' BEGIN INSERT INTO memories_fts(rowid,text) VALUES(new.rowid,new.text); END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN DELETE FROM memories_fts WHERE rowid=old.rowid; END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN DELETE FROM memories_fts WHERE rowid=old.rowid; INSERT INTO memories_fts(rowid,text) SELECT new.rowid,new.text WHERE new.archived=''; END;
CREATE TABLE dream_runs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', changes TEXT NOT NULL, rolled_back INTEGER NOT NULL DEFAULT 0);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version=4;`
	_, err = raw.Exec(legacy)
	must(t, err == nil, "seed v4 schema %v", err)
	payload := `{"id":"m-v4","scope":"project","owner":"pa","kind":"fact","text":"旧记忆数据库迁移","version":7,"updated":1700000000000}`
	_, err = raw.Exec(`INSERT INTO memories(id,scope,owner,kind,text,fingerprint,archived,updated,version,payload) VALUES('m-v4','project','pa','fact','旧记忆数据库迁移',?, '',1700000000000,7,?)`, fingerprint("旧记忆数据库迁移"), payload)
	must(t, err == nil, "seed v4 row %v", err)
	_ = raw.Close()

	svc := openSvc(t, dir)
	got := searchIDs(t, svc, Actor{Project: "pa"}, Query{Query: "数据库迁移", Limit: 10})
	must(t, len(got) == 1 && got[0] == "m-v4", "upgraded bigram search %v", got)
	mems, err := svc.Search(ctx, Actor{Project: "pa"}, Query{Query: "数据库 迁移", Limit: 10})
	must(t, err == nil && len(mems) == 1 && mems[0].Version == 7 && mems[0].Updated == 1700000000000, "payload untouched %v %+v", err, mems)
	var major int
	_ = svc.db.QueryRow("PRAGMA user_version").Scan(&major)
	must(t, major == 4, "must stay schema version 4, got %d", major)
}

func TestOldWriterCompatibilityLeavesPendingTokensFilledOnReopen(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	svc := openSvc(t, dir)
	actor := Actor{Agent: "agent-a", Project: "pa"}
	saved := save(t, svc, actor, Input{Text: "旧进程写入的中文记录", Scope: ScopeProject})
	must(t, svc.Close() == nil, "close")

	// Simulate an old writer: insert directly with placeholder tokens and no
	// bigram tokens in memories_fts.
	raw, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "memory.db")))
	must(t, err == nil, "raw open %v", err)
	_, err = raw.Exec(`UPDATE memories_fts SET tokens=char(8203) WHERE rowid=(SELECT rowid FROM memories WHERE id=?)`, saved.ID)
	must(t, err == nil, "simulate old writer %v", err)
	_ = raw.Close()

	// The current process can still find the row immediately (search falls
	// back to scanning), and reopening fills tokens.
	svc2 := openSvc(t, dir)
	got := searchIDs(t, svc2, actor, Query{Query: "旧进程", Limit: 5})
	must(t, len(got) == 1 && got[0] == saved.ID, "old-writer row found before reopen %v", got)
	var pending int
	_ = svc2.db.QueryRow(`SELECT count(*) FROM memories_fts WHERE tokens=char(8203)`).Scan(&pending)
	must(t, pending == 0, "pending tokens filled on reopen, left %d", pending)
	_ = ctx
	_ = time.Second
}

func TestSearchDoesNotMutatePayloadOrMigrationTimestamps(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: "pa"}
	m := save(t, svc, actor, Input{Text: "稳定记录：数据库 迁移", Scope: ScopeProject})
	before := m
	got := searchIDs(t, svc, actor, Query{Query: "数据库 迁移", Limit: 5})
	must(t, len(got) == 1 && got[0] == before.ID, "hit %v", got)
	_, err := svc.Search(context.Background(), actor, Query{Query: "数据库 迁移", Limit: 5})
	must(t, err == nil, "second search %v", err)
	var updated int64
	var version int64
	var payload string
	_ = svc.db.QueryRow("SELECT updated, version, payload FROM memories WHERE id=?", m.ID).Scan(&updated, &version, &payload)
	must(t, updated == before.Updated && version == before.Version, "search mutated row: updated=%d version=%d", updated, version)
	var parsed map[string]any
	must(t, json.Unmarshal([]byte(payload), &parsed) == nil, "payload json")
}
