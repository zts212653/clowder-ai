package friends

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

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

// authoritativeRemoteRoomMembers reuses fetchHubRoomMembers for the live hub roster.
// Because a LAN group file push delivers plaintext decryption keys alongside ciphertext,
// it MUST fail closed if the hub roster cannot be fetched or contains any member outside allowedMembers.
func (m *GroupManager) authoritativeRemoteRoomMembers(ctx context.Context, groupID string, allowedMembers []string) ([]string, error) {
	members, ok := m.fetchHubRoomMembers(ctx, groupID)
	if !ok || len(members) == 0 {
		if len(allowedMembers) > 0 {
			return nil, relay.ErrRoomMembersChanged
		}
		return nil, ErrFriendOffline
	}
	var allowedSet map[string]struct{}
	if len(allowedMembers) > 0 {
		allowedSet = make(map[string]struct{}, len(allowedMembers))
		for _, id := range allowedMembers {
			if d := strings.TrimSpace(id); d != "" {
				allowedSet[d] = struct{}{}
			}
		}
	}
	myID := m.myDeviceID()
	seen := make(map[string]struct{}, len(members))
	var peers []string
	for _, mem := range members {
		d := strings.TrimSpace(mem.DeviceID)
		if d == "" {
			continue
		}
		if allowedSet != nil {
			if _, ok := allowedSet[d]; !ok {
				return nil, relay.ErrRoomMembersChanged
			}
		}
		if d == myID {
			continue
		}
		if _, dup := seen[d]; dup {
			continue
		}
		seen[d] = struct{}{}
		peers = append(peers, d)
	}
	return peers, nil
}

func (m *GroupManager) tryUploadGroupFileOverLAN(
	ctx context.Context,
	g store.CatGroup,
	realPath, safeName, mimeType string,
	isImage, isText bool,
	expectedPlainSHA256 string,
	allowedMembers []string,
) (GroupFileRef, bool, error) {
	m.mu.RLock()
	lanMgr := m.lanMgr
	m.mu.RUnlock()
	if lanMgr == nil {
		return GroupFileRef{}, false, nil
	}
	peers, err := m.authoritativeRemoteRoomMembers(ctx, g.ID, allowedMembers)
	if err != nil {
		return GroupFileRef{}, false, err
	}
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
	if peers, err := m.authoritativeRemoteRoomMembers(ctx, g.ID, nil); err == nil {
		for _, devID := range peers {
			if devID == senderDeviceID {
				return true
			}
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
