package memory

import (
	"context"
	"database/sql"
	"math/bits"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	recallTimeout = 20 * time.Millisecond
	recallWindow  = 1024
	// Estimated tokens for whole bodies, including the newline between them.
	recallTextBudget = 256
)

// AutoRecall returns optional evidence for a new task. The caller decides whether
// to inject it. Scan the newest 1024 visible active rows, dropping incomplete
// timestamp groups. A local timeout means no evidence, never partial results.
// Search and the MCP tools deliberately retain their broader lookup semantics.
func (s *Store) AutoRecall(ctx context.Context, actor Actor, prompt string) ([]Memory, error) {
	if s == nil {
		return nil, sql.ErrConnDone
	}
	budget, cancel := context.WithTimeout(ctx, recallTimeout)
	defer cancel()
	a, err := normalizeActor(actor)
	if err != nil {
		return nil, err
	}
	prompt = strings.TrimSpace(prompt)
	if len(prompt) > 8192 {
		return nil, ErrInvalid
	}
	if utf8.RuneCountInString(prompt) < 2 {
		return nil, ctx.Err()
	}
	plan := parseSearchPlan(prompt)
	if len(plan.segments) == 0 {
		return nil, ctx.Err()
	}
	cond, args := visibleCond(a, Query{})
	// A newer correction need not mention any search term. Read a single
	// bounded snapshot BEFORE matching, across kinds and within actor scope.
	rows, err := queryMemories(budget, s.db, "SELECT m.payload FROM memories m WHERE "+cond+
		" ORDER BY m.updated DESC,m.rowid DESC LIMIT ?", append(args, recallWindow+1)...)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if budget.Err() != nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	selected := recallSelect(budget, plan, recallWindowRows(rows))
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if deadline, _ := budget.Deadline(); !time.Now().Before(deadline) {
		return nil, nil
	}
	return selected, nil
}

func recallWindowRows(rows []Memory) []Memory {
	if len(rows) > recallWindow {
		// Drop the whole boundary timestamp: an unseen peer could contradict it.
		cutoff := rows[recallWindow].Updated
		for len(rows) > 0 && rows[len(rows)-1].Updated == cutoff {
			rows = rows[:len(rows)-1]
		}
	}
	return rows
}

type recallKey struct{ scope, owner, key string }

// Input is newest first. A rejected head still shadows every older revision.
// Records without a stable key are independent, including across kinds.
func recallHeads(rows []Memory) []Memory {
	heads := make(map[recallKey]int)
	out := rows[:0]
	for _, m := range rows {
		if m.Key != "" {
			k := recallKey{m.Scope, m.Owner, m.Key}
			if i, ok := heads[k]; ok {
				head := &out[i]
				if m.Updated == head.Updated && (m.Text != head.Text || !verifiedForRecall(m)) {
					head.Text = "" // unresolved or unverified tie, never break it by rowid
				}
				continue
			}
			heads[k] = len(out)
		}
		out = append(out, m)
	}
	return out
}

func verifiedForRecall(m Memory) bool { return m.SourceVerified == nil || *m.SourceVerified }

// Match statements of withdrawal, not ordinary instructions about cancelling
// an operation. An explicit replacement can itself be the new live instruction.
var (
	recallWithdrawal = regexp.MustCompile(`(?i)` +
		`(?:已|现|正式|彻底|即日起|规则|约束|要求|限制|规定|政策|措施|指令|本项|此项)(?:经|被|于[^，。；]{1,12}|正式|彻底|全部|明确|予以){0,2}` +
		`(?:取消|撤销|撤回|撤除|废止|作废|失效|解除|终止|停用)|` +
		`(?:取消|解除|废止|撤销|作废)(?:旧|原|此|该|上述|之前的|先前|临时|[：:。]|$)|` +
		`不再(?:生效|适用|执行|使用|沿用|有效|要求|需要遵守)|` +
		`\b(?:revoked|cancelled|canceled|rescinded|withdrawn|repealed|no longer (?:applies|valid|in effect))\b`)
	// Match local context only. A later clause may still revoke the rule.
	recallHypothetical = regexp.MustCompile(`(?i)(?:(?:未|没有|不得|禁止)(?:被|将|把|直接|擅自)?(?:该|此|本|原|旧)?|(?:如果|若|假如|一旦)[^，。；,;\n]{0,16}|` +
		`\b(?:not|never)\s+(?:(?:be|been|formally|officially)\s+){0,2})\s*$`)
	recallProcess     = regexp.MustCompile(`^\s*(?:版|规则|限制|规定|要求|指令|政策)?(?:之|以)?(?:前|后|时|期间)`)
	recallReplacement = regexp.MustCompile(`(?i)(?:改为|改用|调整为|更新为|变更为|上调至|下调至|替代|取代|以[^，。；]{1,24}为准)|` +
		`\b(?:replaces|supersedes|changed to|replaced by)\b`)
)

func withdrawnForRecall(text string) bool {
	for _, loc := range recallWithdrawal.FindAllStringIndex(text, -1) {
		prefix, suffix := text[:loc[0]], text[loc[1]:]
		if recallHypothetical.MatchString(prefix) || recallProcess.MatchString(suffix) {
			continue
		}
		if recallReplacement.MatchString(suffix) {
			continue
		}
		// A replacement may itself be revoked. Preserve an earlier change
		// only when this clause explicitly retires the old terms.
		clause := prefix
		if i := strings.LastIndexAny(prefix, "，；。,;\n"); i >= 0 {
			clause = prefix[i:]
		}
		if !recallReplacement.MatchString(prefix) || !strings.ContainsAny(clause, "原旧") {
			return true
		}
	}
	return false
}

type recallHit struct {
	memory  Memory
	support uint64
	score   int
}

// Reuse Search's Han bigrams and ASCII boundaries, but count independent
// evidence instead of giving a short segment the same weight as a long one.
func recallSupport(p searchPlan, text string) (support uint64, unit uint, runs int) {
	for _, seg := range p.segments {
		if unit >= 64 {
			break
		}
		if seg.han {
			prev := false
			for _, term := range seg.terms {
				if unit >= 64 {
					break
				}
				matched := utf8.RuneCountInString(term) > 1 && strings.Contains(text, term)
				if matched {
					support |= 1 << unit
					if !prev {
						runs++
					}
				}
				prev = matched
				unit++
			}
		} else {
			if (seg.literal && literalInText(text, seg.raw)) || (!seg.literal && phraseInText(text, seg.tokens)) {
				support |= 1 << unit
				runs++
			}
			unit++
		}
	}
	return support, unit, runs
}

func recallMatch(p searchPlan, m Memory) recallHit {
	text := strings.ToLower(m.Text)
	exact := literalInText(text, p.lowered) || strings.EqualFold(m.Key, p.lowered)
	support, unit, runs := recallSupport(p, text)
	n := bits.OnesCount64(support)
	// Separate subject cues from a suffix that merely names the operation.
	// Legacy preferences and procedures use the same threshold as verified ones.
	early := bits.TrailingZeros64(support) < int((unit+1)/2)
	reusable := verifiedForRecall(m) && (m.Kind == KindPreference || m.Kind == KindProcedure)
	strong := n >= 5 || runs >= 3 || (n >= 4 && runs >= 2 && early)
	short := unit <= 6 && n >= 2
	transfer := reusable && early && (runs >= 2 || n >= 3)
	if !exact && !strong && !short && !transfer {
		return recallHit{}
	}
	if exact {
		n += 5
	}
	return recallHit{m, support, n}
}

// Estimate one token per non-ASCII rune and ceil(n/4) per contiguous ASCII
// run. The newline separating two bodies can be part of the same run.
func recallTokens(text string) int {
	tokens, ascii := 0, 0
	for _, r := range text {
		if r >= utf8.RuneSelf {
			tokens++
			ascii = 0
			continue
		}
		if ascii%4 == 0 {
			tokens++
		}
		ascii++
	}
	return tokens
}

func recallSelect(ctx context.Context, p searchPlan, rows []Memory) []Memory {
	var first, second recallHit
	var hits []recallHit
	for _, m := range recallHeads(rows) {
		if ctx.Err() != nil {
			return nil
		}
		if m.Text == "" || !verifiedForRecall(m) {
			continue
		}
		h := recallMatch(p, m)
		if h.score == 0 || withdrawnForRecall(m.Text) {
			continue
		}
		hits = append(hits, h)
		if h.score > first.score {
			first, second = h, first
		} else if h.score > second.score {
			second = h
		}
	}
	if first.score == 0 || recallTokens(first.memory.Text) > recallTextBudget || first.ambiguous(hits) {
		return nil
	}
	out := []Memory{first.memory}
	// Never fill a slot with a weaker restatement or another uncertain answer.
	if second.score*3 >= first.score*2 && first.support&second.support == 0 &&
		first.memory.Text != second.memory.Text && !second.ambiguous(hits) &&
		recallTokens(first.memory.Text+"\n"+second.memory.Text) <= recallTextBudget {
		return append(out, second.memory)
	}
	return out
}

// Look beyond the top two. A third row can also contradict a chosen answer.
// Near peers matching at least 75% of the same clues need explicit resolution.
func (h recallHit) ambiguous(hits []recallHit) bool {
	for _, other := range hits {
		if other.memory.Text == h.memory.Text || other.score*3 < h.score*2 {
			continue
		}
		shared := bits.OnesCount64(h.support & other.support)
		if shared*4 >= 3*bits.OnesCount64(h.support|other.support) {
			return true
		}
	}
	return false
}
