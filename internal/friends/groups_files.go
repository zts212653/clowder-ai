package friends

import (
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
	safeName := SanitizeFileName(displayName)
	if strings.TrimSpace(displayName) == "" {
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

	// 1) Try unlimited direct LAN streaming push first when every remote room member is a
	// reachable LAN friend (especially 1v1 friend chats on the same LAN / Tailscale).
	maxPlain := probeRelayMaxFileBytes(ctx, m.hubHTTPClient(base, 2*time.Second), base)
	srcInfo, statErr := os.Stat(realPath)
	if statErr != nil {
		return GroupFileRef{}, statErr
	}
	if !srcInfo.Mode().IsRegular() {
		return GroupFileRef{}, errors.New("仅支持发送普通文件")
	}
	exceedsRelay := maxPlain > 0 && srcInfo.Size() > maxPlain

	if ref, ok, lanErr := m.tryUploadGroupFileOverLAN(ctx, g, realPath, safeName, mimeType, isImage, isText, expectedPlainSHA256); ok {
		return ref, nil
	} else if lanErr != nil && strings.Contains(lanErr.Error(), "已变更") {
		return GroupFileRef{}, lanErr
	} else if exceedsRelay {
		return GroupFileRef{}, fmt.Errorf("%w（%q 大小 %.1f MiB，超过中继 %d MiB 上限，需要对方在线且处于同一局域网直连）",
			ErrDirectLANRequired, safeName, float64(srcInfo.Size())/(1024*1024), maxPlain>>20)
	}

	// 2) Fallback to encrypted hub blob storage (supports offline delivery within relay cap).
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
	var srcReader io.Reader = src
	if maxPlain > 0 {
		srcReader = io.LimitReader(src, maxPlain+1)
	}
	var encRes EncryptedFileResult
	if useV2 {
		encRes, err = EncryptFileStream(srcReader, tmpEnc)
	} else {
		encRes, err = EncryptFileStreamV1(srcReader, tmpEnc)
	}
	if err != nil {
		return GroupFileRef{}, err
	}
	if maxPlain > 0 {
		maxCipher := CGF1CipherSize(maxPlain)
		if useV2 {
			maxCipher = CGF2CipherSize(maxPlain)
		}
		if encRes.PlainSize > maxPlain || (maxCipher > 0 && encRes.CipherSize > maxCipher) {
			return GroupFileRef{}, relay.ErrRoomFileTooLarge
		}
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
	var meta relay.RoomFileMeta
	if _, err := relay.ReadRelayJSONResponse(http.MethodPost, reqPath, resp, 1<<20, &meta); err != nil {
		return GroupFileRef{}, err
	}
	if !IsSafeGroupIdentifier(meta.FileID) {
		return GroupFileRef{}, ErrInvalidGroupIdentifier
	}

	ref := GroupFileRef{
		FileID:     strings.TrimSpace(meta.FileID),
		Transport:  PeerFileTransportRelay,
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

func (m *GroupManager) remoteRoomMemberDeviceIDs(ctx context.Context, g store.CatGroup) []string {
	myID := m.myDeviceID()
	seen := make(map[string]struct{})
	var peers []string
	add := func(devID string) {
		d := strings.TrimSpace(devID)
		if d == "" || d == myID {
			return
		}
		if _, dup := seen[d]; dup {
			return
		}
		seen[d] = struct{}{}
		peers = append(peers, d)
	}
	var resp struct {
		Members []relay.RoomMemberRecord `json:"members"`
	}
	qctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	err := m.doHubJSON(qctx, g.HubURL, http.MethodGet, "/relay/rooms/"+url.PathEscape(g.ID)+"/members", nil, &resp)
	cancel()
	if err == nil && len(resp.Members) > 0 {
		for _, mem := range resp.Members {
			add(mem.DeviceID)
		}
		return peers
	}
	for _, mem := range m.resolvedMembers(ctx, g) {
		add(mem.DeviceID)
	}
	return peers
}

func (m *GroupManager) tryUploadGroupFileOverLAN(
	ctx context.Context,
	g store.CatGroup,
	realPath, safeName, mimeType string,
	isImage, isText bool,
	expectedPlainSHA256 string,
) (GroupFileRef, bool, error) {
	m.mu.RLock()
	lanMgr := m.lanMgr
	m.mu.RUnlock()
	if lanMgr == nil {
		return GroupFileRef{}, false, nil
	}
	peers := m.remoteRoomMemberDeviceIDs(ctx, g)
	if len(peers) == 0 {
		return GroupFileRef{}, false, nil
	}
	rawID, err := relay.RandomBytes(12)
	if err != nil {
		return GroupFileRef{}, false, err
	}
	fileID := "gl_" + relay.B64U(rawID)
	pushed, err := lanMgr.PushGroupFileOverLAN(ctx, peers, g.ID, fileID, realPath, safeName, expectedPlainSHA256)
	if err != nil {
		return GroupFileRef{}, false, err
	}
	ref := GroupFileRef{
		FileID:     fileID,
		Transport:  PeerFileTransportLAN,
		Name:       safeName,
		MimeType:   mimeType,
		Size:       pushed.Size,
		SHA256:     pushed.SHA256,
		FileKeyB64: pushed.FileKeyB64,
		NonceB64:   pushed.NonceB64,
		IsImage:    isImage,
		IsText:     isText,
		LocalPath:  realPath,
	}
	if g.TopicID != "" {
		// Mirror locally (hard-link first for zero extra disk usage) so the sender's own
		// preview hits the local group cache without ever touching the relay.
		if destPath, perr := m.localFilePath(g.TopicID, fileID, safeName); perr == nil {
			_ = cacheGroupFileLocally(realPath, destPath)
		}
		m.saveFileRefs(g.TopicID, []GroupFileRef{ref})
	}
	return ref, true, nil
}

func cacheGroupFileLocally(srcPath, destPath string) error {
	if err := os.MkdirAll(filepath.Dir(destPath), 0o700); err != nil {
		return err
	}
	if _, err := os.Stat(destPath); err == nil {
		return nil
	}
	if err := os.Link(srcPath, destPath); err == nil {
		return nil
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()
	tmpPath := destPath + ".cp.tmp"
	dst, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(dst, src)
	closeErr := dst.Close()
	if copyErr != nil || closeErr != nil {
		_ = procutil.Remove(tmpPath)
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	}
	if err := procutil.RenameWithRetry(tmpPath, destPath); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	return nil
}

func (m *GroupManager) isSenderMemberOfGroup(ctx context.Context, g store.CatGroup, senderDeviceID string) bool {
	if members, err := m.store.ListCatGroupMembers(ctx, g.ID); err == nil {
		for _, mem := range members {
			if strings.TrimSpace(mem.DeviceID) == senderDeviceID {
				return true
			}
		}
	}
	for _, devID := range m.remoteRoomMemberDeviceIDs(ctx, g) {
		if devID == senderDeviceID {
			return true
		}
	}
	return false
}

// receiveLANGroupFile decrypts and saves an incoming direct-LAN group file straight into the
// group's sandboxed attachment cache directory so subsequent room message rendering hits disk locally.
func (m *GroupManager) receiveLANGroupFile(
	ctx context.Context,
	senderDeviceID, groupID string,
	ref PeerFileRef,
	stream *lanBundleStream,
) error {
	if !IsSafeGroupIdentifier(groupID) || !IsSafeGroupIdentifier(ref.FileID) {
		return ErrInvalidGroupIdentifier
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return err
	}
	if !m.isSenderMemberOfGroup(ctx, g, senderDeviceID) {
		return ErrFriendFileForbidden
	}
	topicID := strings.TrimSpace(g.TopicID)
	if topicID == "" {
		m.mu.RLock()
		ensureFn := m.ensureTopicFn
		m.mu.RUnlock()
		if ensureFn == nil {
			return errors.New("group topic missing")
		}
		tp, terr := ensureFn(ctx, g.ID, g.Name)
		if terr != nil || strings.TrimSpace(tp.ID) == "" {
			if terr != nil {
				return terr
			}
			return errors.New("group topic missing")
		}
		topicID = tp.ID
		_, _ = m.store.UpdateCatGroupTopicID(ctx, g.ID, topicID)
	}
	destPath, err := m.localFilePath(topicID, ref.FileID, ref.Name)
	if err != nil {
		return err
	}
	if _, err := os.Stat(destPath); err == nil {
		return errors.New("group file already exists")
	}
	if err := os.MkdirAll(filepath.Dir(destPath), 0o700); err != nil {
		return err
	}
	if _, err := stream.materializeNext(ref, destPath); err != nil {
		return err
	}
	if err := stream.verifyComplete(); err != nil {
		_ = procutil.Remove(destPath)
		return err
	}
	return nil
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

	if strings.EqualFold(strings.TrimSpace(ref.Transport), PeerFileTransportLAN) {
		return store.Attachment{}, errors.New("该文件经局域网直传，本地缓存文件已清理")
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
	body, errRaw, err := relay.InspectRelayStream(http.MethodGet, reqPath, resp)
	if err != nil {
		return store.Attachment{}, err
	}
	if body == nil {
		if resp.StatusCode == http.StatusNotFound {
			return store.Attachment{}, errors.New("该群文件已过期或已清理")
		}
		return store.Attachment{}, fmt.Errorf("下载群文件失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(errRaw)))
	}

	if err := os.MkdirAll(filepath.Dir(destPath), 0o700); err != nil {
		return store.Attachment{}, err
	}
	tmpPath := destPath + ".dl.tmp"
	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return store.Attachment{}, err
	}
	plainBytes, decErr := DecryptFileStream(body, outFile, ref.FileKeyB64, ref.NonceB64, ref.SHA256)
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
