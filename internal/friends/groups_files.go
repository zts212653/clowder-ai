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

// UploadGroupFile streams a local file through AES-256-GCM encryption and delivers it either
// via unlimited direct LAN push (when all live members are authorized LAN friends) or the
// group's relay hub, returning the E2EE reference for message embedding.
func (m *GroupManager) UploadGroupFile(ctx context.Context, groupID, localPath, displayName, mimeType string, allowedMembers ...string) (GroupFileRef, error) {
	return m.UploadGroupFileWithSHA256(ctx, groupID, localPath, displayName, mimeType, "", allowedMembers...)
}

// UploadGroupFileWithSHA256 streams a local file through AES-256-GCM encryption and, when
// expectedPlainSHA256 is non-empty, verifies the plaintext digest before sending. When
// allowedMembers is non-empty, the live room roster must be a subset of allowedMembers before
// any LAN direct push or hub upload proceeds.
func (m *GroupManager) UploadGroupFileWithSHA256(ctx context.Context, groupID, localPath, displayName, mimeType, expectedPlainSHA256 string, allowedMembers ...string) (GroupFileRef, error) {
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

	if ref, ok, lanErr := m.tryUploadGroupFileOverLAN(ctx, g, realPath, safeName, mimeType, isImage, isText, expectedPlainSHA256, allowedMembers); ok {
		return ref, nil
	} else if errors.Is(lanErr, relay.ErrRoomMembersChanged) {
		return GroupFileRef{}, relay.ErrRoomMembersChanged
	} else if lanErr != nil && strings.Contains(lanErr.Error(), "已变更") {
		return GroupFileRef{}, lanErr
	} else if exceedsRelay {
		return GroupFileRef{}, fmt.Errorf("%w（%q 大小 %.1f MiB，超过中继 %d MiB 上限，需要对方在线且处于同一局域网直连）",
			ErrDirectLANRequired, safeName, float64(srcInfo.Size())/(1024*1024), maxPlain>>20)
	}
	if len(allowedMembers) > 0 && !m.VerifyRoomMembersSubset(ctx, g.ID, allowedMembers) {
		return GroupFileRef{}, relay.ErrRoomMembersChanged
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

// GroupFileLocalPath returns the sandboxed local attachment file path for a downloaded group file.
func GroupFileLocalPath(attachmentsDir, topicID, fileID, name string) (string, error) {
	base := strings.TrimSpace(attachmentsDir)
	topicID = strings.TrimSpace(topicID)
	fileID = strings.TrimSpace(fileID)
	if base == "" {
		return "", errors.New("attachments directory unavailable")
	}
	if !IsSafeIdentifier(topicID) || !IsSafeGroupIdentifier(fileID) {
		return "", ErrInvalidGroupIdentifier
	}
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	baseClean := filepath.Clean(baseAbs)
	topicDir := filepath.Clean(filepath.Join(baseClean, topicID))
	if !procutil.HasPathPrefix(topicDir, baseClean) || procutil.SamePath(topicDir, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	full := filepath.Clean(filepath.Join(topicDir, "gf_"+fileID+"_"+SanitizeFileName(name)))
	if !procutil.HasPathPrefix(full, topicDir) || procutil.SamePath(full, topicDir) || !procutil.HasPathPrefix(full, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	return full, nil
}

// ParseGroupFileURL extracts validated (groupID, fileID) from an attachment URL of the form
// "/api/v1/groups/{groupId}/files/{fileId}". Returns ("", "") for local topic/upload URLs.
func ParseGroupFileURL(rawURL string) (groupID, fileID string) {
	s := strings.TrimSpace(rawURL)
	if idx := strings.IndexByte(s, '?'); idx >= 0 {
		s = s[:idx]
	}
	const prefix = "/api/v1/groups/"
	if !strings.HasPrefix(s, prefix) {
		return "", ""
	}
	gidRaw, after, ok := strings.Cut(strings.TrimPrefix(s, prefix), "/files/")
	if !ok {
		return "", ""
	}
	fidRaw, _, _ := strings.Cut(after, "/")
	gid, err1 := url.PathUnescape(gidRaw)
	fid, err2 := url.PathUnescape(fidRaw)
	if err1 != nil || err2 != nil {
		return "", ""
	}
	gid, fid = strings.TrimSpace(gid), strings.TrimSpace(fid)
	if !IsSafeGroupIdentifier(gid) || !IsSafeGroupIdentifier(fid) {
		return "", ""
	}
	return gid, fid
}

// NamedTarget is a lightweight candidate descriptor for layered ID/name resolution.
type NamedTarget struct {
	ID          string
	DisplayName string
	ExactIDs    []string
	Names       []string
	AltNames    []string
}

func anyTargetStrMatch(list []string, target string, fold bool) bool {
	for _, s := range list {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		if (!fold && s == target) || (fold && strings.EqualFold(s, target)) {
			return true
		}
	}
	return false
}

// MatchNamedTarget resolves rawQuery against targets in four strict layers:
// exact ID/alias -> case-sensitive name -> case-insensitive name -> ID prefix / alt name.
// Returns a clear ambiguity error listing candidate IDs when a layer yields multiple matches.
func MatchNamedTarget(kind, rawQuery string, targets []NamedTarget, strictIDOnly bool) (NamedTarget, error) {
	q := strings.TrimSpace(rawQuery)
	if q == "" {
		return NamedTarget{}, fmt.Errorf("%s selector is required", kind)
	}
	normID := q
	if kind == "friend" {
		if devID, _, ok := NormalizeFriendID(q); ok {
			normID = devID
		}
	}
	qLower := strings.ToLower(q)
	passes := []func(NamedTarget) bool{
		func(t NamedTarget) bool {
			return strings.EqualFold(t.ID, q) || strings.EqualFold(t.ID, normID) ||
				anyTargetStrMatch(t.ExactIDs, q, true) || anyTargetStrMatch(t.ExactIDs, normID, true)
		},
	}
	if !strictIDOnly {
		passes = append(passes,
			func(t NamedTarget) bool { return anyTargetStrMatch(t.Names, q, false) },
			func(t NamedTarget) bool { return anyTargetStrMatch(t.Names, q, true) },
			func(t NamedTarget) bool {
				return strings.HasPrefix(strings.ToLower(t.ID), qLower) || anyTargetStrMatch(t.AltNames, q, true)
			},
		)
	}
	for _, match := range passes {
		var hits []NamedTarget
		for _, t := range targets {
			if match(t) {
				hits = append(hits, t)
			}
		}
		if len(hits) == 1 {
			return hits[0], nil
		}
		if len(hits) > 1 {
			parts := make([]string, len(hits))
			for i, h := range hits {
				if h.DisplayName != "" && h.DisplayName != h.ID {
					parts[i] = fmt.Sprintf("%s (%s)", h.ID, h.DisplayName)
				} else {
					parts[i] = h.ID
				}
			}
			return NamedTarget{}, fmt.Errorf("%s %q matches multiple %ss: %s (specify exact ID)", kind, q, kind, strings.Join(parts, ", "))
		}
	}
	return NamedTarget{}, fmt.Errorf("%s %q not found", kind, q)
}
