package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	mcpbrowser "github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/browser/cdpengine"
)

func (t *browserTab) execute(ctx context.Context, r browserRequest, created bool, out browserMap) error {
	e := &t.engine
	a := r.Args
	var err error
	snapshot := true
	switch r.Tool {
	case "browser_tabs", "browser_snapshot":
		out["fullSnapshot"] = true
	case "browser_navigate":
		if !created {
			err = e.Navigate(ctx, a.URL, a.Go, t.host.origins())
		}
		out["fullSnapshot"] = true
	case "browser_click":
		if a.Ref != "" {
			err = e.Click(ctx, a.Ref, a.Button, a.Double, a.Modifiers)
		} else if a.X != nil && a.Y != nil {
			err = e.ClickAt(ctx, *a.X, *a.Y, a.Button, a.Double, a.Modifiers)
		} else {
			err = errors.New("BAD_ARGS: provide either ref or x and y coordinates")
		}
	case "browser_type":
		err = e.Type(ctx, a.Ref, a.Text, cdpengine.TypeOptions{Clear: a.Clear == nil || *a.Clear, Slowly: a.Slowly, Submit: a.Submit})
	case "browser_press":
		err = e.Press(ctx, a.Ref, a.Key)
	case "browser_hover":
		err = e.Hover(ctx, a.Ref)
	case "browser_select":
		err = e.Select(ctx, a.Ref, a.Values)
	case "browser_scroll":
		err = e.Scroll(ctx, a.Ref, a.Direction, a.Amount)
	case "browser_upload":
		err = e.Upload(ctx, a.Ref, a.Paths)
	case "browser_wait":
		err = e.Wait(ctx, a.Text, a.TextGone, a.URL, a.Seconds, a.Timeout)
	case "browser_evaluate":
		v, x := e.Evaluate(ctx, a.Ref, a.Script)
		out["text"] = string(v)
		return x
	case "browser_text":
		out["text"], err = e.Text(ctx, a.MaxChars)
		return err
	case "browser_console":
		v, x := json.Marshal(e.Console(a.Level, a.Limit))
		out["text"] = string(v)
		return x
	case "browser_screenshot":
		snapshot = false
	default:
		return errors.New("unknown browser tool")
	}
	if err != nil {
		return err
	}
	if len(e.Dialog()) > 0 {
		return nil
	}
	navigation := r.Tool == "browser_navigate" || r.Tool == "browser_tabs" && a.Action == "new"
	var navMs int64
	if navigation {
		start := time.Now()
		if err = t.ready(ctx); err != nil {
			return err
		}
		navMs = time.Since(start).Milliseconds()
	}
	if navigation || snapshot && out["fullSnapshot"] == nil && r.Tool != "browser_wait" {
		observe, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
		change, err := e.Evaluate(observe, "", mcpbrowser.SettleScript())
		cancel()
		if string(change) == "true" {
			out["changed"] = true
		}
		if err != nil && !errors.Is(err, context.DeadlineExceeded) && !t.reset.Load() {
			return err
		}
	}
	ready := time.Now()
	if err = t.ready(ctx); err != nil {
		return err
	}
	out["navMs"] = navMs + time.Since(ready).Milliseconds()
	if t.reset.Swap(false) {
		e.ResetRefs()
	}
	if snapshot {
		root := ""
		if r.Tool == "browser_snapshot" {
			root = a.Ref
		}
		start := time.Now()
		out["snapshot"], err = e.Snapshot(ctx, a.Interactive, root, a.MaxChars)
		out["treeMs"] = time.Since(start).Milliseconds()
		if err != nil {
			return err
		}
	}
	if !snapshot || a.Screenshot {
		opts := cdpengine.ScreenshotOptions{FullPage: a.FullPage, PNG: a.PNG, Mobile: a.Mobile, Width: a.Width, Height: a.Height, Scale: a.Scale}
		if !snapshot {
			opts.Ref = a.Ref
		}
		data, err := e.Screenshot(ctx, opts)
		if err != nil {
			return err
		}
		mime := "image/jpeg"
		if a.PNG {
			mime = "image/png"
		}
		out["image"] = browserMap{"mimeType": mime, "data": data}
	}
	return nil
}
