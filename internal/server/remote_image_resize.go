package server

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"net/url"
	"os"

	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	remoteImageMaxDecodePixels = 64_000_000 // guard against decompression bombs (~256 MiB RGBA ceiling)
)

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
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
	w.Header().Set("X-Clowder-Resized", "1")
	w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", url.PathEscape(safeName)))
	http.ServeContent(w, r, safeName, info.ModTime(), bytes.NewReader(preview))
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
