package cdpengine

import (
	"context"
	"errors"
	"fmt"
)

func (e *Engine) box(ctx context.Context, ref string) ([]float64, error) {
	if err := e.Scroll(ctx, ref, "", 0); err != nil {
		return nil, err
	}
	n, err := e.node(ref)
	if err != nil {
		return nil, err
	}
	var result struct{ Model struct{ Border []float64 } }
	if err = e.call(ctx, "DOM.getBoxModel", n, &result); err != nil {
		return nil, err
	}
	q := result.Model.Border
	if len(q) != 8 {
		return nil, errors.New("missing element box")
	}
	return q, nil
}
func (e *Engine) Hover(ctx context.Context, ref string) error {
	q, err := e.box(ctx, ref)
	if err != nil {
		return err
	}
	return e.mouseAt(ctx, (q[0]+q[4])/2, (q[1]+q[5])/2, "", 0, nil)
}
func (e *Engine) Click(ctx context.Context, ref, button string, double bool, mods []string) error {
	q, err := e.box(ctx, ref)
	if err != nil {
		return err
	}
	return e.ClickAt(ctx, (q[0]+q[4])/2, (q[1]+q[5])/2, button, double, mods)
}
func (e *Engine) ClickAt(ctx context.Context, x, y float64, button string, double bool, mods []string) error {
	if button == "" {
		button = "left"
	}
	count := 1
	if double {
		count++
	}
	return e.mouseAt(ctx, x, y, button, count, mods)
}
func (e *Engine) mouseAt(ctx context.Context, x, y float64, button string, count int, mods []string) error {
	p := params{"x": x, "y": y, "type": "mouseMoved", "modifiers": modifiers(mods)}
	if err := e.call(ctx, "Input.dispatchMouseEvent", p, nil); err != nil {
		return err
	}
	buttons := 1
	if button == "right" {
		buttons = 2
	} else if button == "middle" {
		buttons = 4
	}
	for i := 1; i <= count; i++ {
		p["button"] = button
		p["clickCount"] = i
		p["type"] = "mousePressed"
		p["buttons"] = buttons
		if err := e.call(ctx, "Input.dispatchMouseEvent", p, nil); err != nil {
			return err
		}
		p["type"] = "mouseReleased"
		p["buttons"] = 0
		if err := e.call(ctx, "Input.dispatchMouseEvent", p, nil); err != nil {
			return err
		}
	}
	return nil
}

type ScreenshotOptions struct {
	Ref                   string
	FullPage, PNG, Mobile bool
	Width, Height         int
	Scale                 float64
}

func (e *Engine) Screenshot(ctx context.Context, o ScreenshotOptions) (data string, err error) {
	if o.Width != 0 || o.Height != 0 || o.Scale != 0 || o.Mobile {
		if o.Width == 0 {
			o.Width = 1280
		}
		if o.Height == 0 {
			o.Height = 800
		}
		if o.Scale == 0 {
			o.Scale = 1
		}
		if err = e.call(ctx, "Emulation.setDeviceMetricsOverride", params{"width": min(7680, max(200, o.Width)), "height": min(7680, max(200, o.Height)), "deviceScaleFactor": min(4, max(0.5, o.Scale)), "mobile": o.Mobile}, nil); err != nil {
			return "", err
		}
		defer func() { err = errors.Join(err, e.cleanup(ctx, "Emulation.clearDeviceMetricsOverride", params{})) }()
	}
	p := params{"format": "jpeg", "captureBeyondViewport": o.FullPage || o.Ref != ""}
	if o.PNG {
		p["format"] = "png"
	}
	if o.FullPage || o.Ref != "" {
		var metrics struct {
			CSSContentSize    struct{ Width, Height float64 }
			CSSLayoutViewport struct{ PageX, PageY float64 }
		}
		var q []float64
		if o.Ref != "" {
			q, err = e.box(ctx, o.Ref)
			if err != nil {
				return "", err
			}
		}
		if err = e.call(ctx, "Page.getLayoutMetrics", params{}, &metrics); err != nil {
			return "", err
		}
		x, y, w, h := 0., 0., metrics.CSSContentSize.Width, metrics.CSSContentSize.Height
		if q != nil {
			x = q[0] + metrics.CSSLayoutViewport.PageX
			y = q[1] + metrics.CSSLayoutViewport.PageY
			w = q[4] - q[0]
			h = q[5] - q[1]
		}
		if o.FullPage && q == nil {
			w = min(w, 7680)
			h = min(h, 16000)
		}
		if w <= 0 || h <= 0 {
			return "", fmt.Errorf("invalid clip %gx%g", w, h)
		}
		p["clip"] = params{"x": x, "y": y, "width": w, "height": h, "scale": 1}
	}
	var result struct{ Data string }
	err = e.call(ctx, "Page.captureScreenshot", p, &result)
	return result.Data, err
}
