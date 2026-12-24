//go:build windows || (darwin && !ios && !purego)

package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

//go:embed embedded_wk.js
var wkScript string

type wkRun func(context.Context, string) (string, error)

func wkUnsupported(feature string) error {
	return fmt.Errorf("UNSUPPORTED: WKWebView cannot perform %s. Connect the external Chrome extension and use browser_tabs(action=use, browser=Chrome)", feature)
}
func wkCheck(r browserRequest) error {
	a := r.Args
	switch r.Tool {
	case "browser_upload", "browser_network", "browser_cookies":
		return wkUnsupported(r.Tool)
	case "browser_console":
		if a.Level == "network" {
			return wkUnsupported("network logs")
		}
	case "browser_screenshot":
		if a.FullPage || a.Ref != "" || a.Width != 0 || a.Height != 0 || a.Mobile || a.Scale != 0 {
			return wkUnsupported("non-viewport screenshot")
		}
	case "browser_click":
		if a.Button != "" && a.Button != "left" || len(a.Modifiers) > 0 {
			return wkUnsupported("modified click")
		}
	case "browser_type":
		if a.Slowly {
			return wkUnsupported("slow typing")
		}
	}
	return nil
}

type wkConsoleEntry struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func wkFilterConsole(raw, level string, limit int) (string, error) {
	var entries []wkConsoleEntry
	if err := json.Unmarshal([]byte(raw), &entries); err != nil {
		return "", err
	}
	if level == "errors" {
		filtered := make([]wkConsoleEntry, 0, len(entries))
		for _, e := range entries {
			if e.Type == "error" {
				filtered = append(filtered, e)
			}
		}
		entries = filtered
	}
	if limit <= 0 {
		limit = 50
	}
	if len(entries) > limit {
		entries = entries[len(entries)-limit:]
	}
	if entries == nil {
		entries = []wkConsoleEntry{}
	}
	out, err := json.Marshal(entries)
	return string(out), err
}

func wkExecute(ctx context.Context, r browserRequest, out browserMap, run wkRun) error {
	if err := wkCheck(r); err != nil {
		return err
	}
	a := r.Args
	call := func(tool string) (string, error) {
		args, err := json.Marshal([]any{tool, a})
		if err != nil {
			return "", err
		}
		v, err := run(ctx, wkScript+"(..."+string(args)+")")
		if err != nil {
			return "", err
		}
		var reply struct{ Value, Error string }
		if err = json.Unmarshal([]byte(v), &reply); err != nil {
			return "", err
		}
		if reply.Error != "" {
			return "", errors.New(reply.Error)
		}
		return reply.Value, nil
	}
	switch r.Tool {
	case "browser_tabs", "browser_navigate", "browser_snapshot":
		out["fullSnapshot"] = true
	case "browser_screenshot":
	case "browser_text", "browser_evaluate", "browser_console":
		v, err := call(r.Tool)
		out["text"] = v
		return err
	case "browser_wait":
		if a.Seconds > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(min(a.Seconds, 60) * float64(time.Second))):
			}
		}
		if a.Text != "" || a.TextGone != "" || a.URL != "" {
			if a.Timeout <= 0 {
				a.Timeout = 10
			}
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, time.Duration(min(a.Timeout, 60)*float64(time.Second)))
			defer cancel()
			for {
				v, err := call(r.Tool)
				if err != nil {
					return err
				}
				if v == "true" {
					break
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(200 * time.Millisecond):
				}
			}
		}
	default:
		if _, err := call(r.Tool); err != nil {
			return err
		}
	}
	if r.Tool != "browser_screenshot" {
		if r.Tool != "browser_snapshot" {
			a.Ref = ""
		}
		v, err := call("browser_snapshot")
		if err != nil {
			return err
		}
		out["snapshot"] = v
	}
	if a.Screenshot || r.Tool == "browser_screenshot" {
		data, err := run(ctx, "")
		if err != nil {
			return err
		}
		if data == "" {
			return errors.New("empty WKWebView screenshot")
		}
		out["image"] = browserMap{"mimeType": "image/png", "data": data}
	}
	return nil
}
