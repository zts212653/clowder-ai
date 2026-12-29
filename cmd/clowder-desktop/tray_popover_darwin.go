//go:build darwin && !ios && !purego

package main

/*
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
	"sync"
	"sync/atomic"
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
	TopicID string `json:"topicId"`
	Name    string `json:"name"`
	Preview string `json:"preview"`
	Time    string `json:"time"`
	Unread  string `json:"unread"`
	IconB64 string `json:"iconB64,omitempty"`
}

type darwinTrayPopoverNativeOps struct {
	create func(handleID uintptr) unsafe.Pointer
	update func(native unsafe.Pointer, payload []byte)
	hide   func(native unsafe.Pointer)
	close  func(native unsafe.Pointer)
}

var defaultDarwinTrayPopoverOps = darwinTrayPopoverNativeOps{
	create: func(handleID uintptr) unsafe.Pointer {
		return C.clowderTrayPopoverCreate(C.uintptr_t(handleID))
	},
	update: func(native unsafe.Pointer, payload []byte) {
		cStr := C.CString(string(payload))
		C.clowderTrayPopoverUpdate(native, cStr)
		C.free(unsafe.Pointer(cStr))
	},
	hide:  func(native unsafe.Pointer) { C.clowderTrayPopoverHide(native) },
	close: func(native unsafe.Pointer) { C.clowderTrayPopoverClose(native) },
}

var (
	darwinTrayPopoverSeq atomic.Uintptr
	darwinTrayPopoverMu  sync.RWMutex
	darwinTrayPopoverReg = make(map[uintptr]*darwinTrayPopover)
)

func lookupDarwinTrayPopover(id uintptr) *darwinTrayPopover {
	darwinTrayPopoverMu.RLock()
	p := darwinTrayPopoverReg[id]
	darwinTrayPopoverMu.RUnlock()
	return p
}

type darwinTrayPopover struct {
	mu        sync.Mutex
	hooks     trayPopoverHooks
	handleID  uintptr
	native    unsafe.Pointer
	updateSeq uint64
	closed    bool
	ops       darwinTrayPopoverNativeOps
}

func newPlatformTrayPopover() platformTrayPopover {
	return &darwinTrayPopover{ops: defaultDarwinTrayPopoverOps}
}

func (p *darwinTrayPopover) Attach(_ *application.SystemTray, hooks trayPopoverHooks) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	p.hooks = hooks
	if p.native != nil {
		return
	}
	if p.ops.create == nil {
		p.ops = defaultDarwinTrayPopoverOps
	}
	id := darwinTrayPopoverSeq.Add(1)
	darwinTrayPopoverMu.Lock()
	darwinTrayPopoverReg[id] = p
	darwinTrayPopoverMu.Unlock()

	native := p.ops.create(id)
	if native == nil {
		darwinTrayPopoverMu.Lock()
		delete(darwinTrayPopoverReg, id)
		darwinTrayPopoverMu.Unlock()
		return
	}
	p.handleID = id
	p.native = native
}

func (p *darwinTrayPopover) Update(state trayPopoverState) {
	p.mu.Lock()
	if p.closed || p.native == nil {
		p.mu.Unlock()
		return
	}
	p.updateSeq++
	seq := p.updateSeq
	p.mu.Unlock()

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

	p.mu.Lock()
	if !p.closed && p.native != nil && p.updateSeq == seq {
		p.ops.update(p.native, raw)
	}
	p.mu.Unlock()
}

func (p *darwinTrayPopover) Hide() {
	p.mu.Lock()
	if !p.closed && p.native != nil {
		p.ops.hide(p.native)
	}
	p.mu.Unlock()
}

func (p *darwinTrayPopover) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	p.closed = true
	p.updateSeq++
	native := p.native
	id := p.handleID
	p.native = nil
	p.handleID = 0
	if id != 0 {
		darwinTrayPopoverMu.Lock()
		delete(darwinTrayPopoverReg, id)
		darwinTrayPopoverMu.Unlock()
	}
	if native != nil {
		p.ops.close(native)
	}
}

func dispatchDarwinTrayPopoverSelect(handleID uintptr, topicID string) {
	if handleID == 0 || topicID == "" {
		return
	}
	p := lookupDarwinTrayPopover(handleID)
	if p == nil {
		return
	}
	p.mu.Lock()
	cb := p.hooks.OnSelectTopic
	closed := p.closed
	p.mu.Unlock()
	if !closed && cb != nil {
		go cb(topicID)
	}
}

func dispatchDarwinTrayPopoverTogglePrivacy(handleID uintptr) {
	if handleID == 0 {
		return
	}
	p := lookupDarwinTrayPopover(handleID)
	if p == nil {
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

//export clowderDarwinTrayPopoverSelect
func clowderDarwinTrayPopoverSelect(handleID C.uintptr_t, topicIDC *C.char) {
	if topicIDC == nil {
		return
	}
	dispatchDarwinTrayPopoverSelect(uintptr(handleID), C.GoString(topicIDC))
}

//export clowderDarwinTrayPopoverTogglePrivacy
func clowderDarwinTrayPopoverTogglePrivacy(handleID C.uintptr_t) {
	dispatchDarwinTrayPopoverTogglePrivacy(uintptr(handleID))
}
