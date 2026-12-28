package friends

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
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

// ErrDirectLANRequired indicates a file exceeds the relay's single-file cap and requires
// direct LAN delivery, which is currently unreachable.
var ErrDirectLANRequired = errors.New("文件超过公网中继单文件上限，仅支持局域网直连")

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
	srcPath    string
	keyRaw     []byte
	nonceRaw   []byte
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
	if cipherLen == 0 || cipherLen > math.MaxInt64 {
		return 0, errors.New("invalid lan file segment length")
	}
	// Exact deterministic framing validation against the signed plaintext size: allows arbitrary
	// multi-GB direct LAN files while still rejecting mismatched or malformed frame lengths.
	wantV1 := CGF1CipherSize(ref.Size)
	wantV2 := CGF2CipherSize(ref.Size)
	if (wantV1 <= 0 || cipherLen != uint64(wantV1)) && (wantV2 <= 0 || cipherLen != uint64(wantV2)) {
		return 0, errors.New("lan file segment length mismatch")
	}
	lr := &io.LimitedReader{R: s.r, N: int64(cipherLen)}
	plainBytes, err := decryptPeerFile(lr, ref, destPath, 0)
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
		if ref.Size < 0 {
			return nil, relay.ErrRoomFileTooLarge
		}
		// Relay-transported peer files are still bounded by the relay's blob policy; direct LAN
		// peer files have no artificial size ceiling.
		if transport == PeerFileTransportRelay && CGF2CipherSize(ref.Size) < 0 {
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

func peerFileDisplayMeta(realPath string) (safeName string, isSticker bool) {
	rawBase := filepath.Base(realPath)
	safeName = SanitizeFileName(rawBase)
	if prefix, _, ok := strings.Cut(rawBase, "__"); ok && strings.HasPrefix(prefix, "stk_") && len(prefix) == 40 {
		isSticker = true
	}
	return safeName, isSticker
}

// scanPeerFilesForLAN validates and streams-hashes each source file without size limits or
// temporary ciphertext copies; encryption happens on the fly into the LAN bundle HTTP body.
func (m *Manager) scanPeerFilesForLAN(filePaths []string) ([]preparedPeerFile, error) {
	out := make([]preparedPeerFile, 0, len(filePaths))
	for _, rawPath := range filePaths {
		realPath, err := m.ValidateUploadPath(rawPath)
		if err != nil {
			return nil, err
		}
		src, err := os.Open(realPath)
		if err != nil {
			return nil, err
		}
		info, err := src.Stat()
		if err != nil {
			_ = src.Close()
			return nil, err
		}
		if !info.Mode().IsRegular() {
			_ = src.Close()
			return nil, errors.New("仅支持发送普通文件")
		}
		hasher := sha256.New()
		plainSize, err := io.Copy(hasher, src)
		_ = src.Close()
		if err != nil {
			return nil, err
		}
		cipherSize := CGF1CipherSize(plainSize)
		if cipherSize <= 0 {
			return nil, relay.ErrRoomFileTooLarge
		}
		keyRaw, err := relay.RandomBytes(roomKeyBytes)
		if err != nil {
			return nil, err
		}
		nonceRaw, err := relay.RandomBytes(gcmNonceBytes)
		if err != nil {
			return nil, err
		}
		safeName, isSticker := peerFileDisplayMeta(realPath)
		out = append(out, preparedPeerFile{
			ref: PeerFileRef{
				Name:       safeName,
				Size:       plainSize,
				SHA256:     hex.EncodeToString(hasher.Sum(nil)),
				FileKeyB64: relay.B64U(keyRaw),
				NonceB64:   relay.B64U(nonceRaw),
				IsSticker:  isSticker,
			},
			cipherSize: cipherSize,
			srcPath:    realPath,
			keyRaw:     keyRaw,
			nonceRaw:   nonceRaw,
		})
	}
	return out, nil
}

func (m *Manager) prepareEncryptedPeerFiles(filePaths []string) ([]preparedPeerFile, func(), error) {
	return m.prepareEncryptedPeerFilesWithLimit(filePaths, true, relay.DefaultMaxRoomFileBytes)
}

func (m *Manager) prepareEncryptedPeerFilesWithLimit(filePaths []string, useV2 bool, maxPlainBytes int64) ([]preparedPeerFile, func(), error) {
	prepared := make([]preparedPeerFile, 0, len(filePaths))
	cleanup := func() {
		for _, pf := range prepared {
			if pf.tmpPath != "" {
				_ = procutil.Remove(pf.tmpPath)
			}
		}
	}

	var maxCipher int64
	if maxPlainBytes > 0 {
		if useV2 {
			maxCipher = CGF2CipherSize(maxPlainBytes)
		} else {
			maxCipher = CGF1CipherSize(maxPlainBytes)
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
		if maxPlainBytes > 0 && info.Size() > maxPlainBytes {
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
		var reader io.Reader = src
		if maxPlainBytes > 0 {
			reader = io.LimitReader(src, maxPlainBytes+1)
		}
		var encRes EncryptedFileResult
		var encErr error
		if useV2 {
			encRes, encErr = EncryptFileStream(reader, tmpEnc)
		} else {
			encRes, encErr = EncryptFileStreamV1(reader, tmpEnc)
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
		if maxPlainBytes > 0 && (encRes.PlainSize > maxPlainBytes || (maxCipher > 0 && encRes.CipherSize > maxCipher)) {
			_ = procutil.Remove(tmpPath)
			cleanup()
			return nil, nil, relay.ErrRoomFileTooLarge
		}

		safeName, isSticker := peerFileDisplayMeta(realPath)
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
			srcPath:    realPath,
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

	// Scan & hash once without enforcing relay caps so direct LAN delivery is unlimited and
	// requires zero temporary ciphertext files on disk.
	scanned, err := m.scanPeerFilesForLAN(filePaths)
	if err != nil {
		return peerFileDeliveryResult{}, err
	}
	for i := range scanned {
		if approvedSHA256 != nil && (len(approvedSHA256) != len(scanned) || approvedSHA256[i] != scanned[i].ref.SHA256) {
			return peerFileDeliveryResult{}, errors.New("待发附件已变更，请重新提交审批")
		}
		if len(fileNames) == len(scanned) {
			scanned[i].ref.Name = SanitizeFileName(fileNames[i])
		}
	}

	// 1) Prefer single-request LAN streaming bundle (packet + on-the-fly encrypted streams + Ack).
	var lanProtocolErr error
	lanAttempted := len(lanCandidates) > 0
	if lanAttempted {
		lanRefs := make([]PeerFileRef, len(scanned))
		for i, pf := range scanned {
			ref := pf.ref
			ref.FileID = fmt.Sprintf("lan_%d", i)
			ref.Transport = PeerFileTransportLAN
			lanRefs[i] = ref
		}
		lanPacket, serr := sealPacket(lanRefs)
		if serr != nil {
			return peerFileDeliveryResult{}, serr
		}
		_, dur, activeAddr, lerr := tryLANBundleAddrs(ctx, lanCandidates, lanPacket, scanned, verifyResp)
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
				return peerFileDeliveryResult{}, fmt.Errorf("对方猫咖版本较旧，局域网直连仍限制单文件 20 MiB，升级后可无限制传输: %w", relay.ErrRoomFileTooLarge)
			}
			if httpErr.status == http.StatusForbidden || httpErr.status == http.StatusBadRequest {
				lanProtocolErr = lerr
			}
		}
	}

	// 2) Fallback to the relay after LAN delivery failed (only for files within relay policy).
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

	relayMaxPlain := m.relayMaxFileBytes(ctx, base)
	if relayMaxPlain > 0 {
		for _, pf := range scanned {
			if pf.ref.Size > relayMaxPlain {
				return peerFileDeliveryResult{}, fmt.Errorf("%w（%q 大小 %.1f MiB，超过中继 %d MiB 上限，且当前无法直连目标设备）",
					ErrDirectLANRequired, pf.ref.Name, float64(pf.ref.Size)/(1024*1024), relayMaxPlain>>20)
			}
		}
	}

	useV2 := m.peerSupportsV2Files(ctx, targetDeviceID)
	prepared, cleanup, err := m.prepareEncryptedPeerFilesWithLimit(filePaths, useV2, relayMaxPlain)
	if err != nil {
		return peerFileDeliveryResult{}, err
	}
	defer cleanup()
	for i := range prepared {
		if prepared[i].ref.SHA256 != scanned[i].ref.SHA256 {
			return peerFileDeliveryResult{}, errors.New("待发附件已变更，请重新提交审批")
		}
		prepared[i].ref.Name = scanned[i].ref.Name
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

	var meta relay.PeerFileMeta
	if _, err := relay.ReadRelayJSONResponse(http.MethodPost, "/relay/peer-files", resp, 1<<20, &meta); err != nil {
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

	body, errRaw, err := relay.InspectRelayStream(http.MethodGet, reqPath, resp)
	if err != nil {
		return 0, err
	}
	if body == nil {
		if resp.StatusCode == http.StatusNotFound {
			return 0, ErrFriendFileNotFound
		}
		if resp.StatusCode == http.StatusForbidden {
			return 0, ErrFriendFileForbidden
		}
		return 0, fmt.Errorf("下载好友中继文件失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(errRaw)))
	}

	if resp.Header.Get(relay.HeaderPeerFileSender) != senderDeviceID || resp.Header.Get(relay.HeaderPeerFileRecipient) != id.DeviceID() {
		return 0, ErrFriendFileForbidden
	}
	maxPlain := m.relayMaxFileBytes(ctx, base)
	src := body
	if maxPlain > 0 {
		if maxCipher := CGF2CipherSize(maxPlain); maxCipher > 0 {
			src = io.LimitReader(body, maxCipher+1)
		}
	}
	written, err := decryptPeerFile(src, ref, destPath, maxPlain)
	if err != nil {
		return 0, err
	}
	// Best-effort burn-after-download so the relay deletes the encrypted blob immediately after receipt.
	m.deleteRelayPeerFileBestEffort(ctx, id, base, fileID)
	return written, nil
}

type relayLimitCacheEntry struct {
	maxFileBytes int64 // 0 means unlimited
	expiresAt    time.Time
}

var (
	relayLimitCacheMu sync.Mutex
	relayLimitCache   = map[string]relayLimitCacheEntry{}
)

// probeRelayMaxFileBytes queries <baseURL>/api/v1/health (cached for 5 min) for a custom
// relay's advertised per-file plaintext limit. Returns 0 when the relay advertises unlimited
// (< 0), the configured positive limit, or DefaultMaxRoomFileBytes when unavailable.
func probeRelayMaxFileBytes(ctx context.Context, client *http.Client, baseURL string) int64 {
	key := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if key == "" {
		return relay.DefaultMaxRoomFileBytes
	}
	now := time.Now()
	relayLimitCacheMu.Lock()
	if ent, ok := relayLimitCache[key]; ok && now.Before(ent.expiresAt) {
		relayLimitCacheMu.Unlock()
		return ent.maxFileBytes
	}
	relayLimitCacheMu.Unlock()

	limit := int64(relay.DefaultMaxRoomFileBytes)
	qctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if req, err := http.NewRequestWithContext(qctx, http.MethodGet, key+"/api/v1/health", nil); err == nil {
		if resp, err := client.Do(req); err == nil {
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				var snap struct {
					MaxFileBytes *int64 `json:"maxFileBytes"`
				}
				if json.Unmarshal(raw, &snap) == nil && snap.MaxFileBytes != nil {
					if *snap.MaxFileBytes < 0 {
						limit = 0
					} else if *snap.MaxFileBytes > 0 {
						limit = *snap.MaxFileBytes
					}
				}
			}
		}
	}

	relayLimitCacheMu.Lock()
	if len(relayLimitCache) > 64 {
		clear(relayLimitCache)
	}
	relayLimitCache[key] = relayLimitCacheEntry{maxFileBytes: limit, expiresAt: now.Add(5 * time.Minute)}
	relayLimitCacheMu.Unlock()
	return limit
}

// relayMaxFileBytes returns the effective plaintext file size cap for relay-routed transfers
// (0 = unlimited for custom relays configured with --max-file-bytes=-1).
// Direct LAN transfers never consult this cap.
func (m *Manager) relayMaxFileBytes(ctx context.Context, baseURL string) int64 {
	if strings.TrimSpace(baseURL) == "" {
		return relay.DefaultMaxRoomFileBytes
	}
	return probeRelayMaxFileBytes(ctx, newRelayHubHTTPClient(m.relayMgr, baseURL, 2*time.Second), baseURL)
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

func decryptPeerFile(src io.Reader, ref PeerFileRef, destPath string, maxPlainBytes int64) (int64, error) {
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
	if maxPlainBytes > 0 && plainBytes > maxPlainBytes {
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

type groupFilePushPayload struct {
	ReqID   string      `json:"reqId"`
	GroupID string      `json:"groupId"`
	File    PeerFileRef `json:"file"`
}

// PushGroupFileOverLAN streams a single encrypted file directly over LAN to every target
// friend device in peerDeviceIDs (zero temp ciphertext files, unlimited size).
// Succeeds only when every target is a local friend with reachable LAN addresses and signs an Ack.
func (m *Manager) PushGroupFileOverLAN(
	ctx context.Context,
	peerDeviceIDs []string,
	groupID, fileID, localPath, displayName, expectedPlainSHA256 string,
) (PeerFileRef, error) {
	if m == nil || len(peerDeviceIDs) == 0 {
		return PeerFileRef{}, ErrFriendOffline
	}
	if !m.store.snapshot().Profile.LANEnabled {
		return PeerFileRef{}, ErrFriendOffline
	}
	id, err := m.identity()
	if err != nil {
		return PeerFileRef{}, err
	}
	if !IsSafeGroupIdentifier(groupID) || !IsSafeGroupIdentifier(fileID) {
		return PeerFileRef{}, ErrInvalidGroupIdentifier
	}

	type targetPeer struct {
		friend   Friend
		pubRaw   []byte
		lanAddrs []string
	}
	localAddrs := m.localLANAddrs()
	targets := make([]targetPeer, 0, len(peerDeviceIDs))
	for _, devID := range peerDeviceIDs {
		f, ok := m.GetFriend(devID)
		if !ok {
			return PeerFileRef{}, ErrFriendNotFound
		}
		pubRaw, derr := relay.DecodeB64U(f.SignPub)
		if derr != nil {
			return PeerFileRef{}, derr
		}
		lanAddrs := filterLANAddrsExcluding(candidateLANAddrs(f), localAddrs)
		if len(lanAddrs) == 0 {
			return PeerFileRef{}, ErrFriendOffline
		}
		targets = append(targets, targetPeer{friend: f, pubRaw: pubRaw, lanAddrs: lanAddrs})
	}

	scanned, err := m.scanPeerFilesForLAN([]string{localPath})
	if err != nil {
		return PeerFileRef{}, err
	}
	pf := scanned[0]
	if want := strings.TrimSpace(expectedPlainSHA256); want != "" && !strings.EqualFold(pf.ref.SHA256, want) {
		return PeerFileRef{}, errors.New("待发附件内容已变更，请重新提交审批")
	}
	if strings.TrimSpace(displayName) != "" {
		pf.ref.Name = SanitizeFileName(displayName)
	}
	pf.ref.FileID = fileID
	pf.ref.Transport = PeerFileTransportLAN

	for _, tp := range targets {
		reqID, rerr := newReqID("gf_")
		if rerr != nil {
			return PeerFileRef{}, rerr
		}
		payloadBytes, merr := json.Marshal(groupFilePushPayload{
			ReqID:   reqID,
			GroupID: groupID,
			File:    pf.ref,
		})
		if merr != nil {
			return PeerFileRef{}, merr
		}
		packet, serr := SealPacket(id, tp.friend.DeviceID, tp.pubRaw, KindGroupFilePush, payloadBytes)
		if serr != nil {
			return PeerFileRef{}, serr
		}
		var verifiedAck messageAckPayload
		verifyResp := makeMessageAckVerifier(id, tp.pubRaw, reqID, &verifiedAck)
		if _, _, _, lerr := tryLANBundleAddrs(ctx, tp.lanAddrs, packet, []preparedPeerFile{pf}, verifyResp); lerr != nil {
			return PeerFileRef{}, lerr
		}
	}
	return pf.ref, nil
}

func (m *Manager) handleIncomingGroupFilePush(
	ctx context.Context,
	id *relay.IdentityKey,
	friend Friend,
	expectedPub []byte,
	opened *OpenedPacket,
	via TransportVia,
) ([]byte, error) {
	if via != ViaLAN {
		return nil, errors.New("group file push is only accepted over direct LAN")
	}
	if !m.allowIncomingFriendMessage(friend.DeviceID, time.Now()) {
		return nil, ErrRateLimited
	}
	stream := lanBundleStreamFromContext(ctx)
	if stream == nil {
		return nil, errors.New("lan group file requires bundle stream")
	}
	var req groupFilePushPayload
	if err := json.Unmarshal(opened.Plaintext, &req); err != nil {
		return nil, errors.New("invalid group_file_push payload")
	}
	req.GroupID = strings.TrimSpace(req.GroupID)
	if !IsSafeGroupIdentifier(req.GroupID) {
		return nil, ErrInvalidGroupIdentifier
	}
	files, err := sanitizeIncomingPeerFiles([]PeerFileRef{req.File})
	if err != nil || len(files) != 1 {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("invalid group file metadata")
	}
	ref := files[0]
	if ref.Transport != PeerFileTransportLAN {
		return nil, errors.New("group file push requires lan transport")
	}
	stream.expected = 1

	m.mu.RLock()
	handler := m.onGroupLANFileFn
	m.mu.RUnlock()
	if handler == nil {
		return nil, errors.New("group lan file receiver unavailable")
	}
	if err := handler(ctx, friend.DeviceID, req.GroupID, ref, stream); err != nil {
		return nil, err
	}
	ackBytes, err := json.Marshal(messageAckPayload{
		ReqID:    req.ReqID,
		Accepted: true,
	})
	if err != nil {
		return nil, err
	}
	return SealPacket(id, friend.DeviceID, expectedPub, KindReply, ackBytes)
}
