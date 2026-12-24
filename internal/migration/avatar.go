package migration

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	MaxAvatarInputBytes   = 10 << 20 // 10 MiB hard read cap
	MaxAvatarDimension    = 8192     // prevent pixel-bomb allocations
	TargetAvatarSize      = 160      // matches Air's 160x160 upload standard
	MaxAvatarDataURLBytes = 64 << 10 // 64 KiB cap (avoids 1 MiB PATCH limit and usage JOIN bloat)
)

const (
	AvatarStatusBuiltin = "builtin"
	AvatarStatusApprox  = "approx"
	AvatarStatusUpload  = "upload"
	AvatarStatusPending = "pending"
	AvatarStatusUnknown = "unknown"
	AvatarStatusCanon   = "canon"
	AvatarStatusWebPLrg = "webp_too_large"
)

type avatarMapping struct {
	Target string
	Approx bool
}

// LegacyBuiltinAvatars maps all 25 unique built-in avatar paths from legacy cat-template.json
// to Air's bundled /avatars/family/*.webp assets.
var LegacyBuiltinAvatars = map[string]avatarMapping{
	// 8 direct /avatars/family/*.png assets
	"/avatars/family/antigravity.png": {Target: "/avatars/family/antigravity.webp"},
	"/avatars/family/codex61-sol.png": {Target: "/avatars/family/codex61-sol.webp"},
	"/avatars/family/dsh.png":         {Target: "/avatars/family/dsh.webp"},
	"/avatars/family/gemini38.png":    {Target: "/avatars/family/gemini38.webp"},
	"/avatars/family/glm52.png":       {Target: "/avatars/family/glm52.webp"},
	"/avatars/family/kimi.png":        {Target: "/avatars/family/kimi.webp"},
	"/avatars/family/opencode.png":    {Target: "/avatars/family/opencode.webp"},
	"/avatars/family/opus55.png":      {Target: "/avatars/family/opus55.webp"},

	// 14 legacy root paths -> /avatars/family/*.webp
	"/avatars/antig-opus.png":  {Target: "/avatars/family/antig-opus.webp"},
	"/avatars/antigravity.png": {Target: "/avatars/family/antigravity.webp"},
	"/avatars/codex.png":       {Target: "/avatars/family/codex.webp"},
	"/avatars/gemini.png":      {Target: "/avatars/family/gemini.webp"},
	"/avatars/gemini25.png":    {Target: "/avatars/family/gemini25.webp"},
	"/avatars/glm52.png":       {Target: "/avatars/family/glm52.webp"},
	"/avatars/gpt-pro.png":     {Target: "/avatars/family/gpt-pro.webp"},
	"/avatars/keeper.png":      {Target: "/avatars/family/keeper.webp"},
	"/avatars/kimi.png":        {Target: "/avatars/family/kimi.webp"},
	"/avatars/opencode.png":    {Target: "/avatars/family/opencode.webp"},
	"/avatars/opus.png":        {Target: "/avatars/family/opus.webp"},
	"/avatars/opus-45.png":     {Target: "/avatars/family/opus-45.webp"},
	"/avatars/opus-47.png":     {Target: "/avatars/family/opus-47.webp"},
	"/avatars/sonnet.png":      {Target: "/avatars/family/sonnet.webp"},

	// 3 special mappings
	"/avatars/claude-fable-5.png":          {Target: "/avatars/family/fable-5.webp"},
	"/avatars/sliced-finial/codex_box.png": {Target: "/avatars/family/spark.webp", Approx: true},
	"/avatars/gpt52.png":                   {Target: "/avatars/family/codex.webp", Approx: true},
}

// airFamilyAvatars whitelists all bundled /avatars/family/*.webp assets in Air so
// user-selected family avatars are recognized as valid built-ins instead of unknown.
var airFamilyAvatars = toSet([]string{
	"/avatars/family/antig-opus.webp",
	"/avatars/family/antigravity.webp",
	"/avatars/family/claude-se.webp",
	"/avatars/family/clover-pm.webp",
	"/avatars/family/clover-rd.webp",
	"/avatars/family/clover-ux.webp",
	"/avatars/family/codex-astra.webp",
	"/avatars/family/codex-kawaii.webp",
	"/avatars/family/codex-liquid.webp",
	"/avatars/family/codex-luna.webp",
	"/avatars/family/codex-sol.webp",
	"/avatars/family/codex-terra.webp",
	"/avatars/family/codex.webp",
	"/avatars/family/codex6-luna.webp",
	"/avatars/family/codex6-sol.webp",
	"/avatars/family/codex61-sol.webp",
	"/avatars/family/dsh-official.webp",
	"/avatars/family/dsh-pm.webp",
	"/avatars/family/dsh-rd.webp",
	"/avatars/family/dsh-se.webp",
	"/avatars/family/dsh-ux.webp",
	"/avatars/family/dsh.webp",
	"/avatars/family/fable-5.webp",
	"/avatars/family/gemini-kawaii.webp",
	"/avatars/family/gemini.webp",
	"/avatars/family/gemini25.webp",
	"/avatars/family/gemini38.webp",
	"/avatars/family/glm52.webp",
	"/avatars/family/gpt-pro.webp",
	"/avatars/family/inky-rd.webp",
	"/avatars/family/inky-se.webp",
	"/avatars/family/inky-ux.webp",
	"/avatars/family/keeper.webp",
	"/avatars/family/kimi.webp",
	"/avatars/family/opencode.webp",
	"/avatars/family/opus-45.webp",
	"/avatars/family/opus-47.webp",
	"/avatars/family/opus-kawaii.webp",
	"/avatars/family/opus.webp",
	"/avatars/family/opus5.webp",
	"/avatars/family/opus55.webp",
	"/avatars/family/pi-se.webp",
	"/avatars/family/sonnet.webp",
	"/avatars/family/spark.webp",
	"/avatars/family/swe-rd.webp",
})

var (
	uploadAvatarNameRe = regexp.MustCompile(`^avatar-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$`)
	canonAvatarRe      = regexp.MustCompile(`^/api/cats/[^/]+/avatar(?:[?#].*)?$`)
	dataURLRe          = regexp.MustCompile(`data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}`)
)

// RedactDataURLs replaces long base64 image data URLs with a compact size placeholder.
func RedactDataURLs(s string) string {
	return dataURLRe.ReplaceAllStringFunc(s, func(match string) string {
		return fmt.Sprintf("[data-image-redacted:%d-bytes]", len(match))
	})
}

func resolveAirFamilyAvatar(raw string) (string, bool) {
	if airFamilyAvatars[raw] {
		return raw, true
	}
	if strings.HasPrefix(raw, "/avatars/family/") && strings.HasSuffix(raw, ".png") {
		if webp := strings.TrimSuffix(raw, ".png") + ".webp"; airFamilyAvatars[webp] {
			return webp, true
		}
	}
	return "", false
}

func resolveCatAvatar(s Source, raw string) (mapped, status, hint string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", ""
	}
	if m, ok := LegacyBuiltinAvatars[raw]; ok {
		if m.Approx {
			return m.Target, AvatarStatusApprox, "使用近似内置头像替代 " + raw
		}
		return m.Target, AvatarStatusBuiltin, ""
	}
	if family, ok := resolveAirFamilyAvatar(raw); ok {
		return family, AvatarStatusBuiltin, ""
	}
	if canonAvatarRe.MatchString(raw) {
		return "", AvatarStatusCanon, "Canon 资产库头像需在设置 → 成员中手动补传"
	}
	if strings.HasPrefix(raw, "/uploads/") || strings.HasPrefix(raw, "/api/uploads/") || uploadAvatarNameRe.MatchString(filepath.Base(raw)) {
		name := filepath.Base(raw)
		if uploadAvatarNameRe.MatchString(name) {
			if _, err := findSafeUploadAvatar(s.Active, name); err == nil {
				return "", AvatarStatusUpload, "可用 clowder migrate import-avatar 导入"
			}
		}
		return "", AvatarStatusPending, "未找到对应的本地上传头像文件"
	}
	return "", AvatarStatusUnknown, "未知头像路径，未写入失效地址：" + raw
}

func allowedUploadDirs(activeDir string) []string {
	if activeDir == "" {
		return nil
	}
	return []string{
		filepath.Join(activeDir, "uploads"),
		filepath.Join(activeDir, "packages", "api", "uploads"),
	}
}

func findSafeUploadAvatar(activeDir, filename string) (string, error) {
	if !uploadAvatarNameRe.MatchString(filename) {
		return "", fmt.Errorf("invalid upload avatar filename %q", filename)
	}
	for _, root := range allowedUploadDirs(activeDir) {
		rootAbs, err := procutil.EvalPath(root)
		if err != nil {
			continue
		}
		candidate := filepath.Join(rootAbs, filename)
		resolved, err := procutil.EvalPath(candidate)
		if err != nil {
			continue
		}
		if !procutil.HasPathPrefix(resolved, rootAbs) {
			return "", fmt.Errorf("avatar path escapes allowed upload directory")
		}
		info, err := os.Stat(resolved)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		return resolved, nil
	}
	return "", os.ErrNotExist
}

// PreparedAvatar holds the sanitized data URL and metadata ready for PATCH /api/v1/agents/{id}.
type PreparedAvatar struct {
	DataURL string `json:"-"`
	Status  string `json:"status"`
	Bytes   int    `json:"bytes"`
	Width   int    `json:"width,omitempty"`
	Height  int    `json:"height,omitempty"`
	Hint    string `json:"hint,omitempty"`
}

func locateSourceAndCat(sourceDir, catID string) (Source, *CatSummary, error) {
	rootAbs, err := filepath.Abs(sourceDir)
	if err != nil {
		return Source{}, nil, err
	}
	resolved, ok := resolveUserStateRoot(rootAbs)
	if !ok {
		return Source{}, nil, errors.New("no legacy source found")
	}
	src, ok := resolveLegacySourcePaths(resolved)
	if !ok {
		return Source{}, nil, errors.New("no legacy source found")
	}
	catalog := existingFile(src.Cafe, "cat-catalog.json")
	if catalog == "" {
		return Source{}, nil, errors.New("no legacy cat catalog found")
	}
	_, cats, _ := parseCatsWithSource(src, catalog, DetectOptions{})
	for i := range cats {
		c := &cats[i]
		if c.CatID == catID || c.VariantID == catID || c.ID == catID {
			return src, c, nil
		}
	}
	return src, nil, fmt.Errorf("legacy cat %q not found", catID)
}

// PrepareCatAvatar looks up catID inside sourceDir (never accepting an arbitrary file path
// and avoiding full skill/MCP/provider rescans), validates symlink/junction containment,
// and resizes PNG/JPEG to 160x160 <= 64 KiB.
func PrepareCatAvatar(sourceDir, catID string) (PreparedAvatar, error) {
	catID = strings.TrimSpace(catID)
	if catID == "" {
		return PreparedAvatar{}, errors.New("catId is required")
	}
	src, target, err := locateSourceAndCat(sourceDir, catID)
	if err != nil {
		return PreparedAvatar{}, err
	}
	raw := strings.TrimSpace(target.AvatarRaw)
	if raw == "" {
		return PreparedAvatar{Status: AvatarStatusPending, Hint: "该成员没有配置头像"}, nil
	}
	if canonAvatarRe.MatchString(raw) {
		return PreparedAvatar{Status: AvatarStatusCanon, Hint: "Canon 资产库头像首版不支持自动读取，请在设置 → 成员中手动上传"}, nil
	}
	if m, ok := LegacyBuiltinAvatars[raw]; ok {
		return PreparedAvatar{
			DataURL: m.Target,
			Status:  AvatarStatusBuiltin,
			Bytes:   len(m.Target),
		}, nil
	}
	if family, ok := resolveAirFamilyAvatar(raw); ok {
		return PreparedAvatar{
			DataURL: family,
			Status:  AvatarStatusBuiltin,
			Bytes:   len(family),
		}, nil
	}
	filename := filepath.Base(raw)
	resolved, err := findSafeUploadAvatar(src.Active, filename)
	if err != nil {
		return PreparedAvatar{}, fmt.Errorf("resolve upload avatar: %w", err)
	}
	f, err := os.Open(resolved)
	if err != nil {
		return PreparedAvatar{}, err
	}
	defer f.Close()
	rawBytes, err := io.ReadAll(io.LimitReader(f, MaxAvatarInputBytes+1))
	if err != nil {
		return PreparedAvatar{}, err
	}
	if len(rawBytes) > MaxAvatarInputBytes {
		return PreparedAvatar{}, fmt.Errorf("avatar exceeds %d bytes limit", MaxAvatarInputBytes)
	}
	ext := strings.ToLower(filepath.Ext(filename))
	if ext == ".webp" {
		return prepareWebPAvatar(rawBytes)
	}
	return encodeResizedAvatar(rawBytes)
}

func prepareWebPAvatar(rawBytes []byte) (PreparedAvatar, error) {
	if !isValidWebP(rawBytes) {
		return PreparedAvatar{}, errors.New("invalid or corrupted webp image")
	}
	dataURL := "data:image/webp;base64," + base64.StdEncoding.EncodeToString(rawBytes)
	if len(dataURL) <= MaxAvatarDataURLBytes {
		return PreparedAvatar{
			DataURL: dataURL,
			Status:  AvatarStatusUpload,
			Bytes:   len(dataURL),
		}, nil
	}
	return PreparedAvatar{
		Status: AvatarStatusWebPLrg,
		Bytes:  len(dataURL),
		Hint:   "WebP 头像超过 64 KiB 上限，请在设置 → 成员中手动上传",
	}, nil
}

// isValidWebP validates RIFF container size and VP8/VP8L/VP8X bitstream headers
// so truncated, empty-payload, or spoofed headers are rejected without extra dependencies.
func isValidWebP(b []byte) bool {
	if len(b) < 24 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WEBP" {
		return false
	}
	riffSize := binary.LittleEndian.Uint32(b[4:8])
	if riffSize < 16 || uint64(riffSize)+8 > uint64(len(b)) {
		return false
	}
	chunk := string(b[12:16])
	chunkSize := binary.LittleEndian.Uint32(b[16:20])
	chunkEnd := uint64(20) + uint64(chunkSize)
	if chunkSize == 0 || chunkEnd > uint64(len(b)) {
		return false
	}
	payload := b[20:chunkEnd]
	switch chunk {
	case "VP8L":
		if len(payload) <= 5 || payload[0] != 0x2f {
			return false
		}
		bits := binary.LittleEndian.Uint32(payload[1:5])
		w := int(bits&0x3fff) + 1
		h := int((bits>>14)&0x3fff) + 1
		return w > 0 && h > 0 && w <= MaxAvatarDimension && h <= MaxAvatarDimension
	case "VP8 ":
		if len(payload) <= 10 || payload[3] != 0x9d || payload[4] != 0x01 || payload[5] != 0x2a {
			return false
		}
		w := int(binary.LittleEndian.Uint16(payload[6:8]) & 0x3fff)
		h := int(binary.LittleEndian.Uint16(payload[8:10]) & 0x3fff)
		return w > 0 && h > 0 && w <= MaxAvatarDimension && h <= MaxAvatarDimension
	case "VP8X":
		if len(payload) < 10 {
			return false
		}
		w := int(uint32(payload[4])|uint32(payload[5])<<8|uint32(payload[6])<<16) + 1
		h := int(uint32(payload[7])|uint32(payload[8])<<8|uint32(payload[9])<<16) + 1
		if w <= 0 || h <= 0 || w > MaxAvatarDimension || h > MaxAvatarDimension {
			return false
		}
		// Require at least one non-empty image chunk following VP8X.
		pos := chunkEnd
		if pos%2 == 1 {
			pos++
		}
		containerEnd := uint64(riffSize) + 8
		for pos+8 <= containerEnd && pos+8 <= uint64(len(b)) {
			sub := string(b[pos : pos+4])
			subSize := uint64(binary.LittleEndian.Uint32(b[pos+4 : pos+8]))
			subEnd := pos + 8 + subSize
			if subEnd > uint64(len(b)) {
				return false
			}
			if (sub == "VP8 " || sub == "VP8L" || sub == "ANIM") && subSize > 0 {
				return true
			}
			pos = subEnd
			if pos%2 == 1 {
				pos++
			}
		}
		return false
	default:
		return false
	}
}

func encodeResizedAvatar(rawBytes []byte) (PreparedAvatar, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(rawBytes))
	if err != nil {
		return PreparedAvatar{}, fmt.Errorf("decode avatar config: %w", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > MaxAvatarDimension || cfg.Height > MaxAvatarDimension {
		return PreparedAvatar{}, fmt.Errorf("avatar dimensions %dx%d out of safe bounds", cfg.Width, cfg.Height)
	}
	img, _, err := image.Decode(bytes.NewReader(rawBytes))
	if err != nil {
		return PreparedAvatar{}, fmt.Errorf("decode avatar image: %w", err)
	}
	cropped := centerCropResize(img, TargetAvatarSize)
	hasAlpha := imageHasTransparency(cropped)
	var dataURL string
	if hasAlpha {
		var buf bytes.Buffer
		if err := png.Encode(&buf, cropped); err != nil {
			return PreparedAvatar{}, err
		}
		dataURL = "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
		if len(dataURL) > MaxAvatarDataURLBytes {
			// Fall back to JPEG if PNG exceeds cap.
			hasAlpha = false
		}
	}
	if !hasAlpha {
		for _, q := range []int{85, 75, 65, 55} {
			var buf bytes.Buffer
			if err := jpeg.Encode(&buf, flattenWhite(cropped), &jpeg.Options{Quality: q}); err != nil {
				return PreparedAvatar{}, err
			}
			dataURL = "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
			if len(dataURL) <= MaxAvatarDataURLBytes {
				break
			}
		}
	}
	if len(dataURL) > MaxAvatarDataURLBytes {
		return PreparedAvatar{
			Status: AvatarStatusPending,
			Bytes:  len(dataURL),
			Width:  TargetAvatarSize,
			Height: TargetAvatarSize,
			Hint:   "头像压缩后仍超过 64 KiB 上限，请在设置 → 成员中手动上传",
		}, nil
	}
	return PreparedAvatar{
		DataURL: dataURL,
		Status:  AvatarStatusUpload,
		Bytes:   len(dataURL),
		Width:   TargetAvatarSize,
		Height:  TargetAvatarSize,
	}, nil
}

// centerCropResize performs a clean bilinear center-crop resize to size x size using stdlib only.
func centerCropResize(src image.Image, size int) *image.NRGBA {
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	side := min(sw, sh)
	ox := b.Min.X + (sw-side)/2
	oy := b.Min.Y + (sh-side)/2
	dst := image.NewNRGBA(image.Rect(0, 0, size, size))
	if side <= 0 || size <= 0 {
		return dst
	}
	scale := float64(side) / float64(size)
	for dy := range size {
		sy := float64(oy) + (float64(dy)+0.5)*scale - 0.5
		y0 := int(sy)
		if y0 < oy {
			y0 = oy
		}
		y1 := min(y0+1, oy+side-1)
		fy := sy - float64(y0)
		if fy < 0 {
			fy = 0
		}
		for dx := range size {
			sx := float64(ox) + (float64(dx)+0.5)*scale - 0.5
			x0 := int(sx)
			if x0 < ox {
				x0 = ox
			}
			x1 := min(x0+1, ox+side-1)
			fx := sx - float64(x0)
			if fx < 0 {
				fx = 0
			}
			c00 := color.NRGBAModel.Convert(src.At(x0, y0)).(color.NRGBA)
			c10 := color.NRGBAModel.Convert(src.At(x1, y0)).(color.NRGBA)
			c01 := color.NRGBAModel.Convert(src.At(x0, y1)).(color.NRGBA)
			c11 := color.NRGBAModel.Convert(src.At(x1, y1)).(color.NRGBA)
			lerp := func(a, b, c, d uint8) uint8 {
				top := float64(a)*(1-fx) + float64(b)*fx
				bot := float64(c)*(1-fx) + float64(d)*fx
				return uint8(top*(1-fy) + bot*fy + 0.5)
			}
			dst.SetNRGBA(dx, dy, color.NRGBA{
				R: lerp(c00.R, c10.R, c01.R, c11.R),
				G: lerp(c00.G, c10.G, c01.G, c11.G),
				B: lerp(c00.B, c10.B, c01.B, c11.B),
				A: lerp(c00.A, c10.A, c01.A, c11.A),
			})
		}
	}
	return dst
}

func imageHasTransparency(img *image.NRGBA) bool {
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] < 250 {
			return true
		}
	}
	return false
}

func flattenWhite(img *image.NRGBA) *image.RGBA {
	b := img.Bounds()
	out := image.NewRGBA(b)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := img.NRGBAAt(x, y)
			a := float64(c.A) / 255.0
			out.SetRGBA(x, y, color.RGBA{
				R: uint8(float64(c.R)*a + 255*(1-a) + 0.5),
				G: uint8(float64(c.G)*a + 255*(1-a) + 0.5),
				B: uint8(float64(c.B)*a + 255*(1-a) + 0.5),
				A: 255,
			})
		}
	}
	return out
}
