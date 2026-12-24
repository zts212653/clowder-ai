//go:build windows

package main

import "github.com/wailsapp/wails/v3/pkg/w32"

func (c *wvObject) putBounds(r w32.RECT) error {
	return c.call(6, uint64Pair(r.Left, r.Top), uint64Pair(r.Right, r.Bottom))
}

func uint64Pair(a, b int32) uintptr { return uintptr(uint32(a)) | uintptr(uint32(b))<<32 }
