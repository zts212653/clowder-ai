//go:build windows || (darwin && !ios && !purego)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestWKCapabilities(t *testing.T) {
	t.Parallel()
	for _, tool := range []string{"browser_upload", "browser_network", "browser_cookies", "browser_screenshot", "browser_console"} {
		r := browserRequest{Tool: tool}
		r.Args.FullPage = true
		r.Args.Level = "network"
		err := wkExecute(t.Context(), r, browserMap{}, nil)
		if err == nil || !strings.HasPrefix(err.Error(), "UNSUPPORTED:") || !strings.Contains(err.Error(), "Chrome") {
			t.Errorf("%s: %v", tool, err)
		}
	}
}
func TestWKViewportAndWait(t *testing.T) {
	t.Parallel()
	out := browserMap{}
	r := browserRequest{Tool: "browser_screenshot"}
	err := wkExecute(t.Context(), r, out, func(context.Context, string) (string, error) { return "iVBORw0KGgo=", nil })
	if err != nil || out["image"].(browserMap)["mimeType"] != "image/png" {
		t.Fatalf("%v %v", out, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	r.Tool = "browser_wait"
	r.Args.Seconds = 1
	if err := wkExecute(ctx, r, out, nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestWKToolResults(t *testing.T) {
	t.Parallel()
	for _, tool := range []string{"browser_snapshot", "browser_evaluate", "browser_click", "browser_wait"} {
		r := browserRequest{Tool: tool}
		r.Args.Screenshot = tool == "browser_click"
		r.Args.Text = "ready"
		out := browserMap{}
		ready := false
		err := wkExecute(t.Context(), r, out, func(ctx context.Context, script string) (string, error) {
			if script == "" {
				return "iVBORw0KGgo=", nil
			}
			var args []json.RawMessage
			if err := json.Unmarshal([]byte(strings.TrimSuffix(strings.TrimPrefix(script, wkScript+"(..."), ")")), &args); err != nil {
				return "", err
			}
			switch string(args[0]) {
			case `"browser_snapshot"`:
				return `{"value":"- button [ref=e1]"}`, nil
			case `"browser_wait"`:
				if !ready {
					ready = true
					return `{"value":"false"}`, nil
				}
				return `{"value":"true"}`, nil
			case `"browser_evaluate"`:
				return `{"value":"42"}`, nil
			case `"browser_click"`:
				return `{"value":"ok"}`, nil
			}
			return "", errors.New("unexpected script")
		})
		if err != nil {
			t.Fatal(tool, err)
		}
		switch tool {
		case "browser_evaluate":
			if out["text"] != "42" {
				t.Fatal(out)
			}
		default:
			if out["snapshot"] != "- button [ref=e1]" || r.Args.Screenshot && out["image"] == nil {
				t.Fatal(tool, out)
			}
		}
	}
}

func TestWKFilterConsoleAndIsolationContract(t *testing.T) {
	t.Parallel()
	raw := `[{"type":"log","text":"a"},{"type":"error","text":"boom"},{"type":"warn","text":"w"},{"type":"error","text":"boom2"}]`
	got, err := wkFilterConsole(raw, "errors", 1)
	if err != nil || got != `[{"type":"error","text":"boom2"}]` {
		t.Fatalf("filtered errors = %q err=%v", got, err)
	}
	got, err = wkFilterConsole(raw, "", 2)
	if err != nil || got != `[{"type":"warn","text":"w"},{"type":"error","text":"boom2"}]` {
		t.Fatalf("limited all = %q err=%v", got, err)
	}
	got, err = wkFilterConsole("[]", "errors", 0)
	if err != nil || got != "[]" {
		t.Fatalf("empty = %q err=%v", got, err)
	}
	if strings.Contains(wkScript, "__clowderLogs") {
		t.Fatal("embedded_wk.js must not rely on page-world window.__clowderLogs")
	}
}

func TestBrowserClickCoordDecodingAndWKGuard(t *testing.T) {
	t.Parallel()
	var req browserRequest
	if err := json.Unmarshal([]byte(`{"tool":"browser_click","args":{"x":0,"y":125.5,"button":"right"}}`), &req); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if req.Args.X == nil || *req.Args.X != 0 || req.Args.Y == nil || *req.Args.Y != 125.5 || req.Args.Button != "right" {
		t.Fatalf("unexpected decoded args: %+v", req.Args)
	}
	if err := wkCheck(req); err == nil || !strings.HasPrefix(err.Error(), "UNSUPPORTED:") {
		t.Fatalf("expected WKWebView right-click rejection, got %v", err)
	}
	req.Args.Button = "left"
	if err := wkCheck(req); err != nil {
		t.Fatalf("expected WKWebView left coordinate click allowed by wkCheck, got %v", err)
	}
}
