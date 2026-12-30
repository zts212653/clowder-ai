package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	_ "image/jpeg"
	"image/png"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	traySocialModeAvatar = "avatar"
	traySocialModeDot    = "dot"
	traySocialModeOff    = "off"

	maxTraySocialItems     = 8
	maxTrayItemIconBytes   = 64 << 10
	trayFlashStepInterval  = 500 * time.Millisecond
	trayCompositeCanvasDim = 88
	trayOutputIconDim      = 44
)

type traySocialAlertItem struct {
	TopicID string `json:"topicId"`
	Name    string `json:"name"`
	Preview string `json:"preview"`
	Time    string `json:"time"`
	Unread  int    `json:"unread"`
	Kind    string `json:"kind"`
	IconPNG string `json:"iconPng,omitempty"`
}

type traySocialAlertPayload struct {
	Mode        string                `json:"mode"`
	HidePreview bool                  `json:"hidePreview"`
	Dark        bool                  `json:"dark"`
	TotalUnread int                   `json:"totalUnread"`
	FlashKey    string                `json:"flashKey,omitempty"`
	Items       []traySocialAlertItem `json:"items,omitempty"`
}

type badgeUpdateRequest struct {
	Count  int                     `json:"count"`
	Social *traySocialAlertPayload `json:"social,omitempty"`
}

type trayPopoverItem struct {
	TopicID string
	Name    string
	Preview string
	Time    string
	Unread  int
	Kind    string
	IconPNG []byte
}

type trayPopoverState struct {
	Items       []trayPopoverItem
	TotalUnread int
	HidePreview bool
	Dark        bool
	Locale      string
}

type trayPopoverHooks struct {
	OnSelectTopic   func(topicID string)
	OnTogglePrivacy func()
}

type platformTrayPopover interface {
	Attach(tray *application.SystemTray, hooks trayPopoverHooks)
	Update(state trayPopoverState)
	Hide()
	Close()
}

type trayIconTarget interface {
	SetIcon(icon []byte) *application.SystemTray
}

type normalizedTraySocial struct {
	mode        string
	hidePreview bool
	dark        bool
	totalUnread int
	flashKey    string
	items       []trayPopoverItem
}

func normalizeTraySocialMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case traySocialModeDot:
		return traySocialModeDot
	case traySocialModeOff:
		return traySocialModeOff
	default:
		return traySocialModeAvatar
	}
}

func sanitizeTraySocialPayload(p *traySocialAlertPayload, fallbackDark bool) normalizedTraySocial {
	if p == nil {
		return normalizedTraySocial{mode: traySocialModeOff, dark: fallbackDark}
	}
	mode := normalizeTraySocialMode(p.Mode)
	out := normalizedTraySocial{
		mode:        mode,
		hidePreview: p.HidePreview,
		dark:        p.Dark,
		flashKey:    strings.TrimSpace(p.FlashKey),
	}
	if mode == traySocialModeOff || len(p.Items) == 0 {
		return out
	}
	limit := min(len(p.Items), maxTraySocialItems)
	items := make([]trayPopoverItem, 0, limit)
	sumUnread := 0
	for i := range limit {
		raw := p.Items[i]
		topicID := strings.TrimSpace(raw.TopicID)
		if topicID == "" {
			continue
		}
		unread := raw.Unread
		if unread < 1 {
			unread = 1
		}
		sumUnread += unread
		var iconBytes []byte
		if raw.IconPNG != "" {
			if decoded, err := decodeTrayPNGPayload(raw.IconPNG); err == nil {
				iconBytes = decoded
			}
		}
		kind := strings.TrimSpace(raw.Kind)
		if kind != "group" && kind != "device" {
			kind = "friend"
		}
		items = append(items, trayPopoverItem{
			TopicID: topicID,
			Name:    truncateTrayText(strings.TrimSpace(raw.Name), 48),
			Preview: truncateTrayText(strings.TrimSpace(raw.Preview), 120),
			Time:    truncateTrayText(strings.TrimSpace(raw.Time), 24),
			Unread:  unread,
			Kind:    kind,
			IconPNG: iconBytes,
		})
	}
	out.items = items
	if p.TotalUnread > sumUnread {
		out.totalUnread = p.TotalUnread
	} else {
		out.totalUnread = sumUnread
	}
	return out
}

func truncateTrayText(s string, maxRunes int) string {
	if maxRunes <= 0 || len(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes])
}

func decodeTrayPNGPayload(encoded string) ([]byte, error) {
	encoded = strings.TrimSpace(encoded)
	if idx := strings.Index(encoded, ","); idx >= 0 && strings.HasPrefix(encoded, "data:image/") {
		encoded = encoded[idx+1:]
	}
	if len(encoded) == 0 || base64.StdEncoding.DecodedLen(len(encoded)) > maxTrayItemIconBytes {
		return nil, errors.New("tray icon payload out of bounds")
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	if len(raw) == 0 || len(raw) > maxTrayItemIconBytes {
		return nil, errors.New("tray icon payload empty or oversized")
	}
	return raw, nil
}

// renderTrayAvatarBadgePNG composes a crisp circular avatar with a subtle ring
// and a top-right unread red dot, downsampled cleanly to 44x44 for both macOS
// Retina menu bar icons and Windows tray icons.
func renderTrayAvatarBadgePNG(avatarBytes []byte, dark bool) ([]byte, error) {
	src, _, err := image.Decode(bytes.NewReader(avatarBytes))
	if err != nil {
		return nil, err
	}
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return nil, errors.New("empty avatar image")
	}

	const dim = trayCompositeCanvasDim
	dst := image.NewNRGBA(image.Rect(0, 0, dim, dim))

	// Center-crop source to square.
	crop := min(sw, sh)
	cropX := b.Min.X + (sw-crop)/2
	cropY := b.Min.Y + (sh-crop)/2

	// Circle avatar: 74px diameter centered slightly left-down so the top-right red dot breathes cleanly.
	const (
		avatarCX     = 41.0
		avatarCY     = 46.0
		avatarRadius = 36.0
		ringWidth    = 1.6
	)
	ringColor := color.NRGBA{255, 255, 255, 180}
	if dark {
		ringColor = color.NRGBA{28, 34, 42, 190}
	}

	for y := range dim {
		for x := range dim {
			px := float64(x) + 0.5
			py := float64(y) + 0.5
			dist := math.Hypot(px-avatarCX, py-avatarCY)
			if dist >= avatarRadius+1.0 {
				continue
			}
			cov := clamp01(avatarRadius + 0.5 - dist)
			if cov <= 0 {
				continue
			}
			u := (px - (avatarCX - avatarRadius)) / (2 * avatarRadius)
			v := (py - (avatarCY - avatarRadius)) / (2 * avatarRadius)
			sr, sg, sb, sa := sampleBilinearNRGBA(src, cropX, cropY, crop, u, v)
			pxCol := color.NRGBA{
				R: sr,
				G: sg,
				B: sb,
				A: uint8(math.Round(float64(sa) * cov)),
			}
			if dist > avatarRadius-ringWidth {
				ringFactor := clamp01((dist - (avatarRadius - ringWidth)) / ringWidth)
				pxCol = blendOverNRGBA(pxCol, color.NRGBA{
					R: ringColor.R,
					G: ringColor.G,
					B: ringColor.B,
					A: uint8(math.Round(float64(ringColor.A) * ringFactor * cov)),
				})
			}
			dst.SetNRGBA(x, y, pxCol)
		}
	}

	drawTrayUnreadDot(dst, dark, false)
	return encodeDownsampledTrayPNG(dst)
}

// renderTrayDotBadgePNG overlays an unread red dot onto the base Clowder tray icon.
// When pulse is true, draws a soft halo for the red-dot flash frame.
func renderTrayDotBadgePNG(baseIconBytes []byte, dark bool, pulse bool) ([]byte, error) {
	src, _, err := image.Decode(bytes.NewReader(baseIconBytes))
	if err != nil {
		return nil, err
	}
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return nil, errors.New("empty base tray icon")
	}

	const dim = trayCompositeCanvasDim
	dst := image.NewNRGBA(image.Rect(0, 0, dim, dim))
	for y := range dim {
		v := (float64(y) + 0.5) / float64(dim)
		for x := range dim {
			u := (float64(x) + 0.5) / float64(dim)
			r, g, bl, a := sampleBilinearNRGBA(src, b.Min.X, b.Min.Y, min(sw, sh), u, v)
			if a > 0 {
				dst.SetNRGBA(x, y, color.NRGBA{R: r, G: g, B: bl, A: a})
			}
		}
	}

	drawTrayUnreadDot(dst, dark, pulse)
	return encodeDownsampledTrayPNG(dst)
}

func drawTrayUnreadDot(dst *image.NRGBA, dark bool, pulse bool) {
	const (
		dotCX = 69.0
		dotCY = 19.0
	)
	dotR := 12.0
	borderR := 16.0
	haloR := 0.0
	if pulse {
		dotR = 14.0
		borderR = 17.5
		haloR = 23.0
	}
	borderCol := color.NRGBA{242, 248, 250, 235}
	if dark {
		borderCol = color.NRGBA{28, 33, 40, 235}
	}
	dotCol := color.NRGBA{234, 81, 75, 255}
	haloCol := color.NRGBA{235, 86, 71, 95}

	dim := dst.Bounds().Dx()
	for y := range dim {
		for x := range dim {
			px := float64(x) + 0.5
			py := float64(y) + 0.5
			dist := math.Hypot(px-dotCX, py-dotCY)
			if haloR > 0 && dist < haloR+1.0 && dist >= borderR-0.5 {
				t := clamp01(1.0 - (dist-borderR)/(haloR-borderR))
				cur := dst.NRGBAAt(x, y)
				dst.SetNRGBA(x, y, blendOverNRGBA(cur, color.NRGBA{
					R: haloCol.R,
					G: haloCol.G,
					B: haloCol.B,
					A: uint8(math.Round(float64(haloCol.A) * t)),
				}))
			}
			if dist < borderR+1.0 {
				borderCov := clamp01(borderR + 0.5 - dist)
				cur := dst.NRGBAAt(x, y)
				cur = blendOverNRGBA(cur, color.NRGBA{
					R: borderCol.R,
					G: borderCol.G,
					B: borderCol.B,
					A: uint8(math.Round(float64(borderCol.A) * borderCov)),
				})
				if dist < dotR+1.0 {
					dotCov := clamp01(dotR + 0.5 - dist)
					cur = blendOverNRGBA(cur, color.NRGBA{
						R: dotCol.R,
						G: dotCol.G,
						B: dotCol.B,
						A: uint8(math.Round(255.0 * dotCov)),
					})
				}
				dst.SetNRGBA(x, y, cur)
			}
		}
	}
}

func encodeDownsampledTrayPNG(hiRes *image.NRGBA) ([]byte, error) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, hiRes); err != nil {
		return nil, err
	}
	return smallBadgePNG(buf.Bytes(), trayOutputIconDim, trayOutputIconDim)
}

func sampleBilinearNRGBA(src image.Image, ox, oy, size int, u, v float64) (uint8, uint8, uint8, uint8) {
	u = clamp01(u)
	v = clamp01(v)
	fx := u*float64(size) - 0.5
	fy := v*float64(size) - 0.5
	x0 := int(math.Floor(fx))
	y0 := int(math.Floor(fy))
	tx := fx - float64(x0)
	ty := fy - float64(y0)

	clampCoord := func(c int) int {
		if c < 0 {
			return 0
		}
		if c >= size {
			return size - 1
		}
		return c
	}
	ix0, ix1 := ox+clampCoord(x0), ox+clampCoord(x0+1)
	iy0, iy1 := oy+clampCoord(y0), oy+clampCoord(y0+1)

	sample := func(x, y int) (r, g, b, a float64) {
		cr, cg, cb, ca := src.At(x, y).RGBA()
		return float64(cr) / 65535.0, float64(cg) / 65535.0, float64(cb) / 65535.0, float64(ca) / 65535.0
	}
	r00, g00, b00, a00 := sample(ix0, iy0)
	r10, g10, b10, a10 := sample(ix1, iy0)
	r01, g01, b01, a01 := sample(ix0, iy1)
	r11, g11, b11, a11 := sample(ix1, iy1)

	lerp := func(c00, c10, c01, c11 float64) float64 {
		top := c00*(1-tx) + c10*tx
		bot := c01*(1-tx) + c11*tx
		return top*(1-ty) + bot*ty
	}
	pr := lerp(r00, r10, r01, r11)
	pg := lerp(g00, g10, g01, g11)
	pb := lerp(b00, b10, b01, b11)
	pa := lerp(a00, a10, a01, a11)
	if pa <= 1e-6 {
		return 0, 0, 0, 0
	}
	return clampByte(pr / pa * 255.0), clampByte(pg / pa * 255.0), clampByte(pb / pa * 255.0), clampByte(pa * 255.0)
}

func blendOverNRGBA(dst, src color.NRGBA) color.NRGBA {
	sa := float64(src.A) / 255.0
	da := float64(dst.A) / 255.0
	outA := sa + da*(1-sa)
	if outA <= 1e-6 {
		return color.NRGBA{}
	}
	blend := func(sc, dc uint8) uint8 {
		v := (float64(sc)*sa + float64(dc)*da*(1-sa)) / outA
		return clampByte(v)
	}
	return color.NRGBA{
		R: blend(src.R, dst.R),
		G: blend(src.G, dst.G),
		B: blend(src.B, dst.B),
		A: clampByte(outA * 255.0),
	}
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clampByte(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(math.Round(v))
}

var (
	blankTrayIconOnce sync.Once
	blankTrayIconData []byte
)

// blankTrayIconPNG returns a cached transparent 44x44 PNG used as the off-frame
// for QQ/WeLink-style tray avatar blinking while keeping the tray slot anchored.
func blankTrayIconPNG() []byte {
	blankTrayIconOnce.Do(func() {
		var buf bytes.Buffer
		if err := png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, trayOutputIconDim, trayOutputIconDim))); err == nil {
			blankTrayIconData = buf.Bytes()
		}
	})
	return blankTrayIconData
}

func formatTraySocialTooltip(workCount, socialUnread int) string {
	if socialUnread <= 0 {
		return formatTrayTooltip(workCount)
	}
	if currentDesktopLocale() == "en" {
		if workCount > 0 {
			return formatTrayTooltip(workCount)
		}
		if socialUnread == 1 {
			return "Clowder AI · 1 unread friend message"
		}
		return "Clowder AI · unread friend messages"
	}
	if workCount > 0 {
		return formatTrayTooltip(workCount)
	}
	return "Clowder AI · 有未读好友消息"
}
