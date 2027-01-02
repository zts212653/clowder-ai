package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxAttachmentsPerMsg = 16
	stagingCleanupPeriod = 30 * time.Minute
	stagingMaxAge        = 24 * time.Hour
)

var (
	stagingCleanupMu   sync.Mutex
	lastStagingCleanup time.Time
)

func (s *Server) maybeCleanupStaging() {
	stagingCleanupMu.Lock()
	due := time.Since(lastStagingCleanup) > stagingCleanupPeriod
	if due {
		lastStagingCleanup = time.Now()
	}
	stagingCleanupMu.Unlock()
	if due && s.engine != nil {
		go s.engine.CleanupStaleStaging(stagingMaxAge)
	}
}

// handleUploadAttachment stores an uploaded image or file into the topic's attachment directory
// (when topicId is provided) or into the staging directory (for new-topic drafts).
// Localhost and direct LAN tunnel uploads stream straight to disk without an artificial size cap;
// only blind public-relay tunnel requests enforce MaxTunnelRawMediaBytes.
func (s *Server) handleUploadAttachment(w http.ResponseWriter, r *http.Request) {
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
		return
	}
	s.maybeCleanupStaging()

	var maxBytes int64
	if relay.IsRelayOnlyTunnel(r.Context()) {
		maxBytes = relay.MaxTunnelRawMediaBytes
		r.Body = http.MaxBytesReader(unwrapResponseWriter(w), r.Body, maxBytes+256*1024)
	}
	mr, err := r.MultipartReader()
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds %d MB limit", maxBytes/(1024*1024)))
			return
		}
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid multipart upload: %w", err))
		return
	}

	var (
		topicID     string
		wantSticker bool
		hasFile     bool
		attID       string
		origName    string
		stagedPath  string
		headIsStkr  bool
	)
	cleanupStaged := func() {
		if stagedPath != "" {
			_ = procutil.Remove(stagedPath)
			stagedPath = ""
		}
	}

	for {
		part, perr := mr.NextPart()
		if errors.Is(perr, io.EOF) {
			break
		}
		if perr != nil {
			cleanupStaged()
			var maxErr *http.MaxBytesError
			if errors.As(perr, &maxErr) {
				writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds %d MB limit", maxBytes/(1024*1024)))
				return
			}
			writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid multipart upload: %w", perr))
			return
		}
		formName := part.FormName()
		switch formName {
		case "file":
			if hasFile {
				_ = part.Close()
				continue
			}
			hasFile = true
			// Write directly into topicDir when topicId already preceded the file part;
			// otherwise stream into stagingDir and atomically move once trailing fields arrive.
			resolvedTopicID, writeDir, dirStatus, dirErr := s.resolveAttachmentUploadDir(r.Context(), topicID)
			if dirErr != nil {
				_ = part.Close()
				writeErr(w, dirStatus, dirErr)
				return
			}
			topicID = resolvedTopicID
			var status int
			var werr error
			attID, origName, stagedPath, headIsStkr, status, werr = writeUploadedAttachmentFile(
				writeDir, part.FileName(), part.Header.Get("Content-Type"), part, maxBytes, wantSticker,
			)
			_ = part.Close()
			if werr != nil {
				cleanupStaged()
				writeErr(w, status, werr)
				return
			}
		case "topicId":
			val, rerr := io.ReadAll(io.LimitReader(part, 4096))
			_ = part.Close()
			if rerr == nil {
				topicID = strings.TrimSpace(string(val))
			}
		case "isSticker":
			val, rerr := io.ReadAll(io.LimitReader(part, 64))
			_ = part.Close()
			if rerr == nil {
				sval := strings.TrimSpace(string(val))
				wantSticker = sval == "1" || strings.EqualFold(sval, "true")
			}
		default:
			_, _ = io.Copy(io.Discard, io.LimitReader(part, 64*1024))
			_ = part.Close()
		}
	}

	if !hasFile {
		cleanupStaged()
		writeErr(w, http.StatusBadRequest, errors.New("missing multipart field 'file'"))
		return
	}

	resolvedTopicID, targetDir, status, err := s.resolveAttachmentUploadDir(r.Context(), topicID)
	if err != nil {
		cleanupStaged()
		writeErr(w, status, err)
		return
	}
	topicID = resolvedTopicID
	if nonce := r.Header.Get("X-Clowder-Draft-Upload"); nonce != "" && !wantSticker {
		defer cleanupStaged()
		commitDraftUpload(w, r, targetDir, topicID, nonce, origName, stagedPath)
		return
	}
	if wantSticker && headIsStkr && !strings.HasPrefix(attID, stickerAttachmentIDPrefix) {
		attID = stickerAttachmentIDPrefix + attID
	}
	destPath := filepath.Join(targetDir, attID+"__"+origName)
	if !procutil.SamePath(stagedPath, destPath) {
		if err := moveFile(stagedPath, destPath); err != nil {
			cleanupStaged()
			status, safeErr := sanitizeStorageWriteError(err, "failed to save uploaded attachment")
			writeErr(w, status, safeErr)
			return
		}
	}

	att := inspectAttachmentFile(attID, origName, destPath, topicID)
	writeJSON(w, http.StatusCreated, att)
}

func (s *Server) resolveAttachmentUploadDir(ctx context.Context, topicID string) (string, string, int, error) {
	resolvedID, err := s.resolveOptionalTopicIDErr(ctx, topicID)
	if err != nil {
		return "", "", http.StatusConflict, err
	}
	topicID = resolvedID
	var targetDir string
	if topicID != "" {
		if _, err := s.store.GetTopic(ctx, topicID); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return "", "", http.StatusNotFound, err
			}
			return "", "", http.StatusInternalServerError, err
		}
		targetDir, err = s.engine.TopicAttachmentsDir(topicID)
	} else {
		targetDir, err = s.engine.StagingAttachmentsDir()
	}
	if err != nil {
		return "", "", http.StatusServiceUnavailable, errors.New("attachment storage directory unavailable")
	}
	if err := os.MkdirAll(targetDir, 0o700); err != nil {
		return "", "", http.StatusInternalServerError, errors.New("failed to prepare attachment storage directory")
	}
	return topicID, targetDir, 0, nil
}

func writeUploadedAttachmentFile(targetDir, rawFilename, headerContentType string, file io.Reader, maxBytes int64, wantSticker bool) (string, string, string, bool, int, error) {
	// Read leading bytes to sniff content type and enforce optional size limit.
	head := make([]byte, 8192)
	nHead, readErr := io.ReadFull(file, head)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		var maxErr *http.MaxBytesError
		if errors.As(readErr, &maxErr) {
			return "", "", "", false, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds %d MB limit", maxBytes/(1024*1024))
		}
		return "", "", "", false, http.StatusBadRequest, errors.New("failed to read uploaded file")
	}
	head = head[:nHead]

	origName := sanitizeAttachmentName(rawFilename)
	mimeType := detectAttachmentMIME(origName, headerContentType, head)
	if filepath.Ext(origName) == "" {
		if ext := preferredExtForMIME(mimeType); ext != "" {
			origName += ext
		}
	}

	attID := uuid.NewString()
	headIsSticker := len(head) > 0 && isSafeStickerMIME(parseBaseMediaType(http.DetectContentType(head)))
	if wantSticker && headIsSticker {
		attID = stickerAttachmentIDPrefix + attID
	}
	destPath := filepath.Join(targetDir, attID+"__"+origName)
	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to save uploaded attachment")
		return "", "", "", false, status, safeErr
	}

	var written int64
	if len(head) > 0 {
		nw, wErr := out.Write(head)
		written += int64(nw)
		if wErr != nil {
			_ = out.Close()
			_ = procutil.Remove(destPath)
			status, safeErr := sanitizeStorageWriteError(wErr, "failed to save uploaded attachment")
			return "", "", "", false, status, safeErr
		}
	}

	var src io.Reader = file
	if maxBytes > 0 {
		src = io.LimitReader(file, maxBytes-written+1)
	}
	nCopy, copyErr := io.Copy(out, src)
	written += nCopy
	closeErr := out.Close()
	if copyErr != nil {
		_ = procutil.Remove(destPath)
		var maxErr *http.MaxBytesError
		if errors.As(copyErr, &maxErr) {
			return "", "", "", false, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds %d MB limit", maxBytes/(1024*1024))
		}
		if hasHostPathError(copyErr) {
			status, safeErr := sanitizeStorageWriteError(copyErr, "failed to save uploaded attachment")
			return "", "", "", false, status, safeErr
		}
		return "", "", "", false, http.StatusBadRequest, errors.New("failed to read uploaded file")
	}
	if closeErr != nil {
		_ = procutil.Remove(destPath)
		status, safeErr := sanitizeStorageWriteError(closeErr, "failed to save uploaded attachment")
		return "", "", "", false, status, safeErr
	}
	if maxBytes > 0 && written > maxBytes {
		_ = procutil.Remove(destPath)
		return "", "", "", false, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds %d MB limit", maxBytes/(1024*1024))
	}
	return attID, origName, destPath, headIsSticker, 0, nil
}

// handleGetAttachment serves a staged or topic-scoped attachment by ID (for composer previews).
func (s *Server) handleGetAttachment(w http.ResponseWriter, r *http.Request) {
	attID := strings.TrimSpace(r.PathValue("attId"))
	if !isSafeAttachmentID(attID) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid attachment id"))
		return
	}
	topicID := strings.TrimSpace(r.URL.Query().Get("topicId"))

	var fullPath, origName string
	var err error
	if topicID != "" {
		if dir, dErr := s.engine.TopicAttachmentsDir(topicID); dErr == nil {
			fullPath, origName, err = findAttachmentInDir(dir, attID)
		}
	}
	if fullPath == "" {
		if dir, dErr := s.engine.StagingAttachmentsDir(); dErr == nil {
			fullPath, origName, err = findAttachmentInDir(dir, attID)
		}
	}
	if err != nil || fullPath == "" {
		writeErr(w, http.StatusNotFound, errors.New("attachment not found"))
		return
	}
	serveAttachmentFile(w, r, fullPath, origName)
}

// handleDeleteAttachment deletes an unsent attachment from staging (or specified topic draft).
func (s *Server) handleDeleteAttachment(w http.ResponseWriter, r *http.Request) {
	attID := strings.TrimSpace(r.PathValue("attId"))
	if !isSafeAttachmentID(attID) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid attachment id"))
		return
	}
	topicID := strings.TrimSpace(r.URL.Query().Get("topicId"))

	removeFn := s.osHooks.removeAttachment
	if removeFn == nil {
		removeFn = procutil.Remove
	}
	var removed bool
	dir, err := s.engine.StagingAttachmentsDir()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	fp, _, fErr := findAttachmentInDir(dir, attID)
	if fErr != nil && !errors.Is(fErr, os.ErrNotExist) {
		writeErr(w, http.StatusInternalServerError, fErr)
		return
	}
	if fErr == nil && fp != "" {
		if rmErr := removeFn(fp); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			writeErr(w, http.StatusInternalServerError, rmErr)
			return
		}
		removed = true
	}
	if !removed && topicID != "" {
		tDir, tErr := s.engine.TopicAttachmentsDir(topicID)
		if tErr != nil {
			writeErr(w, http.StatusInternalServerError, tErr)
			return
		}
		tfp, _, tfErr := findAttachmentInDir(tDir, attID)
		if tfErr != nil && !errors.Is(tfErr, os.ErrNotExist) {
			writeErr(w, http.StatusInternalServerError, tfErr)
			return
		}
		if tfErr == nil && tfp != "" {
			// Only delete if no committed message or queued draft references this attachment ID.
			referenced, refErr := s.isAttachmentReferencedInTopic(r, topicID, attID)
			if refErr != nil {
				writeErr(w, http.StatusInternalServerError, refErr)
				return
			}
			if !referenced {
				if rmErr := removeFn(tfp); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					writeErr(w, http.StatusInternalServerError, rmErr)
					return
				}
			}
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) isAttachmentReferencedInTopic(r *http.Request, topicID, attID string) (bool, error) {
	msgs, err := s.store.ListMessages(r.Context(), topicID, 0)
	if err != nil {
		return false, err
	}
	for _, m := range msgs {
		for _, a := range m.Attachments {
			if a.ID == attID {
				return true, nil
			}
		}
		for _, te := range m.ToolEvents {
			for _, img := range te.Images {
				if strings.HasSuffix(img.URL, "/attachments/"+url.PathEscape(attID)) {
					return true, nil
				}
			}
		}
	}
	qs, err := s.store.GetTopicQueueState(r.Context(), topicID)
	if err != nil {
		return false, err
	}
	for _, item := range qs.Items {
		for _, a := range item.Attachments {
			if a.ID == attID {
				return true, nil
			}
		}
	}
	return false, nil
}

// handleGetTopicAttachment serves a committed attachment inside a topic.
func (s *Server) handleGetTopicAttachment(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	attID := strings.TrimSpace(r.PathValue("attId"))
	if !isSafeAttachmentID(attID) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid attachment id"))
		return
	}
	if _, err := s.store.GetTopic(r.Context(), topicID); err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	dir, err := s.engine.TopicAttachmentsDir(topicID)
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("attachments unavailable"))
		return
	}
	if r.URL.Query().Get("draftReceipt") == "1" {
		getDraftReceipt(w, r, dir, topicID, attID)
		return
	}
	fullPath, origName, err := findAttachmentInDir(dir, attID)
	if err != nil || fullPath == "" {
		writeErr(w, http.StatusNotFound, errors.New("attachment not found"))
		return
	}
	if strings.HasPrefix(attID, "timg_") && r.URL.Query().Get("resolve") == "1" {
		if relay.IsRestrictedRemoteTunnel(r.Context()) {
			writePermissionDenied(w, "resolving local attachment paths is not allowed over remote tunnel")
			return
		}
		path := fullPath
		if original := r.URL.Query().Get("original"); original != "" {
			if resolved, info, e := s.resolveTopicLocalActionPath(r.Context(), topicID, original); e == nil && info.Mode().IsRegular() {
				path = resolved
			}
		}
		writeJSON(w, http.StatusOK, map[string]string{"path": path})
		return
	}
	serveAttachmentFile(w, r, fullPath, origName)
}

// resolveAndCommitAttachments validates attachmentIds on message post, moves any staged files
// atomically into the topic's attachment directory, and returns authoritative metadata.
func (s *Server) resolveAndCommitAttachments(topicID string, ids []string) ([]store.Attachment, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if len(ids) > maxAttachmentsPerMsg {
		return nil, fmt.Errorf("too many attachments (max %d per message)", maxAttachmentsPerMsg)
	}
	topicDir, err := s.engine.TopicAttachmentsDir(topicID)
	if err != nil {
		return nil, errors.New("attachment storage unavailable")
	}
	stagingDir, err := s.engine.StagingAttachmentsDir()
	if err != nil {
		return nil, errors.New("attachment storage unavailable")
	}
	if err := os.MkdirAll(topicDir, 0o700); err != nil {
		return nil, errors.New("failed to prepare attachment storage directory")
	}

	seen := make(map[string]bool, len(ids))
	out := make([]store.Attachment, 0, len(ids))
	for _, rawID := range ids {
		attID := strings.TrimSpace(rawID)
		if attID == "" || seen[attID] {
			continue
		}
		if !isSafeAttachmentID(attID) {
			return nil, fmt.Errorf("invalid attachment id %q", attID)
		}
		seen[attID] = true

		// 1. Check topic directory first (uploaded directly with topicId).
		if fp, origName, err := findAttachmentInDir(topicDir, attID); err == nil && fp != "" {
			out = append(out, inspectAttachmentFile(attID, origName, fp, topicID))
			continue
		}

		// 2. Otherwise check staging directory and move atomically into topic directory.
		fp, origName, err := findAttachmentInDir(stagingDir, attID)
		if err != nil || fp == "" {
			return nil, fmt.Errorf("attachment %q not found or expired", attID)
		}
		destPath := filepath.Join(topicDir, filepath.Base(fp))
		if err := moveFile(fp, destPath); err != nil {
			return nil, fmt.Errorf("failed to commit attachment %q", origName)
		}
		out = append(out, inspectAttachmentFile(attID, origName, destPath, topicID))
	}
	return out, nil
}

func moveFile(src, dst string) error {
	if err := procutil.RenameWithRetry(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		_ = in.Close()
		return err
	}
	_, copyErr := io.Copy(out, in)
	_ = in.Close()
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil {
		_ = procutil.Remove(dst)
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	}
	_ = procutil.Remove(src)
	return nil
}

func serveAttachmentFile(w http.ResponseWriter, r *http.Request, fullPath, origName string) {
	info, err := os.Stat(fullPath)
	if err != nil || info.IsDir() {
		writeErr(w, http.StatusNotFound, errors.New("attachment not found"))
		return
	}
	f, err := os.Open(fullPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to read attachment"))
		return
	}
	defer f.Close()

	head := make([]byte, 512)
	n, _ := f.Read(head)
	_, _ = f.Seek(0, io.SeekStart)

	mimeType := detectAttachmentMIME(origName, "", head[:n])
	ext := strings.ToLower(filepath.Ext(origName))
	isActiveDoc := isActiveDocumentType(ext, mimeType)
	_, isImage := safeMediaMIMEs[ext]
	if !isImage && !isActiveDoc && strings.HasPrefix(mimeType, "image/") {
		isImage = true
	}

	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if relay.IsRemoteTunnel(r.Context()) {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	if isImage {
		w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
	} else {
		w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
	}

	forceDownload := r.URL.Query().Get("download") == "1" || r.URL.Query().Get("download") == "true"
	canInline := isImage || (!isActiveDoc && (mimeType == "application/pdf" || strings.HasPrefix(mimeType, "text/")))
	if forceDownload || !canInline {
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape(origName)))
	} else {
		w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", url.PathEscape(origName)))
	}
	isSafeRasterImage := isImage && !isActiveDoc && ext != ".svg" && ext != ".svgz"
	serveFileOrRemotePreview(w, r, f, info, origName, isSafeRasterImage, forceDownload)
}

func inspectAttachmentFile(attID, origName, fullPath, topicID string) store.Attachment {
	info, _ := os.Stat(fullPath)
	var size int64
	if info != nil {
		size = info.Size()
	}

	var sample []byte
	if f, err := os.Open(fullPath); err == nil {
		sample, _ = io.ReadAll(io.LimitReader(f, 512*1024))
		_ = f.Close()
	}

	mimeType := detectAttachmentMIME(origName, "", sample)
	ext := strings.ToLower(filepath.Ext(origName))
	_, knownImg := safeMediaMIMEs[ext]
	isImage := knownImg || strings.HasPrefix(mimeType, "image/")

	isText := false
	lines := 0
	if !isImage && len(sample) > 0 {
		checkSample := sample
		if len(sample) > 8192 {
			end := 8192
			for i := end - (utf8.UTFMax - 1); i < end; i++ {
				if _, size := utf8.DecodeRune(sample[i:]); i+size > end {
					end = i
					break
				}
			}
			checkSample = sample[:end]
		}
		if bytes.IndexByte(checkSample, 0) < 0 && utf8.Valid(checkSample) {
			isText = true
			lines = bytes.Count(sample, []byte{'\n'}) + 1
			if sample[len(sample)-1] == '\n' && lines > 1 {
				lines--
			}
		}
	} else if !isImage && size == 0 {
		isText = strings.HasPrefix(mimeType, "text/") || extToLang[ext] != ""
	}

	attURL := fmt.Sprintf("/api/v1/attachments/%s", url.PathEscape(attID))
	if topicID != "" {
		attURL = fmt.Sprintf("/api/v1/topics/%s/attachments/%s", url.PathEscape(topicID), url.PathEscape(attID))
	}
	isSticker := false
	if strings.HasPrefix(attID, stickerAttachmentIDPrefix) && len(sample) > 0 && size <= maxStickerBytes {
		isSticker = isSafeStickerMIME(parseBaseMediaType(http.DetectContentType(sample)))
	}

	return store.Attachment{
		ID:        attID,
		Name:      origName,
		MimeType:  mimeType,
		Size:      size,
		Path:      fullPath,
		IsImage:   isImage,
		IsSticker: isSticker,
		IsText:    isText,
		Lines:     lines,
		URL:       attURL,
	}
}

func findAttachmentInDir(dir, attID string) (fullPath, origName string, err error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", "", err
	}
	prefix := attID + "__"
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasPrefix(name, prefix) {
			return filepath.Join(dir, name), strings.TrimPrefix(name, prefix), nil
		}
	}
	return "", "", os.ErrNotExist
}

func isSafeAttachmentID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

func sanitizeAttachmentName(raw string) string {
	return sanitizeCrossPlatformFileName(raw, "attachment", 120)
}

func detectAttachmentMIME(filename, headerCT string, sample []byte) string {
	ext := strings.ToLower(filepath.Ext(filename))
	if m, ok := deterministicAttachmentMIME(ext); ok {
		return m
	}
	if headerCT != "" {
		if mediatype, _, err := mime.ParseMediaType(headerCT); err == nil {
			mediatype = strings.ToLower(strings.TrimSpace(mediatype))
			if mediatype != "" && mediatype != "application/octet-stream" {
				return mediatype
			}
		}
	}
	if ext != "" {
		if byExt := mime.TypeByExtension(ext); byExt != "" {
			if mediatype, _, err := mime.ParseMediaType(byExt); err == nil && mediatype != "" {
				return strings.ToLower(mediatype)
			}
		}
	}
	if len(sample) > 0 {
		sniffed := http.DetectContentType(sample)
		if mediatype, _, err := mime.ParseMediaType(sniffed); err == nil && mediatype != "" {
			return strings.ToLower(mediatype)
		}
	}
	return "application/octet-stream"
}

var mimePreferredExt = map[string]string{
	"image/png":        ".png",
	"image/jpeg":       ".jpg",
	"image/gif":        ".gif",
	"image/webp":       ".webp",
	"image/svg+xml":    ".svg",
	"image/bmp":        ".bmp",
	"image/avif":       ".avif",
	"video/mp4":        ".mp4",
	"video/quicktime":  ".mov",
	"video/webm":       ".webm",
	"video/x-m4v":      ".m4v",
	"video/ogg":        ".ogv",
	"application/pdf":  ".pdf",
	"text/plain":       ".txt",
	"text/markdown":    ".md",
	"application/json": ".json",
}

func preferredExtForMIME(m string) string {
	return mimePreferredExt[strings.ToLower(strings.TrimSpace(m))]
}
