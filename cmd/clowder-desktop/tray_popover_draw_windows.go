//go:build windows

package main

import (
	"bytes"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"strings"
	"sync"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

const (
	winDtLeft        = 0x00000000
	winDtCenter      = 0x00000001
	winDtRight       = 0x00000002
	winDtVCenter     = 0x00000004
	winDtSingleLine  = 0x00000020
	winDtNoPrefix    = 0x00000800
	winDtEndEllipsis = 0x00008000

	winTransparent     = 1
	winClearTypeQual   = 5
	winDefaultCharset  = 1
	winOutDefaultPrec  = 0
	winClipDefaultPrec = 0
	winDefaultPitch    = 0
	winPsSolid         = 0
	winNullBrush       = 5
	winNullPen         = 8
)

var (
	modPopGdi32   = windows.NewLazySystemDLL("gdi32.dll")
	modPopMsimg32 = windows.NewLazySystemDLL("msimg32.dll")

	procPopBeginPaint       = modPopUser32.NewProc("BeginPaint")
	procPopEndPaint         = modPopUser32.NewProc("EndPaint")
	procPopDrawTextW        = modPopUser32.NewProc("DrawTextW")
	procPopFillRect         = modPopUser32.NewProc("FillRect")
	procPopCreateCompatDC   = modPopGdi32.NewProc("CreateCompatibleDC")
	procPopDeleteDC         = modPopGdi32.NewProc("DeleteDC")
	procPopCreateDIBSection = modPopGdi32.NewProc("CreateDIBSection")
	procPopSelectObject     = modPopGdi32.NewProc("SelectObject")
	procPopDeleteObject     = modPopGdi32.NewProc("DeleteObject")
	procPopBitBlt           = modPopGdi32.NewProc("BitBlt")
	procPopCreateSolidBrush = modPopGdi32.NewProc("CreateSolidBrush")
	procPopCreatePen        = modPopGdi32.NewProc("CreatePen")
	procPopGetStockObject   = modPopGdi32.NewProc("GetStockObject")
	procPopRoundRect        = modPopGdi32.NewProc("RoundRect")
	procPopEllipse          = modPopGdi32.NewProc("Ellipse")
	procPopMoveToEx         = modPopGdi32.NewProc("MoveToEx")
	procPopLineTo           = modPopGdi32.NewProc("LineTo")
	procPopSetBkMode        = modPopGdi32.NewProc("SetBkMode")
	procPopSetTextColor     = modPopGdi32.NewProc("SetTextColor")
	procPopCreateFontW      = modPopGdi32.NewProc("CreateFontW")
	procPopSaveDC           = modPopGdi32.NewProc("SaveDC")
	procPopRestoreDC        = modPopGdi32.NewProc("RestoreDC")
	procPopIntersectClip    = modPopGdi32.NewProc("IntersectClipRect")
	procPopAlphaBlend       = modPopMsimg32.NewProc("AlphaBlend")
)

type winPaintStruct struct {
	hdc         uintptr
	fErase      int32
	rcPaint     w32.RECT
	fRestore    int32
	fIncUpdate  int32
	rgbReserved [32]byte
}

type winBitmapInfoHeader struct {
	biSize          uint32
	biWidth         int32
	biHeight        int32
	biPlanes        uint16
	biBitCount      uint16
	biCompression   uint32
	biSizeImage     uint32
	biXPelsPerMeter int32
	biYPelsPerMeter int32
	biClrUsed       uint32
	biClrImportant  uint32
}

type winBitmapInfo struct {
	bmiHeader winBitmapInfoHeader
	bmiColors [1]uint32
}

func (p *windowsTrayPopover) onPaint(hwnd uintptr) {
	var ps winPaintStruct
	hdc, _, _ := procPopBeginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	if hdc == 0 {
		return
	}
	defer procPopEndPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))

	st := p.snapshotState()
	if len(st.Items) == 0 {
		return
	}
	p.dpi = p.readDPI(hwnd)
	w := p.popupRect.Width()
	h := p.popupRect.Height()
	if w <= 0 || h <= 0 {
		w = p.scale(trayPopoverWidthDIP)
		h = p.scale(trayPopoverContentHeightDIP(len(st.Items)))
	}

	memDC, _, _ := procPopCreateCompatDC.Call(hdc)
	if memDC == 0 {
		return
	}
	defer procPopDeleteDC.Call(memDC)

	bmi := winBitmapInfo{
		bmiHeader: winBitmapInfoHeader{
			biSize:        uint32(unsafe.Sizeof(winBitmapInfoHeader{})),
			biWidth:       int32(w),
			biHeight:      -int32(h),
			biPlanes:      1,
			biBitCount:    32,
			biCompression: 0,
		},
	}
	var bits unsafe.Pointer
	hBmp, _, _ := procPopCreateDIBSection.Call(memDC, uintptr(unsafe.Pointer(&bmi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hBmp == 0 {
		return
	}
	defer procPopDeleteObject.Call(hBmp)
	oldBmp, _, _ := procPopSelectObject.Call(memDC, hBmp)
	defer procPopSelectObject.Call(memDC, oldBmp)

	p.renderContent(memDC, w, h, st)
	procPopBitBlt.Call(hdc, 0, 0, uintptr(w), uintptr(h), memDC, 0, 0, 0x00CC0020) // SRCCOPY
}

func (p *windowsTrayPopover) renderContent(dc uintptr, w, h int, st trayPopoverState) {
	bgCol := rgbColor(255, 255, 255)
	borderCol := rgbColor(220, 229, 236)
	hoverCol := rgbColor(235, 241, 245)
	titleCol := rgbColor(30, 40, 47)
	subCol := rgbColor(102, 113, 123)
	timeCol := rgbColor(117, 129, 139)
	privCol := rgbColor(88, 103, 114)
	privHoverCol := rgbColor(21, 100, 170)
	if st.Dark {
		bgCol = rgbColor(30, 34, 40)
		borderCol = rgbColor(54, 62, 72)
		hoverCol = rgbColor(46, 53, 62)
		titleCol = rgbColor(240, 243, 246)
		subCol = rgbColor(162, 174, 185)
		timeCol = rgbColor(138, 150, 161)
		privCol = rgbColor(168, 180, 192)
		privHoverCol = rgbColor(112, 176, 245)
	}
	redCol := rgbColor(229, 78, 73)

	bgBrush, _, _ := procPopCreateSolidBrush.Call(uintptr(bgCol))
	fullRC := w32.RECT{Left: 0, Top: 0, Right: int32(w), Bottom: int32(h)}
	procPopFillRect.Call(dc, uintptr(unsafe.Pointer(&fullRC)), bgBrush)
	procPopDeleteObject.Call(bgBrush)

	borderPen, _, _ := procPopCreatePen.Call(winPsSolid, 1, uintptr(borderCol))
	nullBrush, _, _ := procPopGetStockObject.Call(winNullBrush)
	oldPen, _, _ := procPopSelectObject.Call(dc, borderPen)
	oldBrush, _, _ := procPopSelectObject.Call(dc, nullBrush)
	procPopRoundRect.Call(dc, 0, 0, uintptr(w), uintptr(h), 0, 0)
	procPopSelectObject.Call(dc, oldPen)
	procPopSelectObject.Call(dc, oldBrush)
	procPopDeleteObject.Call(borderPen)

	procPopSetBkMode.Call(dc, winTransparent)

	pad := p.scale(trayPopoverPadDIP)
	headerH := p.scale(trayPopoverHeaderHeightDP)
	rowH := p.scale(trayPopoverRowHeightDIP)

	fontTitle := createUIFont(p.scale(14), 600)
	fontSub := createUIFont(p.scale(12), 400)
	fontName := createUIFont(p.scale(14), 600)
	fontTime := createUIFont(p.scale(11), 400)
	fontBadge := createUIFont(p.scale(11), 700)
	defer procPopDeleteObject.Call(fontTitle)
	defer procPopDeleteObject.Call(fontSub)
	defer procPopDeleteObject.Call(fontName)
	defer procPopDeleteObject.Call(fontTime)
	defer procPopDeleteObject.Call(fontBadge)

	titleText, totalText, privText := formatTrayPopoverCopy(st)

	drawWinText(dc, fontTitle, titleCol, titleText, winRectOf(pad+p.scale(10), pad, pad+p.scale(110), pad+headerH), winDtLeft|winDtVCenter|winDtSingleLine|winDtNoPrefix)

	totalLeft := pad + p.scale(76)
	if st.Locale == "en" {
		totalLeft = pad + p.scale(68)
	}
	drawWinText(dc, fontSub, subCol, totalText, winRectOf(totalLeft, pad, w-pad-p.scale(94), pad+headerH), winDtLeft|winDtVCenter|winDtSingleLine|winDtNoPrefix)

	privW := p.scale(84)
	if st.Locale == "en" {
		privW = p.scale(104)
	}
	p.privacyRect = trayRect{
		Left:   w - pad - privW - p.scale(4),
		Top:    pad + p.scale(5),
		Right:  w - pad - p.scale(4),
		Bottom: pad + headerH - p.scale(5),
	}
	activePrivCol := privCol
	if p.hoverPriv {
		activePrivCol = privHoverCol
	}
	drawWinEyeIcon(dc, p.privacyRect.Left+p.scale(4), (p.privacyRect.Top+p.privacyRect.Bottom)/2, p.scale(14), activePrivCol, st.HidePreview)
	drawWinText(dc, fontSub, activePrivCol, privText, winRectOf(p.privacyRect.Left+p.scale(22), p.privacyRect.Top, p.privacyRect.Right, p.privacyRect.Bottom), winDtLeft|winDtVCenter|winDtSingleLine|winDtNoPrefix)

	p.clampScroll(len(st.Items))
	vp := p.listViewport(w, h)
	p.visibleRows = p.visibleRows[:0]
	avaSize := p.scale(38)
	avaRadius := p.scale(10)

	// Clip list rendering to the exact viewport used for hit-testing so scrolled rows never bleed into the header.
	savedDC, _, _ := procPopSaveDC.Call(dc)
	procPopIntersectClip.Call(dc, uintptr(vp.Left), uintptr(vp.Top), uintptr(vp.Right), uintptr(vp.Bottom))
	defer func() {
		if savedDC != 0 {
			procPopRestoreDC.Call(dc, savedDC)
		}
	}()

	for i, it := range st.Items {
		ry := vp.Top + i*rowH - p.scrollY
		rc := trayRect{Left: vp.Left, Top: ry, Right: vp.Right, Bottom: ry + rowH}
		visRC, ok := intersectTrayRect(rc, vp)
		if !ok {
			continue
		}
		p.visibleRows = append(p.visibleRows, winVisibleRow{topicID: it.TopicID, index: i, rect: visRC})

		if i == p.hoverRow {
			fillRoundRect(dc, rc.Left, rc.Top, rc.Right, rc.Bottom, p.scale(10), hoverCol)
		}

		avaX := rc.Left + p.scale(10)
		avaY := rc.Top + (rowH-avaSize)/2
		if len(it.IconPNG) > 0 {
			drawWinRoundedPNG(dc, it.IconPNG, avaX, avaY, avaSize, avaRadius)
		} else {
			fillRoundRect(dc, avaX, avaY, avaX+avaSize, avaY+avaSize, avaRadius, hoverCol)
		}

		rightEdge := rc.Right - p.scale(10)
		rightColW := p.scale(44)
		if it.Time != "" {
			drawWinText(dc, fontTime, timeCol, it.Time, winRectOf(rightEdge-rightColW, rc.Top+p.scale(9), rightEdge, rc.Top+p.scale(25)), winDtRight|winDtVCenter|winDtSingleLine|winDtNoPrefix)
		}
		unreadLabel := formatBadgeLabel(it.Unread)
		if unreadLabel != "" {
			pillH := p.scale(17)
			pillW := max(pillH, p.scale(10+len(unreadLabel)*7))
			pillLeft := rightEdge - pillW
			pillTop := rc.Top + p.scale(30)
			fillRoundRect(dc, pillLeft, pillTop, rightEdge, pillTop+pillH, pillH/2, redCol)
			drawWinText(dc, fontBadge, rgbColor(255, 255, 255), unreadLabel, winRectOf(pillLeft, pillTop, rightEdge, pillTop+pillH), winDtCenter|winDtVCenter|winDtSingleLine|winDtNoPrefix)
		}

		textLeft := avaX + avaSize + p.scale(11)
		textRight := rightEdge - rightColW - p.scale(8)
		drawWinText(dc, fontName, titleCol, it.Name, winRectOf(textLeft, rc.Top+p.scale(8), textRight, rc.Top+p.scale(28)), winDtLeft|winDtVCenter|winDtSingleLine|winDtNoPrefix|winDtEndEllipsis)

		prevText := formatTrayPopoverItemPreview(it, st.HidePreview, st.Locale)
		drawWinText(dc, fontSub, subCol, prevText, winRectOf(textLeft, rc.Top+p.scale(29), textRight, rc.Top+p.scale(48)), winDtLeft|winDtVCenter|winDtSingleLine|winDtNoPrefix|winDtEndEllipsis)
	}
}

func winRectOf(left, top, right, bottom int) w32.RECT {
	return w32.RECT{Left: int32(left), Top: int32(top), Right: int32(right), Bottom: int32(bottom)}
}

func rgbColor(r, g, b uint8) uint32 {
	return uint32(r) | (uint32(g) << 8) | (uint32(b) << 16)
}

var (
	winPopFontOnce sync.Once
	winPopFontName = "DengXian"
)

func resolveWindowsPopoverFontFace() string {
	winPopFontOnce.Do(func() {
		fams, _, err := enumerateSystemFontsNative()
		if err != nil || len(fams) == 0 {
			return
		}
		available := make(map[string]string, len(fams))
		for _, f := range fams {
			key := strings.ToLower(strings.TrimSpace(f.Family))
			if key != "" {
				available[key] = f.Family
			}
		}
		for _, pref := range []string{"Noto Sans SC", "Source Han Sans SC", "DengXian", "Segoe UI"} {
			if matched, ok := available[strings.ToLower(pref)]; ok {
				winPopFontName = matched
				return
			}
		}
	})
	return winPopFontName
}

func createUIFont(heightPx, weight int) uintptr {
	face := windows.StringToUTF16Ptr(resolveWindowsPopoverFontFace())
	h, _, _ := procPopCreateFontW.Call(
		uintptr(int32(-heightPx)), 0, 0, 0,
		uintptr(weight), 0, 0, 0,
		winDefaultCharset, winOutDefaultPrec, winClipDefaultPrec,
		winClearTypeQual, winDefaultPitch,
		uintptr(unsafe.Pointer(face)),
	)
	return h
}

func drawWinText(dc, font uintptr, col uint32, text string, rc w32.RECT, flags uint32) {
	if text == "" {
		return
	}
	u16, err := windows.UTF16FromString(text)
	if err != nil || len(u16) <= 1 {
		return
	}
	oldFont, _, _ := procPopSelectObject.Call(dc, font)
	procPopSetTextColor.Call(dc, uintptr(col))
	procPopDrawTextW.Call(dc, uintptr(unsafe.Pointer(&u16[0])), uintptr(len(u16)-1), uintptr(unsafe.Pointer(&rc)), uintptr(flags))
	procPopSelectObject.Call(dc, oldFont)
}

func fillRoundRect(dc uintptr, left, top, right, bottom, radius int, col uint32) {
	brush, _, _ := procPopCreateSolidBrush.Call(uintptr(col))
	nullPen, _, _ := procPopGetStockObject.Call(winNullPen)
	oldBrush, _, _ := procPopSelectObject.Call(dc, brush)
	oldPen, _, _ := procPopSelectObject.Call(dc, nullPen)
	procPopRoundRect.Call(dc, uintptr(left), uintptr(top), uintptr(right+1), uintptr(bottom+1), uintptr(radius*2), uintptr(radius*2))
	procPopSelectObject.Call(dc, oldBrush)
	procPopSelectObject.Call(dc, oldPen)
	procPopDeleteObject.Call(brush)
}

func drawWinEyeIcon(dc uintptr, x, midY, width int, col uint32, slashed bool) {
	pen, _, _ := procPopCreatePen.Call(winPsSolid, 1, uintptr(col))
	nullBrush, _, _ := procPopGetStockObject.Call(winNullBrush)
	oldPen, _, _ := procPopSelectObject.Call(dc, pen)
	oldBrush, _, _ := procPopSelectObject.Call(dc, nullBrush)
	h := max(6, width*6/10)
	procPopEllipse.Call(dc, uintptr(x), uintptr(midY-h/2), uintptr(x+width), uintptr(midY+h/2))
	r := max(2, h/4)
	cx := x + width/2
	procPopEllipse.Call(dc, uintptr(cx-r), uintptr(midY-r), uintptr(cx+r+1), uintptr(midY+r+1))
	if slashed {
		procPopMoveToEx.Call(dc, uintptr(x+1), uintptr(midY+h/2+1), 0)
		procPopLineTo.Call(dc, uintptr(x+width-1), uintptr(midY-h/2-1))
	}
	procPopSelectObject.Call(dc, oldPen)
	procPopSelectObject.Call(dc, oldBrush)
	procPopDeleteObject.Call(pen)
}

func drawWinRoundedPNG(dc uintptr, pngBytes []byte, dx, dy, size, radius int) {
	src, _, err := image.Decode(bytes.NewReader(pngBytes))
	if err != nil || size <= 0 {
		return
	}
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return
	}
	crop := min(sw, sh)
	cropX := b.Min.X + (sw-crop)/2
	cropY := b.Min.Y + (sh-crop)/2

	srcDC, _, _ := procPopCreateCompatDC.Call(dc)
	if srcDC == 0 {
		return
	}
	defer procPopDeleteDC.Call(srcDC)

	bmi := winBitmapInfo{
		bmiHeader: winBitmapInfoHeader{
			biSize:        uint32(unsafe.Sizeof(winBitmapInfoHeader{})),
			biWidth:       int32(size),
			biHeight:      -int32(size),
			biPlanes:      1,
			biBitCount:    32,
			biCompression: 0,
		},
	}
	var bits unsafe.Pointer
	hBmp, _, _ := procPopCreateDIBSection.Call(srcDC, uintptr(unsafe.Pointer(&bmi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hBmp == 0 || bits == nil {
		return
	}
	defer procPopDeleteObject.Call(hBmp)
	oldBmp, _, _ := procPopSelectObject.Call(srcDC, hBmp)
	defer procPopSelectObject.Call(srcDC, oldBmp)

	buf := unsafe.Slice((*byte)(bits), size*size*4)
	rf := float64(radius)
	half := float64(size) / 2.0
	for y := range size {
		v := (float64(y) + 0.5) / float64(size)
		for x := range size {
			u := (float64(x) + 0.5) / float64(size)
			qx := math.Abs(float64(x)+0.5-half) - (half - rf)
			qy := math.Abs(float64(y)+0.5-half) - (half - rf)
			sd := math.Hypot(max(0, qx), max(0, qy)) + min(0, max(qx, qy)) - rf
			cov := clamp01(0.5 - sd)
			if cov <= 0 {
				continue
			}
			r, g, bl, a := sampleBilinearNRGBA(src, cropX, cropY, crop, u, v)
			outA := float64(a) * cov / 255.0
			off := (y*size + x) * 4
			buf[off+0] = clampByte(float64(bl) * outA)
			buf[off+1] = clampByte(float64(g) * outA)
			buf[off+2] = clampByte(float64(r) * outA)
			buf[off+3] = clampByte(outA * 255.0)
		}
	}

	// BLENDFUNCTION: BlendOp=AC_SRC_OVER(0), BlendFlags=0, SourceConstantAlpha=255, AlphaFormat=AC_SRC_ALPHA(1)
	const blendFunc = uintptr(0x01FF0000)
	procPopAlphaBlend.Call(
		dc, uintptr(dx), uintptr(dy), uintptr(size), uintptr(size),
		srcDC, 0, 0, uintptr(size), uintptr(size),
		blendFunc,
	)
}
