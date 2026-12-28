package friends

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	roomKeyBytes        = 32
	gcmNonceBytes       = 12
	gcmTagBytes         = 16
	fileChunkPlainBytes = 64 << 10            // 64 KiB chunk size for legacy CGF1
	inviteClockSkew     = 30 * 24 * time.Hour // sealed invites may sit while peer is offline
	fileMagicHeader     = "CGF1"
	fileMagicHeaderV2   = "CGF2"

	// CGF2 fixed-size ciphertext block format:
	// 4B magic ("CGF2") + N * 65536B ciphertext blocks (ZERO plaintext length/type headers).
	// Inside each encrypted block's 65520B plaintext: [4B dataLen | 1B flags | data | zero-padding].
	cgf2BlockCipherBytes = 64 << 10
	cgf2BlockPlainBytes  = cgf2BlockCipherBytes - gcmTagBytes
	cgf2InnerHeaderBytes = 5
	cgf2BlockDataCap     = cgf2BlockPlainBytes - cgf2InnerHeaderBytes

	fileChunkFlagData         uint8 = 0
	fileChunkFlagFinalData    uint8 = 1
	fileChunkFlagPadding      uint8 = 2
	fileChunkFlagFinalPadding uint8 = 3
)

var cgf2BlockBuckets = [...]uint64{1, 2, 4, 8, 16, 32, 64, 128, 256, 321}

// CGF2PaddedBlockCount returns the discrete fixed-block bucket (>= dataBlocks) used by CGF2
// so relays observe only 10 coarse ciphertext sizes with zero plaintext framing headers.
func CGF2PaddedBlockCount(dataBlocks uint64) uint64 {
	if dataBlocks == 0 {
		dataBlocks = 1
	}
	for _, b := range cgf2BlockBuckets {
		if dataBlocks <= b {
			return b
		}
	}
	return dataBlocks
}

// CGF1CipherSize returns the exact ciphertext byte length produced by EncryptFileStreamV1
// for plainSize bytes, or -1 if plainSize is negative or would overflow int64.
func CGF1CipherSize(plainSize int64) int64 {
	if plainSize < 0 {
		return -1
	}
	const overheadPerBlock = 5 + gcmTagBytes
	blocks := plainSize/fileChunkPlainBytes + 1
	// Guard against int64 overflow before multiplying/adding.
	const maxSafePlain = (1<<62 - 4) / 2
	if plainSize > maxSafePlain {
		return -1
	}
	return int64(len(fileMagicHeader)) + plainSize + blocks*overheadPerBlock
}

// CGF2CipherSize returns the exact ciphertext byte length produced by EncryptFileStream
// for plainSize bytes, or -1 if plainSize is negative or would overflow int64.
func CGF2CipherSize(plainSize int64) int64 {
	if plainSize < 0 {
		return -1
	}
	const maxSafePlain = (1<<62 - 4) / 2
	if plainSize > maxSafePlain {
		return -1
	}
	dataBlocks := uint64(plainSize)/cgf2BlockDataCap + 1
	return CGF2BucketCipherSize(CGF2PaddedBlockCount(dataBlocks))
}

// CGF2BucketCipherSize returns the exact ciphertext byte length for a given CGF2 block count.
func CGF2BucketCipherSize(blocks uint64) int64 {
	return int64(len(fileMagicHeaderV2)) + int64(blocks)*cgf2BlockCipherBytes
}

// GenerateRoomKey generates a fresh 32-byte AES-256-GCM symmetric room key encoded in base64url.
func GenerateRoomKey() (string, error) {
	raw, err := relay.RandomBytes(roomKeyBytes)
	if err != nil {
		return "", err
	}
	return relay.B64U(raw), nil
}

// SealGroupPayload encrypts plaintext with the group's symmetric room key and AAD bound to (roomID, epoch).
func SealGroupPayload(roomKeyB64, roomID string, epoch int, plaintext []byte) (string, error) {
	key, err := relay.DecodeB64U(strings.TrimSpace(roomKeyB64))
	if err != nil || len(key) != roomKeyBytes {
		return "", errors.New("invalid room key")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcmNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	aad := []byte(fmt.Sprintf("clowder-group-v1|%s|%d", strings.TrimSpace(roomID), epoch))
	ct := aead.Seal(nil, nonce, plaintext, aad)
	out := make([]byte, len(nonce)+len(ct))
	copy(out, nonce)
	copy(out[len(nonce):], ct)
	return relay.B64U(out), nil
}

// OpenGroupPayload decrypts and authenticates an opaque group ciphertext payload.
func OpenGroupPayload(roomKeyB64, roomID string, epoch int, ctB64 string) ([]byte, error) {
	key, err := relay.DecodeB64U(strings.TrimSpace(roomKeyB64))
	if err != nil || len(key) != roomKeyBytes {
		return nil, errors.New("invalid room key")
	}
	raw, err := relay.DecodeB64U(strings.TrimSpace(ctB64))
	if err != nil || len(raw) <= gcmNonceBytes {
		return nil, errors.New("invalid group ciphertext")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := raw[:gcmNonceBytes]
	ct := raw[gcmNonceBytes:]
	aad := []byte(fmt.Sprintf("clowder-group-v1|%s|%d", strings.TrimSpace(roomID), epoch))
	plain, err := aead.Open(nil, nonce, ct, aad)
	if err != nil {
		return nil, fmt.Errorf("decrypt group payload: %w", err)
	}
	return plain, nil
}

// canonicalWireJSONWithoutSig strips top-level "senderSig" and emits deterministic key-sorted JSON
// while preserving raw bytes of all remaining fields (including unknown future fields).
func canonicalWireJSONWithoutSig(raw []byte) ([]byte, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	delete(fields, "senderSig")
	return json.Marshal(fields)
}

// BuildGroupMessageTranscript builds the canonical v2 signing input bound to room, epoch, msgId,
// self-certifying sender identity/public key, timestamp, and canonical payload digest.
func BuildGroupMessageTranscript(roomID string, epoch int, msgID, senderDeviceID, senderSignPub, sentAt string, canonicalPayload []byte) []byte {
	sum := sha256.Sum256(canonicalPayload)
	return []byte("clowder-group-msg-v2|" +
		strings.TrimSpace(roomID) + "|" +
		strconv.Itoa(epoch) + "|" +
		strings.TrimSpace(msgID) + "|" +
		strings.TrimSpace(senderDeviceID) + "|" +
		strings.TrimSpace(senderSignPub) + "|" +
		strings.TrimSpace(sentAt) + "|" +
		hex.EncodeToString(sum[:]))
}

// SignGroupWireMessage embeds v2 self-certifying sender identity, precise timestamp, and P-256 signature
// directly as top-level WireMessage fields so legacy v1 clients still decode kind/text/files seamlessly.
func SignGroupWireMessage(id *relay.IdentityKey, roomID string, epoch int, msgID string, wire WireMessage) ([]byte, error) {
	if id == nil {
		return nil, errors.New("missing signing identity")
	}
	wire.Version = 2
	wire.SenderDeviceID = id.DeviceID()
	wire.SenderSignPub = relay.B64U(id.PublicBytes())
	if strings.TrimSpace(wire.SentAt) == "" {
		wire.SentAt = time.Now().UTC().Format(time.RFC3339)
	}
	wire.SenderSig = ""

	rawNoSig, err := json.Marshal(wire)
	if err != nil {
		return nil, err
	}
	canon, err := canonicalWireJSONWithoutSig(rawNoSig)
	if err != nil {
		return nil, err
	}
	transcript := BuildGroupMessageTranscript(roomID, epoch, msgID, wire.SenderDeviceID, wire.SenderSignPub, wire.SentAt, canon)
	sig, err := id.Sign(transcript)
	if err != nil {
		return nil, err
	}
	wire.SenderSig = relay.B64U(sig)
	return json.Marshal(wire)
}

var errInvalidGroupSenderSig = errors.New("invalid group message signature")

// OpenGroupWirePayload decodes a decrypted room message plaintext (supporting flat v2 self-certifying
// signed WireMessages and legacy v1 payloads) and returns the authenticated senderDeviceID,
// effective timestamp, and WireMessage. Because v2 embeds the sender's self-certifying P-256 public
// key (KeyID(pub) == senderDeviceId), historical messages remain verifiable even after the sender
// has left the room and is no longer in the current roster.
func OpenGroupWirePayload(
	roomID string,
	epoch int,
	msgID string,
	plain []byte,
	relaySenderDeviceID string,
	relayCreatedAt string,
	lookupKnownPub func(deviceID string) ([]byte, bool),
) (senderDeviceID string, effectiveCreatedAt string, wire WireMessage, err error) {
	if err := json.Unmarshal(plain, &wire); err != nil {
		return "", "", WireMessage{}, err
	}
	relaySender := strings.TrimSpace(relaySenderDeviceID)

	if wire.Version >= 2 || strings.TrimSpace(wire.SenderSig) != "" || strings.TrimSpace(wire.SenderSignPub) != "" {
		claimedSender := strings.TrimSpace(wire.SenderDeviceID)
		pubB64 := strings.TrimSpace(wire.SenderSignPub)
		sigB64 := strings.TrimSpace(wire.SenderSig)
		if claimedSender == "" || pubB64 == "" || sigB64 == "" {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		if relaySender != "" && relaySender != claimedSender {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		pubRaw, decPubErr := relay.DecodeB64U(pubB64)
		if decPubErr != nil || len(pubRaw) != 65 || relay.KeyIDFromPublicBytes(pubRaw) != claimedSender {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		if lookupKnownPub != nil {
			if knownPub, ok := lookupKnownPub(claimedSender); ok && !bytes.Equal(knownPub, pubRaw) {
				return "", "", WireMessage{}, errInvalidGroupSenderSig
			}
		}
		sigRaw, decSigErr := relay.DecodeB64U(sigB64)
		if decSigErr != nil {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		canon, canonErr := canonicalWireJSONWithoutSig(plain)
		if canonErr != nil {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		transcript := BuildGroupMessageTranscript(roomID, epoch, msgID, claimedSender, pubB64, wire.SentAt, canon)
		if !relay.VerifyRawSignature(pubRaw, transcript, sigRaw) {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		ts := strings.TrimSpace(wire.SentAt)
		if ts == "" {
			ts = strings.TrimSpace(relayCreatedAt)
		}
		return claimedSender, ts, wire, nil
	}

	// Legacy v1 unsigned payload (only accepted when relay supplied a non-empty senderDeviceId).
	if relaySender == "" {
		return "", "", WireMessage{}, errInvalidGroupSenderSig
	}
	return relaySender, strings.TrimSpace(relayCreatedAt), wire, nil
}

// SealInviteForPeer encrypts and signs a group invite payload specifically for targetSignPub
// so it can safely traverse or rest on the blind relay hub while the invitee is offline.
func SealInviteForPeer(senderID *relay.IdentityKey, targetDeviceID, targetSignPubB64 string, payload []byte) (string, error) {
	peerPubRaw, err := relay.DecodeB64U(strings.TrimSpace(targetSignPubB64))
	if err != nil {
		return "", errors.New("invalid target public key")
	}
	raw, err := SealPacket(senderID, targetDeviceID, peerPubRaw, KindGroupInvite, payload)
	if err != nil {
		return "", err
	}
	return relay.B64U(raw), nil
}

// PeekInviteSender extracts the claimed sender deviceID from a sealed group invite envelope
// so the caller can look up the pinned trusted friend's SignPub before verifying & decrypting.
func PeekInviteSender(sealedB64 string) (string, error) {
	raw, err := relay.DecodeB64U(strings.TrimSpace(sealedB64))
	if err != nil {
		return "", errors.New("invalid invite encoding")
	}
	if len(raw) == 0 || len(raw) > maxWirePacketBytes {
		return "", errors.New("invalid packet size")
	}
	var peek struct {
		Kind         string `json:"kind"`
		FromDeviceID string `json:"fromDeviceId"`
	}
	if err := json.Unmarshal(raw, &peek); err != nil {
		return "", errors.New("invalid invite envelope")
	}
	if peek.Kind != KindGroupInvite || strings.TrimSpace(peek.FromDeviceID) == "" {
		return "", ErrInvalidReply
	}
	return strings.TrimSpace(peek.FromDeviceID), nil
}

// OpenInviteFromPeer verifies and decrypts a sealed group invite addressed to receiverID,
// strictly pinning the sender's signature against expectedPeerPub (65-byte uncompressed P-256 key).
func OpenInviteFromPeer(receiverID *relay.IdentityKey, sealedB64 string, expectedPeerPub []byte) (fromDeviceID string, plaintext []byte, err error) {
	if len(expectedPeerPub) != 65 {
		return "", nil, ErrUnauthorizedPeer
	}
	raw, err := relay.DecodeB64U(strings.TrimSpace(sealedB64))
	if err != nil {
		return "", nil, errors.New("invalid invite encoding")
	}
	opened, err := openPacketWithSkew(receiverID, raw, expectedPeerPub, inviteClockSkew)
	if err != nil {
		return "", nil, err
	}
	if opened.Kind != KindGroupInvite {
		return "", nil, ErrInvalidReply
	}
	return opened.FromDeviceID, opened.Plaintext, nil
}

// EncryptedFileResult carries the per-file random key material and digests produced by EncryptFileStream.
type EncryptedFileResult struct {
	FileKeyB64  string
	NonceB64    string
	PlainSize   int64
	PlainSHA256 string
	CipherSize  int64
	CipherHash  string
}

func chunkNonce(baseNonce []byte, chunkIdx uint64) []byte {
	n := make([]byte, gcmNonceBytes)
	copy(n, baseNonce)
	var idxBuf [8]byte
	binary.BigEndian.PutUint64(idxBuf[:], chunkIdx)
	for i := 0; i < 8; i++ {
		n[4+i] ^= idxBuf[i]
	}
	return n
}

func chunkAAD(chunkIdx uint64, flags uint8) []byte {
	var aad [9]byte
	binary.BigEndian.PutUint64(aad[:8], chunkIdx)
	aad[8] = flags
	return aad[:]
}

func cgf2ChunkAAD(chunkIdx uint64) []byte {
	var aad [12]byte
	copy(aad[:4], fileMagicHeaderV2)
	binary.BigEndian.PutUint64(aad[4:], chunkIdx)
	return aad[:]
}

// EncryptFileStream encrypts src into dst using CGF2 fixed-size 64 KiB AES-256-GCM blocks padded
// to discrete block buckets. Frame lengths and data/padding flags live strictly inside the encrypted
// blocks so relays see zero plaintext framing metadata and cannot infer exact plaintext sizes.
func EncryptFileStream(src io.Reader, dst io.Writer) (EncryptedFileResult, error) {
	keyRaw, err := relay.RandomBytes(roomKeyBytes)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	baseNonce, err := relay.RandomBytes(gcmNonceBytes)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	return EncryptFileStreamWithKey(src, dst, keyRaw, baseNonce)
}

// EncryptFileStreamWithKey encrypts src into dst using caller-supplied CGF2 key and base nonce.
func EncryptFileStreamWithKey(src io.Reader, dst io.Writer, keyRaw, baseNonce []byte) (EncryptedFileResult, error) {
	if len(keyRaw) != roomKeyBytes || len(baseNonce) != gcmNonceBytes {
		return EncryptedFileResult{}, errors.New("invalid file key or nonce length")
	}
	block, err := aes.NewCipher(keyRaw)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return EncryptedFileResult{}, err
	}

	plainHasher := sha256.New()
	cipherHasher := sha256.New()
	outWriter := io.MultiWriter(dst, cipherHasher)

	var cipherSize int64
	if n, err := outWriter.Write([]byte(fileMagicHeaderV2)); err != nil {
		return EncryptedFileResult{}, err
	} else {
		cipherSize += int64(n)
	}

	plainBlock := make([]byte, cgf2BlockPlainBytes)
	writeBlock := func(idx uint64, flags uint8, dataLen int) error {
		binary.BigEndian.PutUint32(plainBlock[:4], uint32(dataLen))
		plainBlock[4] = flags
		clear(plainBlock[cgf2InnerHeaderBytes+dataLen:])
		ct := aead.Seal(nil, chunkNonce(baseNonce, idx), plainBlock, cgf2ChunkAAD(idx))
		wn, err := outWriter.Write(ct)
		if err != nil {
			return err
		}
		cipherSize += int64(wn)
		return nil
	}

	var plainSize int64
	var chunkIdx uint64
	for {
		n, rerr := io.ReadFull(src, plainBlock[cgf2InnerHeaderBytes:])
		if rerr != nil && rerr != io.EOF && rerr != io.ErrUnexpectedEOF {
			return EncryptedFileResult{}, rerr
		}
		final := rerr == io.EOF || rerr == io.ErrUnexpectedEOF
		plainSize += int64(n)
		_, _ = plainHasher.Write(plainBlock[cgf2InnerHeaderBytes : cgf2InnerHeaderBytes+n])

		if !final {
			if err := writeBlock(chunkIdx, fileChunkFlagData, n); err != nil {
				return EncryptedFileResult{}, err
			}
			chunkIdx++
			continue
		}

		dataBlocks := chunkIdx + 1
		targetBlocks := CGF2PaddedBlockCount(dataBlocks)
		if targetBlocks == dataBlocks {
			if err := writeBlock(chunkIdx, fileChunkFlagFinalData, n); err != nil {
				return EncryptedFileResult{}, err
			}
			break
		}

		if err := writeBlock(chunkIdx, fileChunkFlagData, n); err != nil {
			return EncryptedFileResult{}, err
		}
		chunkIdx++
		for chunkIdx < targetBlocks {
			flag := fileChunkFlagPadding
			if chunkIdx == targetBlocks-1 {
				flag = fileChunkFlagFinalPadding
			}
			if err := writeBlock(chunkIdx, flag, 0); err != nil {
				return EncryptedFileResult{}, err
			}
			chunkIdx++
		}
		break
	}

	return EncryptedFileResult{
		FileKeyB64:  relay.B64U(keyRaw),
		NonceB64:    relay.B64U(baseNonce),
		PlainSize:   plainSize,
		PlainSHA256: hex.EncodeToString(plainHasher.Sum(nil)),
		CipherSize:  cipherSize,
		CipherHash:  hex.EncodeToString(cipherHasher.Sum(nil)),
	}, nil
}

// EncryptFileStreamV1 encrypts src into dst using legacy CGF1 variable-length chunks for interop
// with v1 clients and legacy relays.
func EncryptFileStreamV1(src io.Reader, dst io.Writer) (EncryptedFileResult, error) {
	keyRaw, err := relay.RandomBytes(roomKeyBytes)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	baseNonce, err := relay.RandomBytes(gcmNonceBytes)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	return EncryptFileStreamV1WithKey(src, dst, keyRaw, baseNonce)
}

// EncryptFileStreamV1WithKey encrypts src into dst using caller-supplied CGF1 key and base nonce.
func EncryptFileStreamV1WithKey(src io.Reader, dst io.Writer, keyRaw, baseNonce []byte) (EncryptedFileResult, error) {
	if len(keyRaw) != roomKeyBytes || len(baseNonce) != gcmNonceBytes {
		return EncryptedFileResult{}, errors.New("invalid file key or nonce length")
	}
	block, err := aes.NewCipher(keyRaw)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return EncryptedFileResult{}, err
	}

	plainHasher := sha256.New()
	cipherHasher := sha256.New()
	outWriter := io.MultiWriter(dst, cipherHasher)

	var cipherSize int64
	if n, err := outWriter.Write([]byte(fileMagicHeader)); err != nil {
		return EncryptedFileResult{}, err
	} else {
		cipherSize += int64(n)
	}

	buf := make([]byte, fileChunkPlainBytes)
	var plainSize int64
	var chunkIdx uint64
	for {
		n, rerr := io.ReadFull(src, buf)
		if rerr != nil && rerr != io.EOF && rerr != io.ErrUnexpectedEOF {
			return EncryptedFileResult{}, rerr
		}
		final := rerr == io.EOF || rerr == io.ErrUnexpectedEOF
		plainChunk := buf[:n]
		plainSize += int64(n)
		_, _ = plainHasher.Write(plainChunk)

		flag := fileChunkFlagData
		if final {
			flag = fileChunkFlagFinalData
		}
		ct := aead.Seal(nil, chunkNonce(baseNonce, chunkIdx), plainChunk, chunkAAD(chunkIdx, flag))
		var hdr [5]byte
		binary.BigEndian.PutUint32(hdr[:4], uint32(len(ct)))
		hdr[4] = flag
		if wn, err := outWriter.Write(hdr[:]); err != nil {
			return EncryptedFileResult{}, err
		} else {
			cipherSize += int64(wn)
		}
		if wn, err := outWriter.Write(ct); err != nil {
			return EncryptedFileResult{}, err
		} else {
			cipherSize += int64(wn)
		}
		chunkIdx++
		if final {
			break
		}
	}

	return EncryptedFileResult{
		FileKeyB64:  relay.B64U(keyRaw),
		NonceB64:    relay.B64U(baseNonce),
		PlainSize:   plainSize,
		PlainSHA256: hex.EncodeToString(plainHasher.Sum(nil)),
		CipherSize:  cipherSize,
		CipherHash:  hex.EncodeToString(cipherHasher.Sum(nil)),
	}, nil
}

// DecryptFileStream decrypts a chunked AES-256-GCM blob produced by EncryptFileStream (CGF2)
// or EncryptFileStreamV1 (CGF1) and verifies the plaintext SHA-256 digest.
func DecryptFileStream(src io.Reader, dst io.Writer, fileKeyB64, nonceB64, expectedPlainSHA256 string) (int64, error) {
	keyRaw, err := relay.DecodeB64U(strings.TrimSpace(fileKeyB64))
	if err != nil || len(keyRaw) != roomKeyBytes {
		return 0, errors.New("invalid file key")
	}
	baseNonce, err := relay.DecodeB64U(strings.TrimSpace(nonceB64))
	if err != nil || len(baseNonce) != gcmNonceBytes {
		return 0, errors.New("invalid file nonce")
	}
	block, err := aes.NewCipher(keyRaw)
	if err != nil {
		return 0, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return 0, err
	}

	var magic [4]byte
	if _, err := io.ReadFull(src, magic[:]); err != nil {
		return 0, fmt.Errorf("read file header: %w", err)
	}

	plainHasher := sha256.New()
	var total int64
	switch string(magic[:]) {
	case fileMagicHeaderV2:
		total, err = decryptCGF2Stream(src, dst, aead, baseNonce, plainHasher)
	case fileMagicHeader:
		total, err = decryptCGF1Stream(src, dst, aead, baseNonce, plainHasher)
	default:
		return 0, errors.New("unsupported encrypted file format")
	}
	if err != nil {
		return 0, err
	}
	if exp := strings.TrimSpace(expectedPlainSHA256); exp != "" {
		got := hex.EncodeToString(plainHasher.Sum(nil))
		if !strings.EqualFold(got, exp) {
			return 0, errors.New("decrypted file digest mismatch")
		}
	}
	return total, nil
}

func decryptCGF2Stream(src io.Reader, dst io.Writer, aead cipher.AEAD, baseNonce []byte, plainHasher io.Writer) (int64, error) {
	ctBuf := make([]byte, cgf2BlockCipherBytes)
	var total int64
	var chunkIdx uint64
	sawFinal := false
	inPadding := false
	for {
		n, err := io.ReadFull(src, ctBuf)
		if err == io.EOF {
			break
		}
		if err != nil || n != cgf2BlockCipherBytes {
			return 0, errors.New("truncated CGF2 encrypted block")
		}
		if sawFinal {
			return 0, errors.New("unexpected trailing block after final CGF2 block")
		}
		plain, err := aead.Open(nil, chunkNonce(baseNonce, chunkIdx), ctBuf, cgf2ChunkAAD(chunkIdx))
		if err != nil {
			return 0, fmt.Errorf("decrypt CGF2 block %d: %w", chunkIdx, err)
		}
		if len(plain) != cgf2BlockPlainBytes {
			return 0, errors.New("invalid CGF2 plaintext block size")
		}
		dataLen := int(binary.BigEndian.Uint32(plain[:4]))
		flags := plain[4]
		if dataLen < 0 || dataLen > cgf2BlockDataCap || flags > fileChunkFlagFinalPadding {
			return 0, errors.New("invalid CGF2 inner block header")
		}
		isPadding := flags == fileChunkFlagPadding || flags == fileChunkFlagFinalPadding
		if isPadding {
			if dataLen != 0 {
				return 0, errors.New("non-empty CGF2 padding block")
			}
			inPadding = true
		} else {
			if inPadding {
				return 0, errors.New("unexpected data block after CGF2 padding")
			}
			if dataLen > 0 {
				payload := plain[cgf2InnerHeaderBytes : cgf2InnerHeaderBytes+dataLen]
				if _, err := dst.Write(payload); err != nil {
					return 0, err
				}
				_, _ = plainHasher.Write(payload)
				total += int64(dataLen)
			}
		}
		chunkIdx++
		if flags == fileChunkFlagFinalData || flags == fileChunkFlagFinalPadding {
			sawFinal = true
		}
	}
	if !sawFinal {
		return 0, errors.New("truncated CGF2 encrypted file stream")
	}
	return total, nil
}

func decryptCGF1Stream(src io.Reader, dst io.Writer, aead cipher.AEAD, baseNonce []byte, plainHasher io.Writer) (int64, error) {
	var total int64
	var chunkIdx uint64
	sawFinal := false
	for {
		var hdr [5]byte
		_, err := io.ReadFull(src, hdr[:])
		if err == io.EOF {
			break
		}
		if err != nil {
			return 0, fmt.Errorf("read chunk header: %w", err)
		}
		if sawFinal {
			return 0, errors.New("unexpected trailing bytes after final chunk")
		}
		ctLen := binary.BigEndian.Uint32(hdr[:4])
		flags := hdr[4]
		if flags != fileChunkFlagData && flags != fileChunkFlagFinalData {
			return 0, errors.New("invalid CGF1 chunk flag")
		}
		if ctLen == 0 || ctLen > fileChunkPlainBytes+1024 {
			return 0, errors.New("invalid encrypted chunk length")
		}
		ct := make([]byte, ctLen)
		if _, err := io.ReadFull(src, ct); err != nil {
			return 0, fmt.Errorf("read chunk body: %w", err)
		}
		plain, err := aead.Open(nil, chunkNonce(baseNonce, chunkIdx), ct, chunkAAD(chunkIdx, flags))
		if err != nil {
			return 0, fmt.Errorf("decrypt file chunk %d: %w", chunkIdx, err)
		}
		if len(plain) > 0 {
			if _, err := dst.Write(plain); err != nil {
				return 0, err
			}
			_, _ = plainHasher.Write(plain)
			total += int64(len(plain))
		}
		chunkIdx++
		if flags == fileChunkFlagFinalData {
			sawFinal = true
		}
	}
	if !sawFinal {
		return 0, errors.New("truncated encrypted file stream")
	}
	return total, nil
}
