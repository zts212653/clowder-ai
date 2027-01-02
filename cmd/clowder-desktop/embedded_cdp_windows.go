package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"syscall"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/browser/cdpengine"

	w "github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

// WebView2 ignores mouse input when IsVisible is false. Clip the entire
// controller outside the shared child HWND while running background actions.
func (t *browserTab) backgroundBounds() w.RECT {
	dpi := int32(w.GetDpiForWindow(t.host.parent))
	if dpi == 0 {
		dpi = 96
	}
	return w.RECT{Left: -1280 * dpi / 96, Bottom: 800 * dpi / 96}
}

type platformTab struct {
	receiverStart        int
	dialogArgs, deferral *wvObject
	engine               cdpengine.Engine
	listening            bool
}

func (t *browserTab) initPlatform()       { t.engine.Transport = t }
func (t *browserTab) platformReady() bool { return t.web != nil }
func (t *browserTab) controlDialogs() error {
	if t.web != nil {
		return t.defaultDialogs(t.Paused || t.Owner == "")
	}
	return nil
}
func (t *browserTab) endCapture() { t.unsubscribe() }
func (t *browserTab) wakePlatform() error {
	if t.ext != nil {
		if err := t.ext.call(69); err != nil {
			return err
		}
	}
	if t.ctrl != nil && !t.host.isActiveTab(t) {
		if err := t.ctrl.putBounds(t.backgroundBounds()); err != nil {
			return err
		}
	}
	if t.web != nil && t.Owner == "" {
		if err := t.defaultDialogs(false); err != nil {
			return err
		}
	}
	return nil
}
func (t *browserTab) finishPlatform() {
	if t.ctrl != nil && !t.host.isActiveTab(t) {
		t.fail(t.ctrl.call(4, 0))
	}
	if t.web != nil && t.Owner == "" {
		t.fail(t.defaultDialogs(true))
	}
	if (t.Owner == "" || t.Paused) && len(t.engine.Dialog()) == 0 {
		t.unsubscribe()
	}
}
func (t *browserTab) SendCDP(ctx context.Context, method string, args any) (json.RawMessage, error) {
	data, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	type result struct {
		raw json.RawMessage
		err error
	}
	done := make(chan result, 1)
	err = t.host.onUI(ctx, func() error {
		if !t.live() || t.web == nil {
			return errors.New("tab closed")
		}
		if t.Paused && method != "Emulation.clearDeviceMetricsOverride" && method != "Runtime.releaseObject" {
			return errors.New("PAUSED")
		}
		cb := callback(func(hr uintptr, p *wvObject) {
			if !t.live() {
				return
			}
			r := result{err: hresult(hr)}
			if p != nil {
				r.raw = json.RawMessage(windows.UTF16PtrToString((*uint16)(unsafe.Pointer(p))))
				if r.err != nil && len(r.raw) > 0 {
					r.err = fmt.Errorf("%w: %s", r.err, r.raw)
				} else if r.err == nil && bytes.Contains(r.raw, []byte(`"code"`)) {
					var detail struct {
						Code    int
						Message string
					}
					if json.Unmarshal(r.raw, &detail) == nil && detail.Code != 0 && detail.Message != "" {
						r.err = fmt.Errorf("CDP %d: %s", detail.Code, detail.Message)
					}
				}
			}
			done <- r
		})
		defer drop(cb)
		cb.id = iid("5c4889f0-5ef6-4c5a-952c-d8f1b92d0574")
		return t.web.call(36, word(windows.StringToUTF16Ptr(method)), word(windows.StringToUTF16Ptr(string(data))), word(cb))
	})
	if err != nil {
		return nil, err
	}
	select {
	case <-t.modal:
		return nil, errModal
	case r := <-done:
		return r.raw, r.err
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-t.gone:
		return nil, errors.New("tab closed")
	}
}

// Receivers are owned by the tab and removed before releasing the controller.
func (t *browserTab) unsubscribe() {
	if !t.listening {
		return
	}
	for _, remove := range t.remove[t.receiverStart:] {
		if err := remove(); err != nil {
			log.Print(err)
		}
	}
	t.remove = t.remove[:t.receiverStart]
	t.listening = false
}
func (t *browserTab) subscribe() (err error) {
	if t.listening {
		return nil
	}
	t.receiverStart = len(t.remove)
	t.listening = true
	defer func() {
		if err != nil {
			t.unsubscribe()
		}
	}()
	for _, name := range []string{"Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Network.loadingFailed", "Page.downloadWillBegin"} {
		var receiver *wvObject
		if err := t.web.call(42, word(windows.StringToUTF16Ptr(name)), uintptr(unsafe.Pointer(&receiver))); err != nil {
			return err
		}
		if err := t.listen(receiver, 3, func(a *wvObject) error {
			raw, err := a.text(3)
			if err != nil {
				return err
			}
			if name == "Page.downloadWillBegin" {
				t.host.bridge.emitSSE("browser_download", map[string]any{"tabId": t.TabID, "download": json.RawMessage(raw)})
			} else {
				t.engine.Record(name, json.RawMessage(raw))
			}
			return nil
		}); err != nil {
			receiver.release()
			return err
		}
		t.remove = append(t.remove, func() error { receiver.release(); return nil })
	}
	return nil
}
func (t *browserTab) prepare(ctx context.Context) error {
	if err := t.ready(ctx); err != nil {
		return err
	}
	if t.reset.Swap(false) {
		t.engine.ResetRefs()
	}
	var enable bool
	if err := t.host.onUI(ctx, func() error {
		if !t.host.isActiveTab(t) {
			if err := t.ctrl.call(4, 1); err != nil {
				return err
			}
		}
		enable = !t.listening
		return t.subscribe()
	}); err != nil {
		return err
	}
	if enable {
		for _, domain := range []string{"Page", "Runtime", "Network"} {
			if _, err := t.SendCDP(ctx, domain+".enable", map[string]any{}); err != nil {
				return fmt.Errorf("enable %s: %w", domain, err)
			}
		}
	}
	return nil
}

func (t *browserTab) defaultDialogs(enabled bool) error {
	var settings *wvObject
	if err := t.web.call(3, uintptr(unsafe.Pointer(&settings))); err != nil {
		return err
	}
	defer settings.release()
	var flag uintptr
	if enabled {
		flag = 1
	}
	return settings.call(8, flag)
}
func (t *browserTab) openDialog(a *wvObject) error {
	message, err := a.text(5)
	if err != nil {
		return err
	}
	var kind uint32
	if err = a.call(4, uintptr(unsafe.Pointer(&kind))); err != nil {
		return err
	}
	if err = a.call(10, uintptr(unsafe.Pointer(&t.deferral))); err != nil {
		return err
	}
	syscall.SyscallN(a.table[1], word(a))
	t.dialogArgs = a
	raw, _ := json.Marshal(browserMap{"message": message, "type": map[uint32]string{0: "alert", 1: "confirm", 2: "prompt", 3: "beforeunload"}[kind]})
	t.engine.Record("Page.javascriptDialogOpening", raw)
	select {
	case t.modal <- struct{}{}:
	default:
	}
	t.changed()
	return nil
}
func (t *browserTab) answerDialog(accept bool, text string) (err error) {
	if t.deferral == nil {
		return errors.New("no dialog open")
	}
	d, a := t.deferral, t.dialogArgs
	t.deferral = nil
	t.dialogArgs = nil
	defer a.release()
	defer d.release()
	defer func() { err = errors.Join(err, d.call(3)) }()
	select {
	case <-t.modal:
	default:
	}
	t.engine.Record("Page.javascriptDialogClosed", nil)
	if accept {
		if text != "" {
			p, err := windows.UTF16PtrFromString(text)
			if err != nil {
				return err
			}
			if err = a.call(9, word(p)); err != nil {
				return err
			}
		}
		return a.call(6)
	}
	return nil
}
