package cdpengine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

func (e *Engine) node(ref string) (params, error) {
	t, ok := e.refs[ref]
	if !ok {
		return nil, fmt.Errorf("STALE_REF: %s", ref)
	}
	return params{"backendNodeId": t.id}, nil
}
func (e *Engine) Evaluate(ctx context.Context, ref, script string) (value json.RawMessage, err error) {
	if strings.TrimSpace(script) == "" {
		return nil, errors.New("empty script")
	}
	m := "Runtime.evaluate"
	p := params{"returnByValue": true, "awaitPromise": true}
	if ref == "" {
		p["expression"] = "(()=>{const f=(" + script + "\n);return typeof f==='function'?f():f})()"
	} else {
		n, err := e.node(ref)
		if err != nil {
			return nil, err
		}
		var obj struct{ Object struct{ ObjectID string } }
		if err = e.call(ctx, "DOM.resolveNode", n, &obj); err != nil {
			return nil, err
		}
		id := obj.Object.ObjectID
		defer func() { err = errors.Join(err, e.cleanup(ctx, "Runtime.releaseObject", params{"objectId": id})) }()
		m = "Runtime.callFunctionOn"
		p["objectId"] = id
		p["functionDeclaration"] = "function(){const f=(" + script + "\n);return typeof f==='function'?f(this):f}"
	}
	var res struct {
		Result           struct{ Value json.RawMessage }
		ExceptionDetails *struct {
			Text      string
			Exception struct{ Description string }
		}
	}
	if err = e.call(ctx, m, p, &res); err != nil {
		return nil, err
	}
	if ex := res.ExceptionDetails; ex != nil {
		return nil, fmt.Errorf("SCRIPT_ERROR: %s %s", ex.Text, ex.Exception.Description)
	}
	return res.Result.Value, nil
}
func (e *Engine) cleanup(ctx context.Context, m string, p params) error {
	c, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	return e.call(c, m, p, nil)
}
func (e *Engine) Text(ctx context.Context, limit int) (string, error) {
	if limit <= 0 {
		limit = 40000
	}
	v, err := e.Evaluate(ctx, "", fmt.Sprintf("(document.body?.innerText||'').slice(0,%d)", limit))
	if err != nil {
		return "", err
	}
	var s string
	err = json.Unmarshal(v, &s)
	return s, err
}
func (e *Engine) Upload(ctx context.Context, ref string, paths []string) error {
	n, err := e.node(ref)
	if err != nil {
		return err
	}
	n["files"] = paths
	return e.call(ctx, "DOM.setFileInputFiles", n, nil)
}
func (e *Engine) Select(ctx context.Context, ref string, values []string) error {
	b, err := json.Marshal(values)
	if err != nil {
		return err
	}
	_, err = e.Evaluate(ctx, ref, "el=>{const vs="+string(b)+";if(el.tagName!=='SELECT')throw Error('Expected select');for(const o of el.options)o.selected=vs.includes(o.value)||vs.includes(o.label);for(const t of ['input','change'])el.dispatchEvent(new Event(t,{bubbles:true}))}")
	return err
}
func (e *Engine) Scroll(ctx context.Context, ref, direction string, amount int) error {
	if ref != "" && direction == "" {
		n, err := e.node(ref)
		if err != nil {
			return err
		}
		return e.call(ctx, "DOM.scrollIntoViewIfNeeded", n, nil)
	}
	if amount == 0 {
		amount = 560
	}
	x, y := 0, amount
	switch direction {
	case "up":
		y = -amount
	case "left":
		x, y = -amount, 0
	case "right":
		x, y = amount, 0
	}
	_, err := e.Evaluate(ctx, ref, fmt.Sprintf("el=>(el||window).scrollBy(%d,%d)", x, y))
	return err
}
func modifiers(keys []string) int {
	mask := 0
	for _, k := range keys {
		mask |= map[string]int{"alt": 1, "control": 2, "ctrl": 2, "meta": 4, "cmd": 4, "command": 4, "shift": 8}[strings.ToLower(k)]
	}
	return mask
}
func (e *Engine) Press(ctx context.Context, ref, chord string) error {
	if ref != "" {
		n, err := e.node(ref)
		if err != nil {
			return err
		}
		if err = e.call(ctx, "DOM.focus", n, nil); err != nil {
			return err
		}
	}
	keys := strings.Split(chord, "+")
	k := keys[len(keys)-1]
	mask := modifiers(keys[:len(keys)-1])
	vk := map[string]int{"Enter": 13, "Escape": 27, "Tab": 9, "Backspace": 8, "Delete": 46, "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40, "Home": 36, "End": 35, "PageUp": 33, "PageDown": 34, "Space": 32}[k]
	if len(k) == 1 {
		vk = int(strings.ToUpper(k)[0])
	}
	code := k
	if k == "Space" {
		k = " "
	} else if len(k) == 1 {
		if vk >= 65 && vk <= 90 {
			code = "Key" + strings.ToUpper(k)
		} else if vk >= 48 && vk <= 57 {
			code = "Digit" + k
		}
	}
	p := params{"key": k, "code": code, "modifiers": mask, "windowsVirtualKeyCode": vk, "type": "keyDown"}
	if mask&7 == 0 {
		if len(k) == 1 {
			p["text"] = k
		} else if k == "Enter" {
			p["text"] = "\r"
		}
	}
	if err := e.call(ctx, "Input.dispatchKeyEvent", p, nil); err != nil {
		return err
	}
	delete(p, "text")
	p["type"] = "keyUp"
	return e.call(ctx, "Input.dispatchKeyEvent", p, nil)
}

// TypeOptions selects how Type edits the focused element.
type TypeOptions struct {
	Clear  bool // select and delete existing content first
	Slowly bool // dispatch one character per 50ms instead of a single insert
	Submit bool // press Enter after typing
}

func (e *Engine) Type(ctx context.Context, ref, text string, opts TypeOptions) error {
	n, err := e.node(ref)
	if err != nil {
		return err
	}
	if err = e.call(ctx, "DOM.focus", n, nil); err != nil {
		return err
	}
	if opts.Clear {
		if _, err = e.Evaluate(ctx, ref, "el=>{if(el.select)el.select();else window.getSelection().selectAllChildren(el)}"); err != nil {
			return err
		}
		if err = e.Press(ctx, "", "Backspace"); err != nil {
			return err
		}
	}
	insert := func(s string) error { return e.call(ctx, "Input.insertText", params{"text": s}, nil) }
	if opts.Slowly {
		for _, r := range text {
			if r == '\n' {
				err = e.Press(ctx, "", "Enter")
			} else {
				err = insert(string(r))
			}
			if err != nil {
				return err
			}
			if err = sleep(ctx, 50*time.Millisecond); err != nil {
				return err
			}
		}
	} else if err = insert(text); err != nil {
		return err
	}
	if opts.Submit {
		return e.Press(ctx, "", "Enter")
	}
	return nil
}
func (e *Engine) HandleDialog(ctx context.Context, accept bool, prompt string) error {
	return e.call(ctx, "Page.handleJavaScriptDialog", params{"accept": accept, "promptText": prompt}, nil)
}
func sleep(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}
func (e *Engine) Wait(ctx context.Context, text, gone, url string, seconds, timeout float64) error {
	if seconds > 0 {
		return sleep(ctx, time.Duration(min(seconds, 60)*float64(time.Second)))
	}
	if timeout <= 0 {
		timeout = 10
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(timeout, 60)*float64(time.Second)))
	defer cancel()
	args, _ := json.Marshal([]string{text, gone, url})
	for {
		v, err := e.Evaluate(ctx, "", "()=>{const [a,b,u]="+string(args)+",t=document.body?.innerText||'';return t.includes(a)&&(!b||!t.includes(b))&&location.href.includes(u)}")
		if err != nil && !strings.Contains(err.Error(), "Execution context was destroyed") && !strings.Contains(err.Error(), "Cannot find context with specified id") {
			return err
		}
		if string(v) == "true" {
			return nil
		}
		if err = sleep(ctx, 200*time.Millisecond); err != nil {
			return err
		}
	}
}

// Navigate validates the requested destination. The host must also enforce
// its policy on redirects, new windows and script-initiated navigations.
func (e *Engine) Navigate(ctx context.Context, raw, action string, blocked []string) (err error) {
	defer func() {
		if err == nil {
			e.ResetRefs()
		}
	}()
	switch action {
	case "reload":
		return e.call(ctx, "Page.reload", params{}, nil)
	case "back", "forward":
		var history struct {
			CurrentIndex int
			Entries      []struct {
				ID  int
				URL string
			}
		}
		if err := e.call(ctx, "Page.getNavigationHistory", params{}, &history); err != nil {
			return err
		}
		i := history.CurrentIndex - 1
		if action == "forward" {
			i += 2
		}
		if i < 0 || i >= len(history.Entries) {
			return errors.New("no corresponding history entry")
		}
		entry := history.Entries[i]
		if _, err := ValidateTargetURL(entry.URL, blocked); err != nil {
			return err
		}
		return e.call(ctx, "Page.navigateToHistoryEntry", params{"entryId": entry.ID}, nil)
	case "":
		raw = strings.TrimSpace(raw)
		if parsed, parseErr := url.Parse(raw); raw != "" && parseErr == nil && parsed.Scheme == "" {
			raw = "https://" + raw
		}
		u, err := ValidateTargetURL(raw, blocked)
		if err != nil {
			return err
		}
		var result struct{ ErrorText string }
		if err = e.call(ctx, "Page.navigate", params{"url": u}, &result); err != nil {
			return err
		}
		if result.ErrorText != "" {
			return errors.New(result.ErrorText)
		}
		return nil
	default:
		return fmt.Errorf("unknown navigation action %q", action)
	}
}
