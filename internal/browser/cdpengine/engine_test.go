package cdpengine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

type send func(context.Context, string, any) (json.RawMessage, error)

func (f send) SendCDP(c context.Context, m string, p any) (json.RawMessage, error) { return f(c, m, p) }

// Chrome Page.getFrameTree and Accessibility.getFullAXTree on a button, input and srcdoc iframe.
func TestFrameSnapshot(t *testing.T) {
	t.Parallel()
	data, err := os.ReadFile("testdata/ax.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples []json.RawMessage
	if err = json.Unmarshal(data, &samples); err != nil {
		t.Fatal(err)
	}
	var ft struct{ FrameTree frameTree }
	if err = json.Unmarshal(samples[0], &ft); err != nil {
		t.Fatal(err)
	}
	var frameErr error
	e := Engine{Transport: send(func(_ context.Context, m string, p any) (json.RawMessage, error) {
		if m == "Page.getFrameTree" {
			return samples[0], nil
		}
		if p.(params)["frameId"] == ft.FrameTree.Frame.ID {
			return samples[1], nil
		}
		if m == "Page.reload" {
			return nil, nil
		}
		return samples[2], frameErr
	})}
	for _, interactive := range []bool{false, true} {
		s, err := e.Snapshot(t.Context(), interactive, "", 0)
		if err != nil || !strings.Contains(s, "Save\" [ref=e1]") || !strings.Contains(s, "Help\" [ref=e3]") {
			t.Fatal(s, err)
		}
	}
	s, err := e.Snapshot(t.Context(), false, "e3", 0)
	if err != nil || strings.Contains(s, "Save") || !strings.Contains(s, "Help") {
		t.Fatal(s, err)
	}
	if _, err = e.Snapshot(t.Context(), false, "e1", 0); err != nil {
		t.Fatal(err)
	}
	frameErr = errors.New("frame detached")
	if _, err = e.Snapshot(t.Context(), false, "e3", 0); !errors.Is(err, frameErr) {
		t.Fatal(err)
	}
	if s, err = e.Snapshot(t.Context(), false, "", 0); err != nil || !strings.Contains(s, "Save") {
		t.Fatal(s, err)
	}
	if err = e.Navigate(t.Context(), "", "reload", nil); err != nil {
		t.Fatal(err)
	}
	if _, err = e.Snapshot(t.Context(), false, "e1", 0); err == nil {
		t.Fatal("old ref survived reload")
	}
}
func TestClearMetricsOnCaptureFailure(t *testing.T) {
	t.Parallel()
	active := false
	failure := errors.New("capture failed")
	e := Engine{Transport: send(func(_ context.Context, m string, p any) (json.RawMessage, error) {
		switch m {
		case "Emulation.setDeviceMetricsOverride":
			active = true
		case "Emulation.clearDeviceMetricsOverride":
			active = false
		case "Page.captureScreenshot":
			return nil, failure
		}
		return nil, nil
	})}
	_, err := e.Screenshot(t.Context(), ScreenshotOptions{Mobile: true})
	if active || !errors.Is(err, failure) {
		t.Fatal(active, err)
	}
}
func TestTarget(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{"http://127.0.0.2.:3030", "http://127.0.0.1.:3030", "http://0.0.0.0:3030", "http://[::]:3030", "file:///a", "https://u:p@host", "http://[::1]:3030", "http://localhost.:3030", "http://127.1:3030", "http://127.0.0.1:03030", "http://2130706433:3030"} {
		if _, err := ValidateTargetURL(raw, []string{"http://127.0.0.1:3030"}); err == nil {
			t.Error(raw)
		}
	}
	if _, err := ValidateTargetURL("http://localhost:5173/?x=1", []string{"http://127.0.0.1:3030"}); err != nil {
		t.Fatal(err)
	}
}

func TestNavigationWaitAndLongPage(t *testing.T) {
	t.Parallel()
	navigating := true
	e := Engine{Transport: send(func(_ context.Context, m string, p any) (json.RawMessage, error) {
		switch m {
		case "Runtime.evaluate":
			if navigating {
				navigating = false
				return nil, errors.New("Execution context was destroyed")
			}
			return json.RawMessage(`{"result":{"type":"boolean","value":true}}`), nil
		case "Page.getLayoutMetrics":
			return json.RawMessage(`{"cssContentSize":{"x":0,"y":0,"width":12000,"height":30000}}`), nil
		case "Page.captureScreenshot":
			clip := p.(params)["clip"].(params)
			if clip["width"] != float64(7680) || clip["height"] != float64(16000) {
				t.Fatal(clip)
			}
			return json.RawMessage(`{"data":"aW1hZ2U="}`), nil
		}
		return nil, errors.New(m)
	})}
	if err := e.Wait(t.Context(), "done", "", "", 0, 2); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Screenshot(t.Context(), ScreenshotOptions{FullPage: true}); err != nil {
		t.Fatal(err)
	}
}
