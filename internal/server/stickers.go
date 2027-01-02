package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	stickerAttachmentIDPrefix = "stk_"
	maxStickerBytes           = 5 * 1024 * 1024 // 5 MiB per favorite sticker
	maxStickerCount           = 200
)

// LocalSticker is one saved favorite sticker stored under <dbPath>.stickers/.
type LocalSticker struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MimeType  string `json:"mimeType"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	Ext       string `json:"ext"`
	URL       string `json:"url"`
	CreatedAt string `json:"createdAt"`
}

type stickerIndexFile struct {
	Version  int            `json:"version"`
	Stickers []LocalSticker `json:"stickers"`
}

func isSafeStickerMIME(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

func stickerExtForMIME(mimeType string) string {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	default:
		return ""
	}
}

func isSafeStickerID(id string) bool {
	if len(id) < 4 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func (s *Server) stickersRootDir() (string, error) {
	var dbPath string
	if s.engine != nil {
		dbPath = strings.TrimSpace(s.engine.DataPath())
	}
	if dbPath == "" && s.store != nil {
		dbPath = strings.TrimSpace(s.store.Path())
	}
	if dbPath == "" || dbPath == ":memory:" {
		return "", errors.New("sticker storage unavailable")
	}
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		return "", err
	}
	return abs + ".stickers", nil
}

func (s *Server) readStickerIndexLocked(root string) (stickerIndexFile, error) {
	idxPath := filepath.Join(root, "index.json")
	raw, err := os.ReadFile(idxPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return stickerIndexFile{Version: 1, Stickers: []LocalSticker{}}, nil
		}
		return stickerIndexFile{}, err
	}
	var idx stickerIndexFile
	if err := json.Unmarshal(raw, &idx); err != nil {
		return stickerIndexFile{Version: 1, Stickers: []LocalSticker{}}, nil
	}
	if idx.Stickers == nil {
		idx.Stickers = []LocalSticker{}
	}
	for i := range idx.Stickers {
		idx.Stickers[i].URL = fmt.Sprintf("/api/v1/stickers/%s/file", url.PathEscape(idx.Stickers[i].ID))
	}
	return idx, nil
}

func (s *Server) writeStickerIndexLocked(root string, idx stickerIndexFile) error {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	idx.Version = 1
	if idx.Stickers == nil {
		idx.Stickers = []LocalSticker{}
	}
	raw, err := json.MarshalIndent(idx, "", "  ")
	if err != nil {
		return err
	}
	tmpPath := filepath.Join(root, fmt.Sprintf("index.%s.tmp", uuid.NewString()))
	if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
		return err
	}
	if err := procutil.RenameWithRetry(tmpPath, filepath.Join(root, "index.json")); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	return nil
}

func stickerFilePath(root string, st LocalSticker) string {
	ext := stickerExtForMIME(st.MimeType)
	if ext == "" {
		ext = st.Ext
	}
	return filepath.Join(root, "files", st.SHA256+ext)
}

func sanitizeStickerName(raw string) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned != "" {
		base := filepath.Base(strings.ReplaceAll(cleaned, "\\", "/"))
		ext := filepath.Ext(base)
		cleaned = strings.TrimSpace(strings.TrimSuffix(base, ext))
	}
	cleaned = sanitizeCrossPlatformFileName(cleaned, "表情", 40)
	return cleaned
}

// ingestStickerReader validates sniffed MIME & size, writes deduplicated bytes, and returns the saved sticker.
func (s *Server) ingestStickerReader(r io.Reader, rawName string) (LocalSticker, bool, int, error) {
	root, err := s.stickersRootDir()
	if err != nil {
		return LocalSticker{}, false, http.StatusServiceUnavailable, err
	}
	data, err := io.ReadAll(io.LimitReader(r, maxStickerBytes+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return LocalSticker{}, false, http.StatusRequestEntityTooLarge, errors.New("表情包不能超过 5 MB")
		}
		return LocalSticker{}, false, http.StatusBadRequest, errors.New("读取表情图片失败")
	}
	if len(data) == 0 {
		return LocalSticker{}, false, http.StatusBadRequest, errors.New("图片内容为空")
	}
	if len(data) > maxStickerBytes {
		return LocalSticker{}, false, http.StatusRequestEntityTooLarge, errors.New("表情包不能超过 5 MB")
	}

	sniffed := parseBaseMediaType(http.DetectContentType(data))
	if !isSafeStickerMIME(sniffed) {
		return LocalSticker{}, false, http.StatusBadRequest, errors.New("仅支持 PNG、JPG、GIF、WebP 格式的表情包")
	}
	ext := stickerExtForMIME(sniffed)
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])

	s.stickersMu.Lock()
	defer s.stickersMu.Unlock()

	idx, err := s.readStickerIndexLocked(root)
	if err != nil {
		return LocalSticker{}, false, http.StatusInternalServerError, errors.New("读取表情收藏失败")
	}
	for _, existing := range idx.Stickers {
		if strings.EqualFold(existing.SHA256, digest) {
			return existing, true, http.StatusOK, nil
		}
	}
	if len(idx.Stickers) >= maxStickerCount {
		return LocalSticker{}, false, http.StatusBadRequest, fmt.Errorf("最多收藏 %d 个表情包，请先清理不常用的", maxStickerCount)
	}

	filesDir := filepath.Join(root, "files")
	if err := os.MkdirAll(filesDir, 0o700); err != nil {
		return LocalSticker{}, false, http.StatusInternalServerError, errors.New("创建表情存储目录失败")
	}
	destPath := filepath.Join(filesDir, digest+ext)
	if _, statErr := os.Stat(destPath); errors.Is(statErr, os.ErrNotExist) {
		tmpFile := destPath + "." + uuid.NewString() + ".tmp"
		if err := os.WriteFile(tmpFile, data, 0o600); err != nil {
			status, safeErr := sanitizeStorageWriteError(err, "保存表情图片失败")
			return LocalSticker{}, false, status, safeErr
		}
		if err := procutil.RenameWithRetry(tmpFile, destPath); err != nil {
			_ = procutil.Remove(tmpFile)
			status, safeErr := sanitizeStorageWriteError(err, "保存表情图片失败")
			return LocalSticker{}, false, status, safeErr
		}
	}

	id := "st_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16]
	st := LocalSticker{
		ID:        id,
		Name:      sanitizeStickerName(rawName),
		MimeType:  sniffed,
		Size:      int64(len(data)),
		SHA256:    digest,
		Ext:       ext,
		URL:       fmt.Sprintf("/api/v1/stickers/%s/file", url.PathEscape(id)),
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
	}
	idx.Stickers = append([]LocalSticker{st}, idx.Stickers...)
	if err := s.writeStickerIndexLocked(root, idx); err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "保存表情索引失败")
		return LocalSticker{}, false, status, safeErr
	}
	return st, false, http.StatusCreated, nil
}

func (s *Server) handleListStickers(w http.ResponseWriter, r *http.Request) {
	root, err := s.stickersRootDir()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"stickers": []LocalSticker{}})
		return
	}
	s.stickersMu.Lock()
	idx, err := s.readStickerIndexLocked(root)
	s.stickersMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to list stickers"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"stickers": idx.Stickers})
}

func (s *Server) handleUploadSticker(w http.ResponseWriter, r *http.Request) {
	maxBytes := int64(maxStickerBytes)
	if relay.IsRelayOnlyTunnel(r.Context()) && relay.MaxTunnelRawMediaBytes < maxBytes {
		maxBytes = relay.MaxTunnelRawMediaBytes
	}
	r.Body = http.MaxBytesReader(unwrapResponseWriter(w), r.Body, maxBytes+256*1024)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("表情包不能超过 5 MB"))
			return
		}
		writeErr(w, http.StatusBadRequest, errors.New("无效的上传请求"))
		return
	}
	if r.MultipartForm != nil {
		defer func() { _ = r.MultipartForm.RemoveAll() }()
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("missing multipart field 'file'"))
		return
	}
	defer file.Close()

	rawName := strings.TrimSpace(r.FormValue("name"))
	if rawName == "" {
		rawName = header.Filename
	}
	st, duplicate, status, err := s.ingestStickerReader(file, rawName)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	writeJSON(w, status, map[string]any{"sticker": st, "duplicate": duplicate})
}

// handleSaveStickerFromAttachment saves an existing chat attachment or group file into local favorites.
// Only strictly allowlisted attachment/group-file API URLs are resolved — arbitrary host paths are never accepted.
func (s *Server) handleSaveStickerFromAttachment(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL  string `json:"url"`
		Name string `json:"name"`
	}
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	srcPath, fallbackName, status, err := s.resolveStickerSourceFromAPIURL(r, body.URL)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	f, err := os.Open(srcPath)
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("附件文件不存在或已清理"))
		return
	}
	defer f.Close()

	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = fallbackName
	}
	st, duplicate, ingStatus, err := s.ingestStickerReader(f, name)
	if err != nil {
		writeErr(w, ingStatus, err)
		return
	}
	writeJSON(w, ingStatus, map[string]any{"sticker": st, "duplicate": duplicate})
}

func (s *Server) resolveStickerSourceFromAPIURL(r *http.Request, rawURL string) (string, string, int, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", "", http.StatusBadRequest, errors.New("缺少附件地址")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "" || u.Host != "" {
		return "", "", http.StatusBadRequest, errors.New("不支持的图片来源地址")
	}
	cleanPath := path.Clean(u.Path)
	segs := strings.Split(strings.TrimPrefix(cleanPath, "/"), "/")

	// Case 1: /api/v1/topics/{topicId}/attachments/{attId}
	if len(segs) == 6 && segs[0] == "api" && segs[1] == "v1" && segs[2] == "topics" && segs[4] == "attachments" {
		if s.engine == nil {
			return "", "", http.StatusServiceUnavailable, errors.New("attachment storage unavailable")
		}
		topicID, err1 := url.PathUnescape(segs[3])
		attID, err2 := url.PathUnescape(segs[5])
		if err1 != nil || err2 != nil || !isSafeAttachmentID(attID) {
			return "", "", http.StatusBadRequest, errors.New("invalid attachment reference")
		}
		if _, err := s.store.GetTopic(r.Context(), topicID); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return "", "", http.StatusNotFound, err
			}
			return "", "", http.StatusInternalServerError, err
		}
		dir, err := s.engine.TopicAttachmentsDir(topicID)
		if err != nil {
			return "", "", http.StatusNotFound, errors.New("attachments unavailable")
		}
		fp, origName, err := findAttachmentInDir(dir, attID)
		if err != nil || fp == "" {
			return "", "", http.StatusNotFound, errors.New("附件不存在")
		}
		return fp, origName, 0, nil
	}

	// Case 2: /api/v1/attachments/{attId} (staging)
	if len(segs) == 4 && segs[0] == "api" && segs[1] == "v1" && segs[2] == "attachments" {
		if s.engine == nil {
			return "", "", http.StatusServiceUnavailable, errors.New("attachment storage unavailable")
		}
		attID, err1 := url.PathUnescape(segs[3])
		if err1 != nil || !isSafeAttachmentID(attID) {
			return "", "", http.StatusBadRequest, errors.New("invalid attachment id")
		}
		dir, err := s.engine.StagingAttachmentsDir()
		if err != nil {
			return "", "", http.StatusNotFound, errors.New("attachments unavailable")
		}
		fp, origName, err := findAttachmentInDir(dir, attID)
		if err != nil || fp == "" {
			return "", "", http.StatusNotFound, errors.New("附件不存在")
		}
		return fp, origName, 0, nil
	}

	// Case 3: /api/v1/groups/{groupId}/files/{fileId}
	if len(segs) == 6 && segs[0] == "api" && segs[1] == "v1" && segs[2] == "groups" && segs[4] == "files" {
		if s.groupsManager() == nil {
			return "", "", http.StatusServiceUnavailable, errors.New("cat groups unavailable")
		}
		groupID, err1 := url.PathUnescape(segs[3])
		fileID, err2 := url.PathUnescape(segs[5])
		if err1 != nil || err2 != nil || !friends.IsSafeGroupIdentifier(groupID) || !friends.IsSafeGroupIdentifier(fileID) {
			return "", "", http.StatusBadRequest, friends.ErrInvalidGroupIdentifier
		}
		att, err := s.groupsManager().DownloadGroupFile(r.Context(), groupID, fileID)
		if err != nil {
			return "", "", http.StatusNotFound, err
		}
		return att.Path, att.Name, 0, nil
	}

	return "", "", http.StatusBadRequest, errors.New("仅支持收藏对话内的图片或表情")
}

// resolveThemeSourceBytes resolves an internal work version raw URL or attachment API URL
// to its file bytes (bounded by plugins.ThemeUploadLimit). Never accepts arbitrary paths.
func (s *Server) resolveThemeSourceBytes(r *http.Request, rawURL string) ([]byte, int, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, http.StatusBadRequest, errors.New("缺少主题来源地址")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "" || u.Host != "" {
		return nil, http.StatusBadRequest, errors.New("不支持的主题来源地址")
	}
	cleanPath := path.Clean(u.Path)
	segs := strings.Split(strings.TrimPrefix(cleanPath, "/"), "/")

	var filePath string
	if len(segs) == 7 && segs[0] == "api" && segs[1] == "v1" && segs[2] == "works" && segs[4] == "versions" && segs[6] == "raw" {
		worksRoot, werr := s.engineWorksRoot()
		if werr != nil {
			return nil, http.StatusServiceUnavailable, werr
		}
		workID, err1 := url.PathUnescape(segs[3])
		verStr, err2 := url.PathUnescape(segs[5])
		verNum, err3 := strconv.Atoi(strings.TrimSpace(verStr))
		if err1 != nil || err2 != nil || err3 != nil || verNum <= 0 {
			return nil, http.StatusBadRequest, errors.New("无效的作品版本地址")
		}
		_, ver, st, rerr := s.resolveWorkVersionByID(r.Context(), workID, verNum)
		if rerr != nil {
			return nil, st, rerr
		}
		if len(ver.Items) > 0 {
			return nil, http.StatusUnprocessableEntity, errors.New("需要单个 ZIP 主题包")
		}
		resolved, rerr := procutil.ResolveWithinRoot(worksRoot, ver.StorageRelPath, procutil.ResolveRootOptions{RequireExisting: true})
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				return nil, http.StatusNotFound, errors.New("作品文件不存在")
			}
			return nil, http.StatusForbidden, errors.New("无效的作品路径")
		}
		filePath = resolved
	} else {
		fp, _, st, rerr := s.resolveStickerSourceFromAPIURL(r, rawURL)
		if rerr != nil {
			return nil, st, rerr
		}
		filePath = fp
	}

	f, err := os.Open(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, http.StatusNotFound, errors.New("文件不存在")
		}
		return nil, http.StatusInternalServerError, err
	}
	defer f.Close()
	if info, serr := f.Stat(); serr == nil && info.Size() > plugins.ThemeUploadLimit {
		return nil, http.StatusRequestEntityTooLarge, plugins.ErrThemeSize
	}
	data, err := io.ReadAll(io.LimitReader(f, plugins.ThemeUploadLimit+1))
	if err != nil {
		return nil, http.StatusInternalServerError, err
	}
	if len(data) > plugins.ThemeUploadLimit {
		return nil, http.StatusRequestEntityTooLarge, plugins.ErrThemeSize
	}
	return data, 0, nil
}

func (s *Server) handleGetStickerFile(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if !isSafeStickerID(id) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid sticker id"))
		return
	}
	root, err := s.stickersRootDir()
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("sticker not found"))
		return
	}
	s.stickersMu.Lock()
	idx, err := s.readStickerIndexLocked(root)
	s.stickersMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to load sticker"))
		return
	}
	var found *LocalSticker
	for i := range idx.Stickers {
		if idx.Stickers[i].ID == id {
			found = &idx.Stickers[i]
			break
		}
	}
	if found == nil {
		writeErr(w, http.StatusNotFound, errors.New("sticker not found"))
		return
	}
	fp := stickerFilePath(root, *found)
	f, err := os.Open(fp)
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("sticker file missing"))
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		writeErr(w, http.StatusNotFound, errors.New("sticker file missing"))
		return
	}

	head := make([]byte, 512)
	n, _ := f.Read(head)
	_, _ = f.Seek(0, io.SeekStart)
	sniffed := parseBaseMediaType(http.DetectContentType(head[:n]))
	if !isSafeStickerMIME(sniffed) {
		writeErr(w, http.StatusForbidden, errors.New("invalid sticker image"))
		return
	}

	w.Header().Set("Content-Type", sniffed)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeContent(w, r, found.Name+found.Ext, info.ModTime(), f)
}

// handleAttachSticker copies a favorite sticker into the topic/staging attachment directory
// with the stk_ prefix so the standard message-send pipeline (local, daily, or E2EE group)
// handles delivery, queuing, and cross-client compatibility uniformly.
func (s *Server) handleAttachSticker(w http.ResponseWriter, r *http.Request) {
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if !isSafeStickerID(id) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid sticker id"))
		return
	}
	var body struct {
		TopicID string `json:"topicId"`
	}
	if r.Body != nil {
		if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil && !errors.Is(err, io.EOF) {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
	}
	root, err := s.stickersRootDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	s.stickersMu.Lock()
	idx, err := s.readStickerIndexLocked(root)
	s.stickersMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to read sticker index"))
		return
	}
	var found *LocalSticker
	for i := range idx.Stickers {
		if idx.Stickers[i].ID == id {
			found = &idx.Stickers[i]
			break
		}
	}
	if found == nil {
		writeErr(w, http.StatusNotFound, errors.New("sticker not found"))
		return
	}

	resolvedTopicID, targetDir, status, err := s.resolveAttachmentUploadDir(r.Context(), body.TopicID)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	topicID := resolvedTopicID
	src, err := os.Open(stickerFilePath(root, *found))
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("sticker file missing"))
		return
	}
	defer src.Close()

	ext := stickerExtForMIME(found.MimeType)
	if ext == "" {
		ext = found.Ext
	}
	origName := sanitizeAttachmentName(found.Name + ext)
	attID := stickerAttachmentIDPrefix + uuid.NewString()
	destPath := filepath.Join(targetDir, attID+"__"+origName)
	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		st, safeErr := sanitizeStorageWriteError(err, "failed to attach sticker")
		writeErr(w, st, safeErr)
		return
	}
	_, copyErr := io.Copy(out, io.LimitReader(src, maxStickerBytes+1))
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil {
		_ = procutil.Remove(destPath)
		writeErr(w, http.StatusInternalServerError, errors.New("failed to attach sticker"))
		return
	}
	att := inspectAttachmentFile(attID, origName, destPath, topicID)
	writeJSON(w, http.StatusCreated, att)
}

func (s *Server) handlePinSticker(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if !isSafeStickerID(id) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid sticker id"))
		return
	}
	root, err := s.stickersRootDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	s.stickersMu.Lock()
	defer s.stickersMu.Unlock()
	idx, err := s.readStickerIndexLocked(root)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to read stickers"))
		return
	}
	pos := -1
	for i := range idx.Stickers {
		if idx.Stickers[i].ID == id {
			pos = i
			break
		}
	}
	if pos < 0 {
		writeErr(w, http.StatusNotFound, errors.New("sticker not found"))
		return
	}
	if pos > 0 {
		item := idx.Stickers[pos]
		copy(idx.Stickers[1:pos+1], idx.Stickers[0:pos])
		idx.Stickers[0] = item
		if err := s.writeStickerIndexLocked(root, idx); err != nil {
			writeErr(w, http.StatusInternalServerError, errors.New("failed to reorder stickers"))
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"stickers": idx.Stickers})
}

func (s *Server) handleDeleteSticker(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if !isSafeStickerID(id) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid sticker id"))
		return
	}
	root, err := s.stickersRootDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	s.stickersMu.Lock()
	defer s.stickersMu.Unlock()
	idx, err := s.readStickerIndexLocked(root)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to read stickers"))
		return
	}
	pos := -1
	for i := range idx.Stickers {
		if idx.Stickers[i].ID == id {
			pos = i
			break
		}
	}
	if pos < 0 {
		writeErr(w, http.StatusNotFound, errors.New("sticker not found"))
		return
	}
	removed := idx.Stickers[pos]
	idx.Stickers = append(idx.Stickers[:pos], idx.Stickers[pos+1:]...)
	if err := s.writeStickerIndexLocked(root, idx); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("failed to delete sticker"))
		return
	}
	stillReferenced := false
	for _, st := range idx.Stickers {
		if strings.EqualFold(st.SHA256, removed.SHA256) {
			stillReferenced = true
			break
		}
	}
	if !stillReferenced {
		_ = procutil.Remove(stickerFilePath(root, removed))
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "stickers": idx.Stickers})
}
