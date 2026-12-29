package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func checkRecall(t *testing.T, svc *Service, actor Actor, prompt string, ids ...string) {
	t.Helper()
	got, err := svc.AutoRecall(t.Context(), actor, prompt)
	must(t, err == nil, "AutoRecall: %v", err)
	actual := make([]string, len(got))
	for i, m := range got {
		actual[i] = m.ID
	}
	must(t, slices.Equal(actual, ids), "got %v, want %v", actual, ids)
}

func TestAutoRecallKeyHistory(t *testing.T) {
	t.Parallel()
	a := Actor{Agent: "helper"}
	for _, tc := range []struct {
		name, latest string
		keep         bool
	}{
		{"replacement", "纸张幅面改为 A5，取代旧版 A4。", true},
		{"old retired", "旧版已作废，纸张幅面调整为 A5。", true},
		{"replacement itself revoked", "取代旧版的纸张幅面要求，现已撤销。", false},
		{"deleted", "纸张幅面上限已取消。", false},
		{"withdrawn", "纸张幅面临时要求已正式撤除。", false},
		{"lifted", "解除旧限制，纸张幅面依现场安排。", false},
		{"revoked", "纸张幅面规定已作废。", false},
		{"unmatched head", "上述限制已解除。", false},
		{"new subject", "请看会场平面图。", false},
		{"retired without deleting the old row", "纸张幅面原规则不再使用。", false},
		{"procedure still valid", "纸张幅面规则撤销后需双人复核。", true},
		{"action not withdrawal", "取消订单后必须核对纸张幅面。", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// New inserts may share a millisecond. This table exercises strictly later revisions.
			var tick int64 = 100
			svc := openSvc(t, t.TempDir(), WithNow(func() time.Time { tick++; return time.UnixMilli(tick) }))
			add := func(text, kind string) Memory {
				return save(t, svc, a, Input{Key: "size", Scope: ScopeAgent, Text: text, Kind: kind})
			}
			old := add("纸张幅面只能使用 A4。", KindRule)
			latest := add(tc.latest, KindFact)
			if tc.keep {
				checkRecall(t, svc, a, "纸张幅面", latest.ID)
			} else {
				checkRecall(t, svc, a, "纸张幅面")
			}
			ids := searchIDs(t, svc, a, Query{Query: "纸张幅面"})
			must(t, containsID(ids, old.ID), "manual search lost history: %v", ids)
		})
	}
}

func TestAutoRecallWithdrawal(t *testing.T) {
	t.Parallel()
	for _, text := range []string{
		"旧规则尚未撤销", "该限制并未取消", "未撤销旧规则", "没有解除该限制", "规定未被撤销",
		"不得撤销旧版要求", "禁止取消原规定", "不得将该规则作废", "禁止直接取消旧要求",
		"规则撤销后需双人复核", "要求撤销时必须登记", "撤销旧规则前，先登记。",
		"如果规则已失效，请提交申请", "规则尚未正式撤销。", "须在要求撤销之前登记", "撤销之前须先复核",
		"Not revoked.", "This must not be canceled.", "The rule was never withdrawn.",
		"旧版已废止，改用新规。", "改为两份，原规定已撤销。",
	} {
		if withdrawnForRecall(text) {
			t.Errorf("unexpected withdrawal %q", text)
		}
	}
	for _, text := range []string{
		"原规则不再使用", "自今天起不再沿用旧版", "原规则已撤销", "取消旧限制。", "取消之前的要求。",
		"曾经未撤销旧规则，现已终止。", "要求撤销时先登记，本项已取消。",
		"改为两份的决定已作废。", "This policy was revoked.",
	} {
		if !withdrawnForRecall(text) {
			t.Errorf("missed withdrawal %q", text)
		}
	}
}

func TestAutoRecallSameTimeAndProvenance(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	svc := openSvc(t, dir)
	yes, no := true, false
	write := func(id, key, txt string, ts int64, source *bool) {
		t.Helper()
		err := svc.write(t.Context(), func(tx *sql.Tx) error {
			return svc.put(t.Context(), tx, &Memory{Scope: ScopeGlobal, Kind: KindRule, ID: id, Key: key, Text: txt, Updated: ts, SourceVerified: source})
		})
		must(t, err == nil, "seed: %v", err)
	}
	write("one", "slot", "slot changes on Fridays", 5, nil)
	write("two", "slot", "slot changes on Sundays", 5, &yes)
	write("three", "slot", "unrelated text", 5, &yes)
	write("four", "seat", "seat spacing", 5, &yes)
	write("five", "seat", "seat spacing", 5, &yes)
	write("six", "format", "format sheet", 5, nil)
	write("seven", "format", "a different subject", 6, &no)
	write("eight", "", "unverified receipt", 5, &no)
	write("nine", "", "legacy receipt", 5, nil)
	write("ten", "tie", "tied source", 5, &no)
	write("eleven", "tie", "tied source", 5, &yes)
	must(t, svc.Close() == nil, "closing service")
	svc = openSvc(t, dir)
	a := Actor{}
	checkRecall(t, svc, a, "slot changes")
	checkRecall(t, svc, a, "seat spacing", "five")
	checkRecall(t, svc, a, "format sheet")
	checkRecall(t, svc, a, "unverified receipt")
	checkRecall(t, svc, a, "legacy receipt", "nine")
	checkRecall(t, svc, a, "tied source")
	checkRecall(t, svc, a, " ")
	checkRecall(t, svc, a, "!!")
	manual, err := svc.Search(t.Context(), a, Query{Query: "unverified"})
	must(t, err == nil && len(manual) == 1 && manual[0].SourceVerified != nil && !*manual[0].SourceVerified, "flag did not round-trip")
	raw, bad := tool(t, svc, a, "memory_search", map[string]any{"query": "unverified receipt"})
	must(t, !bad && strings.Contains(raw, "eight"), "manual MCP filtered by recall")
	b, err := json.Marshal(Memory{})
	must(t, err == nil && !strings.Contains(string(b), "sourceVerified"), "changed legacy JSON")
}

func TestAutoRecallVisibilityAndReadOnly(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	svc := openSvc(t, dir)
	a := Actor{Agent: "a", Project: filepath.Join(dir, "first")}
	b := Actor{Agent: "b", Project: filepath.Join(dir, "second")}
	add := func(actor Actor, scope, text string) Memory {
		return save(t, svc, actor, Input{Scope: scope, Key: "shared", Text: text, Kind: KindRule})
	}
	project := add(a, ScopeProject, "clay drying schedule")
	agent := add(a, ScopeAgent, "canvas drying schedule")
	global := add(a, ScopeGlobal, "watercolour drying schedule")
	add(b, ScopeProject, "clay drying schedule for B")
	add(b, ScopeAgent, "canvas drying schedule for B")
	checkRecall(t, svc, a, "clay drying", project.ID)
	checkRecall(t, svc, a, "canvas drying", agent.ID)
	checkRecall(t, svc, b, "watercolour drying", global.ID)
	checkRecall(t, svc, Actor{}, "clay drying")
	checkRecall(t, svc, Actor{}, "canvas drying")
	must(t, svc.Archive(t.Context(), project.ID, project.Version) == nil, "archive")
	must(t, svc.Forget(t.Context(), a, agent.ID) == nil, "forget")
	var before, after int
	must(t, svc.db.QueryRow("SELECT total_changes()").Scan(&before) == nil, "before")
	checkRecall(t, svc, a, "clay drying")
	checkRecall(t, svc, a, "canvas drying")
	checkRecall(t, svc, a, "watercolour drying", global.ID)
	must(t, svc.db.QueryRow("SELECT total_changes()").Scan(&after) == nil && before == after, "recall wrote to memory")
}

func TestAutoRecallCompetition(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, prompt string
		rows, want   []string
	}{
		{"two independent", "violin pitch lens aperture", []string{"violin pitch", "lens aperture"}, []string{"1", "2"}},
		{"winner", "violin pitch tuning guide lens aperture", []string{"violin pitch tuning guide", "lens aperture"}, []string{"1"}},
		{"overlap", "violet leaf oil guide", []string{"violet leaf oil", "leaf oil guide"}, []string{"1"}},
		{"competing values", "violet leaf oil guide", []string{"violet leaf oil 12 ml", "violet leaf oil 15 ml"}, nil},
		{"weak", "clarify requested location for projected violet exhibition", []string{"violet leaf"}, nil},
		{"short clue", "brush", []string{"brushes are green"}, nil},
		{"third contradicts first", "violin pitch lens aperture", []string{"violin pitch 441", "lens aperture", "violin pitch 442"}, nil},
		{"third contradicts second", "violin pitch lens aperture", []string{"violin pitch", "lens aperture 4", "lens aperture 8"}, []string{"1"}},
		{"identifier", "AB-5", []string{"AB-55 replacement", "use AB-5"}, []string{"2"}},
		{"bigrams", "核对装订页边的留白方案", []string{"装订和页边留白均需确认", "仅供装订使用"}, []string{"1"}},
		{"no partial word", "atlas", []string{"atlas" + strings.Repeat("x", 251)}, nil},
		// "atlas " costs two tokens. Each non-ASCII rune costs one.
		{"long Chinese", "atlas", []string{"atlas " + strings.Repeat("图", 254)}, []string{"1"}},
		{"never truncate", "atlas", []string{"atlas " + strings.Repeat("图", 255)}, nil},
		{"pair at 256", "violin pitch lens aperture", []string{"violin pitch" + strings.Repeat("琴", 125), "lens aperture" + strings.Repeat("光", 124)}, []string{"1", "2"}},
		{"pair at 257", "violin pitch lens aperture", []string{"violin pitch" + strings.Repeat("琴", 125), "lens aperture" + strings.Repeat("光", 125)}, []string{"1"}},
		// Both texts and the newline form one contiguous ASCII run.
		{"1024 ASCII", "violin pitch lens aperture", []string{"violin pitch" + strings.Repeat(" ", 499), "lens aperture" + strings.Repeat(" ", 499)}, []string{"1", "2"}},
		{"newline over", "violin pitch lens aperture", []string{"violin pitch" + strings.Repeat(" ", 500), "lens aperture" + strings.Repeat(" ", 499)}, []string{"1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var rows []Memory
			for i, text := range tc.rows {
				rows = append(rows, Memory{ID: string(rune('1' + i)), Text: text})
			}
			got := recallSelect(t.Context(), parseSearchPlan(tc.prompt), rows)
			var ids []string
			for i, m := range got {
				must(t, slices.Contains(tc.rows, m.Text), "result %d was truncated", i)
				ids = append(ids, m.ID)
			}
			must(t, slices.Equal(ids, tc.want), "got %v, want %v", ids, tc.want)
		})
	}
}

func TestAutoRecallDeadline(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	a := Actor{}
	save(t, svc, a, Input{Text: "ledger columns", Scope: ScopeGlobal})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	got, err := svc.AutoRecall(ctx, a, "ledger columns")
	must(t, len(got) == 0 && errors.Is(err, context.Canceled), "cancel: %v %v", got, err)
	// Occupy the Store's sole connection. The caller must not wait for its release.
	conn, err := svc.db.Conn(t.Context())
	must(t, err == nil, "conn: %v", err)
	defer conn.Close()
	parent, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	got, err = svc.AutoRecall(parent, a, "ledger columns")
	must(t, len(got) == 0 && err == nil && parent.Err() == nil, "internal timeout should skip: %v %v", got, err)
}

func TestAutoRecallWindowAndTransfer(t *testing.T) {
	t.Parallel()
	rows := make([]Memory, recallWindow+1)
	rows[0].Updated = 2
	rows[1].Updated = 1
	must(t, len(recallWindowRows(rows)) == 2, "split timestamp tie at cutoff")
	must(t, len(recallWindowRows(rows[:recallWindow])) == recallWindow, "complete timestamp tie excluded")
	yes, no := true, false
	plan := parseSearchPlan("比赛结束之后要把获奖名单发出去，帮忙确认样本有没有说清楚")
	for _, kind := range []string{KindPreference, KindProcedure} {
		for _, tc := range []struct {
			name string
			flag *bool
			want int
		}{{"legacy", nil, 1}, {"verified", &yes, 1}, {"unverified", &no, 0}} {
			rule := Memory{Text: "比赛报告应说明原始样本规模及来源", Kind: kind, SourceVerified: tc.flag}
			got := recallSelect(t.Context(), plan, []Memory{rule})
			must(t, len(got) == tc.want, "%s %s transfer returned %d", tc.name, kind, len(got))
		}
	}
}

func TestAutoRecallSQLiteWindow(t *testing.T) {
	t.Parallel()
	// Keep the real 20 ms timeout from masking a window bug on slow race builds.
	synctest.Test(t, func(t *testing.T) {
		svc := openSvc(t, t.TempDir())
		ctx := t.Context()
		seed := func(lo, hi int) {
			t.Helper()
			err := svc.write(ctx, func(tx *sql.Tx) error {
				for i := lo; i <= hi; i++ {
					m := Memory{ID: strconv.Itoa(i), Scope: ScopeGlobal, Kind: KindRule,
						Text: "filler " + strconv.Itoa(i), Updated: int64(i)}
					switch i {
					case 1:
						m.Text = "oldest compass"
					case 3:
						m.Updated, m.Text = 2, "amber boundary"
					case recallWindow:
						m.Text = "current anchor"
					}
					if err := svc.put(ctx, tx, &m); err != nil {
						return err
					}
				}
				return nil
			})
			must(t, err == nil, "seed: %v", err)
		}
		seed(1, recallWindow)
		checkRecall(t, svc, Actor{}, "oldest compass", "1")
		seed(recallWindow+1, recallWindow+1)
		checkRecall(t, svc, Actor{}, "oldest compass")
		checkRecall(t, svc, Actor{}, "amber boundary", "3")
		// ID 3 now ranks 1024, but its timestamp peer ID 2 ranks 1025.
		seed(recallWindow+2, recallWindow+2)
		checkRecall(t, svc, Actor{}, "amber boundary")
		checkRecall(t, svc, Actor{}, "current anchor", strconv.Itoa(recallWindow))
	})
}
