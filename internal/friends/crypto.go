package friends

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	packetVersion        = 1
	maxPacketClockSkew   = 5 * time.Minute
	maxMailboxPacketAge  = relay.DefaultPeerMailboxTTL + maxPacketClockSkew
	maxWirePacketBytes   = 256 << 10 // 256 KiB plain-text friendly cap
	hkdfPacketInfoPrefix = "clowder-friends-v1:"
)

// Packet kinds carried over both LAN direct HTTP and the blind relay.
const (
	KindCardLookup        = "card_lookup"
	KindCardReply         = "card_reply"
	KindFriendRequest     = "friend_request"
	KindFriendAccept      = "friend_accept"
	KindFriendReject      = "friend_reject"
	KindFriendCancel      = "friend_cancel"
	KindMessage           = "message"
	KindFileMessage       = relay.PeerFileMessageKind
	KindDirectChat        = "direct_chat"
	KindDirectFileChat    = relay.DirectFileChatMessageKind
	KindPing              = "ping"
	KindReply             = "reply"
	KindGroupInvite       = "group_invite"
	KindGroupFilePush     = relay.GroupFileMessageKind
	KindNodePair          = "node_pair"
	KindDevicePing        = "device_ping"
	KindDeviceMessage     = "device_message"
	KindDeviceFileMessage = relay.DeviceFileMessageKind
)

var (
	ErrUnauthorizedPeer = errors.New("unknown or unauthorized friend")
	ErrInvalidSignature = errors.New("invalid packet signature")
	ErrPacketExpired    = errors.New("packet timestamp out of window")
)

// WirePacket is the signed & end-to-end encrypted envelope used identically across
// LAN direct delivery and Tencent Cloud blind relay delivery.
type WirePacket struct {
	Version      int    `json:"v"`
	Kind         string `json:"kind"`
	FromDeviceID string `json:"fromDeviceId"`
	FromSignPub  string `json:"fromSignPub"`
	ToDeviceID   string `json:"toDeviceId"`
	EphPub       string `json:"ephPub"` // b64u 65-byte uncompressed P-256 ephemeral public key
	Nonce        string `json:"nonce"`  // b64u 12-byte AES-GCM nonce
	Timestamp    int64  `json:"ts"`     // Unix seconds
	Ct           string `json:"ct"`     // b64u AES-256-GCM ciphertext
	Sig          string `json:"sig"`    // b64u 64-byte ECDSA P-256 signature over canonical transcript
}

// CardLookupPacket is a signed challenge/response packet used to resolve a permanent 16-hex
// Friend ID to its verified P-256 public key without trusting the relay.
type CardLookupPacket struct {
	Version      int    `json:"v"`
	Kind         string `json:"kind"` // KindCardLookup | KindCardReply
	FromDeviceID string `json:"fromDeviceId"`
	FromSignPub  string `json:"fromSignPub"`
	ToDeviceID   string `json:"toDeviceId"`
	Nonce        string `json:"nonce"`
	Timestamp    int64  `json:"ts"`
	Sig          string `json:"sig"`
}

// OpenedPacket holds the authenticated sender identity and decrypted payload.
type OpenedPacket struct {
	Kind         string
	FromDeviceID string
	FromSignPub  []byte
	Plaintext    []byte
}

func buildPacketTranscript(p WirePacket) []byte {
	return []byte(fmt.Sprintf(
		"clowder-friends-v1|%d|%s|%s|%s|%s|%s|%s|%d|%s",
		p.Version, p.Kind, p.FromDeviceID, p.FromSignPub, p.ToDeviceID, p.EphPub, p.Nonce, p.Timestamp, p.Ct,
	))
}

func buildCardLookupTranscript(p CardLookupPacket) []byte {
	return []byte(fmt.Sprintf(
		"clowder-friends-card-v1|%d|%s|%s|%s|%s|%s|%d",
		p.Version, p.Kind, p.FromDeviceID, p.FromSignPub, p.ToDeviceID, p.Nonce, p.Timestamp,
	))
}

// SealCardLookup creates a signed card_lookup or card_reply packet bound to nonce.
func SealCardLookup(senderID *relay.IdentityKey, toDeviceID, kind, nonce string) ([]byte, error) {
	if senderID == nil {
		return nil, errors.New("missing sender identity")
	}
	toDeviceID = strings.TrimSpace(toDeviceID)
	nonce = strings.TrimSpace(nonce)
	if toDeviceID == "" || nonce == "" {
		return nil, errors.New("invalid card lookup parameters")
	}
	p := CardLookupPacket{
		Version:      packetVersion,
		Kind:         kind,
		FromDeviceID: senderID.DeviceID(),
		FromSignPub:  relay.B64U(senderID.PublicBytes()),
		ToDeviceID:   toDeviceID,
		Nonce:        nonce,
		Timestamp:    time.Now().Unix(),
	}
	sig, err := senderID.Sign(buildCardLookupTranscript(p))
	if err != nil {
		return nil, err
	}
	p.Sig = relay.B64U(sig)
	return json.Marshal(p)
}

// OpenCardLookup validates a signed card_lookup or card_reply packet, verifying key-ID binding,
// recipient binding, timestamp freshness, expected kind/sender/nonce, and ECDSA signature.
func OpenCardLookup(receiverID *relay.IdentityKey, raw []byte, expectedKind, expectedFromID, expectedNonce string) (*CardLookupPacket, []byte, error) {
	if receiverID == nil {
		return nil, nil, errors.New("missing receiver identity")
	}
	if len(raw) == 0 || len(raw) > maxWirePacketBytes {
		return nil, nil, errors.New("invalid packet size")
	}
	var p CardLookupPacket
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, nil, fmt.Errorf("decode card lookup: %w", err)
	}
	if p.Version != packetVersion {
		return nil, nil, fmt.Errorf("unsupported packet version %d", p.Version)
	}
	if expectedKind != "" && p.Kind != expectedKind {
		return nil, nil, ErrInvalidReply
	}
	if p.ToDeviceID != receiverID.DeviceID() {
		return nil, nil, errors.New("packet recipient mismatch")
	}
	if expectedFromID != "" && p.FromDeviceID != expectedFromID {
		return nil, nil, ErrInvalidSignature
	}
	if strings.TrimSpace(p.Nonce) == "" || (expectedNonce != "" && p.Nonce != expectedNonce) {
		return nil, nil, ErrInvalidReply
	}
	now := time.Now().Unix()
	skew := now - p.Timestamp
	if skew < 0 {
		skew = -skew
	}
	if time.Duration(skew)*time.Second > maxPacketClockSkew {
		return nil, nil, ErrPacketExpired
	}
	pubRaw, err := relay.DecodeB64U(p.FromSignPub)
	if err != nil || len(pubRaw) != 65 {
		return nil, nil, ErrInvalidSignature
	}
	if relay.KeyIDFromPublicBytes(pubRaw) != p.FromDeviceID {
		return nil, nil, ErrInvalidSignature
	}
	sigRaw, err := relay.DecodeB64U(p.Sig)
	if err != nil || !relay.VerifyRawSignature(pubRaw, buildCardLookupTranscript(p), sigRaw) {
		return nil, nil, ErrInvalidSignature
	}
	return &p, pubRaw, nil
}

func derivePacketKey(ephPriv *ecdh.PrivateKey, peerPubRaw []byte, fromID, toID, kind string) ([]byte, error) {
	peerPub, err := ecdh.P256().NewPublicKey(peerPubRaw)
	if err != nil {
		return nil, fmt.Errorf("parse peer ecdh pub: %w", err)
	}
	shared, err := ephPriv.ECDH(peerPub)
	if err != nil {
		return nil, fmt.Errorf("ecdh shared secret: %w", err)
	}
	salt := sha256.Sum256([]byte(fromID + "|" + toID))
	info := hkdfPacketInfoPrefix + kind
	return hkdf.Key(sha256.New, shared, salt[:], info, 32)
}

func derivePacketKeyFromReceiver(receiverID *relay.IdentityKey, senderEphPubRaw []byte, fromID, toID, kind string) ([]byte, error) {
	recECDH, err := ecdh.P256().NewPrivateKey(receiverID.PrivateBytes())
	if err != nil {
		return nil, fmt.Errorf("receiver ecdh key: %w", err)
	}
	return derivePacketKey(recECDH, senderEphPubRaw, fromID, toID, kind)
}

// SealPacket encrypts plaintext for toSignPub using ephemeral P-256 ECDH + AES-256-GCM
// and signs the full envelope with senderID.
func SealPacket(senderID *relay.IdentityKey, toDeviceID string, toSignPub []byte, kind string, plaintext []byte) ([]byte, error) {
	if senderID == nil {
		return nil, errors.New("missing sender identity")
	}
	toDeviceID = strings.TrimSpace(toDeviceID)
	if toDeviceID == "" || len(toSignPub) != 65 {
		return nil, errors.New("invalid recipient public key")
	}
	if relay.KeyIDFromPublicBytes(toSignPub) != toDeviceID {
		return nil, errors.New("recipient device id mismatch")
	}

	ephPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	fromID := senderID.DeviceID()
	key, err := derivePacketKey(ephPriv, toSignPub, fromID, toDeviceID, kind)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce, err := relay.RandomBytes(gcm.NonceSize())
	if err != nil {
		return nil, err
	}

	p := WirePacket{
		Version:      packetVersion,
		Kind:         kind,
		FromDeviceID: fromID,
		FromSignPub:  relay.B64U(senderID.PublicBytes()),
		ToDeviceID:   toDeviceID,
		EphPub:       relay.B64U(ephPriv.PublicKey().Bytes()),
		Nonce:        relay.B64U(nonce),
		Timestamp:    time.Now().Unix(),
	}
	aad := []byte(p.Kind + "|" + p.FromDeviceID + "|" + p.ToDeviceID + "|" + p.Nonce)
	ct := gcm.Seal(nil, nonce, plaintext, aad)
	p.Ct = relay.B64U(ct)

	sig, err := senderID.Sign(buildPacketTranscript(p))
	if err != nil {
		return nil, err
	}
	p.Sig = relay.B64U(sig)
	return json.Marshal(p)
}

// OpenPacket verifies signature, recipient binding, timestamp freshness, and optional known peer key,
// then decrypts and returns the authenticated plaintext payload.
func OpenPacket(receiverID *relay.IdentityKey, raw []byte, expectedPeerPub []byte) (*OpenedPacket, error) {
	return openPacketWithWindow(receiverID, raw, expectedPeerPub, maxPacketClockSkew, maxPacketClockSkew)
}

// OpenMailboxPacket verifies and decrypts an offline friend handshake packet delivered via the
// authenticated relay mailbox, allowing timestamps up to the mailbox TTL window while still
// rejecting far-future timestamps and tampered signatures.
func OpenMailboxPacket(receiverID *relay.IdentityKey, raw []byte, expectedPeerPub []byte) (*OpenedPacket, error) {
	return openPacketWithWindow(receiverID, raw, expectedPeerPub, maxMailboxPacketAge, maxPacketClockSkew)
}

func openPacketWithSkew(receiverID *relay.IdentityKey, raw []byte, expectedPeerPub []byte, maxSkew time.Duration) (*OpenedPacket, error) {
	return openPacketWithWindow(receiverID, raw, expectedPeerPub, maxSkew, maxSkew)
}

func openPacketWithWindow(receiverID *relay.IdentityKey, raw []byte, expectedPeerPub []byte, maxPastAge, maxFutureSkew time.Duration) (*OpenedPacket, error) {
	if receiverID == nil {
		return nil, errors.New("missing receiver identity")
	}
	if len(raw) == 0 || len(raw) > maxWirePacketBytes {
		return nil, errors.New("invalid packet size")
	}
	var p WirePacket
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("decode packet: %w", err)
	}
	if p.Version != packetVersion {
		return nil, fmt.Errorf("unsupported packet version %d", p.Version)
	}
	if p.ToDeviceID != receiverID.DeviceID() {
		return nil, errors.New("packet recipient mismatch")
	}
	now := time.Now().Unix()
	age := now - p.Timestamp
	if age >= 0 {
		if time.Duration(age)*time.Second > maxPastAge {
			return nil, ErrPacketExpired
		}
	} else {
		if time.Duration(-age)*time.Second > maxFutureSkew {
			return nil, ErrPacketExpired
		}
	}

	senderPubRaw, err := relay.DecodeB64U(p.FromSignPub)
	if err != nil || len(senderPubRaw) != 65 {
		return nil, ErrInvalidSignature
	}
	if relay.KeyIDFromPublicBytes(senderPubRaw) != p.FromDeviceID {
		return nil, ErrInvalidSignature
	}
	if len(expectedPeerPub) > 0 && subtle.ConstantTimeCompare(senderPubRaw, expectedPeerPub) != 1 {
		return nil, ErrUnauthorizedPeer
	}

	sigRaw, err := relay.DecodeB64U(p.Sig)
	if err != nil || !relay.VerifyRawSignature(senderPubRaw, buildPacketTranscript(p), sigRaw) {
		return nil, ErrInvalidSignature
	}

	ephPubRaw, err := relay.DecodeB64U(p.EphPub)
	if err != nil {
		return nil, errors.New("invalid ephemeral key")
	}
	nonce, err := relay.DecodeB64U(p.Nonce)
	if err != nil {
		return nil, errors.New("invalid nonce")
	}
	ct, err := relay.DecodeB64U(p.Ct)
	if err != nil {
		return nil, errors.New("invalid ciphertext")
	}

	key, err := derivePacketKeyFromReceiver(receiverID, ephPubRaw, p.FromDeviceID, p.ToDeviceID, p.Kind)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, errors.New("invalid nonce length")
	}
	aad := []byte(p.Kind + "|" + p.FromDeviceID + "|" + p.ToDeviceID + "|" + p.Nonce)
	pt, err := gcm.Open(nil, nonce, ct, aad)
	if err != nil {
		return nil, errors.New("packet decryption failed")
	}

	return &OpenedPacket{
		Kind:         p.Kind,
		FromDeviceID: p.FromDeviceID,
		FromSignPub:  senderPubRaw,
		Plaintext:    pt,
	}, nil
}
