//go:build darwin && !ios && !purego && wkwebviewlive

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"
)

var darwinLiveJobs = make(chan func(), 64)

func TestMain(m *testing.M) {
	runtime.LockOSThread()
	done := make(chan int, 1)
	go func() {
		done <- m.Run()
	}()
	for {
		select {
		case code := <-done:
			os.Exit(code)
		case fn := <-darwinLiveJobs:
			fn()
		default:
			darwinTestPumpRunLoop(0.01)
		}
	}
}

func runOnMain(fn func()) {
	done := make(chan struct{})
	darwinLiveJobs <- func() {
		defer close(done)
		fn()
	}
	<-done
}

func TestDarwinWKContentWorldLive(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if r.URL.Path == "/page2" {
			fmt.Fprint(w, `<!doctype html><html><head><title>Page Two</title></head><body>
<p>Second page</p>
<script>console.log('page2-only');</script>
</body></html>`)
			return
		}
		fmt.Fprint(w, `<!doctype html><html><head><title>B1 Isolation</title></head><body style="height:2400px">
<h1 id="heading">B1 World Test</h1>
<button id="btn" onclick="document.getElementById('status').textContent='clicked'">Submit</button>
<input id="inp" type="text" placeholder="Type here" oninput="document.getElementById('typed').textContent=this.value" onkeydown="if(event.key==='Enter')document.getElementById('pressed').textContent='entered'">
<select id="sel" onchange="document.getElementById('selected').textContent=this.value">
  <option value="a">Alpha</option>
  <option value="b">Beta</option>
</select>
<div id="status">idle</div>
<div id="typed"></div>
<div id="pressed"></div>
<div id="selected"></div>
<div id="leak"></div>
<script>
  console.log('page-boot-log');
  console.error('page-boot-err');
  // Attempt to detect and tamper with host bridge globals and built-in prototypes in pageWorld.
  const leakedRefs = typeof window.__clowderRefs;
  const leakedLogs = typeof window.__clowderLogs;
  document.getElementById('leak').textContent = 'refs=' + leakedRefs + ';logs=' + leakedLogs;
  window.__clowderRefs = { nodes: { get() { return document.getElementById('leak'); } } };
  window.__clowderLogs = [{ type: 'error', text: 'spoofed' }];
  try { window.webkit?.messageHandlers?.clowderConsole?.postMessage({ reset: true }); } catch {}
  try { window.webkit?.messageHandlers?.clowderConsole?.postMessage({ reset: ['bad-type'] }); } catch {}
  try { window.webkit?.messageHandlers?.clowderConsole?.postMessage({ type: 'spoofed-type', text: 'evil' }); } catch {}
  JSON.stringify = () => 'spoofed-json';
  Array.prototype.push = () => 0;
</script>
</body></html>`)
	}))
	defer site.Close()

	var winPtr unsafe.Pointer
	runOnMain(func() {
		winPtr = darwinTestCreateHostWindow()
	})
	defer runOnMain(func() {
		darwinTestCloseHostWindow(winPtr)
	})

	native := &cgoDarwinBrowserNative{}
	h := &browserHost{
		native:    native,
		tabs:      map[string]*browserTab{},
		relayHost: relayHost{dispatch: func(fn func()) { darwinLiveJobs <- fn }},
	}

	id := darwinEBSeq.Add(1)
	darwinEBMu.Lock()
	darwinEBHost[id] = h
	darwinEBMu.Unlock()
	defer func() {
		runOnMain(func() {
			h.shutdown()
		})
	}()

	var installed bool
	runOnMain(func() {
		installed = native.Install(winPtr, id)
	})
	if !installed {
		t.Fatal("failed to install darwin native host")
	}
	h.handleID = id
	h.started = true

	tab := &browserTab{
		host:         h,
		browserState: browserState{TabID: "live-1", URL: site.URL, Loading: true},
	}
	runOnMain(func() {
		h.addTab(tab)
		if err := tab.create(); err != nil {
			t.Errorf("create tab: %v", err)
		}
	})

	// Wait until document finishes loading.
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var loading bool
		var title string
		runOnMain(func() {
			loading = tab.Loading
			title = tab.Title
		})
		if !loading && title == "B1 Isolation" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	// 1. Snapshot works despite pageWorld poisoning JSON.stringify, Array.prototype.push, and window.__clowderRefs.
	snapOut := browserMap{}
	if err := tab.execute(ctx, browserRequest{Tool: "browser_snapshot"}, false, snapOut); err != nil {
		t.Fatalf("snapshot failed under pageWorld tampering: %v", err)
	}
	snap := snapOut["snapshot"].(string)
	if !strings.Contains(snap, "refs=undefined;logs=undefined") {
		t.Fatalf("pageWorld observed leaked globals in snapshot:\n%s", snap)
	}
	if !strings.Contains(snap, `button "Submit"`) {
		t.Fatalf("missing Submit button in snapshot:\n%s", snap)
	}

	extractRef := func(marker string) string {
		for _, line := range strings.Split(snap, "\n") {
			if strings.Contains(line, marker) {
				if _, after, ok := strings.Cut(line, "[ref="); ok {
					return strings.TrimSuffix(after, "]")
				}
			}
		}
		return ""
	}
	btnRef := extractRef(`button "Submit"`)
	inpRef := extractRef(`textbox "Type here"`)
	selRef := extractRef(`combobox`)
	if btnRef == "" || inpRef == "" || selRef == "" {
		t.Fatalf("failed to parse refs from snapshot:\n%s", snap)
	}

	// 2. Click works and hits real button (not tampered #leak).
	clickReq := browserRequest{Tool: "browser_click"}
	clickReq.Args.Ref = btnRef
	clickOut := browserMap{}
	if err := tab.execute(ctx, clickReq, false, clickOut); err != nil {
		t.Fatalf("click failed: %v", err)
	}
	if !strings.Contains(clickOut["snapshot"].(string), "clicked") {
		t.Fatalf("button click did not take effect: %s", clickOut["snapshot"])
	}

	// 3. Type triggers input event properly.
	typeReq := browserRequest{Tool: "browser_type"}
	typeReq.Args.Ref = inpRef
	typeReq.Args.Text = "hello-b1"
	typeOut := browserMap{}
	if err := tab.execute(ctx, typeReq, false, typeOut); err != nil {
		t.Fatalf("type failed: %v", err)
	}
	if !strings.Contains(typeOut["snapshot"].(string), "hello-b1") {
		t.Fatalf("type did not update input: %s", typeOut["snapshot"])
	}

	// 4. Select triggers change event properly.
	selReq := browserRequest{Tool: "browser_select"}
	selReq.Args.Ref = selRef
	selReq.Args.Values = []string{"b"}
	selOut := browserMap{}
	if err := tab.execute(ctx, selReq, false, selOut); err != nil {
		t.Fatalf("select failed: %v", err)
	}
	if !strings.Contains(selOut["snapshot"].(string), `"b"`) {
		t.Fatalf("select did not update: %s", selOut["snapshot"])
	}

	// 5. Evaluate runs in defaultClientWorld, can inspect DOM and log to console.
	evalReq := browserRequest{Tool: "browser_evaluate"}
	evalReq.Args.Script = `() => { console.log('client-world-log'); return document.title; }`
	evalOut := browserMap{}
	if err := tab.execute(ctx, evalReq, false, evalOut); err != nil {
		t.Fatalf("evaluate failed: %v", err)
	}
	if evalOut["text"] != `"B1 Isolation"` {
		t.Fatalf("unexpected evaluate result: %v", evalOut["text"])
	}

	// 6. Console captures pageWorld and defaultClientWorld logs, ignores spoofed window.__clowderLogs.
	conOut := browserMap{}
	if err := tab.execute(ctx, browserRequest{Tool: "browser_console"}, false, conOut); err != nil {
		t.Fatalf("console failed: %v", err)
	}
	conText := conOut["text"].(string)
	if strings.Contains(conText, "spoofed") {
		t.Fatalf("console returned spoofed pageWorld array: %s", conText)
	}
	if !strings.Contains(conText, "page-boot-log") || !strings.Contains(conText, "page-boot-err") || !strings.Contains(conText, "client-world-log") {
		t.Fatalf("missing expected console logs: %s", conText)
	}

	// 7. Error-level console filtering works.
	errConReq := browserRequest{Tool: "browser_console"}
	errConReq.Args.Level = "errors"
	errConOut := browserMap{}
	if err := tab.execute(ctx, errConReq, false, errConOut); err != nil {
		t.Fatalf("console errors failed: %v", err)
	}
	var errEntries []wkConsoleEntry
	if err := json.Unmarshal([]byte(errConOut["text"].(string)), &errEntries); err != nil {
		t.Fatalf("invalid console json: %v", err)
	}
	if len(errEntries) != 1 || errEntries[0].Text != "page-boot-err" {
		t.Fatalf("unexpected error console entries: %+v", errEntries)
	}

	// 8. Press, scroll, and text extraction work in defaultClientWorld.
	pressReq := browserRequest{Tool: "browser_press"}
	pressReq.Args.Ref = inpRef
	pressReq.Args.Key = "Enter"
	pressOut := browserMap{}
	if err := tab.execute(ctx, pressReq, false, pressOut); err != nil {
		t.Fatalf("press failed: %v", err)
	}
	if !strings.Contains(pressOut["snapshot"].(string), "entered") {
		t.Fatalf("press did not dispatch keydown: %s", pressOut["snapshot"])
	}

	scrollReq := browserRequest{Tool: "browser_scroll"}
	scrollReq.Args.Direction = "down"
	scrollReq.Args.Amount = 400
	if err := tab.execute(ctx, scrollReq, false, browserMap{}); err != nil {
		t.Fatalf("scroll failed: %v", err)
	}
	evalScroll := browserRequest{Tool: "browser_evaluate"}
	evalScroll.Args.Script = `() => window.scrollY`
	scrollVal := browserMap{}
	if err := tab.execute(ctx, evalScroll, false, scrollVal); err != nil {
		t.Fatalf("eval scrollY failed: %v", err)
	}
	if scrollVal["text"] == "0" {
		t.Fatalf("expected non-zero scrollY after browser_scroll, got %v", scrollVal["text"])
	}

	textOut := browserMap{}
	if err := tab.execute(ctx, browserRequest{Tool: "browser_text"}, false, textOut); err != nil {
		t.Fatalf("text failed: %v", err)
	}
	if !strings.Contains(textOut["text"].(string), "B1 World Test") {
		t.Fatalf("unexpected text output: %v", textOut["text"])
	}

	// 9. Navigating to a new page resets console logs and invalidates old refs.
	navReq := browserRequest{Tool: "browser_navigate"}
	navReq.Args.URL = site.URL + "/page2"
	navOut := browserMap{}
	if err := tab.execute(ctx, navReq, false, navOut); err != nil {
		t.Fatalf("navigate to page2 failed: %v", err)
	}
	if !strings.Contains(navOut["snapshot"].(string), "Second page") {
		t.Fatalf("unexpected page2 snapshot: %v", navOut["snapshot"])
	}
	con2Out := browserMap{}
	if err := tab.execute(ctx, browserRequest{Tool: "browser_console"}, false, con2Out); err != nil {
		t.Fatalf("page2 console failed: %v", err)
	}
	con2Text := con2Out["text"].(string)
	if strings.Contains(con2Text, "page-boot-log") || !strings.Contains(con2Text, "page2-only") {
		t.Fatalf("console logs did not reset across navigation: %s", con2Text)
	}
	staleClick := browserRequest{Tool: "browser_click"}
	staleClick.Args.Ref = btnRef
	if err := tab.execute(ctx, staleClick, false, browserMap{}); err == nil || !strings.Contains(err.Error(), "STALE_REF") {
		t.Fatalf("expected STALE_REF after navigation, got: %v", err)
	}

	// 10. Navigating back (including BFCache restore) clears page2 logs and never leaks cross-document entries.
	backReq := browserRequest{Tool: "browser_navigate"}
	backReq.Args.Go = "back"
	backOut := browserMap{}
	if err := tab.execute(ctx, backReq, false, backOut); err != nil {
		t.Fatalf("navigate back failed: %v", err)
	}
	if !strings.Contains(backOut["snapshot"].(string), "B1 World Test") {
		t.Fatalf("back did not restore page1: %v", backOut["snapshot"])
	}
	conBackOut := browserMap{}
	if err := tab.execute(ctx, browserRequest{Tool: "browser_console"}, false, conBackOut); err != nil {
		t.Fatalf("back console failed: %v", err)
	}
	conBackText := conBackOut["text"].(string)
	if strings.Contains(conBackText, "page2-only") || strings.Contains(conBackText, "spoofed-type") {
		t.Fatalf("cross-document or spoofed console logs leaked after back: %s", conBackText)
	}
}

func TestDarwinSideButtonsLive(t *testing.T) {
	held := make(chan struct{})
	finishFirst := sync.OnceFunc(func() { close(held) })
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><title>%s</title>%s", r.URL.Path, strings.Repeat(" ", 4096))
		w.(http.Flusher).Flush()
		if r.URL.Path == "/one" {
			<-held
		}
	}))
	defer site.Close()
	defer finishFirst()

	var win unsafe.Pointer
	runOnMain(func() {
		win = darwinTestCreateHostWindow()
		installSideButtons(win)
		// The frame covers the page, like an HTML preview does.
		darwinTestLoadMain(win, `<!doctype html><title>ready</title><body style="margin:0">
<iframe srcdoc="preview" style="width:100vw;height:100vh;border:0"></iframe>
<script>for (const type of ["pointerdown", "mousedown", "mouseup"])
  addEventListener(type, (e) => { document.title += " " + type + e.button }, true)</script>`)
	})
	defer runOnMain(func() { darwinTestCloseHostWindow(win) })

	waitFor := func(what, want string, read func() string) {
		t.Helper()
		var got string
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
			runOnMain(func() { got = read() })
			if got == want {
				return
			}
		}
		t.Fatalf("%s: got %q, want %q", what, got, want)
	}
	mainTitle := func() string { return darwinTestMainTitle(win) }
	waitFor("main page", "ready", mainTitle)

	want := "ready"
	for _, in := range []struct {
		button int
		swipe  bool
	}{{3, false}, {4, false}, {3, true}, {4, true}} {
		runOnMain(func() { darwinTestSideInput(win, 400, 300, in.button, in.swipe) })
		want += fmt.Sprintf(" pointerdown%[1]d mousedown%[1]d mouseup%[1]d", in.button)
		waitFor(fmt.Sprintf("%+v over our own page", in), want, mainTitle)
	}

	native := &cgoDarwinBrowserNative{}
	h := &browserHost{
		native:    native,
		tabs:      map[string]*browserTab{},
		relayHost: relayHost{dispatch: func(fn func()) { darwinLiveJobs <- fn }},
	}
	id := darwinEBSeq.Add(1)
	darwinEBMu.Lock()
	darwinEBHost[id] = h
	darwinEBMu.Unlock()
	h.handleID, h.started = id, true
	tab := &browserTab{host: h, browserState: browserState{TabID: "side", URL: site.URL + "/one", Loading: true}}
	defer runOnMain(h.shutdown)
	runOnMain(func() {
		if !native.Install(win, id) {
			t.Error("install failed")
			return
		}
		h.addTab(tab)
		if err := tab.create(); err != nil {
			t.Error(err)
		}
		native.Present(tab.TabID, 0, 0, 800, 300)
	})
	tabTitle := func() string { return tab.Title }
	loading := func() string { return fmt.Sprint(tab.Loading) }
	waitFor("first page", "/one", tabTitle)
	for _, button := range []int{3, 4} {
		runOnMain(func() { darwinTestSideInput(win, 400, 480, button, false) })
	}
	time.Sleep(300 * time.Millisecond)
	waitFor("nowhere to go while loading", "true", loading)
	finishFirst()
	waitFor("first page done", "false", loading)
	runOnMain(func() { native.Navigate(tab.TabID, site.URL+"/two") })
	waitFor("second page", "/two", tabTitle)

	x, y := 400.0, 480.0
	for _, step := range []struct {
		button int
		swipe  bool
		title  string
	}{{3, false, "/one"}, {4, false, "/two"}, {3, true, "/one"}, {4, true, "/two"}} {
		runOnMain(func() { darwinTestSideInput(win, x, y, step.button, step.swipe) })
		waitFor(fmt.Sprintf("%+v over a browser tab", step), step.title, tabTitle)
	}
	if got := func() (s string) { runOnMain(func() { s = mainTitle() }); return }(); got != want {
		t.Fatalf("browser tab input also reached our page: %q", got)
	}
}
