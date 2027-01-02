package main

import (
	"errors"
	"fmt"
	"log"
	"strings"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

func (t *browserTab) listen(obj *wvObject, slot int, fn func(*wvObject) error) error {
	cb := callback(func(_ uintptr, args *wvObject) {
		if t.live() {
			t.fail(fn(args))
		}
	})
	defer drop(cb)
	if slot == 3 {
		cb.id = iid("e2fda4be-5456-406c-a261-3d452138362c")
	} else if obj == t.ctrl {
		cb.id = iid("05ea24bd-6452-4926-9014-4b82b498135d")
		if slot == 19 {
			cb.id = iid("b29c7e28-fa79-41a8-8e44-65811c76dcb2")
		}
	} else {
		cb.id = iid(map[int]string{
			7:  "9adbe429-f36d-432b-9ddc-f8881fbd76e3",
			11: "3c067f9f-5388-4772-8b48-79f7ef1ab37c",
			13: "c79a420c-efd9-4058-9295-3e8b4bcab645",
			15: "d33a35bf-1c49-4f98-93ab-006e0533fe1c",
			44: "d4c185fe-c81c-4989-97af-2d3fa7ab5651",
			21: "ef381bf9-afa8-4e37-91c4-8ac48524bdfb",
			55: "ab00b74c-15f1-4646-80e8-e76341d25d71",
			64: "4bac7e9c-199e-49ed-87ed-249303acf019",
			46: "f5f2b923-953e-4042-9f95-f3a118e1afd4",
		}[slot])
	}
	var token int64
	if err := obj.call(slot, word(cb), uintptr(unsafe.Pointer(&token))); err != nil {
		return err
	}
	t.remove = append(t.remove, func() error { return obj.call(slot+1, uintptr(token)) })
	return nil
}

func (t *browserTab) attach() error {
	if err := t.ctrl.call(4, 0); err != nil {
		return err
	}
	if err := t.ctrl.call(25, uintptr(unsafe.Pointer(&t.web))); err != nil {
		return err
	}
	t.ext, _ = t.web.query(iid("A0D6DF20-3B92-416D-AA0C-437A9C727857")) // Optional TrySuspend.
	if t.ext != nil {
		if err := t.listen(t.ext, 64, func(a *wvObject) error {
			var id uint64
			if err := a.call(3, uintptr(unsafe.Pointer(&id))); err != nil {
				return err
			}
			if id == t.NavigationID && t.Loading {
				t.domReady = true
				t.changed()
			}
			return nil
		}); err != nil {
			return err
		}
	}
	h := t.host
	for slot, fn := range map[int]func(*wvObject) error{
		15: func(*wvObject) error {
			if h.isActiveTab(t) {
				h.focused = true
			}
			return nil
		},
		17: func(*wvObject) error {
			if h.isActiveTab(t) {
				h.focused = false
			}
			return nil
		},
		19: t.key,
	} {
		if err := t.listen(t.ctrl, slot, fn); err != nil {
			return err
		}
	}
	for slot, fn := range map[int]func(*wvObject) error{
		21: t.openDialog, 55: t.guardRequest, 7: t.startNavigation, 11: t.metadata, 13: t.metadata, 15: t.completed, 46: t.metadata,
		44: func(a *wvObject) error {
			if err := a.call(6, 1); err != nil {
				return err
			}
			raw, err := a.text(3)
			if err != nil {
				return err
			}
			if u, err := h.target(raw); err == nil {
				h.bridge.emitSSE("browser_open", map[string]string{"url": u, "tabId": t.TabID})
			}
			return nil
		},
	} {
		if err := t.listen(t.web, slot, fn); err != nil {
			return err
		}
	}
	if err := t.web.call(57, word(windows.StringToUTF16Ptr("*")), 0); err != nil {
		return err
	}
	if !h.overlay {
		const script = "document.addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent='::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-thumb{background:#8888;border-radius:8px}';document.head?.append(s)})"
		if err := t.web.call(27, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(script))), 0); err != nil {
			return err
		}
	}
	if err := t.ctrl.putBounds(t.backgroundBounds()); err != nil {
		return err
	}
	if t.Owner != "" {
		if err := t.defaultDialogs(false); err != nil {
			return err
		}
	}
	return t.navigate()
}

func (t *browserTab) key(a *wvObject) error {
	var kind, key uint32
	if err := a.call(3, uintptr(unsafe.Pointer(&kind))); err != nil {
		return err
	}
	if err := a.call(4, uintptr(unsafe.Pointer(&key))); err != nil {
		return err
	}
	ctrl := w32.GetKeyState(w32.VK_CONTROL) < 0
	if !(kind == 0 && (key == w32.VK_F5 || ctrl && (key == 'L' || key == 'W' || key == 'K' || key == 'R')) || kind == 2 && (key == w32.VK_LEFT || key == w32.VK_RIGHT) && w32.GetKeyState(w32.VK_MENU) < 0) {
		return nil
	}
	if err := a.call(8, 1); err != nil {
		return err
	}
	if !w32.PostMessage(t.host.parent, browserKeyMessage, uintptr(key), word(t.ctrl)) {
		return fmt.Errorf("PostMessage failed")
	}
	return nil
}

func (t *browserTab) startNavigation(a *wvObject) error {
	raw, err := a.text(3)
	if err != nil {
		if cancelErr := a.call(8, 1); cancelErr != nil {
			return cancelErr
		}
		return err
	}
	u, err := t.host.target(raw)
	if err != nil {
		cancelErr := a.call(8, 1)
		t.fail(errors.Join(err, cancelErr))
		return nil
	}
	var navID uint64
	if err = a.call(9, uintptr(unsafe.Pointer(&navID))); err != nil {
		return err
	}
	t.domReady = false
	t.reset.Store(true)
	t.NavigationID = navID
	t.URL = u
	t.Loading = true
	t.Error = ""
	t.emit()
	return nil
}

func (t *browserTab) metadata(*wvObject) error {
	raw, err := t.web.text(4)
	if err != nil {
		return err
	}
	if u, e := t.host.target(raw); e == nil {
		t.URL = u
	}
	t.Title, err = t.web.text(48)
	if err != nil {
		return err
	}
	var back, forward int32
	if err = t.web.call(38, uintptr(unsafe.Pointer(&back))); err != nil {
		return err
	}
	if err = t.web.call(39, uintptr(unsafe.Pointer(&forward))); err != nil {
		return err
	}
	t.CanBack = back != 0
	t.CanForward = forward != 0
	t.emit()
	return nil
}

func (t *browserTab) completed(a *wvObject) error {
	var id uint64
	if err := a.call(5, uintptr(unsafe.Pointer(&id))); err != nil {
		return err
	}
	if id != t.NavigationID {
		return nil
	}
	var ok, code, status int32
	if err := a.call(3, uintptr(unsafe.Pointer(&ok))); err != nil {
		return err
	}
	if err := a.call(4, uintptr(unsafe.Pointer(&code))); err != nil {
		return err
	}
	ext, err := a.query(iid("fdf8b738-ee1e-4db2-a329-8d7d7b74d792"))
	if err != nil {
		return err
	}
	defer ext.release()
	if err = ext.call(6, uintptr(unsafe.Pointer(&status))); err != nil {
		return err
	}
	t.complete(id, ok != 0, status, code)
	t.scheduleSuspend()
	return t.metadata(nil)
}

// Block subresource requests too: a page can reach local services without navigating.
func (t *browserTab) guardRequest(a *wvObject) error {
	var req *wvObject
	if err := a.call(3, uintptr(unsafe.Pointer(&req))); err != nil || req == nil {
		log.Printf("WebView2 resource request unavailable: %v", err)
		return nil
	}
	defer req.release()
	raw, err := req.text(3)
	if err != nil {
		log.Printf("WebView2 resource URI: %v", err)
		return nil
	}
	scheme, rest, _ := strings.Cut(raw, ":")
	switch strings.ToLower(scheme) {
	case "ws", "http":
		raw = "http:" + rest
	case "wss", "https":
		raw = "https:" + rest
	default:
		return nil
	}
	if _, err = t.host.target(raw); err == nil {
		return nil
	}
	var response *wvObject
	if err = t.host.env.call(4, 0, 403, word(windows.StringToUTF16Ptr("Forbidden")), word(windows.StringToUTF16Ptr("")), uintptr(unsafe.Pointer(&response))); err != nil {
		return err
	}
	defer response.release()
	return a.call(5, word(response))
}
