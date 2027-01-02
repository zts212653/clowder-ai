package main

import (
	"encoding/json"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestBrowserCallbackLifetime(t *testing.T) {
	t.Parallel()
	var got uintptr
	c := callback(func(a uintptr, _ *wvObject) { got = a })
	if unsafe.Offsetof(c.table) != 0 {
		t.Fatal("COM vtable must be first")
	}
	syscall.SyscallN(c.table[1], word(c))
	drop(c)
	syscall.SyscallN(c.table[3], word(c), 42, 0)
	if got != 42 {
		t.Fatal("callback failed")
	}
	syscall.SyscallN(c.table[2], word(c))
	if _, ok := wvHandles.Load(c); ok {
		t.Fatal("callback retained after final Release")
	}
}

func TestOptionsCrossInterfaceLifetime(t *testing.T) {
	t.Parallel()
	opts := newOptions()
	query := func(c *wvCallback, index int) *wvCallback {
		var out *wvCallback
		hr, _, _ := syscall.SyscallN(c.table[0], word(c), uintptr(unsafe.Pointer(&optionIDs[index])), uintptr(unsafe.Pointer(&out)))
		if hr != 0 || out != opts.parts[index] {
			t.Fatal("QueryInterface failed", hr)
		}
		return out
	}
	overlay := query(opts.parts[0], 2)
	drop(opts.parts[0])
	second := query(overlay, 1)
	drop(overlay)
	base := query(second, 0)
	drop(second)
	if _, ok := wvHandles.Load(opts); !ok {
		t.Fatal("premature release")
	}
	drop(base)
	if _, ok := wvHandles.Load(opts); ok {
		t.Fatal("options leaked")
	}
}

func TestBrowserStopDuringStartup(t *testing.T) {
	t.Parallel()
	h := browserHost{tabs: map[string]*browserTab{}, bridge: &desktopBridge{}, starting: true}
	stop := browserCommand{Action: "stop", TabID: "a"}
	if _, err := h.command(stop); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{Action: "create", TabID: "a", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(stop); err != nil {
		t.Fatal(err)
	}
	s, err := h.command(browserCommand{Action: "state", TabID: "a"})
	if err != nil || s.Error != "" {
		t.Fatal("stop poisoned startup", err, s)
	}
}

func TestBrowserViewportOrder(t *testing.T) {
	t.Parallel()
	h := browserHost{}
	for _, cmd := range []browserCommand{{Action: "hide", Seq: 3}, {Action: "present", Seq: 2}} {
		if _, err := h.command(cmd); err != nil {
			t.Fatal(err)
		}
	}
	if h.view.Action != "hide" {
		t.Fatal("late present won")
	}
}

func TestBrowserCapacity(t *testing.T) {
	t.Parallel()
	for _, pinned := range []bool{false, true} {
		h := &browserHost{tabs: map[string]*browserTab{}}
		for i, id := range []string{"current", "pinned", "other"} {
			h.tabs[id] = &browserTab{host: h, browserState: browserState{TabID: id}, used: time.Unix(int64(i), 0), pinned: id == "pinned" || pinned}
		}
		h.active = h.tabs["current"]
		h.starting = true
		h.bridge = &desktopBridge{}
		fourth := browserCommand{Action: "create", TabID: "fourth", URL: "https://example.org/"}
		state, err := h.command(fourth)
		if err != nil || len(h.tabs) != 3 || h.tabs["current"] != h.active || h.tabs["pinned"] == nil || h.tabs["other"] == nil {
			t.Fatal("existing page lost", err)
		}
		if pinned {
			if len(state.Limit) != 3 {
				t.Fatal("missing fixed choices", state)
			}
		} else if len(state.Limit) != 1 || state.Limit[0].TabID != "current" {
			t.Fatal("expected oldest non-pinned option", state)
		}
		if _, err = h.command(browserCommand{Action: "destroy", TabID: "other"}); err != nil {
			t.Fatal(err)
		}
		state, err = h.command(fourth)
		if err != nil || len(state.Limit) > 0 || !state.Loading || h.tabs["fourth"] == nil {
			t.Fatal("slot not released", err, state)
		}
	}
}

func TestEmbeddedBrowserOwnership(t *testing.T) {
	t.Parallel()
	h := &browserHost{relayHost: relayHost{selected: map[string]int{}}, bridge: &desktopBridge{}, tabs: map[string]*browserTab{}, starting: true}
	user := &browserTab{host: h, browserState: browserState{TabID: "user", TopicID: "topic-a"}}
	h.addTab(user)
	req := browserRequest{Type: "call", SessionID: "s", TopicID: "topic-a", Tool: "browser_tabs"}
	req.Args.Action = "close"
	req.Args.Tab = "t1"
	if _, _, err := h.resolve(req); err == nil || !user.live() {
		t.Fatal("user tab closed")
	}
	req.Tool = "browser_snapshot"
	if target, _, err := h.resolve(req); err != nil || target != user {
		t.Fatalf("user tab unavailable with Mode A collaboration: target=%v err=%v", target, err)
	}
	// A different topic must not see or operate this user tab.
	crossTopic := req
	crossTopic.TopicID = "topic-b"
	if _, _, err := h.resolve(crossTopic); err == nil {
		t.Fatal("user tab exposed to another topic")
	}
	noTopic := req
	noTopic.TopicID = ""
	if _, _, err := h.resolve(noTopic); err == nil {
		t.Fatal("user tab exposed without a topic")
	}
	req.Tool = "browser_tabs"
	req.Args.Action = "close"
	if _, _, err := h.resolve(req); err == nil || !user.live() {
		t.Fatal("user tab closed under Mode A collaboration")
	}
	req.Tool = "browser_snapshot"
	req.Args.URL = "https://example.org/"
	for range 4 {
		if _, err := h.newManaged(req); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.newManaged(req); err == nil {
		t.Fatal("busy tab evicted")
	}
	for _, tab := range h.tabs {
		tab.Loading = false
	}
	req.SessionID = "other"
	// With four idle managed tabs from another session, the global cap is kept
	// by reclaiming the oldest idle tab instead of starving the new session.
	if _, err := h.newManaged(req); err != nil {
		t.Fatalf("expected cross-session eviction of idle tab: %v", err)
	}
	if got := len(h.tabs) - h.userCount(); got != 4 {
		t.Fatalf("global managed cap exceeded: %d", got)
	}
	h.reap(browserRequest{Type: "clean_all"})
	if len(h.tabs) != 1 || !user.live() {
		t.Fatal("user tab not preserved")
	}
}

func TestEmbeddedBrowserTopicCollabHoldAndKeepLimit(t *testing.T) {
	t.Parallel()
	h := &browserHost{
		relayHost: relayHost{selected: map[string]int{}},
		bridge:    &desktopBridge{},
		tabs:      map[string]*browserTab{},
		starting:  true,
	}
	user := &browserTab{host: h, browserState: browserState{TabID: "u1", TopicID: "topic-42", URL: "https://a.example/"}}
	h.addTab(user)
	// Mode A: short-command gap retains Operator until reap_session / hold expiry.
	req := browserRequest{Type: "call", SessionID: "s1", AgentID: "agent-a", TopicID: "topic-42", Tool: "browser_snapshot"}
	if err := user.begin(req, func() {}); err != nil {
		t.Fatal(err)
	}
	user.Step = &browserStep{Tool: req.Tool}
	user.finish()
	if user.Operation != "" || user.Operator != "agent-a" {
		t.Fatalf("expected hold to keep operator after finish, got op=%q operator=%q", user.Operation, user.Operator)
	}
	user.collabHold.Stop()
	user.expireCollabHold()
	if user.Step != nil || user.Operator != "" {
		t.Fatal("collaboration strip still visible after expiry")
	}
	if err := user.begin(req, func() {}); err != nil {
		t.Fatal(err)
	}
	user.finish()
	h.reap(browserRequest{Type: "reap_session", SessionID: "s1"})
	if user.Operator != "" {
		t.Fatalf("expected reap_session to clear collab hold, got operator=%q", user.Operator)
	}

	// Mode A: finish -> pause -> resume must clear Operator so the bar does not stick permanently.
	if err := user.begin(req, func() {}); err != nil {
		t.Fatal(err)
	}
	user.finish()
	if user.Operator != "agent-a" {
		t.Fatalf("expected hold operator=agent-a before pause, got %q", user.Operator)
	}
	if _, err := h.control(user, "pause"); err != nil {
		t.Fatal(err)
	}
	if user.Operator != "" || !user.Paused {
		t.Fatalf("expected pause during idle hold to clear operator, got paused=%v operator=%q", user.Paused, user.Operator)
	}
	if _, err := h.control(user, "resume"); err != nil {
		t.Fatal(err)
	}
	if user.Operator != "" || user.Paused {
		t.Fatalf("expected resume after idle pause to stay clean, got paused=%v operator=%q", user.Paused, user.Operator)
	}

	// Managed tab inherits TopicID and Front.
	req.Args.URL = "https://b.example/"
	req.Args.Front = true
	managed, err := h.newManaged(req)
	if err != nil {
		t.Fatal(err)
	}
	if managed.TopicID != "topic-42" {
		t.Fatalf("expected TopicID=topic-42, got %q", managed.TopicID)
	}

	// List reports managed count and tabs.
	listState, err := h.command(browserCommand{Action: "list"})
	if err != nil || listState.ManagedCount != 1 || len(listState.Tabs) != 2 {
		t.Fatalf("unexpected list state: %+v err=%v", listState, err)
	}

	// When user tabs are full (3/3), keep returns Limit choices without error or dropping managed tab.
	for _, id := range []string{"u2", "u3"} {
		ut := &browserTab{host: h, browserState: browserState{TabID: id, URL: "https://u.example/"}}
		h.addTab(ut)
	}
	kept, err := h.control(managed, "keep")
	if err != nil || len(kept.Limit) == 0 || managed.Owner != "s1" {
		t.Fatalf("expected keep on full user tabs to return limit choices safely, got state=%+v err=%v owner=%q", kept, err, managed.Owner)
	}
	if managed.TopicID != "topic-42" {
		t.Fatalf("expected keep to preserve TopicID, got %q", managed.TopicID)
	}

	// clean_managed closes only unpaused managed tabs and preserves user tabs.
	cleaned, err := h.command(browserCommand{Action: "clean_managed"})
	if err != nil || cleaned.ManagedCount != 0 || h.userCount() != 3 {
		t.Fatalf("unexpected clean_managed result: %+v userCount=%d err=%v", cleaned, h.userCount(), err)
	}

	// Empty host snapshot serializes "tabs":[], "rev":0, and "managedCount":0 explicitly.
	emptyHost := &browserHost{tabs: map[string]*browserTab{}}
	emptyList, err := emptyHost.command(browserCommand{Action: "list"})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(emptyList)
	if err != nil {
		t.Fatal(err)
	}
	if !json.Valid(raw) || string(raw) == "" {
		t.Fatalf("invalid json: %s", raw)
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if string(decoded["tabs"]) != "[]" || string(decoded["rev"]) != "0" || string(decoded["managedCount"]) != "0" {
		t.Fatalf("expected empty list to serialize tabs=[], rev=0, managedCount=0, got %s", raw)
	}

	// control() emits synchronously and returns the same rev as tab state.
	paused, err := h.control(user, "pause")
	if err != nil || paused.Rev == 0 || paused.Rev != user.Rev {
		t.Fatalf("control pause must return emitted rev: got=%+v tab=%+v err=%v", paused, user.browserState, err)
	}
	// clean_managed clearing only selected still advances rev.
	h.selected["stale-session"] = user.BrowserID
	revBefore := h.rev
	cleanedSel, err := h.command(browserCommand{Action: "clean_managed"})
	if err != nil || len(h.selected) != 0 || cleanedSel.Rev <= revBefore || cleanedSel.ManagedCount != 0 {
		t.Fatalf("clean_managed clearing selected only must advance rev: before=%d got=%+v err=%v", revBefore, cleanedSel, err)
	}
}

func TestEmbeddedBrowserUserTabTopicBinding(t *testing.T) {
	t.Parallel()
	h := &browserHost{
		relayHost: relayHost{selected: map[string]int{}},
		bridge:    &desktopBridge{},
		tabs:      map[string]*browserTab{},
		starting:  true,
	}
	// Creating a user tab binds it to the topic passed on the command.
	if _, err := h.command(browserCommand{Action: "create", TabID: "u1", URL: "https://example.org/", TopicID: "topic-a"}); err != nil {
		t.Fatal(err)
	}
	tab := h.tabs["u1"]
	if tab == nil || tab.TopicID != "topic-a" {
		t.Fatalf("expected user tab bound to topic-a, got %+v", tab)
	}
	// User tabs carry no numeric browser id until added to the host; list
	// visibility is the observable contract for topic binding here.
	req := browserRequest{Type: "call", SessionID: "s", TopicID: "topic-a", Tool: "browser_tabs"}
	req.Args.Action = "list"
	_, out, err := h.resolve(req)
	if err != nil || !strings.Contains(out["text"].(string), "example.org") {
		t.Fatalf("expected topic-a to list its own tab, out=%v err=%v", out, err)
	}
	req.TopicID = "topic-b"
	_, out, err = h.resolve(req)
	if err != nil || strings.Contains(out["text"].(string), "example.org") {
		t.Fatalf("topic-b must not see topic-a tab, out=%v err=%v", out, err)
	}
	req.TopicID = ""
	_, out, err = h.resolve(req)
	if err != nil || strings.Contains(out["text"].(string), "example.org") {
		t.Fatalf("empty topic must not see topic-a tab, out=%v err=%v", out, err)
	}
	// A later navigate command with a different topic must not re-bind the document.
	if _, err := h.command(browserCommand{Action: "navigate", TabID: "u1", URL: "https://example.org/next", TopicID: "topic-b"}); err != nil {
		t.Fatal(err)
	}
	if tab.TopicID != "topic-a" {
		t.Fatalf("navigate re-bound TopicID to %q", tab.TopicID)
	}
}

func TestEmbeddedBrowserCapacityProtectsBusyTabs(t *testing.T) {
	t.Parallel()
	h := &browserHost{tabs: map[string]*browserTab{}, starting: true, bridge: &desktopBridge{}}
	now := time.Now()
	add := func(id string, ageSeconds int, mut func(*browserTab)) {
		tb := &browserTab{host: h, browserState: browserState{TabID: id, Owner: "s1"}, used: now.Add(-time.Duration(ageSeconds) * time.Second)}
		if mut != nil {
			mut(tb)
		}
		h.tabs[id] = tb
	}
	add("paused", 100, func(t *browserTab) { t.Paused = true })
	add("busy", 90, func(t *browserTab) { t.Operation = "browser_click" })
	add("loading", 80, func(t *browserTab) { t.Loading = true })
	add("front", 70, nil)
	h.active = h.tabs["front"]
	req := browserRequest{Type: "call", SessionID: "s2", TopicID: "topic", Tool: "browser_navigate"}
	req.Args.URL = "https://example.org/"
	if _, err := h.newManaged(req); err == nil {
		t.Fatal("expected CAPACITY when every managed tab is protected")
	}
	// Release the only eligible tab out of the four managed tabs; the new
	// page must evict exactly that one and leave the three protected tabs.
	h.tabs["busy"].Operation = ""
	created, err := h.newManaged(req)
	if err != nil {
		t.Fatal(err)
	}
	if created == nil || h.tabs["busy"] != nil {
		t.Fatal("expected released idle tab to be the only eviction candidate")
	}
	if len(h.tabs) != 4 {
		t.Fatalf("expected four managed tabs after eviction, got %d", len(h.tabs))
	}
	for _, id := range []string{"paused", "loading", "front"} {
		if h.tabs[id] == nil {
			t.Fatalf("protected tab %s was evicted", id)
		}
	}
}

func TestEmbeddedBrowserEvictionPrefersOwningSession(t *testing.T) {
	t.Parallel()
	h := &browserHost{tabs: map[string]*browserTab{}, starting: true, bridge: &desktopBridge{}}
	now := time.Now()
	add := func(id, owner string, ageSeconds int) {
		h.tabs[id] = &browserTab{host: h, browserState: browserState{TabID: id, Owner: owner}, used: now.Add(-time.Duration(ageSeconds) * time.Second)}
	}
	// Other session's idle tab is older, but the requesting session's own idle
	// tab is preferred so cross-session eviction is a last resort.
	add("other-old", "s2", 100)
	add("mine-idle", "s1", 10)
	add("busy-1", "s1", 60)
	add("busy-2", "s1", 70)
	h.tabs["busy-1"].Operation = "browser_click"
	h.tabs["busy-2"].Operation = "browser_click"
	h.active = h.tabs["busy-1"]
	req := browserRequest{Type: "call", SessionID: "s1", TopicID: "topic", Tool: "browser_navigate"}
	req.Args.URL = "https://example.org/"
	created, err := h.newManaged(req)
	if err != nil {
		t.Fatal(err)
	}
	if created == nil {
		t.Fatal("expected new tab")
	}
	if h.tabs["mine-idle"] != nil {
		t.Fatalf("requesting session's own idle tab should be evicted first: remain=%d", len(h.tabs))
	}
	if h.tabs["other-old"] == nil {
		t.Fatal("cross-session older idle tab should be kept when an own idle tab exists")
	}
	// Once no own idle tab is left, the idle tab from another session is
	// reclaimed to keep the global cap of four.
	created, err = h.newManaged(req)
	if err != nil {
		t.Fatal(err)
	}
	if created == nil || h.tabs["other-old"] != nil {
		t.Fatalf("expected cross-session idle tab evicted: created=%v remain=%d", created != nil, len(h.tabs))
	}
}
