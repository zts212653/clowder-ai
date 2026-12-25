package friends

import (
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
	fileChunkPlainBytes = 64 << 10            // 64 KiB chunked streaming AEAD
	fileChunkOverhead   = 5 + 16              // 4B len + 1B flags + 16B GCM tag
	inviteClockSkew     = 30 * 24 * time.Hour // sealed invites may sit while peer is offline
	fileMagicHeader     = "CGF1"
	fileMagicHeaderV2   = "CGF2"

	fileChunkFlagData         uint8 = 0
	fileChunkFlagFinalData    uint8 = 1
	fileChunkFlagPadding      uint8 = 2
	fileChunkFlagFinalPadding uint8 = 3
)

var filePaddingBuckets = [...]int64{
	64 << 10,
	128 << 10,
	256 << 10,
	512 << 10,
	1 << 20,
	2 << 20,
	4 << 20,
	8 << 20,
	16 << 20,
	relay.DefaultMaxRoomFileBytes,
	relay.MaxPeerCipherBytes,
}

// PaddedFileBucketSize returns the discrete ciphertext size bucket (>= rawCipherSize) used by CGF2
// to defeat exact file-size fingerprinting on the blind relay.
func PaddedFileBucketSize(rawCipherSize int64) int64 {
	for _, b := range filePaddingBuckets {
		if b == rawCipherSize || b >= rawCipherSize+fileChunkOverhead {
			return b
		}
	}
	return rawCipherSize
}

// SignedGroupEnvelope wraps a group WireMessage JSON payload inside an end-to-end ECDSA P-256
// signature so receivers verify sender authenticity without trusting relay-supplied sender metadata.
type SignedGroupEnvelope struct {
	Version        int             `json:"v"`
	SenderDeviceID string          `json:"senderDeviceId"`
	SentAt         string          `json:"sentAt"`
	Payload        json.RawMessage `json:"payload"`
	Sig            string          `json:"sig"`
}

// BuildGroupMessageTranscript builds the canonical signing input bound to room, epoch, msgId, sender, timestamp, and payload digest.
func BuildGroupMessageTranscript(roomID string, epoch int, msgID, senderDeviceID, sentAt string, payload []byte) []byte {
	sum := sha256.Sum256(payload)
	return []byte("clowder-group-msg-v2|" +
		strings.TrimSpace(roomID) + "|" +
		strconv.Itoa(epoch) + "|" +
		strings.TrimSpace(msgID) + "|" +
		strings.TrimSpace(senderDeviceID) + "|" +
		strings.TrimSpace(sentAt) + "|" +
		hex.EncodeToString(sum[:]))
}

// SealSignedGroupEnvelope wraps payloadJSON in a v2 end-to-end signed envelope bound to (roomID, epoch, msgID).
func SealSignedGroupEnvelope(id *relay.IdentityKey, roomID string, epoch int, msgID string, payloadJSON []byte) ([]byte, error) {
	if id == nil {
		return nil, errors.New("missing signing identity")
	}
	senderID := id.DeviceID()
	sentAt := time.Now().UTC().Format(time.RFC3339)
	transcript := BuildGroupMessageTranscript(roomID, epoch, msgID, senderID, sentAt, payloadJSON)
	sig, err := id.Sign(transcript)
	if err != nil {
		return nil, err
	}
	env := SignedGroupEnvelope{
		Version:        2,
		SenderDeviceID: senderID,
		SentAt:         sentAt,
		Payload:        json.RawMessage(payloadJSON),
		Sig:            relay.B64U(sig),
	}
	return json.Marshal(env)
}

var (
	errUnknownGroupSenderPub = errors.New("unknown group sender public key")
	errInvalidGroupSenderSig = errors.New("invalid group message signature")
)

// OpenGroupWirePayload decodes a decrypted room message plaintext (supporting v2 end-to-end signed
// envelopes and legacy v1 payloads) and returns the authenticated senderDeviceID, effective timestamp,
// and WireMessage payload.
func OpenGroupWirePayload(
	roomID string,
	epoch int,
	msgID string,
	plain []byte,
	relaySenderDeviceID string,
	relayCreatedAt string,
	lookupSenderPub func(deviceID string) ([]byte, bool),
) (senderDeviceID string, effectiveCreatedAt string, wire WireMessage, err error) {
	var env SignedGroupEnvelope
	if err := json.Unmarshal(plain, &env); err != nil {
		return "", "", WireMessage{}, err
	}
	relaySender := strings.TrimSpace(relaySenderDeviceID)

	// v2 zero-trust signed envelope (required whenever relay sender metadata is omitted).
	if env.Version >= 2 || len(env.Payload) > 0 || strings.TrimSpace(env.Sig) != "" {
		claimedSender := strings.TrimSpace(env.SenderDeviceID)
		sigB64 := strings.TrimSpace(env.Sig)
		if claimedSender == "" || sigB64 == "" || len(env.Payload) == 0 {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		// Reject relay header tampering if relay supplied a conflicting sender label.
		if relaySender != "" && relaySender != claimedSender {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		if lookupSenderPub == nil {
			return "", "", WireMessage{}, errUnknownGroupSenderPub
		}
		pubRaw, ok := lookupSenderPub(claimedSender)
		if !ok || len(pubRaw) != 65 {
			return "", "", WireMessage{}, errUnknownGroupSenderPub
		}
		if relay.KeyIDFromPublicBytes(pubRaw) != claimedSender {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		sigRaw, decErr := relay.DecodeB64U(sigB64)
		if decErr != nil {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		transcript := BuildGroupMessageTranscript(roomID, epoch, msgID, claimedSender, env.SentAt, env.Payload)
		if !relay.VerifyRawSignature(pubRaw, transcript, sigRaw) {
			return "", "", WireMessage{}, errInvalidGroupSenderSig
		}
		if err := json.Unmarshal(env.Payload, &wire); err != nil {
			return "", "", WireMessage{}, err
		}
		ts := strings.TrimSpace(env.SentAt)
		if ts == "" {
			ts = strings.TrimSpace(relayCreatedAt)
		}
		return claimedSender, ts, wire, nil
	}

	// Legacy v1 unsigned payload (only accepted when relay supplied a non-empty senderDeviceId).
	if relaySender == "" {
		return "", "", WireMessage{}, errInvalidGroupSenderSig
	}
	if err := json.Unmarshal(plain, &wire); err != nil {
		return "", "", WireMessage{}, err
	}
	return relaySender, strings.TrimSpace(relayCreatedAt), wire, nil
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

// EncryptFileStream encrypts src into dst using chunked AES-256-GCM (CGF2) with a fresh random fileKey
// and bucketed ciphertext padding so relays cannot fingerprint exact plaintext sizes.
// Format: 4-byte magic ("CGF2") + repeated [uint32 len | uint8 flags | ciphertext+tag].
func EncryptFileStream(src io.Reader, dst io.Writer) (EncryptedFileResult, error) {
	keyRaw, err := relay.RandomBytes(roomKeyBytes)
	if err != nil {
		return EncryptedFileResult{}, err
	}
	baseNonce, err := relay.RandomBytes(gcmNonceBytes)
	if err != nil {
		return EncryptedFileResult{}, err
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

	writeFrame := func(idx uint64, flags uint8, plain []byte) error {
		ct := aead.Seal(nil, chunkNonce(baseNonce, idx), plain, chunkAAD(idx, flags))
		var hdr [5]byte
		binary.BigEndian.PutUint32(hdr[:4], uint32(len(ct)))
		hdr[4] = flags
		if wn, err := outWriter.Write(hdr[:]); err != nil {
			return err
		} else {
			cipherSize += int64(wn)
		}
		if wn, err := outWriter.Write(ct); err != nil {
			return err
		} else {
			cipherSize += int64(wn)
		}
		return nil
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

		if !final {
			if err := writeFrame(chunkIdx, fileChunkFlagData, plainChunk); err != nil {
				return EncryptedFileResult{}, err
			}
			chunkIdx++
			continue
		}

		// Final plaintext chunk: determine whether we pad to a discrete bucket size.
		afterLastPlain := cipherSize + int64(len(plainChunk)) + fileChunkOverhead
		targetSize := PaddedFileBucketSize(afterLastPlain)
		padRem := targetSize - afterLastPlain
		if padRem < fileChunkOverhead {
			if err := writeFrame(chunkIdx, fileChunkFlagFinalData, plainChunk); err != nil {
				return EncryptedFileResult{}, err
			}
			break
		}

		if err := writeFrame(chunkIdx, fileChunkFlagData, plainChunk); err != nil {
			return EncryptedFileResult{}, err
		}
		chunkIdx++

		zeroPad := make([]byte, fileChunkPlainBytes)
		maxPadFrame := int64(fileChunkPlainBytes + fileChunkOverhead)
		for padRem > 0 {
			if padRem <= maxPadFrame {
				padPlainLen := padRem - fileChunkOverhead
				if err := writeFrame(chunkIdx, fileChunkFlagFinalPadding, zeroPad[:padPlainLen]); err != nil {
					return EncryptedFileResult{}, err
				}
				padRem = 0
				break
			}
			frameBytes := maxPadFrame
			if padRem-frameBytes < fileChunkOverhead {
				frameBytes = padRem - fileChunkOverhead
			}
			padPlainLen := frameBytes - fileChunkOverhead
			if err := writeFrame(chunkIdx, fileChunkFlagPadding, zeroPad[:padPlainLen]); err != nil {
				return EncryptedFileResult{}, err
			}
			padRem -= frameBytes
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

// DecryptFileStream decrypts a chunked AES-256-GCM blob produced by EncryptFileStream (CGF1 or CGF2)
// and verifies the plaintext SHA-256 digest.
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
	isV2 := false
	switch string(magic[:]) {
	case fileMagicHeader:
		isV2 = false
	case fileMagicHeaderV2:
		isV2 = true
	default:
		return 0, errors.New("unsupported encrypted file format")
	}

	plainHasher := sha256.New()
	var total int64
	var chunkIdx uint64
	sawFinal := false
	inPadding := false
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
		if !isV2 && flags != fileChunkFlagData && flags != fileChunkFlagFinalData {
			return 0, errors.New("invalid CGF1 chunk flag")
		}
		if isV2 && flags > fileChunkFlagFinalPadding {
			return 0, errors.New("invalid CGF2 chunk flag")
		}
		isPadding := flags == fileChunkFlagPadding || flags == fileChunkFlagFinalPadding
		if inPadding && !isPadding {
			return 0, errors.New("unexpected data chunk after padding")
		}
		if isPadding {
			inPadding = true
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
		if !isPadding && len(plain) > 0 {
			if _, err := dst.Write(plain); err != nil {
				return 0, err
			}
			_, _ = plainHasher.Write(plain)
			total += int64(len(plain))
		}
		chunkIdx++
		if flags == fileChunkFlagFinalData || flags == fileChunkFlagFinalPadding {
			sawFinal = true
		}
	}
	if !sawFinal {
		return 0, errors.New("truncated encrypted file stream")
	}
	if exp := strings.TrimSpace(expectedPlainSHA256); exp != "" {
		got := hex.EncodeToString(plainHasher.Sum(nil))
		if !strings.EqualFold(got, exp) {
			return 0, errors.New("decrypted file digest mismatch")
		}
	}
	return total, nil
}
