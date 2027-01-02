//go:build windows && webview2live

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"

	mcpbrowser "github.com/meow-club/clowder-ai-air/internal/browser"
	w "github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

func TestEmbeddedLive(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	t.Setenv("AppData", t.TempDir())
	ole := windows.NewLazySystemDLL("ole32.dll")
	hr, _, _ := ole.NewProc("CoInitializeEx").Call(0, 2)
	if err := hresult(hr); err != nil {
		t.Fatal(err)
	}
	defer ole.NewProc("CoUninitialize").Call()
	files, _ := filepath.Glob("C:/Program Files (x86)/Microsoft/EdgeWebView/Application/*/EBWebView/x64/EmbeddedBrowserWebView.dll")
	if len(files) == 0 {
		t.Fatal("missing WebView2")
	}
	dll, err := windows.LoadLibrary(files[len(files)-1])
	if err != nil {
		t.Fatal(err)
	}
	defer windows.FreeLibrary(dll)
	parent := w.CreateWindowEx(0, windows.StringToUTF16Ptr("STATIC"), nil, w.WS_POPUP, 0, 0, 1280, 800, 0, 0, 0, nil)
	if parent == 0 {
		t.Fatal("hidden window")
	}
	defer w.DestroyWindow(parent)
	blocked := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("host received a blocked request") }))
	defer blocked.Close()
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow.png" {
			time.Sleep(2500 * time.Millisecond)
			return
		}
		if r.URL.Path == "/large" {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, `<img src="/slow.png"><script>document.addEventListener("DOMContentLoaded",()=>setTimeout(()=>document.querySelector("button").textContent="Hydrated",250))</script><button onclick="setTimeout(()=>document.querySelector('dialog').show(),400)">Show</button><input aria-label="Search"><table>`, strings.Repeat("<tr><td>"+strings.Repeat("x", 100)+"</td></tr>", 820), `</table><dialog aria-label="Details"><button>Apply</button></dialog>`)
			return
		}
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, blocked.URL, 302)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<button onclick="this.textContent='Done'">Save</button><button onclick="this.textContent=String(confirm('Smoke?'))">Prompt</button><input type="file" aria-label="Upload"><button onclick="this.textContent=prompt('Value?')">Input</button><iframe srcdoc="<p>Child frame</p>"></iframe>`)
	}))
	defer site.Close()
	relay := mcpbrowser.NewRelay()
	defer relay.Close()
	relay.SetDesktopToken("test")
	srv := httptest.NewServer(http.HandlerFunc(relay.ServeWS))
	defer srv.Close()
	db := filepath.Join(t.TempDir(), "test.db")
	if err = os.WriteFile(db+".browser-desktop.token", []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	jobs := make(chan func(), 32)
	h := &browserHost{bridge: &desktopBridge{baseURL: blocked.URL}, parent: parent, tabs: map[string]*browserTab{}}
	h.backend = func() string { return srv.URL }
	h.selected = map[string]int{}
	h.dispatch = func(fn func()) { jobs <- fn }
	h.status = make(chan struct{}, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	h.lifetime = ctx
	defer func() {
		h.closed = true
		var pid uint32
		for _, tab := range h.tabs {
			if tab.web != nil {
				if err := tab.web.call(37, uintptr(unsafe.Pointer(&pid))); err != nil {
					t.Error(err)
				}
				break
			}
		}
		var process windows.Handle
		if pid != 0 {
			process, err = windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
			if err != nil {
				t.Error(err)
			}
		}
		for _, tab := range h.tabs {
			tab.dispose()
		}
		h.env.release()
		if process != 0 {
			defer windows.CloseHandle(process)
			if result, err := windows.WaitForSingleObject(process, 10000); err != nil || result != 0 {
				t.Errorf("browser shutdown %d %v", result, err)
			}
		}
	}()
	go h.serveBrowser(ctx, db)
	done := make(chan error, 1)
	go func() {
		for !relay.Status().Connected {
			if ctx.Err() != nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		done <- smokeEmbedded(ctx, h, relay, site.URL, db+".txt")
	}()
	for {
		var msg w.MSG
		for w.PeekMessage(&msg, 0, 0, 0, 1) {
			w.TranslateMessage(&msg)
			w.DispatchMessage(&msg)
		}
		select {
		case fn := <-jobs:
			fn()
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
			return
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
}
func smokeEmbedded(ctx context.Context, h *browserHost, r *mcpbrowser.Relay, site, file string) error {
	call := func(tool string, args browserMap) (json.RawMessage, error) {
		body, err := json.Marshal(browserMap{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": browserMap{"name": tool, "arguments": args}})
		if err != nil {
			return nil, err
		}
		req := httptest.NewRequestWithContext(ctx, "POST", "/", bytes.NewReader(body))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Host = "127.0.0.1"
		req.Header.Set(mcpbrowser.SessionHeader, "test")
		req.Header.Set("X-Clowder-Topic-Id", "smoke")
		req.Header.Set("X-Clowder-Agent-Id", "tester")
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeMCP(w, req)
		var response struct{ Result *struct{ IsError bool } }
		if json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Result == nil || response.Result.IsError {
			return nil, fmt.Errorf("MCP %s", w.Body.String())
		}
		return w.Body.Bytes(), nil
	}
	if _, err := call("browser_scroll", browserMap{"amount": 1.5}); err == nil || !strings.Contains(err.Error(), "BAD_ARGS") {
		return fmt.Errorf("bad args: %v", err)
	}
	if _, err := call("browser_tabs", browserMap{"action": "new", "url": h.bridge.baseURL}); err == nil {
		return fmt.Errorf("allowed bridge")
	}
	if _, err := call("browser_tabs", browserMap{"action": "new", "url": site + "/redirect"}); err == nil {
		return fmt.Errorf("allowed redirect")
	}
	v, err := call("browser_tabs", browserMap{"action": "new", "url": site})
	if err != nil || !strings.Contains(string(v), "Save") || !strings.Contains(string(v), "Child frame") {
		return fmt.Errorf("snapshot %s %v", v, err)
	}
	if err = os.WriteFile(file, []byte("local test"), 0600); err != nil {
		return err
	}
	if _, err = call("browser_upload", browserMap{"ref": "e3", "paths": []string{file}}); err != nil {
		return fmt.Errorf("upload %w", err)
	}
	v, err = call("browser_evaluate", browserMap{"script": "()=>{console.log('native-check');return document.querySelector('input').files[0].name}"})
	if err != nil || !strings.Contains(string(v), "test.db.txt") {
		return fmt.Errorf("upload result %s %v", v, err)
	}
	if v, err = call("browser_console", nil); err != nil || !strings.Contains(string(v), "native-check") {
		return fmt.Errorf("console %v", err)
	}
	v, err = call("browser_click", browserMap{"ref": "e1"})
	if err == nil {
		v, err = call("browser_wait", browserMap{"text": "Done", "timeout": 3})
	}
	if err != nil {
		return fmt.Errorf("click %s %v", v, err)
	}
	for _, accept := range []bool{true, false} {
		v, err = call("browser_click", browserMap{"ref": "e2"})
		if err != nil || !strings.Contains(string(v), "Smoke?") {
			return fmt.Errorf("confirm not intercepted %s %v", v, err)
		}
		if _, err = call("browser_dialog", browserMap{"accept": accept}); err != nil {
			return err
		}
		if _, err = call("browser_wait", browserMap{"text": fmt.Sprint(accept), "timeout": 3}); err != nil {
			return fmt.Errorf("confirm result %t: %w", accept, err)
		}
	}
	v, err = call("browser_click", browserMap{"ref": "e4"})
	if err != nil || !strings.Contains(string(v), "Value?") {
		return fmt.Errorf("prompt not intercepted %s %v", v, err)
	}
	if _, err = call("browser_dialog", browserMap{"accept": true, "promptText": "filled"}); err != nil {
		return err
	}
	if _, err = call("browser_wait", browserMap{"text": "filled", "timeout": 3}); err != nil {
		return fmt.Errorf("prompt result: %w", err)
	}
	v, err = call("browser_screenshot", browserMap{"png": true})
	if err != nil || !strings.Contains(string(v), "iVBOR") {
		return fmt.Errorf("PNG %d %v", len(v), err)
	}
	control := func(action string) error {
		return h.onUI(ctx, func() error { _, err := h.command(browserCommand{TabID: "agent-2", Action: action}); return err })
	}
	waiting := make(chan error, 1)
	go func() { _, err := call("browser_wait", browserMap{"seconds": 15}); waiting <- err }()
	for {
		var running bool
		if err = h.onUI(ctx, func() error { running = h.tabs["agent-2"].Operation == "browser_wait"; return nil }); err != nil {
			return err
		}
		if running {
			break
		}
		select {
		case err = <-waiting:
			return fmt.Errorf("wait ended before pause %v", err)
		case <-time.After(10 * time.Millisecond):
		}
	}
	if err = control("pause"); err != nil {
		return err
	}
	if err = <-waiting; err == nil || !strings.Contains(err.Error(), "PAUSED") {
		return fmt.Errorf("in-flight pause %v", err)
	}
	if err = control("keep"); err != nil {
		return err
	}
	if _, err = call("browser_snapshot", nil); err == nil || !strings.Contains(err.Error(), "PAUSED") {
		return fmt.Errorf("pause %v", err)
	}
	if err = control("resume"); err != nil {
		return err
	}
	if _, err = call("browser_tabs", browserMap{"action": "close"}); err == nil {
		return fmt.Errorf("user tab closed")
	}
	if r.CleanAll(ctx) != 1 {
		return fmt.Errorf("user tab reaped")
	}
	if _, err = call("browser_snapshot", browserMap{"tab": "t2"}); err != nil {
		return err
	}
	start := time.Now()
	v, err = call("browser_tabs", browserMap{"action": "new", "url": site + "/large"})
	if err != nil || !strings.Contains(string(v), "truncated") || !strings.Contains(string(v), "Hydrated") || time.Since(start) >= 2500*time.Millisecond {
		return fmt.Errorf("slow snapshot %v %d %v", time.Since(start), len(v), err)
	}
	fmt.Printf("large snapshot before image completion %v\n", time.Since(start))
	if _, err = call("browser_snapshot", browserMap{"interactive": true, "maxChars": 1000}); err != nil {
		return err
	}
	if _, err = call("browser_snapshot", browserMap{"ref": "e1"}); err != nil {
		return err
	}
	if same, err := call("browser_scroll", browserMap{"amount": 1}); err != nil || !strings.Contains(string(same), "unconfirmed") {
		return fmt.Errorf("scoped snapshot polluted baseline: %s %v", same, err)
	}
	if err = h.onUI(ctx, func() error {
		if step := h.tabs["agent-3"].Step; step == nil || step.Result != "sent" {
			return fmt.Errorf("unexpected scroll receipt: %#v", step)
		}
		return nil
	}); err != nil {
		return err
	}
	v, err = call("browser_type", browserMap{"ref": "e2", "text": "secret猫"})
	if err != nil || strings.Contains(string(v), "truncated") {
		return fmt.Errorf("mode lost %d %v", len(v), err)
	}
	if err = h.onUI(ctx, func() error {
		step := h.tabs["agent-3"].Step
		if step == nil || step.Result != "changed" || !strings.Contains(step.Target, "Search") || step.Count != 7 || strings.Contains(fmt.Sprint(step), "secret") {
			return fmt.Errorf("unsafe step %#v", step)
		}
		return nil
	}); err != nil {
		return err
	}
	if _, err = call("browser_wait", browserMap{"seconds": 2.6}); err != nil {
		return err
	}
	v, err = call("browser_click", browserMap{"ref": "e1"})
	if err != nil || !strings.Contains(string(v), "Apply") {
		return fmt.Errorf("delayed dialog %s %v", v, err)
	}
	v, err = call("browser_snapshot", nil)
	if err != nil || !strings.Contains(string(v), "truncated") || strings.Count(string(v), "Apply") != 1 {
		return fmt.Errorf("missing or duplicate dialog %d %v", len(v), err)
	}
	return nil
}
