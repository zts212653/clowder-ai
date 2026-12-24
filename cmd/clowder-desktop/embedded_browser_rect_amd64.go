//go:build windows

package main

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
)

func (c *wvObject) putBounds(r w32.RECT) error {
	return c.call(6, uintptr(unsafe.Pointer(&r)))
}
