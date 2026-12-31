package relay

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	webhookEnvelopeVersion = 1
	webhookSealInfo        = "clowder-webhook-v1:seal"
)

var (
	ErrWebhookRouteNotFound = errors.New("webhook route not found")
	ErrWebhookRouteLimit    = errors.New("device webhook route limit reached")
	ErrWebhookTokenConflict = errors.New("webhook token hash conflict")
	ErrWebhookInvalidRoute  = errors.New("invalid webhook route identifier")
	ErrWebhookInvalidToken  = errors.New("invalid webhook token hash")
	ErrWebhookUnsupported   = errors.New("relay does not support public webhooks")

	reWebhookRouteID = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)
)

// WebhookRouteID deterministically derives an opaque relay route identifier from
// (deviceID, sourceID) so plaintext local source names never touch relay storage.
func WebhookRouteID(deviceID, sourceID string) string {
	dev := strings.ToLower(strings.TrimSpace(deviceID))
	src := strings.ToLower(strings.TrimSpace(sourceID))
	sum := sha256.Sum256([]byte("clowder-wh-route-v1|" + dev + "|" + src))
	return "whr_" + hex.EncodeToString(sum[:12])
}

// GenerateWebhookToken generates a 256-bit high-entropy URL-safe public webhook token.
func GenerateWebhookToken() (string, error) {
	raw, err := RandomBytes(32)
	if err != nil {
		return "", err
	}
	return "whk_" + B64U(raw), nil
}

// HashWebhookToken returns the 64-char lowercase hex SHA-256 hash stored by the relay.
func HashWebhookToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

// RedactWebhookURL masks the high-entropy token suffix in public webhook URLs
// for safe display in CLI listings and approval receipts.
func RedactWebhookURL(rawURL string) string {
	u := strings.TrimSpace(rawURL)
	idx := strings.Index(u, "/wh/")
	if idx < 0 {
		return u
	}
	prefix, tok := u[:idx+4], u[idx+4:]
	if len(tok) <= 8 {
		return prefix + "…"
	}
	return prefix + tok[:8] + "…"
}

func webhookSealGCM(deviceID, routeID, ephPubB64, nonceB64 string, shared []byte) (cipher.AEAD, []byte, error) {
	salt := sha256.Sum256([]byte("clowder-webhook-v1|" + deviceID + "|" + routeID))
	key, err := hkdf.Key(sha256.New, shared, salt[:], webhookSealInfo, 32)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, err
	}
	aad := []byte("clowder-webhook-v1|" + deviceID + "|" + routeID + "|" + ephPubB64 + "|" + nonceB64)
	return gcm, aad, nil
}

// WebhookPlainEnvelope is encrypted in relay RAM immediately upon receiving a public POST
// and decrypted only on the owner's local daemon.
type WebhookPlainEnvelope struct {
	Version     int               `json:"v"`
	RouteID     string            `json:"routeId"`
	ReceivedAt  string            `json:"receivedAt"`
	ContentType string            `json:"contentType,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
	BodyB64     string            `json:"bodyB64,omitempty"`
}

// SealedWebhookBox holds one ephemeral P-256 ECDH + AES-256-GCM ciphertext envelope.
type SealedWebhookBox struct {
	Version int    `json:"v"`
	EphPub  string `json:"ephPub"` // b64u 65B uncompressed P-256 pubkey
	Nonce   string `json:"nonce"`  // b64u 12B random AES-GCM nonce
	Ct      string `json:"ct"`     // b64u AES-256-GCM ciphertext
}

// SealWebhookForDevice encrypts plaintext to deviceSignPub using a fresh ephemeral P-256 key.
// The relay holds no long-term private key and never persists plaintext.
func SealWebhookForDevice(deviceID, routeID string, deviceSignPub, plaintext []byte) (string, error) {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	routeID = strings.TrimSpace(routeID)
	if !rePeerDeviceIDHex.MatchString(deviceID) || !reWebhookRouteID.MatchString(routeID) {
		return "", errors.New("invalid device or route id")
	}
	if len(deviceSignPub) != 65 || KeyIDFromPublicBytes(deviceSignPub) != deviceID {
		return "", errors.New("invalid recipient signPub binding")
	}
	peerPub, err := ecdh.P256().NewPublicKey(deviceSignPub)
	if err != nil {
		return "", fmt.Errorf("parse recipient p256 key: %w", err)
	}
	ephPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	shared, err := ephPriv.ECDH(peerPub)
	if err != nil {
		return "", err
	}
	nonce, err := RandomBytes(12)
	if err != nil {
		return "", err
	}
	ephPubB64 := B64U(ephPriv.PublicKey().Bytes())
	nonceB64 := B64U(nonce)
	gcm, aad, err := webhookSealGCM(deviceID, routeID, ephPubB64, nonceB64, shared)
	if err != nil {
		return "", err
	}
	box := SealedWebhookBox{
		Version: webhookEnvelopeVersion,
		EphPub:  ephPubB64,
		Nonce:   nonceB64,
		Ct:      B64U(gcm.Seal(nil, nonce, plaintext, aad)),
	}
	raw, err := json.Marshal(box)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// OpenWebhookBox decrypts a relay-sealed webhook payload using the device's long-term P-256 identity key.
func OpenWebhookBox(id *IdentityKey, routeID, sealed string) ([]byte, error) {
	if id == nil {
		return nil, errors.New("missing device identity")
	}
	routeID = strings.TrimSpace(routeID)
	deviceID := id.DeviceID()
	var box SealedWebhookBox
	if err := json.Unmarshal([]byte(sealed), &box); err != nil {
		return nil, fmt.Errorf("decode webhook box: %w", err)
	}
	if box.Version != webhookEnvelopeVersion {
		return nil, fmt.Errorf("unsupported webhook box version %d", box.Version)
	}
	ephPubRaw, err := DecodeB64U(box.EphPub)
	if err != nil || len(ephPubRaw) != 65 {
		return nil, errors.New("invalid ephemeral pubkey")
	}
	nonce, err := DecodeB64U(box.Nonce)
	if err != nil {
		return nil, errors.New("invalid nonce")
	}
	ct, err := DecodeB64U(box.Ct)
	if err != nil {
		return nil, errors.New("invalid ciphertext")
	}
	myECDH, err := ecdh.P256().NewPrivateKey(id.PrivateBytes())
	if err != nil {
		return nil, err
	}
	ephPub, err := ecdh.P256().NewPublicKey(ephPubRaw)
	if err != nil {
		return nil, err
	}
	shared, err := myECDH.ECDH(ephPub)
	if err != nil {
		return nil, err
	}
	gcm, aad, err := webhookSealGCM(deviceID, routeID, box.EphPub, box.Nonce, shared)
	if err != nil {
		return nil, err
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, errors.New("invalid nonce length")
	}
	pt, err := gcm.Open(nil, nonce, ct, aad)
	if err != nil {
		return nil, errors.New("webhook decryption failed")
	}
	return pt, nil
}
