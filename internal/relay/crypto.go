package relay

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"sync"
)

const (
	dirClientToDaemon byte = 0x01
	dirDaemonToClient byte = 0x02
)

// IdentityKey is a long-term ECDSA P-256 identity keypair.
type IdentityKey struct {
	Priv *ecdsa.PrivateKey
}

// GenerateIdentityKey creates a fresh ECDSA P-256 identity keypair.
func GenerateIdentityKey() (*IdentityKey, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate ecdsa p256 key: %w", err)
	}
	return &IdentityKey{Priv: priv}, nil
}

// ParseIdentityPrivateKey restores an ECDSA P-256 identity keypair from raw 32-byte scalar d.
func ParseIdentityPrivateKey(rawD []byte) (*IdentityKey, error) {
	if len(rawD) != 32 {
		return nil, fmt.Errorf("invalid p256 private scalar length: %d", len(rawD))
	}
	ecdhKey, err := ecdh.P256().NewPrivateKey(rawD)
	if err != nil {
		return nil, fmt.Errorf("validate p256 scalar: %w", err)
	}
	pubBytes := ecdhKey.PublicKey().Bytes()
	pub, err := ParsePublicKeyRaw(pubBytes)
	if err != nil {
		return nil, err
	}
	priv := &ecdsa.PrivateKey{
		PublicKey: *pub,
		D:         new(big.Int).SetBytes(rawD),
	}
	return &IdentityKey{Priv: priv}, nil
}

// PrivateBytes returns the 32-byte big-endian private scalar d.
func (k *IdentityKey) PrivateBytes() []byte {
	out := make([]byte, 32)
	k.Priv.D.FillBytes(out)
	return out
}

// PublicBytes returns the 65-byte uncompressed SEC1 public key (0x04 || X || Y),
// matching Web Crypto API exportKey("raw").
func (k *IdentityKey) PublicBytes() []byte {
	return EncodePublicKeyRaw(&k.Priv.PublicKey)
}

// DeviceID derives the canonical 16-hex-char device identifier from the public key.
func (k *IdentityKey) DeviceID() string {
	return KeyIDFromPublicBytes(k.PublicBytes())
}

// Sign computes a 64-byte IEEE P1363 raw (r || s) ECDSA-SHA256 signature,
// matching Web Crypto API ECDSA sign/verify.
func (k *IdentityKey) Sign(msg []byte) ([]byte, error) {
	digest := sha256.Sum256(msg)
	r, s, err := ecdsa.Sign(rand.Reader, k.Priv, digest[:])
	if err != nil {
		return nil, err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return sig, nil
}

// EncodePublicKeyRaw encodes an ECDSA P-256 public key as 65-byte uncompressed SEC1 (0x04 || X || Y).
func EncodePublicKeyRaw(pub *ecdsa.PublicKey) []byte {
	out := make([]byte, 65)
	out[0] = 0x04
	pub.X.FillBytes(out[1:33])
	pub.Y.FillBytes(out[33:65])
	return out
}

// ParsePublicKeyRaw parses a 65-byte uncompressed SEC1 P-256 public key and validates it lies on P-256.
func ParsePublicKeyRaw(raw []byte) (*ecdsa.PublicKey, error) {
	if len(raw) != 65 || raw[0] != 0x04 {
		return nil, fmt.Errorf("invalid uncompressed p256 public key (len=%d)", len(raw))
	}
	if _, err := ecdh.P256().NewPublicKey(raw); err != nil {
		return nil, fmt.Errorf("invalid p256 curve point: %w", err)
	}
	return &ecdsa.PublicKey{
		Curve: elliptic.P256(),
		X:     new(big.Int).SetBytes(raw[1:33]),
		Y:     new(big.Int).SetBytes(raw[33:65]),
	}, nil
}

// VerifyRawSignature verifies a 64-byte IEEE P1363 (r || s) ECDSA-SHA256 signature.
func VerifyRawSignature(pubRaw, msg, sig []byte) bool {
	if len(sig) != 64 {
		return false
	}
	pub, err := ParsePublicKeyRaw(pubRaw)
	if err != nil {
		return false
	}
	digest := sha256.Sum256(msg)
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	if r.Sign() <= 0 || s.Sign() <= 0 {
		return false
	}
	return ecdsa.Verify(pub, digest[:], r, s)
}

// KeyIDFromPublicBytes computes the canonical 16-hex-char ID from raw 65-byte public key.
func KeyIDFromPublicBytes(pubRaw []byte) string {
	sum := sha256.Sum256(pubRaw)
	return hex.EncodeToString(sum[:8])
}

// FormatFingerprint formats a 16-hex-char ID as uppercase groups: "8F3A · C91D · 2B04 · 7E11".
func FormatFingerprint(id string) string {
	upper := strings.ToUpper(strings.TrimSpace(id))
	if len(upper) < 12 {
		return upper
	}
	var parts []string
	for i := 0; i < len(upper); i += 4 {
		end := i + 4
		if end > len(upper) {
			end = len(upper)
		}
		parts = append(parts, upper[i:end])
	}
	return strings.Join(parts, " · ")
}

// RandomBytes returns n cryptographically secure random bytes.
func RandomBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	return b, nil
}

// B64U encodes raw bytes using unpadded URL-safe base64.
func B64U(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

// DecodeB64U decodes unpadded URL-safe base64.
func DecodeB64U(s string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimSpace(s))
}

// ComputePairProof computes HMAC-SHA256(pairSecret, transcript).
func ComputePairProof(pairSecret, transcript []byte) []byte {
	mac := hmac.New(sha256.New, pairSecret)
	_, _ = mac.Write(transcript)
	return mac.Sum(nil)
}

// VerifyPairProof verifies an HMAC-SHA256 pair proof in constant time.
func VerifyPairProof(pairSecret, transcript, proof []byte) bool {
	if len(pairSecret) == 0 || len(proof) != sha256.Size {
		return false
	}
	expected := ComputePairProof(pairSecret, transcript)
	return subtle.ConstantTimeCompare(expected, proof) == 1
}

// Transcript builders (shared byte-for-byte with web/src/lib/relayCrypto.ts).
func BuildRegisterTranscript(deviceID, nonce string) []byte {
	return []byte("clowder-relay-v1:reg|" + deviceID + "|" + nonce)
}

func BuildHandshakeInitTranscript(deviceID, clientID, clientEphPubB64, clientNonceB64 string) []byte {
	return []byte("clowder-relay-v1:init|" + deviceID + "|" + clientID + "|" + clientEphPubB64 + "|" + clientNonceB64)
}

func BuildHandshakeRespTranscript(deviceID, clientID, clientEphPubB64, clientNonceB64, daemonEphPubB64, daemonNonceB64 string) []byte {
	return []byte("clowder-relay-v1:resp|" + deviceID + "|" + clientID + "|" + clientEphPubB64 + "|" + clientNonceB64 + "|" + daemonEphPubB64 + "|" + daemonNonceB64)
}

// BuildNodePairTranscript constructs the canonical HMAC transcript for one-step bidirectional owned-node pairing.
func BuildNodePairTranscript(targetDeviceID, initiatorDeviceID, reqID string) []byte {
	return []byte("clowder-relay-v1:node_pair|" + targetDeviceID + "|" + initiatorDeviceID + "|" + reqID)
}

// BuildClientVoucherTranscript constructs the canonical ECDSA transcript signed by a same-sovereignty
// host vouching for one of its paired clients to connect to another owned host.
func BuildClientVoucherTranscript(issuerDeviceID, targetDeviceID, clientID, clientSignPub, clientKind string, issuedAt, expiresAt int64) []byte {
	return []byte(fmt.Sprintf(
		"clowder-relay-v1:voucher|%s|%s|%s|%s|%s|%d|%d",
		issuerDeviceID, targetDeviceID, clientID, clientSignPub, normalizeClientKind(clientKind), issuedAt, expiresAt,
	))
}

// SessionCipher provides bidirectional forward-secret AES-256-GCM framing with strict monotonic sequence checks.
type SessionCipher struct {
	sessionID  string
	isDaemon   bool
	streamRoot []byte
	sendDir    byte
	recvDir    byte
	sendAEAD   cipher.AEAD
	recvAEAD   cipher.AEAD

	sendMu  sync.Mutex
	sendSeq uint64

	recvMu  sync.Mutex
	recvSeq uint64
}

// StreamCipher provides directional AES-256-GCM binary chunk framing for one independent
// direct LAN data stream derived from a live SessionCipher.
type StreamCipher struct {
	sessionID string
	streamID  string
	sendDir   byte
	recvDir   byte
	sendAEAD  cipher.AEAD
	recvAEAD  cipher.AEAD

	sendMu  sync.Mutex
	sendSeq uint64

	recvMu  sync.Mutex
	recvSeq uint64
}

// DeriveSessionCipher performs ECDH P-256 + HKDF-SHA256 to derive directional AES-256-GCM keys.
// Set isDaemon=true on the daemon side and isDaemon=false on the client side.
func DeriveSessionCipher(sessionID string, myEph *ecdh.PrivateKey, peerEphRaw []byte, transcript2 []byte, isDaemon bool) (*SessionCipher, error) {
	peerPub, err := ecdh.P256().NewPublicKey(peerEphRaw)
	if err != nil {
		return nil, fmt.Errorf("parse peer eph pub: %w", err)
	}
	shared, err := myEph.ECDH(peerPub)
	if err != nil {
		return nil, fmt.Errorf("ecdh shared secret: %w", err)
	}
	salt := sha256.Sum256(transcript2)
	c2dKey, err := hkdf.Key(sha256.New, shared, salt[:], "clowder-relay-v1:c2d", 32)
	if err != nil {
		return nil, fmt.Errorf("hkdf c2d: %w", err)
	}
	d2cKey, err := hkdf.Key(sha256.New, shared, salt[:], "clowder-relay-v1:d2c", 32)
	if err != nil {
		return nil, fmt.Errorf("hkdf d2c: %w", err)
	}
	streamRoot, err := hkdf.Key(sha256.New, shared, salt[:], "clowder-relay-v1:stream", 32)
	if err != nil {
		return nil, fmt.Errorf("hkdf stream: %w", err)
	}
	c2dBlock, err := aes.NewCipher(c2dKey)
	if err != nil {
		return nil, err
	}
	c2dGCM, err := cipher.NewGCM(c2dBlock)
	if err != nil {
		return nil, err
	}
	d2cBlock, err := aes.NewCipher(d2cKey)
	if err != nil {
		return nil, err
	}
	d2cGCM, err := cipher.NewGCM(d2cBlock)
	if err != nil {
		return nil, err
	}
	sc := &SessionCipher{sessionID: sessionID, isDaemon: isDaemon, streamRoot: streamRoot}
	if isDaemon {
		sc.sendDir = dirDaemonToClient
		sc.recvDir = dirClientToDaemon
		sc.sendAEAD = d2cGCM
		sc.recvAEAD = c2dGCM
	} else {
		sc.sendDir = dirClientToDaemon
		sc.recvDir = dirDaemonToClient
		sc.sendAEAD = c2dGCM
		sc.recvAEAD = d2cGCM
	}
	return sc, nil
}

func makeFrameNonce(dir byte, seq uint64) []byte {
	var nonce [12]byte
	nonce[0] = dir
	binary.BigEndian.PutUint64(nonce[4:12], seq)
	return nonce[:]
}

func makeFrameAAD(sessionID string, dir byte, seq uint64) []byte {
	aad := make([]byte, len(sessionID)+1+8)
	copy(aad, sessionID)
	aad[len(sessionID)] = dir
	binary.BigEndian.PutUint64(aad[len(sessionID)+1:], seq)
	return aad
}

// Seal encrypts plaintext using the next monotonic send sequence number.
func (sc *SessionCipher) Seal(plaintext []byte) (uint64, []byte) {
	sc.sendMu.Lock()
	sc.sendSeq++
	seq := sc.sendSeq
	sc.sendMu.Unlock()

	nonce := makeFrameNonce(sc.sendDir, seq)
	aad := makeFrameAAD(sc.sessionID, sc.sendDir, seq)
	ct := sc.sendAEAD.Seal(nil, nonce, plaintext, aad)
	return seq, ct
}

// Open decrypts ciphertext and enforces strictly increasing sequence numbers to block replays.
func (sc *SessionCipher) Open(seq uint64, ciphertext []byte) ([]byte, error) {
	sc.recvMu.Lock()
	defer sc.recvMu.Unlock()
	if seq == 0 || seq <= sc.recvSeq {
		return nil, errors.New("replayed or out-of-order frame sequence")
	}
	nonce := makeFrameNonce(sc.recvDir, seq)
	aad := makeFrameAAD(sc.sessionID, sc.recvDir, seq)
	pt, err := sc.recvAEAD.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, fmt.Errorf("decrypt frame: %w", err)
	}
	sc.recvSeq = seq
	return pt, nil
}

// DeriveStreamCipher derives an independent forward-secret directional StreamCipher for one
// direct LAN binary stream identified by streamID.
func (sc *SessionCipher) DeriveStreamCipher(streamID string) (*StreamCipher, error) {
	if sc == nil || len(sc.streamRoot) != 32 {
		return nil, errors.New("stream key unavailable")
	}
	sid := strings.TrimSpace(streamID)
	if sid == "" {
		return nil, errors.New("empty stream id")
	}
	subSalt := sha256.Sum256([]byte("clowder-relay-v1:stream-salt|" + sc.sessionID + "|" + sid))
	c2dKey, err := hkdf.Key(sha256.New, sc.streamRoot, subSalt[:], "c2d", 32)
	if err != nil {
		return nil, err
	}
	d2cKey, err := hkdf.Key(sha256.New, sc.streamRoot, subSalt[:], "d2c", 32)
	if err != nil {
		return nil, err
	}
	c2dBlock, err := aes.NewCipher(c2dKey)
	if err != nil {
		return nil, err
	}
	c2dGCM, err := cipher.NewGCM(c2dBlock)
	if err != nil {
		return nil, err
	}
	d2cBlock, err := aes.NewCipher(d2cKey)
	if err != nil {
		return nil, err
	}
	d2cGCM, err := cipher.NewGCM(d2cBlock)
	if err != nil {
		return nil, err
	}
	out := &StreamCipher{sessionID: sc.sessionID, streamID: sid}
	if sc.isDaemon {
		out.sendDir = dirDaemonToClient
		out.recvDir = dirClientToDaemon
		out.sendAEAD = d2cGCM
		out.recvAEAD = c2dGCM
	} else {
		out.sendDir = dirClientToDaemon
		out.recvDir = dirDaemonToClient
		out.sendAEAD = c2dGCM
		out.recvAEAD = d2cGCM
	}
	return out, nil
}

func makeStreamFrameAAD(sessionID, streamID string, dir, flag byte, seq uint64) []byte {
	aad := make([]byte, len(sessionID)+1+len(streamID)+2+8)
	off := copy(aad, sessionID)
	aad[off] = '|'
	off++
	off += copy(aad[off:], streamID)
	aad[off] = dir
	aad[off+1] = flag
	binary.BigEndian.PutUint64(aad[off+2:], seq)
	return aad
}

// SealBinaryFrame encrypts plaintext into a single binary wire frame: [1B flag][8B seq BE][ct].
func (sc *StreamCipher) SealBinaryFrame(flag byte, plaintext []byte) []byte {
	sc.sendMu.Lock()
	sc.sendSeq++
	seq := sc.sendSeq
	sc.sendMu.Unlock()

	nonce := makeFrameNonce(sc.sendDir, seq)
	aad := makeStreamFrameAAD(sc.sessionID, sc.streamID, sc.sendDir, flag, seq)
	ct := sc.sendAEAD.Seal(nil, nonce, plaintext, aad)
	frame := make([]byte, 9+len(ct))
	frame[0] = flag
	binary.BigEndian.PutUint64(frame[1:9], seq)
	copy(frame[9:], ct)
	return frame
}

// OpenCiphertext decrypts a specific (flag, seq) ciphertext enforcing strict monotonic sequence numbers.
func (sc *StreamCipher) OpenCiphertext(flag byte, seq uint64, ciphertext []byte) ([]byte, error) {
	sc.recvMu.Lock()
	defer sc.recvMu.Unlock()
	if seq == 0 || seq <= sc.recvSeq {
		return nil, errors.New("replayed or out-of-order stream frame")
	}
	nonce := makeFrameNonce(sc.recvDir, seq)
	aad := makeStreamFrameAAD(sc.sessionID, sc.streamID, sc.recvDir, flag, seq)
	pt, err := sc.recvAEAD.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, fmt.Errorf("decrypt stream frame: %w", err)
	}
	sc.recvSeq = seq
	return pt, nil
}

// OpenBinaryFrame decodes and decrypts a binary wire frame: [1B flag][8B seq BE][ct].
func (sc *StreamCipher) OpenBinaryFrame(frame []byte) (byte, []byte, error) {
	if len(frame) < 9+16 {
		return 0, nil, errors.New("truncated stream frame")
	}
	flag := frame[0]
	seq := binary.BigEndian.Uint64(frame[1:9])
	pt, err := sc.OpenCiphertext(flag, seq, frame[9:])
	if err != nil {
		return 0, nil, err
	}
	return flag, pt, nil
}
