package friends

import (
	"crypto/ecdh"
	"crypto/elliptic"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

const (
	// CardSchemePrefix is the permanent offline card scheme (self-contained compressed public key + optional LAN addrs).
	CardSchemePrefix = "clowder-card://"
)

// FriendInputKind identifies the format detected from user-pasted text when adding a friend.
type FriendInputKind string

const (
	FriendInputID   FriendInputKind = "id"   // XXXX-XXXX-XXXX-XXXX (permanent 16-hex Friend ID)
	FriendInputCard FriendInputKind = "card" // clowder-card://<b64u> (permanent offline card)
)

var (
	reCardExtract = regexp.MustCompile(`(?i)clowder-card://([A-Za-z0-9_-]+)`)
	// Grouped 4x4 hex ID, optionally prefixed with CAT- or separated by -, ·, spaces, etc.
	reGroupedFriendID = regexp.MustCompile(`(?i)(?:^|[^0-9A-F])(?:CAT[\s\-·–—]?)?([0-9A-F]{4})[\s\-·–—]+([0-9A-F]{4})[\s\-·–—]+([0-9A-F]{4})[\s\-·–—]+([0-9A-F]{4})(?:$|[^0-9A-F])`)
	// Standalone grouped 4x4 hex ID (exact input, used to detect strict ID-only lookup queries).
	reGroupedFriendIDExact = regexp.MustCompile(`(?i)^(?:CAT[\s\-·–—]?)?[0-9A-F]{4}[\s\-·–—]+[0-9A-F]{4}[\s\-·–—]+[0-9A-F]{4}[\s\-·–—]+[0-9A-F]{4}$`)
	// Standalone 16-hex device ID (exact input or after explicit label/prefix).
	reRawFriendIDExact = regexp.MustCompile(`(?i)^(?:(?:clowder-id:|cat-))?([0-9A-F]{16})$`)
	reRawFriendIDLabel = regexp.MustCompile(`(?i)(?:clowder-id:|猫咖号\s*[:：]\s*|friend\s*id\s*[:：]\s*)([0-9A-F]{16})(?:$|[^0-9A-F])`)
	// Exact formatted fingerprint (e.g. "AB12 CD34 EF56 7890" or "AB12:CD34:EF56:7890").
	reFingerprintExact = regexp.MustCompile(`(?i)^[0-9A-F]{4}(?::[0-9A-F]{4}){3}$`)
)

// IsExactFriendIDSyntax reports whether raw is strictly a device ID, formatted Friend ID,
// or fingerprint literal (without surrounding prose), so lookups never fall back to matching
// another peer's self-reported display name spoofed as a device ID.
func IsExactFriendIDSyntax(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	return reRawFriendIDExact.MatchString(s) || reGroupedFriendIDExact.MatchString(s) || reFingerprintExact.MatchString(s)
}

// CardPayload represents a permanent self-contained friend card (no expiry, no one-time secret).
type CardPayload struct {
	DeviceID string
	SignPub  string
	Name     string
	RelayURL string
	LANAddrs []string
}

type permanentCardWire struct {
	Pub33    string   `json:"k"`           // b64u 33-byte compressed P-256 public key
	LANAddrs []string `json:"l,omitempty"` // optional LAN host:port candidates
	RelayURL string   `json:"r,omitempty"` // omitted when using the built-in official relay
	Name     string   `json:"n,omitempty"` // optional host display name
}

// FormatFriendID formats a 16-hex-char device ID as "XXXX-XXXX-XXXX-XXXX".
func FormatFriendID(deviceID string) string {
	clean := strings.ToUpper(strings.TrimSpace(deviceID))
	if len(clean) != 16 {
		return clean
	}
	return clean[0:4] + "-" + clean[4:8] + "-" + clean[8:12] + "-" + clean[12:16]
}

// NormalizeFriendID validates and extracts a permanent 16-hex Friend ID from raw text.
// Returns (lowercase16HexDeviceID, formatted "XXXX-XXXX-XXXX-XXXX", ok).
func NormalizeFriendID(raw string) (string, string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", false
	}
	if m := reRawFriendIDExact.FindStringSubmatch(s); len(m) == 2 {
		devID := strings.ToLower(m[1])
		return devID, FormatFriendID(devID), true
	}
	if m := reGroupedFriendID.FindStringSubmatch(s); len(m) == 5 {
		devID := strings.ToLower(m[1] + m[2] + m[3] + m[4])
		return devID, FormatFriendID(devID), true
	}
	if m := reRawFriendIDLabel.FindStringSubmatch(s); len(m) == 2 {
		devID := strings.ToLower(m[1])
		return devID, FormatFriendID(devID), true
	}
	return "", "", false
}

// ExtractFriendInput detects a permanent offline card or permanent Friend ID from arbitrary pasted text
// (such as a WeChat/Feishu message).
func ExtractFriendInput(raw string) (FriendInputKind, string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", false
	}
	if m := reCardExtract.FindStringSubmatch(s); len(m) == 2 {
		return FriendInputCard, CardSchemePrefix + m[1], true
	}
	if _, formatted, ok := NormalizeFriendID(s); ok {
		return FriendInputID, formatted, true
	}
	return "", "", false
}

// CompressP256PublicKey converts a 65-byte uncompressed P-256 public key to 33-byte SEC1 compressed form.
func CompressP256PublicKey(uncompressed []byte) ([]byte, error) {
	if len(uncompressed) != 65 || uncompressed[0] != 0x04 {
		return nil, errors.New("invalid uncompressed P-256 public key")
	}
	if _, err := ecdh.P256().NewPublicKey(uncompressed); err != nil {
		return nil, err
	}
	out := make([]byte, 33)
	if uncompressed[64]&1 == 0 {
		out[0] = 0x02
	} else {
		out[0] = 0x03
	}
	copy(out[1:], uncompressed[1:33])
	return out, nil
}

// DecompressP256PublicKey converts a 33-byte SEC1 compressed P-256 public key to 65-byte uncompressed form.
func DecompressP256PublicKey(compressed []byte) ([]byte, error) {
	if len(compressed) != 33 || (compressed[0] != 0x02 && compressed[0] != 0x03) {
		return nil, errors.New("invalid compressed P-256 public key")
	}
	params := elliptic.P256().Params()
	x := new(big.Int).SetBytes(compressed[1:33])
	if x.Cmp(params.P) >= 0 {
		return nil, errors.New("P-256 x out of field range")
	}
	// y^2 = x^3 - 3x + b (mod p)
	x3 := new(big.Int).Mul(x, x)
	x3.Mod(x3, params.P)
	x3.Mul(x3, x)
	x3.Mod(x3, params.P)

	threeX := new(big.Int).Mul(big.NewInt(3), x)
	threeX.Mod(threeX, params.P)

	rhs := new(big.Int).Sub(x3, threeX)
	rhs.Add(rhs, params.B)
	rhs.Mod(rhs, params.P)

	y := new(big.Int).ModSqrt(rhs, params.P)
	if y == nil {
		return nil, errors.New("point not on P-256 curve")
	}
	wantOdd := uint(compressed[0] & 1)
	if y.Bit(0) != wantOdd {
		y.Sub(params.P, y)
	}

	out := make([]byte, 65)
	out[0] = 0x04
	x.FillBytes(out[1:33])
	y.FillBytes(out[33:65])
	if _, err := ecdh.P256().NewPublicKey(out); err != nil {
		return nil, err
	}
	return out, nil
}

// EncodePermanentCard encodes a CardPayload into a permanent clowder-card://<b64u> offline string.
func EncodePermanentCard(p CardPayload) (string, error) {
	pubRaw, err := relay.DecodeB64U(p.SignPub)
	if err != nil {
		return "", err
	}
	pub33, err := CompressP256PublicKey(pubRaw)
	if err != nil {
		return "", err
	}
	relayURL := relay.NormalizeRelayHTTPBase(p.RelayURL)
	if strings.EqualFold(relayURL, relay.DefaultRelayHTTPBase()) {
		relayURL = ""
	}
	lanAddrs := cleanAddrList(p.LANAddrs)
	if len(lanAddrs) > 3 {
		lanAddrs = lanAddrs[:3]
	}
	w := permanentCardWire{
		Pub33:    relay.B64U(pub33),
		LANAddrs: lanAddrs,
		RelayURL: relayURL,
		Name:     sanitizeDisplayLabel(p.Name, 24),
	}
	raw, err := json.Marshal(w)
	if err != nil {
		return "", err
	}
	return CardSchemePrefix + relay.B64U(raw), nil
}

// ParsePermanentCard decodes a clowder-card://<b64u> permanent offline card string.
func ParsePermanentCard(raw string) (CardPayload, error) {
	s := strings.TrimSpace(raw)
	m := reCardExtract.FindStringSubmatch(s)
	if len(m) != 2 {
		return CardPayload{}, errors.New("离线名片码格式无效")
	}
	buf, err := relay.DecodeB64U(m[1])
	if err != nil {
		return CardPayload{}, fmt.Errorf("名片码解码失败: %w", err)
	}
	var w permanentCardWire
	if err := json.Unmarshal(buf, &w); err != nil {
		return CardPayload{}, fmt.Errorf("名片码解析失败: %w", err)
	}
	pub33, err := relay.DecodeB64U(strings.TrimSpace(w.Pub33))
	if err != nil {
		return CardPayload{}, errors.New("名片码公钥解码失败")
	}
	pub65, err := DecompressP256PublicKey(pub33)
	if err != nil {
		return CardPayload{}, errors.New("名片码公钥无效")
	}
	name := strings.TrimSpace(w.Name)
	if name == "" {
		name = "猫咖好友"
	}
	relayURL := relay.NormalizeRelayHTTPBase(w.RelayURL)
	if relayURL == "" {
		relayURL = relay.DefaultRelayHTTPBase()
	}
	return CardPayload{
		DeviceID: relay.KeyIDFromPublicBytes(pub65),
		SignPub:  relay.B64U(pub65),
		Name:     name,
		RelayURL: relayURL,
		LANAddrs: cleanAddrList(w.LANAddrs),
	}, nil
}
