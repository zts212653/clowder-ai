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
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	roomKeyBytes        = 32
	gcmNonceBytes       = 12
	fileChunkPlainBytes = 64 << 10            // 64 KiB chunked streaming AEAD
	inviteClockSkew     = 30 * 24 * time.Hour // sealed invites may sit while peer is offline
	fileMagicHeader     = "CGF1"
)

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

func chunkAAD(chunkIdx uint64, final bool) []byte {
	var aad [9]byte
	binary.BigEndian.PutUint64(aad[:8], chunkIdx)
	if final {
		aad[8] = 1
	}
	return aad[:]
}

// EncryptFileStream encrypts src into dst using chunked AES-256-GCM with a fresh random fileKey.
// Format: 4-byte magic ("CGF1") + repeated [uint32 len | uint8 final | ciphertext+tag].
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
		// An exact multiple of the chunk size needs an empty final chunk.
		plainChunk := buf[:n]
		plainSize += int64(n)
		_, _ = plainHasher.Write(plainChunk)

		ct := aead.Seal(nil, chunkNonce(baseNonce, chunkIdx), plainChunk, chunkAAD(chunkIdx, final))
		var hdr [5]byte
		binary.BigEndian.PutUint32(hdr[:4], uint32(len(ct)))
		if final {
			hdr[4] = 1
		}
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

// DecryptFileStream decrypts a chunked AES-256-GCM blob produced by EncryptFileStream and verifies SHA-256.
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
	if string(magic[:]) != fileMagicHeader {
		return 0, errors.New("unsupported encrypted file format")
	}

	plainHasher := sha256.New()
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
		final := hdr[4] == 1
		if ctLen == 0 || ctLen > fileChunkPlainBytes+1024 {
			return 0, errors.New("invalid encrypted chunk length")
		}
		ct := make([]byte, ctLen)
		if _, err := io.ReadFull(src, ct); err != nil {
			return 0, fmt.Errorf("read chunk body: %w", err)
		}
		plain, err := aead.Open(nil, chunkNonce(baseNonce, chunkIdx), ct, chunkAAD(chunkIdx, final))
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
		if final {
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
