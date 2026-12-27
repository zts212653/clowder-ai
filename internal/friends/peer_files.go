package friends

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
)

// SetStorageDirs configures the protected data directory and exempt attachments/visuals directories
// used by ValidateUploadPath when sending files to friends.
func (m *Manager) SetStorageDirs(dataDir, attachmentsDir, visualsDir string) {
	m.mu.Lock()
	if strings.TrimSpace(dataDir) != "" {
		m.dataDir = strings.TrimSpace(dataDir)
	}
	m.attachmentsDir = strings.TrimSpace(attachmentsDir)
	m.visualsDir = strings.TrimSpace(visualsDir)
	m.mu.Unlock()
}

// DataDir returns the configured data directory for upload path security checks.
func (m *Manager) DataDir() string {
	m.mu.RLock()
	d := m.dataDir
	m.mu.RUnlock()
	return d
}

// AttachmentsDir returns the configured attachments root directory exempt from dataDir blocking.
func (m *Manager) AttachmentsDir() string {
	m.mu.RLock()
	d := m.attachmentsDir
	m.mu.RUnlock()
	return d
}

// VisualsDir returns the configured visuals root directory exempt from dataDir blocking.
func (m *Manager) VisualsDir() string {
	m.mu.RLock()
	d := m.visualsDir
	m.mu.RUnlock()
	return d
}

// ValidateUploadPath resolves localPath (following symlinks/junctions) and blocks sensitive
// credential/config directories using the same policy as Cat Groups.
func (m *Manager) ValidateUploadPath(localPath string) (string, error) {
	m.mu.RLock()
	dataDir, attDir, visDir := m.dataDir, m.attachmentsDir, m.visualsDir
	m.mu.RUnlock()
	return ValidateUploadPathWithDirs(localPath, dataDir, attDir, visDir)
}

type preparedPeerFile struct {
	ref        PeerFileRef
	cipherSize int64
	cipherHash string
	tmpPath    string
}

func cleanFilePaths(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		if p := strings.TrimSpace(raw); p != "" {
			out = append(out, p)
		}
	}
	return out
}

type lanBundleStreamKey struct{}

// lanBundleStream reads sequential [8B cipherLen][ciphertext] segments directly from a single
// POST /friends/v1/bundle request body into the destination topic attachment directory.
type lanBundleStream struct {
	mu       sync.Mutex
	r        io.Reader
	expected int
	consumed int
	eofOK    bool
}

func withLANBundleStream(ctx context.Context, s *lanBundleStream) context.Context {
	return context.WithValue(ctx, lanBundleStreamKey{}, s)
}

func lanBundleStreamFromContext(ctx context.Context) *lanBundleStream {
	if ctx == nil {
		return nil
	}
	s, _ := ctx.Value(lanBundleStreamKey{}).(*lanBundleStream)
	return s
}

func bindIncomingLANBundleStream(ctx context.Context, files []PeerFileRef, via TransportVia) error {
	stream := lanBundleStreamFromContext(ctx)
	if len(files) == 0 {
		if stream != nil {
			return errors.New("lan bundle requires files")
		}
		return nil
	}
	want := PeerFileTransportRelay
	if via == ViaLAN {
		if stream == nil {
			return errors.New("lan file requires bundle stream")
		}
		want = PeerFileTransportLAN
		stream.expected = len(files)
	}
	for _, ref := range files {
		if ref.Transport != want {
			return errors.New("file transport does not match delivery path")
		}
	}
	return nil
}

func (s *lanBundleStream) materializeNext(ref PeerFileRef, destPath string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.expected > 0 && s.consumed >= s.expected {
		return 0, ErrFriendFileNotFound
	}
	var lenBuf [8]byte
	if _, err := io.ReadFull(s.r, lenBuf[:]); err != nil {
		return 0, fmt.Errorf("read lan file header: %w", err)
	}
	cipherLen := binary.BigEndian.Uint64(lenBuf[:])
	if cipherLen == 0 {
		return 0, errors.New("empty lan file segment")
	}
	if cipherLen > uint64(relay.MaxPeerCipherBytes) {
		return 0, relay.ErrRoomFileTooLarge
	}
	lr := &io.LimitedReader{R: s.r, N: int64(cipherLen)}
	plainBytes, err := decryptPeerFile(lr, ref, destPath)
	if err != nil {
		return 0, err
	}
	if lr.N != 0 {
		_ = procutil.Remove(destPath)
		return 0, errors.New("lan file segment length mismatch")
	}
	s.consumed++
	if s.expected > 0 && s.consumed == s.expected {
		var extra [1]byte
		if _, err := io.ReadFull(s.r, extra[:]); err != io.EOF {
			_ = procutil.Remove(destPath)
			return 0, errors.New("unexpected trailing bytes in lan bundle")
		}
		s.eofOK = true
	}
	return plainBytes, nil
}

func (s *lanBundleStream) verifyComplete() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.consumed != s.expected || !s.eofOK {
		return errors.New("incomplete lan bundle file stream")
	}
	return nil
}

func isValidPeerSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !ok {
			return false
		}
	}
	return true
}

func sanitizeIncomingPeerFiles(in []PeerFileRef) ([]PeerFileRef, error) {
	if len(in) == 0 {
		return nil, nil
	}
	if len(in) > MaxFriendFilesPerMessage {
		return nil, ErrTooManyFriendFiles
	}
	out := make([]PeerFileRef, 0, len(in))
	for _, ref := range in {
		fid := strings.TrimSpace(ref.FileID)
		if !IsSafeGroupIdentifier(fid) {
			return nil, ErrInvalidGroupIdentifier
		}
		transport := strings.ToLower(strings.TrimSpace(ref.Transport))
		if transport != PeerFileTransportLAN && transport != PeerFileTransportRelay {
			return nil, fmt.Errorf("unsupported peer file transport %q", ref.Transport)
		}
		if ref.Size < 0 || ref.Size > relay.DefaultMaxRoomFileBytes {
			return nil, relay.ErrRoomFileTooLarge
		}
		if !isValidPeerSHA256Hex(ref.SHA256) {
			return nil, errors.New("missing or invalid file digest")
		}
		if strings.TrimSpace(ref.FileKeyB64) == "" || strings.TrimSpace(ref.NonceB64) == "" {
			return nil, errors.New("missing encrypted file key material")
		}
		out = append(out, PeerFileRef{
			FileID:     fid,
			Transport:  transport,
			HubURL:     strings.TrimSpace(ref.HubURL),
			Name:       SanitizeFileName(ref.Name),
			Size:       ref.Size,
			SHA256:     strings.TrimSpace(ref.SHA256),
			FileKeyB64: strings.TrimSpace(ref.FileKeyB64),
			NonceB64:   strings.TrimSpace(ref.NonceB64),
			IsSticker:  ref.IsSticker,
		})
	}
	return out, nil
}

func (m *Manager) prepareEncryptedPeerFiles(filePaths []string) ([]preparedPeerFile, func(), error) {
	return m.prepareEncryptedPeerFilesWithFormat(filePaths, true)
}

func (m *Manager) prepareEncryptedPeerFilesWithFormat(filePaths []string, useV2 bool) ([]preparedPeerFile, func(), error) {
	prepared := make([]preparedPeerFile, 0, len(filePaths))
	cleanup := func() {
		for _, pf := range prepared {
			if pf.tmpPath != "" {
				_ = procutil.Remove(pf.tmpPath)
			}
		}
	}

	for _, rawPath := range filePaths {
		realPath, err := m.ValidateUploadPath(rawPath)
		if err != nil {
			cleanup()
			return nil, nil, err
		}
		info, err := os.Stat(realPath)
		if err != nil {
			cleanup()
			return nil, nil, err
		}
		if info.Size() > relay.DefaultMaxRoomFileBytes {
			cleanup()
			return nil, nil, relay.ErrRoomFileTooLarge
		}

		src, err := os.Open(realPath)
		if err != nil {
			cleanup()
			return nil, nil, err
		}
		tmpEnc, err := os.CreateTemp("", "clowder-pfile-*.enc")
		if err != nil {
			_ = src.Close()
			cleanup()
			return nil, nil, err
		}
		tmpPath := tmpEnc.Name()
		var encRes EncryptedFileResult
		var encErr error
		if useV2 {
			encRes, encErr = EncryptFileStream(io.LimitReader(src, relay.DefaultMaxRoomFileBytes+1), tmpEnc)
		} else {
			encRes, encErr = EncryptFileStreamV1(io.LimitReader(src, relay.DefaultMaxRoomFileBytes+1), tmpEnc)
		}
		_ = src.Close()
		closeErr := tmpEnc.Close()
		if encErr != nil || closeErr != nil {
			_ = procutil.Remove(tmpPath)
			cleanup()
			if encErr != nil {
				return nil, nil, encErr
			}
			return nil, nil, closeErr
		}
		if encRes.PlainSize > relay.DefaultMaxRoomFileBytes || encRes.CipherSize > relay.MaxPeerCipherBytes {
			_ = procutil.Remove(tmpPath)
			cleanup()
			return nil, nil, relay.ErrRoomFileTooLarge
		}

		rawBase := filepath.Base(realPath)
		safeName := SanitizeFileName(rawBase)
		isSticker := false
		if prefix, _, ok := strings.Cut(rawBase, "__"); ok && strings.HasPrefix(prefix, "stk_") && len(prefix) == 40 {
			isSticker = true
		}
		prepared = append(prepared, preparedPeerFile{
			ref: PeerFileRef{
				Name:       safeName,
				Size:       encRes.PlainSize,
				SHA256:     encRes.PlainSHA256,
				FileKeyB64: encRes.FileKeyB64,
				NonceB64:   encRes.NonceB64,
				IsSticker:  isSticker,
			},
			cipherSize: encRes.CipherSize,
			cipherHash: encRes.CipherHash,
			tmpPath:    tmpPath,
		})
	}
	return prepared, cleanup, nil
}

func (m *Manager) peerSupportsV2Files(ctx context.Context, peerDeviceID string) bool {
	if m == nil || m.relayMgr == nil {
		return false
	}
	qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	entry, err := m.relayMgr.LookupPeerKey(qctx, peerDeviceID)
	return err == nil && entry.ProtoVer >= relay.RelayProtoVersion
}

type peerFileDeliveryResult struct {
	via        TransportVia
	latency    time.Duration
	activeAddr string
	files      []SentFile
}

// deliverEncryptedPeerFiles runs the shared LAN-bundle-first -> relay-bucket-fallback encrypted
// file transfer pipeline for both external friend messages and same-sovereignty owned-device dispatches.
func (m *Manager) deliverEncryptedPeerFiles(
	ctx context.Context,
	id *relay.IdentityKey,
	targetDeviceID string,
	candidateLAN []string,
	filePaths []string,
	fileNames []string,
	approvedSHA256 []string,
	sealPacket func(refs []PeerFileRef) ([]byte, error),
	verifyResp func([]byte) error,
) (peerFileDeliveryResult, error) {
	var lanCandidates []string
	if m.store.snapshot().Profile.LANEnabled {
		lanCandidates = filterLANAddrsExcluding(candidateLAN, m.localLANAddrs())
	}
	// A successful LAN transfer should not disclose the recipient to the relay.
	useV2 := len(lanCandidates) == 0 && m.peerSupportsV2Files(ctx, targetDeviceID)
	prepared, cleanup, err := m.prepareEncryptedPeerFilesWithFormat(filePaths, useV2)
	if err != nil {
		return peerFileDeliveryResult{}, err
	}
	defer cleanup()

	// Check the bytes actually encrypted, before the first network write.
	for i := range prepared {
		if approvedSHA256 != nil && (len(approvedSHA256) != len(prepared) || approvedSHA256[i] != prepared[i].ref.SHA256) {
			return peerFileDeliveryResult{}, errors.New("待发附件已变更，请重新提交审批")
		}
		if len(fileNames) == len(prepared) {
			prepared[i].ref.Name = SanitizeFileName(fileNames[i])
		}
	}

	// 1) Prefer single-request LAN streaming bundle (packet + encrypted file segments + Ack).
	var lanProtocolErr error
	lanAttempted := len(lanCandidates) > 0
	if lanAttempted {
		lanRefs := make([]PeerFileRef, len(prepared))
		for i, pf := range prepared {
			ref := pf.ref
			ref.FileID = fmt.Sprintf("lan_%d", i)
			ref.Transport = PeerFileTransportLAN
			lanRefs[i] = ref
		}
		lanPacket, serr := sealPacket(lanRefs)
		if serr != nil {
			return peerFileDeliveryResult{}, serr
		}
		_, dur, activeAddr, lerr := tryLANBundleAddrs(ctx, lanCandidates, lanPacket, prepared, verifyResp)
		if lerr == nil {
			out := peerFileDeliveryResult{via: ViaLAN, latency: dur, activeAddr: activeAddr}
			for _, file := range lanRefs {
				out.files = append(out.files, SentFile{FileID: file.FileID, Name: file.Name, Size: file.Size, Transport: file.Transport})
			}
			return out, nil
		}
		var httpErr *lanHTTPError
		if errors.As(lerr, &httpErr) && httpErr.isClowder {
			if httpErr.status == http.StatusTooManyRequests {
				return peerFileDeliveryResult{}, ErrRateLimited
			}
			if httpErr.status == http.StatusRequestEntityTooLarge {
				return peerFileDeliveryResult{}, relay.ErrRoomFileTooLarge
			}
			if httpErr.status == http.StatusForbidden || httpErr.status == http.StatusBadRequest {
				lanProtocolErr = lerr
			}
		}
	}

	// 2) Fallback to the relay after LAN delivery failed.
	if m.relayMgr == nil || strings.TrimSpace(m.relayMgr.EffectiveRelayURL()) == "" {
		if lanProtocolErr != nil {
			return peerFileDeliveryResult{}, lanProtocolErr
		}
		if m.relayMgr != nil && m.relayMgr.Policy().DisablePublicRelay && !lanAttempted {
			return peerFileDeliveryResult{}, relay.ErrPublicRelayDisabled
		}
		return peerFileDeliveryResult{}, ErrFriendOffline
	}
	base, err := validateRelayHubURL(m.relayMgr, "")
	if err != nil {
		if lanProtocolErr != nil {
			return peerFileDeliveryResult{}, lanProtocolErr
		}
		return peerFileDeliveryResult{}, err
	}

	if lanAttempted && m.peerSupportsV2Files(ctx, targetDeviceID) {
		padded, removePadded, perr := m.prepareEncryptedPeerFilesWithFormat(filePaths, true)
		if perr != nil {
			return peerFileDeliveryResult{}, perr
		}
		defer removePadded()
		for i := range padded {
			if padded[i].ref.SHA256 != prepared[i].ref.SHA256 {
				return peerFileDeliveryResult{}, errors.New("待发附件已变更，请重新提交审批")
			}
			padded[i].ref.Name = prepared[i].ref.Name
		}
		prepared = padded
	}
	relayRefs := make([]PeerFileRef, 0, len(prepared))
	for _, pf := range prepared {
		encFile, oerr := os.Open(pf.tmpPath)
		if oerr != nil {
			return peerFileDeliveryResult{}, oerr
		}
		meta, uerr := m.uploadPeerFileToRelay(ctx, id, base, targetDeviceID, encFile, pf.cipherSize, pf.cipherHash)
		_ = encFile.Close()
		if uerr != nil {
			return peerFileDeliveryResult{}, uerr
		}
		ref := pf.ref
		ref.FileID = meta.FileID
		ref.Transport = PeerFileTransportRelay
		ref.HubURL = base
		relayRefs = append(relayRefs, ref)
	}

	relayPacket, err := sealPacket(relayRefs)
	if err != nil {
		return peerFileDeliveryResult{}, err
	}
	_, via, latency, activeAddr, err := m.dispatchViaRelay(ctx, targetDeviceID, relayPacket, true, lanProtocolErr, verifyResp)
	if err != nil && errors.Is(err, ErrFriendOffline) && m.canRetryRelayDelivery() {
		if serr := sleepWithContext(ctx, m.sendRetryDelay()); serr != nil {
			return peerFileDeliveryResult{}, serr
		}
		_, via, latency, activeAddr, err = m.dispatchViaRelay(ctx, targetDeviceID, relayPacket, true, lanProtocolErr, verifyResp)
	}
	if err != nil {
		return peerFileDeliveryResult{}, err
	}
	out := peerFileDeliveryResult{via: via, latency: latency, activeAddr: activeAddr}
	for _, file := range relayRefs {
		out.files = append(out.files, SentFile{FileID: file.FileID, Name: file.Name, Size: file.Size, Transport: file.Transport})
	}
	return out, nil
}

func (m *Manager) sendMessageWithFiles(
	ctx context.Context,
	id *relay.IdentityKey,
	f Friend,
	peerPubRaw []byte,
	myCats []FriendCat,
	req SendRequest,
	text, threadID string,
	origin bool,
	sendFailure func(error) (SendResult, error),
) (SendResult, error) {
	reqID, err := newReqID("fm_")
	if err != nil {
		return SendResult{}, err
	}
	var verifiedAck messageAckPayload
	verifyResp := makeMessageAckVerifier(id, peerPubRaw, reqID, &verifiedAck)
	delivered, err := m.deliverEncryptedPeerFiles(
		ctx, id, f.DeviceID, candidateLANAddrs(f),
		req.FilePaths, req.FileNames, req.ApprovedSHA256,
		func(refs []PeerFileRef) ([]byte, error) {
			return m.sealOutgoingMessagePacket(reqID, myCats, id, f.DeviceID, peerPubRaw, req, text, refs, threadID)
		},
		verifyResp,
	)
	if err != nil {
		return sendFailure(err)
	}
	res := m.finalizeOutgoingSend(f, req, threadID, origin, verifiedAck, delivered.via, delivered.latency, delivered.activeAddr)
	res.Files = delivered.files
	return res, nil
}

func (m *Manager) uploadPeerFileToRelay(
	ctx context.Context,
	id *relay.IdentityKey,
	baseURL, recipientDeviceID string,
	body io.ReadSeeker,
	cipherSize int64,
	cipherSHA256 string,
) (relay.PeerFileMeta, error) {
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return relay.PeerFileMeta{}, err
	}
	uploadCtx, cancel := context.WithTimeout(ctx, fileTransferTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(uploadCtx, http.MethodPost, baseURL+"/relay/peer-files", io.NopCloser(body))
	if err != nil {
		return relay.PeerFileMeta{}, err
	}
	req.ContentLength = cipherSize
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set(relay.HeaderPeerFileRecipient, strings.TrimSpace(recipientDeviceID))
	attachRelayHubAuth(m.relayMgr, req, baseURL)
	if err := relay.SignRoomRequest(req, id, cipherSHA256); err != nil {
		return relay.PeerFileMeta{}, err
	}

	client := newRelayHubHTTPClient(m.relayMgr, baseURL, fileTransferTimeout)
	resp, err := client.Do(req)
	if err != nil {
		return relay.PeerFileMeta{}, err
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return relay.PeerFileMeta{}, fmt.Errorf("上传好友中继文件失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var meta relay.PeerFileMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return relay.PeerFileMeta{}, err
	}
	if meta.RecipientDeviceID != recipientDeviceID || meta.UploaderDeviceID != id.DeviceID() || meta.SHA256 != cipherSHA256 || meta.SizeBytes != cipherSize {
		return relay.PeerFileMeta{}, ErrInvalidReply
	}
	if !IsSafeGroupIdentifier(meta.FileID) {
		return relay.PeerFileMeta{}, ErrInvalidGroupIdentifier
	}
	return meta, nil
}

// MaterializeIncomingFile fetches (from the active LAN bundle stream or relay bucket) and decrypts
// one incoming friend file directly into destPath, verifying sender ownership, key material, and plaintext SHA-256.
func (m *Manager) MaterializeIncomingFile(ctx context.Context, senderDeviceID string, ref PeerFileRef, destPath string) (int64, error) {
	senderDeviceID = strings.TrimSpace(senderDeviceID)
	fileID := strings.TrimSpace(ref.FileID)
	if senderDeviceID == "" || !IsSafeGroupIdentifier(fileID) {
		return 0, ErrInvalidGroupIdentifier
	}
	if err := os.MkdirAll(filepath.Dir(destPath), 0o700); err != nil {
		return 0, err
	}

	switch strings.ToLower(strings.TrimSpace(ref.Transport)) {
	case PeerFileTransportLAN:
		stream := lanBundleStreamFromContext(ctx)
		if stream == nil {
			return 0, ErrFriendFileNotFound
		}
		return stream.materializeNext(ref, destPath)
	case PeerFileTransportRelay:
		return m.materializeRelayPeerFile(ctx, senderDeviceID, fileID, ref, destPath)
	default:
		return 0, fmt.Errorf("unsupported peer file transport %q", ref.Transport)
	}
}

func (m *Manager) materializeRelayPeerFile(ctx context.Context, senderDeviceID, fileID string, ref PeerFileRef, destPath string) (int64, error) {
	id, err := m.identity()
	if err != nil {
		return 0, err
	}
	base, err := validateRelayHubURL(m.relayMgr, ref.HubURL)
	if err != nil {
		return 0, err
	}

	dlCtx, cancel := context.WithTimeout(ctx, fileTransferTimeout)
	defer cancel()
	reqPath := "/relay/peer-files/" + url.PathEscape(fileID)
	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, base+reqPath, nil)
	if err != nil {
		return 0, err
	}
	attachRelayHubAuth(m.relayMgr, req, base)
	if err := relay.SignRoomRequest(req, id, ""); err != nil {
		return 0, err
	}

	client := newRelayHubHTTPClient(m.relayMgr, base, fileTransferTimeout)
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return 0, ErrFriendFileNotFound
	}
	if resp.StatusCode == http.StatusForbidden {
		return 0, ErrFriendFileForbidden
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return 0, fmt.Errorf("下载好友中继文件失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	if resp.Header.Get(relay.HeaderPeerFileSender) != senderDeviceID || resp.Header.Get(relay.HeaderPeerFileRecipient) != id.DeviceID() {
		return 0, ErrFriendFileForbidden
	}
	written, err := decryptPeerFile(io.LimitReader(resp.Body, relay.MaxPeerCipherBytes+1), ref, destPath)
	if err != nil {
		return 0, err
	}
	// Best-effort burn-after-download so the relay deletes the encrypted blob immediately after receipt.
	m.deleteRelayPeerFileBestEffort(ctx, id, base, fileID)
	return written, nil
}

func (m *Manager) deleteRelayPeerFileBestEffort(ctx context.Context, id *relay.IdentityKey, baseURL, fileID string) {
	delCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(delCtx, http.MethodDelete, baseURL+"/relay/peer-files/"+url.PathEscape(fileID), nil)
	if err != nil {
		return
	}
	attachRelayHubAuth(m.relayMgr, req, baseURL)
	if err := relay.SignRoomRequest(req, id, ""); err != nil {
		return
	}
	client := newRelayHubHTTPClient(m.relayMgr, baseURL, 5*time.Second)
	if resp, err := client.Do(req); err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}
}

func decryptPeerFile(src io.Reader, ref PeerFileRef, destPath string) (int64, error) {
	tmpPath := destPath + ".dl.tmp"
	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return 0, err
	}
	plainBytes, decErr := DecryptFileStream(src, outFile, ref.FileKeyB64, ref.NonceB64, ref.SHA256)
	closeErr := outFile.Close()
	if decErr != nil || closeErr != nil {
		_ = procutil.Remove(tmpPath)
		if decErr != nil {
			return 0, decErr
		}
		return 0, closeErr
	}
	if plainBytes > relay.DefaultMaxRoomFileBytes {
		_ = procutil.Remove(tmpPath)
		return 0, relay.ErrRoomFileTooLarge
	}
	if plainBytes != ref.Size {
		_ = procutil.Remove(tmpPath)
		return 0, errors.New("friend file size mismatch")
	}
	if err := procutil.RenameWithRetry(tmpPath, destPath); err != nil {
		_ = procutil.Remove(tmpPath)
		return 0, err
	}
	return plainBytes, nil
}
