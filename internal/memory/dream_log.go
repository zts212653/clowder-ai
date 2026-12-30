package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

type dreamChange struct {
	Before  Memory  `json:"before"`
	After   Memory  `json:"after"`
	Related *Memory `json:"related,omitempty"`
	Action  string  `json:"action"`
}

type memRowState struct {
	exists   bool
	archived string
	version  int64
}

func (ch dreamChange) matchesVersion(current int64) bool {
	return ch.After.Version > 0 && ch.After.Version == current
}

type forgottenMatchSet struct {
	byFP   map[string]bool
	byText map[string]bool
}

func (f forgottenMatchSet) matches(m Memory) bool {
	if m.Text == "" {
		return false
	}
	prefix := m.Scope + "\x00" + m.Owner + "\x00"
	return f.byFP[prefix+fingerprint(m.Text)] || f.byText[prefix+m.Text]
}

func (s *Store) loadMemoryStates(ctx context.Context, ids []string) (map[string]memRowState, error) {
	states := make(map[string]memRowState)
	if len(ids) == 0 {
		return states, nil
	}
	seen := make(map[string]struct{}, len(ids))
	uniq := make([]string, 0, len(ids))
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		uniq = append(uniq, id)
	}
	const chunk = 400
	for i := 0; i < len(uniq); i += chunk {
		end := i + chunk
		if end > len(uniq) {
			end = len(uniq)
		}
		part := uniq[i:end]
		marks := strings.Repeat("?,", len(part)-1) + "?"
		args := make([]any, len(part))
		for j, id := range part {
			args[j] = id
		}
		// perf:allow chunked batch IN query (up to 400 IDs per statement)
		rows, err := s.db.QueryContext(ctx, "SELECT id,archived,version FROM memories WHERE id IN ("+marks+")", args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, archived string
			var version int64
			if err := rows.Scan(&id, &archived, &version); err != nil {
				_ = rows.Close()
				return nil, err
			}
			states[id] = memRowState{exists: true, archived: archived, version: version}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return states, nil
}

// loadForgottenMatches checks all candidate refs against archived='forgotten'
// rows in batched row-value IN queries matching forgottenFence semantics
// (same scope, owner, and either fingerprint or exact text).
func (s *Store) loadForgottenMatches(ctx context.Context, refs []Memory) (forgottenMatchSet, error) {
	out := forgottenMatchSet{
		byFP:   make(map[string]bool),
		byText: make(map[string]bool),
	}
	if len(refs) == 0 {
		return out, nil
	}
	type refKey struct{ scope, owner, fp, text string }
	seen := make(map[refKey]struct{}, len(refs))
	uniq := make([]refKey, 0, len(refs))
	for _, m := range refs {
		if m.Text == "" {
			continue
		}
		k := refKey{scope: m.Scope, owner: m.Owner, fp: fingerprint(m.Text), text: m.Text}
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		uniq = append(uniq, k)
	}
	// Each tuple adds 6 bound parameters (3 for fingerprint IN, 3 for text IN); 100*6 = 600 < 999.
	const chunk = 100
	for i := 0; i < len(uniq); i += chunk {
		end := i + chunk
		if end > len(uniq) {
			end = len(uniq)
		}
		part := uniq[i:end]
		tupleMarks := strings.Repeat("(?,?,?),", len(part)-1) + "(?,?,?)"
		args := make([]any, 0, len(part)*6)
		for _, k := range part {
			args = append(args, k.scope, k.owner, k.fp)
		}
		for _, k := range part {
			args = append(args, k.scope, k.owner, k.text)
		}
		q := "SELECT scope,owner,fingerprint,text FROM memories WHERE archived='forgotten' AND ((scope,owner,fingerprint) IN (" + tupleMarks + ") OR (scope,owner,text) IN (" + tupleMarks + "))"
		// perf:allow chunked row-value IN batch query (up to 100 refs per statement)
		rows, err := s.db.QueryContext(ctx, q, args...)
		if err != nil {
			return out, err
		}
		for rows.Next() {
			var scope, owner, fp, text string
			if err := rows.Scan(&scope, &owner, &fp, &text); err != nil {
				_ = rows.Close()
				return out, err
			}
			prefix := scope + "\x00" + owner + "\x00"
			out.byFP[prefix+fp] = true
			out.byText[prefix+text] = true
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return out, err
		}
		if err := rows.Close(); err != nil {
			return out, err
		}
	}
	return out, nil
}

func isMemoryForgotten(m Memory, states map[string]memRowState, fms forgottenMatchSet) bool {
	if m.Archived == "forgotten" {
		return true
	}
	if st, ok := states[m.ID]; ok && st.archived == "forgotten" {
		return true
	}
	return fms.matches(m)
}

func isChangeBeforeForgotten(ch dreamChange, states map[string]memRowState, fms forgottenMatchSet) bool {
	if isMemoryForgotten(ch.Before, states, fms) || (ch.After.ID != "" && states[ch.After.ID].archived == "forgotten") {
		return true
	}
	if ch.Action == "merge" && isMemoryForgotten(ch.After, states, fms) {
		return true
	}
	if ch.Action == "merged" && ch.Related != nil && isMemoryForgotten(*ch.Related, states, fms) {
		return true
	}
	return false
}

func isInPlaceContentChange(ch dreamChange) bool {
	return ch.After.Archived == "" && ch.After.Text != "" && (ch.Action == "update" || ch.Action == "merge" || ch.After.Text != ch.Before.Text)
}

func dreamPreviewText(text string) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	if collapsed == "" {
		return ""
	}
	runes := []rune(collapsed)
	if len(runes) > 48 {
		return string(runes[:48]) + "…"
	}
	return collapsed
}

func (s *Store) ListDreams(ctx context.Context) ([]DreamRunView, error) {
	if s == nil {
		return nil, sql.ErrConnDone
	}
	rows, err := s.db.QueryContext(ctx, "SELECT id,scope,owner,at,reason,summary,changes,rolled_back FROM dream_runs ORDER BY at DESC,rowid DESC LIMIT ?", dreamLogKeepLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type dreamRow struct {
		id, scope, owner, reason, summary string
		at, rb                            int64
		changes                           []dreamChange
	}
	rawRows := []dreamRow{}
	ids := []string{}
	refs := []Memory{}
	for rows.Next() {
		var r dreamRow
		var raw string
		if err := rows.Scan(&r.id, &r.scope, &r.owner, &r.at, &r.reason, &r.summary, &raw, &r.rb); err != nil {
			return nil, err
		}
		if raw != "" {
			if err := json.Unmarshal([]byte(raw), &r.changes); err != nil {
				return nil, fmt.Errorf("decode dream run %s: %w", r.id, err)
			}
		}
		for _, ch := range r.changes {
			if ch.Before.ID != "" {
				ids = append(ids, ch.Before.ID)
			}
			if ch.After.ID != "" {
				ids = append(ids, ch.After.ID)
			}
			refs = append(refs, ch.Before)
			if isInPlaceContentChange(ch) {
				refs = append(refs, ch.After)
			}
			if ch.Action == "merged" && ch.Related != nil {
				if ch.Related.ID != "" {
					ids = append(ids, ch.Related.ID)
				}
				refs = append(refs, *ch.Related)
			}
		}
		rawRows = append(rawRows, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	states, err := s.loadMemoryStates(ctx, ids)
	if err != nil {
		return nil, err
	}
	fms, err := s.loadForgottenMatches(ctx, refs)
	if err != nil {
		return nil, err
	}
	out := make([]DreamRunView, 0, len(rawRows))
	for _, r := range rawRows {
		rolledBack := r.rb != 0
		view := DreamRunView{
			ID:          r.id,
			CreatedAt:   nowRFC3339(r.at),
			Summary:     r.summary,
			RolledBack:  rolledBack,
			Reason:      r.reason,
			Scope:       r.scope,
			Owner:       r.owner,
			ChangeCount: len(r.changes),
		}
		if len(r.changes) > 0 {
			first := r.changes[0]
			inPlace := isInPlaceContentChange(first)
			hidden := isChangeBeforeForgotten(first, states, fms) ||
				(inPlace && isMemoryForgotten(first.After, states, fms))
			if hidden {
				view.PreviewHidden = true
			} else if inPlace {
				view.Preview = dreamPreviewText(first.After.Text)
			} else {
				view.Preview = dreamPreviewText(first.Before.Text)
			}
			if !rolledBack {
				for _, ch := range r.changes {
					if !isChangeBeforeForgotten(ch, states, fms) &&
						states[ch.After.ID].exists &&
						ch.matchesVersion(states[ch.After.ID].version) {
						view.RestorableCount++
					}
				}
			}
		}
		out = append(out, view)
	}
	return out, nil
}

func (s *Store) GetDreamDetail(ctx context.Context, id string) (DreamDetailView, error) {
	if s == nil {
		return DreamDetailView{}, sql.ErrConnDone
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return DreamDetailView{}, ErrInvalid
	}
	var scope, owner, reason, summary, raw string
	var at, rb int64
	err := s.db.QueryRowContext(ctx, "SELECT scope,owner,at,reason,summary,changes,rolled_back FROM dream_runs WHERE id=?", id).
		Scan(&scope, &owner, &at, &reason, &summary, &raw, &rb)
	if err == sql.ErrNoRows {
		return DreamDetailView{}, ErrNotFound
	}
	if err != nil {
		return DreamDetailView{}, err
	}
	var changes []dreamChange
	if raw != "" {
		if err := json.Unmarshal([]byte(raw), &changes); err != nil {
			return DreamDetailView{}, fmt.Errorf("decode dream run %s: %w", id, err)
		}
	}
	ids := make([]string, 0, len(changes)*3)
	refs := make([]Memory, 0, len(changes)*2)
	for _, ch := range changes {
		if ch.Before.ID != "" {
			ids = append(ids, ch.Before.ID)
		}
		if ch.After.ID != "" {
			ids = append(ids, ch.After.ID)
		}
		refs = append(refs, ch.Before)
		if isInPlaceContentChange(ch) {
			refs = append(refs, ch.After)
		}
		if ch.Related != nil {
			if ch.Related.ID != "" {
				ids = append(ids, ch.Related.ID)
			}
			refs = append(refs, *ch.Related)
		}
	}
	states, err := s.loadMemoryStates(ctx, ids)
	if err != nil {
		return DreamDetailView{}, err
	}
	fms, err := s.loadForgottenMatches(ctx, refs)
	if err != nil {
		return DreamDetailView{}, err
	}
	rolledBack := rb != 0
	views := make([]DreamChangeView, 0, len(changes))
	for _, ch := range changes {
		cv := DreamChangeView{
			Action: ch.Action,
			After:  DreamAfterView{Archived: ch.After.Archived},
		}
		beforeForgotten := isChangeBeforeForgotten(ch, states, fms)
		afterForgotten := isInPlaceContentChange(ch) && isMemoryForgotten(ch.After, states, fms)
		if beforeForgotten {
			cv.Unavailable = "forgotten"
			cv.Restorable = false
		} else {
			cv.Before = &DreamRefView{ID: ch.Before.ID, Kind: ch.Before.Kind, Text: ch.Before.Text}
			if isInPlaceContentChange(ch) && !afterForgotten {
				cv.After.Kind = ch.After.Kind
				cv.After.Text = ch.After.Text
			}
			if !states[ch.After.ID].exists {
				cv.Unavailable = "missing"
				cv.Restorable = false
			} else if !rolledBack && !ch.matchesVersion(states[ch.After.ID].version) {
				cv.Unavailable = "modified"
			} else if !rolledBack {
				cv.Restorable = true
			}
		}
		if ch.Related != nil {
			if isMemoryForgotten(*ch.Related, states, fms) {
				cv.RelatedUnavailable = "forgotten"
			} else {
				cv.Related = &DreamRefView{ID: ch.Related.ID, Kind: ch.Related.Kind, Text: ch.Related.Text}
			}
		}
		views = append(views, cv)
	}
	return DreamDetailView{
		ID:          id,
		CreatedAt:   nowRFC3339(at),
		Reason:      reason,
		Scope:       scope,
		Owner:       owner,
		Summary:     summary,
		ChangeCount: len(changes),
		RolledBack:  rolledBack,
		Changes:     views,
	}, nil
}
