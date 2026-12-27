package server

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// handleGetTopicFile previews a text/code/dir/media file (JSON), serves raw media/sandboxed HTML (?raw=1),
// or downloads a file (?download=1), supporting both workspace files and explicit local paths outside workspaces.
func (s *Server) handleGetTopicFile(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}
	if strings.ContainsRune(rawPath, 0) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid path"))
		return
	}
	if procutil.IsUNCOrDevicePath(rawPath) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "permission denied",
			"code":  "permission_denied",
			"path":  rawPath,
		})
		return
	}

	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}

	cleanPath, parsedStart, parsedEnd := parseFileRefSpec(rawPath)
	startLine := parsePositiveInt(r.URL.Query().Get("start"), parsedStart)
	endLine := parsePositiveInt(r.URL.Query().Get("end"), parsedEnd)
	if endLine > 0 && startLine > 0 && endLine < startLine {
		endLine = startLine
	}

	resolved, matchedRoot, info, ok := s.resolveAndStatTopicFile(w, r, tp, cleanPath)
	if !ok {
		return
	}
	displayName, relPath := s.formatTopicFileDisplayNames(topicID, resolved, matchedRoot)

	isRawMode := r.URL.Query().Get("raw") == "1" || r.URL.Query().Get("raw") == "true"
	isDownloadMode := r.URL.Query().Get("download") == "1" || r.URL.Query().Get("download") == "true"
	isSandboxMode := r.URL.Query().Get("sandbox") == "1" || r.URL.Query().Get("sandbox") == "true"

	if info.IsDir() {
		serveTopicDirPreview(w, cleanPath, resolved, relPath, displayName, info, isRawMode, isDownloadMode)
		return
	}
	if !info.Mode().IsRegular() {
		writeErr(w, http.StatusBadRequest, errors.New("unsupported non-regular file"))
		return
	}

	ext := strings.ToLower(filepath.Ext(resolved))
	mediaKind, mediaMIME, isPreviewMedia := classifyRawPreviewMedia(ext)
	isImage := mediaKind == "image"
	isVideo := mediaKind == "video"
	isHTML := ext == ".html" || ext == ".htm"
	isExternalPeerTopic := store.IsExternalPeerTopicKey(tp.ExternalKey)
	isLocal := localStorageRequest(r)
	isRemoteTunnel := relay.IsRemoteTunnel(r.Context())
	// Remote tunnels (phone / remote web) cannot load sandboxed iframes over the E2EE WS tunnel and
	// must render HTML as plain source text; local desktop preserves strict visualHTMLCSP sandbox.
	allowHTMLSandbox := isHTML && !isRemoteTunnel

	if isDownloadMode {
		serveTopicFileDownload(w, r, cleanPath, resolved, displayName, ext, mediaMIME, info, isLocal, isRemoteTunnel, isVideo)
		return
	}
	if isRawMode {
		serveTopicFileRaw(w, r, cleanPath, resolved, displayName, mediaMIME, info, isSandboxMode, allowHTMLSandbox, isPreviewMedia, isImage, isLocal, isRemoteTunnel, isVideo)
		return
	}

	respPath := resolved
	urlPathArg := resolved
	if isRemoteTunnel && isExternalPeerTopic {
		// External group/friend topics must never leak host absolute paths over the remote tunnel.
		respPath = ""
		if adir, aErr := s.engine.TopicAttachmentsDir(topicID); aErr == nil && adir != "" {
			if adirEval, eErr := procutil.EvalPath(adir); eErr == nil && isPathWithin(resolved, adirEval) {
				urlPathArg = filepath.Base(resolved)
			}
		}
	}
	rawURL := fmt.Sprintf("/api/v1/topics/%s/file?path=%s&raw=1", url.PathEscape(topicID), url.QueryEscape(urlPathArg))
	downloadURL := fmt.Sprintf("/api/v1/topics/%s/file?path=%s&download=1", url.PathEscape(topicID), url.QueryEscape(urlPathArg))
	canPublish := isLocal && !isExternalPeerTopic
	if isPreviewMedia {
		writeJSON(w, http.StatusOK, map[string]any{
			"path":            respPath,
			"relPath":         relPath,
			"name":            displayName,
			"size":            info.Size(),
			"isImage":         isImage,
			"isBinary":        !isImage,
			"previewKind":     mediaKind,
			"mimeType":        mediaMIME,
			"rawUrl":          rawURL,
			"downloadUrl":     downloadURL,
			"canPublishLocal": canPublish,
		})
		return
	}
	serveTextPreviewJSON(w, cleanPath, resolved, respPath, relPath, displayName, rawURL, downloadURL, info, startLine, endLine, allowHTMLSandbox, canPublish)
}

func (s *Server) resolveAndStatTopicFile(
	w http.ResponseWriter,
	r *http.Request,
	tp store.Topic,
	cleanPath string,
) (string, string, os.FileInfo, bool) {
	resolved, matchedRoot, err := s.resolveTopicFile(r.Context(), tp, cleanPath)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			if isUnresolvedRelativePath(cleanPath) {
				writeJSON(w, http.StatusNotFound, map[string]any{
					"error": "path cannot be resolved in current project or topic history",
					"code":  "unresolved_path",
					"path":  cleanPath,
				})
				return "", "", nil, false
			}
			writeJSON(w, http.StatusNotFound, map[string]any{
				"error": "file not found",
				"code":  "not_found",
				"path":  cleanPath,
			})
		case errors.Is(err, os.ErrPermission):
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": "permission denied",
				"code":  "permission_denied",
				"path":  cleanPath,
			})
		default:
			writeErr(w, http.StatusBadRequest, err)
		}
		return "", "", nil, false
	}

	info, err := os.Stat(resolved)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": "permission denied",
				"code":  "permission_denied",
				"path":  cleanPath,
			})
			return "", "", nil, false
		}
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": "file not found",
			"code":  "not_found",
			"path":  cleanPath,
		})
		return "", "", nil, false
	}
	return resolved, matchedRoot, info, true
}

func (s *Server) formatTopicFileDisplayNames(topicID, resolved, matchedRoot string) (string, string) {
	displayName := filepath.Base(resolved)
	relPath := formatExternalDisplayPath(resolved)
	if matchedRoot != "" {
		if rootEval, rErr := procutil.EvalPath(matchedRoot); rErr == nil {
			matchedRoot = rootEval
		}
		if rel, rErr := filepath.Rel(matchedRoot, resolved); rErr == nil && !strings.HasPrefix(rel, "..") {
			if rel == "." {
				relPath = filepath.Base(resolved)
			} else {
				relPath = filepath.ToSlash(rel)
			}
		}
	}
	if adir, aErr := s.engine.TopicAttachmentsDir(topicID); aErr == nil && adir != "" {
		if adirEval, eErr := procutil.EvalPath(adir); eErr == nil && isPathWithin(resolved, adirEval) {
			if _, orig, ok := strings.Cut(displayName, "__"); ok && orig != "" {
				displayName = orig
				relPath = orig
			}
		}
	}
	return displayName, relPath
}

func serveTopicDirPreview(
	w http.ResponseWriter,
	cleanPath, resolved, relPath, displayName string,
	info os.FileInfo,
	isRawMode, isDownloadMode bool,
) {
	if isRawMode || isDownloadMode {
		writeErr(w, http.StatusBadRequest, errors.New("path is a directory"))
		return
	}
	listing, listErr := readTreeListing(resolved, false)
	if listErr != nil && errors.Is(listErr, os.ErrPermission) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "permission denied",
			"code":  "permission_denied",
			"path":  cleanPath,
		})
		return
	}
	entries := []treeEntry{}
	truncatedDirs := false
	if listErr == nil {
		entries = listing.Entries
		if len(entries) > maxDirPreviewEntries {
			entries = entries[:maxDirPreviewEntries]
			truncatedDirs = true
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":        resolved,
		"relPath":     relPath,
		"name":        displayName,
		"size":        info.Size(),
		"isDir":       true,
		"isImage":     false,
		"isBinary":    false,
		"previewKind": "dir",
		"entries":     entries,
		"truncated":   truncatedDirs,
	})
}

func serveTopicFileDownload(
	w http.ResponseWriter,
	r *http.Request,
	cleanPath, resolved, displayName, ext, mediaMIME string,
	info os.FileInfo,
	isLocal, isRemoteTunnel, isVideo bool,
) {
	if isVideo && isRemoteTunnel && info.Size() > relay.MaxTunnelRawMediaBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": "video too large for remote tunnel",
			"code":  "remote_video_too_large",
		})
		return
	}
	if !(isVideo && isLocal) && info.Size() > maxRichMediaBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, errors.New("file too large"))
		return
	}
	f, openErr := os.Open(resolved)
	if openErr != nil {
		writeOpenFileError(w, cleanPath, openErr)
		return
	}
	defer f.Close()
	ct := mediaMIME
	if ct == "" {
		if m, ok := deterministicAttachmentMIME(ext); ok {
			ct = m
		} else {
			ct = mime.TypeByExtension(ext)
		}
	}
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": displayName}))
	w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, displayName, info.ModTime(), f)
}

func serveTopicFileRaw(
	w http.ResponseWriter,
	r *http.Request,
	cleanPath, resolved, displayName, mediaMIME string,
	info os.FileInfo,
	isSandboxMode, isHTML, isPreviewMedia, isImage, isLocal, isRemoteTunnel, isVideo bool,
) {
	if isSandboxMode && isHTML {
		if info.Size() > maxHTMLFilePreviewBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("HTML file exceeds 20 MB preview limit"))
			return
		}
		f, openErr := os.Open(resolved)
		if openErr != nil {
			writeOpenFileError(w, cleanPath, openErr)
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", visualHTMLCSP)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		http.ServeContent(w, r, displayName, info.ModTime(), f)
		return
	}
	if !isPreviewMedia {
		writeErr(w, http.StatusUnsupportedMediaType, errors.New("raw mode only supports previewable media files"))
		return
	}
	if isVideo && isRemoteTunnel && info.Size() > relay.MaxTunnelRawMediaBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": "video too large for remote tunnel",
			"code":  "remote_video_too_large",
		})
		return
	}
	if !(isVideo && isLocal) {
		sizeLimit := int64(maxRichMediaBytes)
		if isImage {
			sizeLimit = maxRawFileBytes
		}
		if info.Size() > sizeLimit {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("file too large"))
			return
		}
	}
	f, openErr := os.Open(resolved)
	if openErr != nil {
		writeOpenFileError(w, cleanPath, openErr)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", mediaMIME)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if isImage {
		w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
	}
	isSafeRasterImage := isImage && mediaMIME != "image/svg+xml"
	serveFileOrRemotePreview(w, r, f, info, displayName, isSafeRasterImage, false)
}

func serveTextPreviewJSON(
	w http.ResponseWriter,
	cleanPath, resolved, respPath, relPath, displayName, rawURL, downloadURL string,
	info os.FileInfo,
	startLine, endLine int,
	allowHTMLSandbox, isLocal bool,
) {
	f, err := os.Open(resolved)
	if err != nil {
		writeOpenFileError(w, cleanPath, err)
		return
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, maxPreviewTextBytes+1))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	byteTruncated := len(data) > maxPreviewTextBytes
	if byteTruncated {
		data = data[:maxPreviewTextBytes]
	}

	sampleLen := len(data)
	if sampleLen > 8192 {
		sampleLen = 8192
	}
	if bytes.IndexByte(data[:sampleLen], 0) >= 0 {
		writeJSON(w, http.StatusOK, map[string]any{
			"path":            respPath,
			"relPath":         relPath,
			"name":            displayName,
			"size":            info.Size(),
			"isBinary":        true,
			"previewKind":     "binary",
			"downloadUrl":     downloadURL,
			"canPublishLocal": isLocal,
		})
		return
	}

	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	totalLines := len(lines)
	sliceStart, sliceEnd, lineTruncated := computePreviewLineWindow(totalLines, startLine, endLine, byteTruncated)

	content := strings.Join(lines[sliceStart-1:sliceEnd], "\n")
	previewKind := "text"
	resp := map[string]any{
		"path":            respPath,
		"relPath":         relPath,
		"name":            displayName,
		"size":            info.Size(),
		"language":        detectLanguage(resolved),
		"totalLines":      totalLines,
		"startLine":       sliceStart,
		"endLine":         sliceEnd,
		"focusStart":      startLine,
		"focusEnd":        endLine,
		"content":         content,
		"truncated":       lineTruncated,
		"isImage":         false,
		"isBinary":        false,
		"downloadUrl":     downloadURL,
		"canPublishLocal": isLocal,
	}
	if allowHTMLSandbox && info.Size() <= maxHTMLFilePreviewBytes {
		previewKind = "html"
		resp["sandboxUrl"] = rawURL + "&sandbox=1"
	}
	resp["previewKind"] = previewKind
	writeJSON(w, http.StatusOK, resp)
}

func computePreviewLineWindow(totalLines, startLine, endLine int, byteTruncated bool) (int, int, bool) {
	sliceStart := 1
	sliceEnd := totalLines
	lineTruncated := byteTruncated
	if totalLines <= maxPreviewFullLines && startLine <= 0 {
		return sliceStart, sliceEnd, lineTruncated
	}
	if startLine <= 0 {
		sliceEnd = maxPreviewFullLines
		if sliceEnd > totalLines {
			sliceEnd = totalLines
		}
		if sliceEnd < totalLines {
			lineTruncated = true
		}
		return sliceStart, sliceEnd, lineTruncated
	}
	focusStart := startLine
	if focusStart > totalLines {
		focusStart = totalLines
	}
	focusEnd := endLine
	if focusEnd <= 0 {
		focusEnd = focusStart
	}
	if focusEnd > totalLines {
		focusEnd = totalLines
	}
	if totalLines <= maxPreviewFullLines {
		return 1, totalLines, lineTruncated
	}
	pad := previewWindowLines / 2
	sliceStart = focusStart - pad
	if sliceStart < 1 {
		sliceStart = 1
	}
	sliceEnd = focusEnd + pad
	if sliceEnd > totalLines {
		sliceEnd = totalLines
	}
	if sliceEnd-sliceStart+1 > maxPreviewFullLines {
		sliceEnd = sliceStart + maxPreviewFullLines - 1
	}
	if sliceStart > 1 || sliceEnd < totalLines {
		lineTruncated = true
	}
	return sliceStart, sliceEnd, lineTruncated
}
