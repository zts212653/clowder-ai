//go:build windows || (darwin && !ios && !purego)

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type browserRequest struct {
	Type, ID, SessionID, AgentID, TopicID, Tool string
	TabIDs                                      []int
	Args                                        struct {
		Action, Tab, URL, Go, Ref, Text, TextGone, Key, Button, Direction, Script, Level string
		PromptText                                                                       *string
		Interactive, Double, Submit, Slowly, Screenshot, FullPage, PNG, Mobile, Front    bool
		Clear, Accept                                                                    *bool
		MaxChars, Limit, Amount, Width, Height                                           int
		X, Y                                                                             *float64
		Scale, Seconds, Timeout                                                          float64
		Modifiers, Values, Paths                                                         []string
	}
}

func (h *browserHost) reap(req browserRequest) browserMap {
	reapedSelected := false
	if req.Type == "reap_session" {
		if _, ok := h.selected[req.SessionID]; ok {
			delete(h.selected, req.SessionID)
			reapedSelected = true
		}
	} else if req.Type == "clean_all" {
		if len(h.selected) > 0 {
			clear(h.selected)
			reapedSelected = true
		}
	}
	revBefore := h.rev
	var closed []int
	for _, t := range h.tabs {
		if t.Owner == "" && (req.Type == "clean_all" || req.Type == "reap_session" && t.lastSession == req.SessionID) {
			if len(t.engine.Dialog()) != 0 {
				t.fail(t.answerDialog(false, ""))
			}
			if t.Step != nil || t.collabHold != nil || (t.Operator != "" && t.Operation == "") {
				t.stopCollabHold()
				t.Operator = ""
				t.Step = nil
				t.emit()
			}
		}
		if t.Owner == "" || t.Paused {
			continue
		}

		if req.Type == "clean_all" || req.Type == "reap_session" && req.SessionID == t.Owner || req.Type == "reap_tabs" && slices.Contains(req.TabIDs, t.BrowserID) {
			closed = append(closed, t.BrowserID)
			h.dropTab(t)
		}
	}
	if reapedSelected && h.rev == revBefore {
		h.nextRev()
	}
	return browserMap{"closedTabIds": closed}
}
func (h *browserHost) dropTab(t *browserTab) {
	if h.active == t {
		h.hide()
	}
	t.dispose()
}
func (h *browserHost) newManaged(req browserRequest) (*browserTab, error) {
	raw := strings.TrimSpace(req.Args.URL)
	if parsed, err := url.Parse(raw); raw != "" && err == nil && parsed.Scheme == "" {
		raw = "https://" + raw
	}
	u, err := h.target(raw)
	if err != nil {
		return nil, err
	}
	if len(h.tabs)-h.userCount() >= 4 {
		oldest := h.evictionCandidate(req.SessionID)
		if oldest == nil {
			return nil, errors.New("CAPACITY: all four managed tabs are busy or protected")
		}
		h.dropTab(oldest)
	}
	t := &browserTab{host: h, used: time.Now(), browserState: browserState{TabID: fmt.Sprintf("agent-%d", h.seq+1), TopicID: req.TopicID, URL: u, Owner: req.SessionID, Loading: true}}
	if h.tabs[t.TabID] != nil {
		return nil, errors.New("tab id conflict")
	}
	h.addTab(t)
	t.emit()
	if req.Args.Front && h.bridge != nil {
		h.bridge.emitSSE("browser_front", map[string]any{"tabId": t.TabID, "topicId": t.TopicID, "rev": t.Rev})
	}
	if err = h.start(); err == nil {
		err = t.create()
	}
	if err != nil {
		t.dispose()
		return nil, err
	}
	return t, nil
}

// evictionCandidate picks the least-recently-used idle managed tab to free a
// capacity slot while keeping the global cap of four WebViews. Tabs owned by the
// requesting session are preferred; when none is idle, the oldest idle tab from
// another session may be reclaimed. Busy, paused, loading, foreground and user
// tabs are always protected.
func (h *browserHost) evictionCandidate(sessionID string) *browserTab {
	var oldest, oldestLocal *browserTab
	for _, t := range h.tabs {
		if t.Owner == "" || t.Paused || t.Operation != "" || t.Loading || t == h.active {
			continue
		}
		if oldest == nil || t.used.Before(oldest.used) {
			oldest = t
		}
		if t.Owner == sessionID && (oldestLocal == nil || t.used.Before(oldestLocal.used)) {
			oldestLocal = t
		}
	}
	if oldestLocal != nil {
		return oldestLocal
	}
	return oldest
}
func (h *browserHost) canOperate(t *browserTab, req browserRequest) bool {
	// A tab owned by a session is only reachable by that session: never let an
	// empty session id match an empty owner or cross sessions.
	if req.SessionID != "" && t.Owner == req.SessionID {
		return true
	}
	if t.Owner != "" {
		return false
	}
	// User tabs are operatable by an agent only within the topic that owns them.
	return t.TopicID != "" && req.TopicID != "" && t.TopicID == req.TopicID
}
func (h *browserHost) resolve(req browserRequest) (*browserTab, browserMap, error) {
	if req.Type != "call" {
		return nil, h.reap(req), nil
	}
	if req.SessionID == "" {
		return nil, nil, errors.New("session required")
	}
	a := req.Args
	tabs := req.Tool == "browser_tabs"
	if tabs && (a.Action == "" || a.Action == "list") {
		var b strings.Builder
		var tabs []*browserTab
		for _, t := range h.tabs {
			tabs = append(tabs, t)
		}
		slices.SortFunc(tabs, func(a, b *browserTab) int { return a.BrowserID - b.BrowserID })
		for _, t := range tabs {
			if h.canOperate(t, req) {
				fmt.Fprintf(&b, "t%d %s %s (managed=%t paused=%t)\n", t.BrowserID, t.Title, t.URL, t.Owner != "", t.Paused)
			}
		}
		return nil, browserMap{"text": b.String()}, nil
	}
	id := h.selected[req.SessionID]
	if a.Tab != "" {
		var err error
		id, err = strconv.Atoi(strings.TrimPrefix(a.Tab, "t"))
		if err != nil || id <= 0 {
			return nil, nil, errors.New("invalid tab")
		}
	}
	var target *browserTab
	if tabs && a.Action == "new" || req.Tool == "browser_navigate" && id == 0 && a.URL != "" {
		t, err := h.newManaged(req)
		if err != nil {
			return nil, nil, err
		}
		target = t
	} else {
		for _, t := range h.tabs {
			if t.BrowserID == id && h.canOperate(t, req) {
				target = t
				break
			}
		}
	}
	if target == nil {
		return nil, nil, errors.New("select a tab or open a new one")
	}
	if err := target.available(); err != nil {
		return nil, nil, err
	}
	if tabs && a.Action == "close" {
		if target.Owner != req.SessionID {
			return nil, nil, errors.New("cannot close a user tab")
		}
		h.dropTab(target)
		return nil, browserMap{"closedTabIds": []int{id}}, nil
	}
	h.selected[req.SessionID] = target.BrowserID
	return target, nil, nil
}
func (h *browserHost) handle(ctx context.Context, req browserRequest) (result browserMap, retErr error) {
	var t *browserTab
	var out browserMap
	var created bool
	start := time.Now()
	err := h.onUI(ctx, func() error {
		before := h.seq
		var err error
		t, out, err = h.resolve(req)
		created = h.seq != before
		return err
	})
	if err != nil || t == nil {
		return out, err
	}
	select {
	case t.gate <- struct{}{}:
		defer func() { <-t.gate }()
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-t.gone:
		return nil, errors.New("tab closed")
	}
	op, cancel := context.WithCancel(ctx)
	defer cancel()
	defer func() {
		if op.Err() != nil && ctx.Err() == nil {
			if reason := h.onUI(ctx, t.available); reason != nil {
				retErr = reason
			}
		}
	}()
	if err = h.onUI(op, func() error { return t.begin(req, cancel) }); err != nil {
		return nil, err
	}
	step := browserStep{Tool: req.Tool, Agent: req.AgentID, Result: "done"}
	if req.Tool == "browser_type" {
		step.Count = utf8.RuneCountInString(req.Args.Text)
	}
	defer func() {
		_ = h.onUI(h.lifetime, func() error {
			if !t.Paused {
				step.MS = time.Since(start).Milliseconds()
				if retErr != nil {
					step.Result = "failed"
				} else if len(t.engine.Dialog()) > 0 {
					step.Result = "dialog"
				}
				t.Step = &step
			}
			t.finish()
			return nil
		})
	}()
	if req.Tool != "browser_snapshot" && req.Tool != "browser_text" {
		req.Args.Interactive, req.Args.MaxChars = t.interactive, t.maxChars
	}

	out = browserMap{}
	if req.Tool == "browser_dialog" {
		accept := req.Args.Accept == nil || *req.Args.Accept
		err = h.onUI(op, func() error {
			var prompt struct{ Initial string }
			if req.Args.PromptText != nil {
				prompt.Initial = *req.Args.PromptText
			} else if d := t.engine.Dialog(); len(d) > 0 {
				if err := json.Unmarshal(d, &prompt); err != nil {
					return err
				}
			}
			return t.answerDialog(accept, prompt.Initial)
		})
	} else if len(t.engine.Dialog()) == 0 {
		if err = t.prepare(op); err == nil {
			ready := time.Since(start).Milliseconds()
			if labeler, ok := any(&t.engine).(interface{ Label(string) string }); ok {
				step.Target = labeler.Label(req.Args.Ref)
			}
			if req.Tool == "browser_click" && req.Args.X != nil && req.Args.Y != nil {
				step.Target = fmt.Sprintf("(%.0f, %.0f)", *req.Args.X, *req.Args.Y)
			}
			if req.Tool == "browser_type" && req.Args.Text != "" && strings.Contains(step.Target, req.Args.Text) {
				step.Target = ""
			}
			err = t.execute(op, req, created, out)
			tree, _ := out["treeMs"].(int64)
			nav, _ := out["navMs"].(int64)
			out["timing"] = [3]int64{ready + nav, time.Since(start).Milliseconds() - ready - nav - tree, tree}
			if snapshot, ok := out["snapshot"].(string); ok {
				scoped := req.Tool == "browser_snapshot" && req.Args.Ref != ""
				out["scoped"] = scoped
				mode := fmt.Sprintf("%t/%d", req.Args.Interactive, req.Args.MaxChars)
				out["mode"] = mode
				changed := out["changed"] == true
				if err == nil && !scoped {
					hash := sha256.Sum256([]byte(snapshot))
					changed = changed || (t.snapMode == mode && t.snapHash != hash)
					t.snapMode, t.snapHash = mode, hash
				}
				if req.Tool == "browser_snapshot" && !scoped && err == nil {
					t.interactive, t.maxChars = req.Args.Interactive, req.Args.MaxChars
				}
				if out["fullSnapshot"] == nil && req.Tool != "browser_wait" {
					step.Result = "sent"
					if changed {
						step.Result = "changed"
					}
				}
			}
		}
	}
	if err != nil && !errors.Is(err, errModal) {
		return nil, err
	}
	err = h.onUI(op, func() error {
		if err := t.available(); err != nil {
			return err
		}
		out["tabId"] = t.BrowserID
		out["url"] = t.URL
		out["title"] = t.Title
		if t.Owner == req.SessionID {
			out["ownedTabId"] = t.BrowserID
		}
		if d := t.engine.Dialog(); len(d) > 0 {
			out["dialog"] = d
		}
		return nil
	})
	return out, err
}
