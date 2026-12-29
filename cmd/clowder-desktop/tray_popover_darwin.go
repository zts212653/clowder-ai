//go:build darwin && !ios && !purego

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa

#include <stdint.h>
#include <stdlib.h>

extern void *clowderTrayPopoverCreate(uintptr_t handleID);
extern void clowderTrayPopoverUpdate(void *ref, const char *jsonUTF8);
extern void clowderTrayPopoverHide(void *ref);
extern void clowderTrayPopoverClose(void *ref);
*/
import "C"

import (
	"encoding/base64"
	"encoding/json"
	"runtime/cgo"
	"sync"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type darwinTrayPopoverPayload struct {
	Title        string                        `json:"title"`
	TotalLabel   string                        `json:"totalLabel"`
	PrivacyLabel string                        `json:"privacyLabel"`
	HidePreview  bool                          `json:"hidePreview"`
	Dark         bool                          `json:"dark"`
	Items        []darwinTrayPopoverItemRecord `json:"items"`
}

type darwinTrayPopoverItemRecord struct {
	TopicID   string `json:"topicId"`
	Name      string `json:"name"`
	Preview   string `json:"preview"`
	Time      string `json:"time"`
	Unread    string `json:"unread"`
	IconB64   string `json:"iconB64,omitempty"`
	IsInitial bool   `json:"isInitial,omitempty"`
}

type darwinTrayPopover struct {
	mu     sync.Mutex
	hooks  trayPopoverHooks
	handle cgo.Handle
	native unsafe.Pointer
	closed bool
}

func newPlatformTrayPopover() platformTrayPopover {
	return &darwinTrayPopover{}
}

func (p *darwinTrayPopover) Attach(_ *application.SystemTray, hooks trayPopoverHooks) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.hooks = hooks
	if p.native != nil {
		p.mu.Unlock()
		return
	}
	h := cgo.NewHandle(p)
	p.handle = h
	p.native = C.clowderTrayPopoverCreate(C.uintptr_t(h))
	p.mu.Unlock()
}

func (p *darwinTrayPopover) Update(state trayPopoverState) {
	p.mu.Lock()
	native := p.native
	closed := p.closed
	p.mu.Unlock()
	if closed || native == nil {
		return
	}

	title, totalLabel, privacyLabel := formatTrayPopoverCopy(state)
	items := make([]darwinTrayPopoverItemRecord, 0, len(state.Items))
	for _, it := range state.Items {
		rec := darwinTrayPopoverItemRecord{
			TopicID: it.TopicID,
			Name:    it.Name,
			Preview: formatTrayPopoverItemPreview(it, state.HidePreview, state.Locale),
			Time:    it.Time,
			Unread:  formatBadgeLabel(it.Unread),
		}
		if len(it.IconPNG) > 0 {
			rec.IconB64 = base64.StdEncoding.EncodeToString(it.IconPNG)
		}
		items = append(items, rec)
	}
	raw, err := json.Marshal(darwinTrayPopoverPayload{
		Title:        title,
		TotalLabel:   totalLabel,
		PrivacyLabel: privacyLabel,
		HidePreview:  state.HidePreview,
		Dark:         state.Dark,
		Items:        items,
	})
	if err != nil {
		return
	}
	cStr := C.CString(string(raw))
	C.clowderTrayPopoverUpdate(native, cStr)
	C.free(unsafe.Pointer(cStr))
}

func (p *darwinTrayPopover) Hide() {
	p.mu.Lock()
	native := p.native
	closed := p.closed
	p.mu.Unlock()
	if closed || native == nil {
		return
	}
	C.clowderTrayPopoverHide(native)
}

func (p *darwinTrayPopover) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	native := p.native
	h := p.handle
	p.native = nil
	p.handle = 0
	p.mu.Unlock()

	if native != nil {
		C.clowderTrayPopoverClose(native)
	}
	if h != 0 {
		h.Delete()
	}
}

//export clowderDarwinTrayPopoverSelect
func clowderDarwinTrayPopoverSelect(handleID C.uintptr_t, topicIDC *C.char) {
	if handleID == 0 || topicIDC == nil {
		return
	}
	topicID := C.GoString(topicIDC)
	h := cgo.Handle(handleID)
	p, ok := h.Value().(*darwinTrayPopover)
	if !ok || p == nil {
		return
	}
	p.mu.Lock()
	cb := p.hooks.OnSelectTopic
	closed := p.closed
	p.mu.Unlock()
	if !closed && cb != nil && topicID != "" {
		go cb(topicID)
	}
}

//export clowderDarwinTrayPopoverTogglePrivacy
func clowderDarwinTrayPopoverTogglePrivacy(handleID C.uintptr_t) {
	if handleID == 0 {
		return
	}
	h := cgo.Handle(handleID)
	p, ok := h.Value().(*darwinTrayPopover)
	if !ok || p == nil {
		return
	}
	p.mu.Lock()
	cb := p.hooks.OnTogglePrivacy
	closed := p.closed
	p.mu.Unlock()
	if !closed && cb != nil {
		go cb()
	}
}
