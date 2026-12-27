package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const fileTransferTimeout = 60 * time.Second

// Read current membership for each upload, including invitations issued by this device.
func (m *GroupManager) groupSupportsV2Files(ctx context.Context, g store.CatGroup) bool {
	var resp struct {
		Members []relay.RoomMemberRecord `json:"members"`
	}
	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := m.doHubJSON(qctx, g.HubURL, http.MethodGet, "/relay/rooms/"+url.PathEscape(g.ID)+"/members", nil, &resp); err != nil || len(resp.Members) < 2 {
		return false
	}
	for _, mem := range resp.Members {
		if mem.ProtoVer < relay.RelayProtoVersion {
			return false
		}
	}
	return true
}

// UploadGroupFile streams a local file through AES-256-GCM encryption and uploads the opaque
// ciphertext blob to the group's relay hub, returning the E2EE reference for message embedding.
func (m *GroupManager) UploadGroupFile(ctx context.Context, groupID, localPath, displayName, mimeType string) (GroupFileRef, error) {
	return m.UploadGroupFileWithSHA256(ctx, groupID, localPath, displayName, mimeType, "")
}

// UploadGroupFileWithSHA256 streams a local file through AES-256-GCM encryption and, when
// expectedPlainSHA256 is non-empty, verifies the plaintext digest computed during encryption
// before sending any network request to the hub.
func (m *GroupManager) UploadGroupFileWithSHA256(ctx context.Context, groupID, localPath, displayName, mimeType, expectedPlainSHA256 string) (GroupFileRef, error) {
	if !IsSafeGroupIdentifier(groupID) {
		return GroupFileRef{}, ErrInvalidGroupIdentifier
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return GroupFileRef{}, err
	}
	if !IsSafeGroupIdentifier(g.ID) {
		return GroupFileRef{}, ErrInvalidGroupIdentifier
	}
	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return GroupFileRef{}, errors.New("relay identity unavailable")
	}
	base, err := m.validateHubURL(g.HubURL)
	if err != nil {
		return GroupFileRef{}, err
	}

	realPath, err := m.ValidateUploadPath(localPath)
	if err != nil {
		return GroupFileRef{}, err
	}

	src, err := os.Open(realPath)
	if err != nil {
		return GroupFileRef{}, err
	}
	defer src.Close()

	// Encrypt into a temporary file so we know exact ciphertext digest before streaming upload.
	tmpEnc, err := os.CreateTemp("", "clowder-gfile-*.enc")
	if err != nil {
		return GroupFileRef{}, err
	}
	tmpPath := tmpEnc.Name()
	defer func() {
		_ = tmpEnc.Close()
		_ = procutil.Remove(tmpPath)
	}()

	useV2 := m.groupSupportsV2Files(ctx, g)
	var encRes EncryptedFileResult
	if useV2 {
		encRes, err = EncryptFileStream(src, tmpEnc)
	} else {
		encRes, err = EncryptFileStreamV1(src, tmpEnc)
	}
	if err != nil {
		return GroupFileRef{}, err
	}
	maxCipher := int64(relay.DefaultMaxRoomFileBytes)
	if useV2 {
		maxCipher = relay.MaxPeerCipherBytes
	}
	if encRes.PlainSize > relay.DefaultMaxRoomFileBytes || encRes.CipherSize > maxCipher {
		return GroupFileRef{}, relay.ErrRoomFileTooLarge
	}
	if want := strings.TrimSpace(expectedPlainSHA256); want != "" && !strings.EqualFold(encRes.PlainSHA256, want) {
		return GroupFileRef{}, errors.New("待发附件内容已变更，请重新提交审批")
	}
	if _, err := tmpEnc.Seek(0, io.SeekStart); err != nil {
		return GroupFileRef{}, err
	}

	uploadCtx, cancel := context.WithTimeout(ctx, fileTransferTimeout)
	defer cancel()
	reqPath := "/relay/rooms/" + url.PathEscape(g.ID) + "/files"
	req, err := http.NewRequestWithContext(uploadCtx, http.MethodPost, base+reqPath, tmpEnc)
	if err != nil {
		return GroupFileRef{}, err
	}
	req.ContentLength = encRes.CipherSize
	req.Header.Set("Content-Type", "application/octet-stream")
	m.attachHubAuth(req, base)
	if err := relay.SignRoomRequest(req, m.relayMgr.Identity(), encRes.CipherHash); err != nil {
		return GroupFileRef{}, err
	}

	client := m.hubHTTPClient(base, fileTransferTimeout)
	resp, err := client.Do(req)
	if err != nil {
		return GroupFileRef{}, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return GroupFileRef{}, fmt.Errorf("上传群文件失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var meta relay.RoomFileMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return GroupFileRef{}, err
	}
	if !IsSafeGroupIdentifier(meta.FileID) {
		return GroupFileRef{}, ErrInvalidGroupIdentifier
	}

	safeName := SanitizeFileName(displayName)
	if displayName == "" {
		safeName = SanitizeFileName(filepath.Base(realPath))
	}
	if strings.TrimSpace(mimeType) == "" {
		mimeType = mime.TypeByExtension(strings.ToLower(filepath.Ext(safeName)))
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
	}
	isImage := IsSafeGroupImageMIME(mimeType)
	isText := strings.HasPrefix(strings.ToLower(mimeType), "text/") ||
		strings.Contains(strings.ToLower(mimeType), "json") ||
		strings.Contains(strings.ToLower(mimeType), "xml")

	ref := GroupFileRef{
		FileID:     strings.TrimSpace(meta.FileID),
		Name:       safeName,
		MimeType:   mimeType,
		Size:       encRes.PlainSize,
		SHA256:     encRes.PlainSHA256,
		FileKeyB64: encRes.FileKeyB64,
		NonceB64:   encRes.NonceB64,
		IsImage:    isImage,
		IsText:     isText,
		LocalPath:  realPath,
	}
	if g.TopicID != "" {
		m.saveFileRefs(g.TopicID, []GroupFileRef{ref})
	}
	return ref, nil
}

// DownloadGroupFile lazily downloads and decrypts a group file into the group's sandboxed
// attachment directory, returning a ready-to-use store.Attachment with local path and preview URL.
func (m *GroupManager) DownloadGroupFile(ctx context.Context, groupID, fileID string) (store.Attachment, error) {
	if !IsSafeGroupIdentifier(groupID) || !IsSafeGroupIdentifier(fileID) {
		return store.Attachment{}, ErrInvalidGroupIdentifier
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return store.Attachment{}, err
	}
	if !IsSafeGroupIdentifier(g.ID) {
		return store.Attachment{}, ErrInvalidGroupIdentifier
	}
	if g.TopicID == "" {
		return store.Attachment{}, errors.New("group topic missing")
	}
	ref, ok := m.lookupFileRef(g.TopicID, fileID)
	if !ok {
		return store.Attachment{}, errors.New("未找到该群文件的密钥记录")
	}
	destPath, err := m.localFilePath(g.TopicID, ref.FileID, ref.Name)
	if err != nil {
		return store.Attachment{}, err
	}
	attURL := fmt.Sprintf("/api/v1/groups/%s/files/%s", url.PathEscape(g.ID), url.PathEscape(ref.FileID))
	safeIsImage := ref.IsImage && IsSafeGroupImageMIME(ref.MimeType)

	// Cache hit: already downloaded & verified on disk.
	if info, serr := os.Stat(destPath); serr == nil && info.Size() >= 0 {
		return store.Attachment{
			ID:        ref.FileID,
			Name:      ref.Name,
			MimeType:  ref.MimeType,
			Size:      info.Size(),
			Path:      destPath,
			IsImage:   safeIsImage,
			IsSticker: ref.IsSticker && safeIsImage,
			IsText:    ref.IsText,
			Lines:     ref.Lines,
			URL:       attURL,
		}, nil
	}

	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return store.Attachment{}, errors.New("relay identity unavailable")
	}
	base, err := m.validateHubURL(g.HubURL)
	if err != nil {
		return store.Attachment{}, err
	}

	dlCtx, cancel := context.WithTimeout(ctx, fileTransferTimeout)
	defer cancel()
	reqPath := "/relay/rooms/" + url.PathEscape(g.ID) + "/files/" + url.PathEscape(ref.FileID)
	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, base+reqPath, nil)
	if err != nil {
		return store.Attachment{}, err
	}
	m.attachHubAuth(req, base)
	if err := relay.SignRoomRequest(req, m.relayMgr.Identity(), ""); err != nil {
		return store.Attachment{}, err
	}

	client := m.hubHTTPClient(base, fileTransferTimeout)
	resp, err := client.Do(req)
	if err != nil {
		return store.Attachment{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return store.Attachment{}, errors.New("该群文件已过期或已清理")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return store.Attachment{}, fmt.Errorf("下载群文件失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	if err := os.MkdirAll(filepath.Dir(destPath), 0o700); err != nil {
		return store.Attachment{}, err
	}
	tmpPath := destPath + ".dl.tmp"
	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return store.Attachment{}, err
	}
	plainBytes, decErr := DecryptFileStream(resp.Body, outFile, ref.FileKeyB64, ref.NonceB64, ref.SHA256)
	closeErr := outFile.Close()
	if decErr != nil || closeErr != nil {
		_ = procutil.Remove(tmpPath)
		if decErr != nil {
			return store.Attachment{}, decErr
		}
		return store.Attachment{}, closeErr
	}
	if err := procutil.RenameWithRetry(tmpPath, destPath); err != nil {
		_ = procutil.Remove(tmpPath)
		return store.Attachment{}, err
	}

	return store.Attachment{
		ID:        ref.FileID,
		Name:      ref.Name,
		MimeType:  ref.MimeType,
		Size:      plainBytes,
		Path:      destPath,
		IsImage:   safeIsImage,
		IsSticker: ref.IsSticker && safeIsImage,
		IsText:    ref.IsText,
		Lines:     ref.Lines,
		URL:       attURL,
	}, nil
}

// BuildLazyAttachment constructs the store.Attachment descriptor stored for a group file.
// Images auto-fetch and decrypt via GET /api/v1/groups/{id}/files/{fileId}; non-images download on demand.
func BuildLazyAttachment(groupID string, ref GroupFileRef) store.Attachment {
	safeIsImage := ref.IsImage && IsSafeGroupImageMIME(ref.MimeType)
	return store.Attachment{
		ID:        strings.TrimSpace(ref.FileID),
		Name:      SanitizeFileName(ref.Name),
		MimeType:  ref.MimeType,
		Size:      ref.Size,
		IsImage:   safeIsImage,
		IsSticker: ref.IsSticker && safeIsImage,
		IsText:    ref.IsText,
		Lines:     ref.Lines,
		URL:       fmt.Sprintf("/api/v1/groups/%s/files/%s", url.PathEscape(strings.TrimSpace(groupID)), url.PathEscape(strings.TrimSpace(ref.FileID))),
	}
}
