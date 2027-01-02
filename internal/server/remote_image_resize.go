package server

import (
	"bytes"
	"container/list"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"

	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	remoteImageMaxDecodePixels = 64_000_000 // guard against decompression bombs (~256 MiB RGBA ceiling)
	previewMinWidth            = 64
	previewMaxWidth            = 2560
	previewJPEGQuality         = 86
	previewCacheMaxBytes       = 16 * 1024 * 1024
	previewCacheMaxEntries     = 128
)

type thumbCacheKey struct {
	path     string
	modUnix  int64
	fileSize int64
	maxW     int
}

type thumbCacheEntry struct {
	key         thumbCacheKey
	data        []byte
	contentType string
}

type boundedThumbCache struct {
	mu    sync.Mutex
	order *list.List
	byKey map[thumbCacheKey]*list.Element
	bytes int
}

var sharedThumbCache = &boundedThumbCache{
	order: list.New(),
	byKey: make(map[thumbCacheKey]*list.Element),
}

func (c *boundedThumbCache) get(key thumbCacheKey) ([]byte, string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.byKey[key]
	if !ok {
		return nil, "", false
	}
	c.order.MoveToFront(el)
	entry := el.Value.(*thumbCacheEntry)
	return entry.data, entry.contentType, true
}

func (c *boundedThumbCache) put(key thumbCacheKey, data []byte, contentType string) {
	if len(data) == 0 || len(data) > previewCacheMaxBytes/2 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.byKey[key]; ok {
		prev := el.Value.(*thumbCacheEntry)
		c.bytes -= len(prev.data)
		prev.data = data
		prev.contentType = contentType
		c.bytes += len(data)
		c.order.MoveToFront(el)
	} else {
		el := c.order.PushFront(&thumbCacheEntry{key: key, data: data, contentType: contentType})
		c.byKey[key] = el
		c.bytes += len(data)
	}
	for c.order.Len() > previewCacheMaxEntries || c.bytes > previewCacheMaxBytes {
		tail := c.order.Back()
		if tail == nil {
			break
		}
		ev := c.order.Remove(tail).(*thumbCacheEntry)
		delete(c.byKey, ev.key)
		c.bytes -= len(ev.data)
	}
}

func parseRequestedImageWidth(r *http.Request) int {
	raw := strings.TrimSpace(r.URL.Query().Get("w"))
	if raw == "" {
		return 0
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return 0
	}
	if n < previewMinWidth {
		return previewMinWidth
	}
	if n > previewMaxWidth {
		return previewMaxWidth
	}
	return n
}

func isOpaqueImage(img image.Image) bool {
	if op, ok := img.(interface{ Opaque() bool }); ok {
		return op.Opaque()
	}
	return false
}

func encodeSizedPreview(f io.ReadSeeker, maxW int) ([]byte, string, bool, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, "", false, err
	}
	cfg, format, err := image.DecodeConfig(f)
	if err != nil {
		return nil, "", false, err
	}
	if format == "gif" || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width <= maxW {
		return nil, "", false, nil
	}
	if int64(cfg.Width)*int64(cfg.Height) > remoteImageMaxDecodePixels {
		return nil, "", false, errors.New("image dimensions exceed safe preview decode limit")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, "", false, err
	}
	src, _, err := image.Decode(f)
	if err != nil {
		return nil, "", false, err
	}
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	if srcW <= maxW || srcH <= 0 {
		return nil, "", false, nil
	}
	targetH := max(int(int64(srcH)*int64(maxW)/int64(srcW)), 1)
	dst := image.NewRGBA(image.Rect(0, 0, maxW, targetH))
	draw.BiLinear.Scale(dst, dst.Bounds(), src, bounds, draw.Over, nil)

	var buf bytes.Buffer
	if !isOpaqueImage(src) {
		if err := png.Encode(&buf, dst); err != nil {
			return nil, "", false, err
		}
		return buf.Bytes(), "image/png", true, nil
	}
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: previewJPEGQuality}); err != nil {
		return nil, "", false, err
	}
	return buf.Bytes(), "image/jpeg", true, nil
}

type remoteResizePreset struct {
	maxDim  int
	quality int
}

var remoteResizePresets = []remoteResizePreset{
	{maxDim: 2048, quality: 85},
	{maxDim: 2048, quality: 72},
	{maxDim: 1280, quality: 72},
	{maxDim: 960, quality: 65},
}

// serveFileOrRemotePreview serves file content directly for local clients or payloads within
// the E2EE relay tunnel budget. For remote tunnel requests exceeding MaxTunnelRawMediaBytes:
//   - safe inline raster images (when not ?download=1) are scaled in-memory to a JPEG preview
//     without touching the original file on disk;
//   - non-images or explicit downloads fail fast with a structured 413 JSON response.
func serveFileOrRemotePreview(
	w http.ResponseWriter,
	r *http.Request,
	f *os.File,
	info os.FileInfo,
	safeName string,
	isSafeInlineImage bool,
	forceDownload bool,
) {
	if isSafeInlineImage && !forceDownload {
		if maxW := parseRequestedImageWidth(r); maxW > 0 {
			key := thumbCacheKey{path: f.Name(), modUnix: info.ModTime().UnixNano(), fileSize: info.Size(), maxW: maxW}
			data, ct, hit := sharedThumbCache.get(key)
			if !hit {
				var resized bool
				var err error
				data, ct, resized, err = encodeSizedPreview(f, maxW)
				if err == nil && resized {
					sharedThumbCache.put(key, data, ct)
					hit = true
				} else {
					_, _ = f.Seek(0, io.SeekStart)
				}
			}
			if hit && (!relay.IsRelayOnlyTunnel(r.Context()) || int64(len(data)) <= relay.MaxTunnelRawMediaBytes) {
				if w.Header().Get("Cache-Control") == "" {
					w.Header().Set("Cache-Control", "private, max-age=86400")
				}
				writeResizedPreviewResponse(w, r, safeName, info, ct, data)
				return
			}
		}
	}
	if !relay.IsRelayOnlyTunnel(r.Context()) || info.Size() <= relay.MaxTunnelRawMediaBytes {
		http.ServeContent(w, r, safeName, info.ModTime(), f)
		return
	}
	if !isSafeInlineImage || forceDownload {
		writeRemoteFileTooLarge(w, "文件超过 8 MB 远程传输上限，请在电脑端查看或下载")
		return
	}
	preview, err := encodeRemotePreviewJPEG(f, relay.MaxTunnelRawMediaBytes)
	if err != nil {
		writeRemoteFileTooLarge(w, "图片超过 8 MB 远程传输上限且无法生成预览，请在电脑端查看")
		return
	}
	writeResizedPreviewResponse(w, r, safeName, info, "image/jpeg", preview)
}

func writeResizedPreviewResponse(w http.ResponseWriter, r *http.Request, safeName string, info os.FileInfo, contentType string, data []byte) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
	w.Header().Set("X-Clowder-Resized", "1")
	w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", url.PathEscape(safeName)))
	http.ServeContent(w, r, safeName, info.ModTime(), bytes.NewReader(data))
}

func writeRemoteFileTooLarge(w http.ResponseWriter, msg string) {
	w.Header().Del("Content-Disposition")
	w.Header().Del("Content-Security-Policy")
	w.Header().Del("Cache-Control")
	writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
		"error": msg,
		"code":  "remote_file_too_large",
	})
}

func encodeRemotePreviewJPEG(f io.ReadSeeker, maxBytes int64) ([]byte, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	cfg, _, err := image.DecodeConfig(f)
	if err != nil {
		return nil, err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > remoteImageMaxDecodePixels {
		return nil, errors.New("image dimensions exceed safe preview decode limit")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	src, _, err := image.Decode(f)
	if err != nil {
		return nil, err
	}

	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	if srcW <= 0 || srcH <= 0 {
		return nil, errors.New("empty image bounds")
	}

	var buf bytes.Buffer
	var lastDim int
	var scaled image.Image
	for _, preset := range remoteResizePresets {
		targetW, targetH := fitBox(srcW, srcH, preset.maxDim)
		if scaled == nil || targetW != lastDim {
			if targetW == srcW && targetH == srcH {
				scaled = src
			} else {
				dst := image.NewRGBA(image.Rect(0, 0, targetW, targetH))
				draw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, bounds, draw.Over, nil)
				scaled = dst
			}
			lastDim = targetW
		}
		buf.Reset()
		if err := jpeg.Encode(&buf, scaled, &jpeg.Options{Quality: preset.quality}); err != nil {
			return nil, err
		}
		if int64(buf.Len()) <= maxBytes {
			return append([]byte(nil), buf.Bytes()...), nil
		}
	}
	return nil, errors.New("resized preview still exceeds remote budget")
}

func fitBox(w, h, maxDim int) (int, int) {
	if maxDim <= 0 || (w <= maxDim && h <= maxDim) {
		return w, h
	}
	if w >= h {
		nh := int(int64(h) * int64(maxDim) / int64(w))
		if nh < 1 {
			nh = 1
		}
		return maxDim, nh
	}
	nw := int(int64(w) * int64(maxDim) / int64(h))
	if nw < 1 {
		nw = 1
	}
	return nw, maxDim
}
