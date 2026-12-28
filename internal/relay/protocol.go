package relay

import (
	"encoding/json"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode"
)

// Envelope is the outer WebSocket JSON message routed by the blind relay hub.
// The relay NEVER inspects encrypted payloads (Ct) or pairing secrets.
type Envelope struct {
	Op string `json:"op"`

	// Routing fields
	DeviceID     string `json:"deviceId,omitempty"`
	FromDeviceID string `json:"fromDeviceId,omitempty"`
	SessionID    string `json:"sessionId,omitempty"`

	// Daemon registration & challenge
	Nonce      string `json:"nonce,omitempty"`
	SignPub    string `json:"signPub,omitempty"`
	Sig        string `json:"sig,omitempty"`
	DeviceName string `json:"deviceName,omitempty"`
	ProtoVer   int    `json:"protoVer,omitempty"`

	// Client watch/status
	DeviceIDs []string `json:"deviceIds,omitempty"`
	Online    *bool    `json:"online,omitempty"`

	// Opaque handshake payload forwarded verbatim between client and daemon
	Payload json.RawMessage `json:"payload,omitempty"`

	// E2EE data frame (opaque ciphertext)
	Seq uint64 `json:"seq,omitempty"`
	Ct  string `json:"ct,omitempty"`

	// Error / close reason
	Error string `json:"error,omitempty"`
}

// ClientVoucher is a short-lived signed introduction issued by one same-sovereignty
// computer so an already-paired mobile/browser client can seamlessly connect to
// another linked computer without scanning a second QR code.
type ClientVoucher struct {
	IssuerDeviceID string `json:"issuerDeviceId"`
	TargetDeviceID string `json:"targetDeviceId"`
	ClientID       string `json:"clientId"`
	ClientSignPub  string `json:"clientSignPub"`
	ClientName     string `json:"clientName,omitempty"`
	ClientKind     string `json:"clientKind,omitempty"`
	IssuedAt       int64  `json:"issuedAt"`
	ExpiresAt      int64  `json:"expiresAt"`
	Sig            string `json:"sig"`
}

// HandshakeInit is sent by a phone or peer desktop client to establish or pair an E2EE session with a daemon.
type HandshakeInit struct {
	ClientID      string         `json:"clientId"`
	ClientSignPub string         `json:"clientSignPub"`
	ClientEphPub  string         `json:"clientEphPub"`
	ClientNonce   string         `json:"clientNonce"`
	ClientName    string         `json:"clientName,omitempty"`
	ClientKind    string         `json:"clientKind,omitempty"` // "" | "mobile" | "desktop"
	PairProof     string         `json:"pairProof,omitempty"`
	Voucher       *ClientVoucher `json:"voucher,omitempty"`
	Sig           string         `json:"sig"`
}

// HandshakeResp is sent by the daemon after authenticating the client.
type HandshakeResp struct {
	DeviceID      string `json:"deviceId"`
	DeviceName    string `json:"deviceName"`
	DaemonVersion string `json:"daemonVersion,omitempty"`
	DaemonEphPub  string `json:"daemonEphPub"`
	DaemonNonce   string `json:"daemonNonce"`
	Paired        bool   `json:"paired,omitempty"`
	FullControl   bool   `json:"fullControl,omitempty"`
	Sig           string `json:"sig"`
}

// TunnelFrame is the decrypted inner message exchanged exclusively between client and daemon.
type TunnelFrame struct {
	Type    string            `json:"t"` // http_req | http_res | sse_open | sse_chunk | sse_close | ws_open | ws_msg | ws_close | ping | pong
	ID      string            `json:"id,omitempty"`
	Method  string            `json:"method,omitempty"`
	Path    string            `json:"path,omitempty"`
	Status  int               `json:"status,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	BodyB64 string            `json:"bodyB64,omitempty"`
	BodyEnc string            `json:"bodyEnc,omitempty"` // "" | "gzip"
	Binary  bool              `json:"bin,omitempty"`
	Chunk   string            `json:"chunk,omitempty"`
	Error   string            `json:"error,omitempty"`
}

// PairingPayload is encoded into the QR code URL #pair=<b64u> fragment so the relay never sees it.
type PairingPayload struct {
	Version    int      `json:"v"`
	Relay      string   `json:"relay"`
	Token      string   `json:"token,omitempty"`
	DeviceID   string   `json:"deviceId"`
	DeviceName string   `json:"deviceName"`
	SignPub    string   `json:"signPub"`
	PairSecret string   `json:"pairSecret"`
	LANAddrs   []string `json:"lanAddrs,omitempty"`
}

// NormalizeRelayHTTPBase converts a user-supplied relay URL (http(s):// or ws(s)://,
// or bare host like relay.example.com / localhost:8787 / 127.0.0.1:8787)
// into a clean HTTP(S) origin base URL without trailing slash or /relay/* suffix.
func NormalizeRelayHTTPBase(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || hasSpaceOrControl(s) {
		return ""
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Opaque != "" || u.Host == "" || u.User != nil {
		return ""
	}
	switch strings.ToLower(u.Scheme) {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	case "http", "https":
		u.Scheme = strings.ToLower(u.Scheme)
	default:
		return ""
	}
	if strings.HasSuffix(u.Host, ":") || !isValidRelayPort(u.Port()) {
		return ""
	}
	if !isValidRelayHost(u.Hostname()) {
		return ""
	}
	p := strings.TrimRight(u.Path, "/")
	for _, suf := range []string{"/relay/daemon", "/relay/client", "/relay/ws", "/relay"} {
		if strings.HasSuffix(p, suf) {
			p = strings.TrimSuffix(p, suf)
			break
		}
	}
	u.Path = strings.TrimRight(p, "/")
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/")
}

func hasSpaceOrControl(s string) bool {
	for _, r := range s {
		if r <= 0x1f || r == 0x7f || unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

func isValidRelayPort(port string) bool {
	if port == "" {
		return true
	}
	for i := 0; i < len(port); i++ {
		if port[i] < '0' || port[i] > '9' {
			return false
		}
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1 && n <= 65535
}

func isValidRelayHost(host string) bool {
	if host == "" {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.IsValid()
	}
	if strings.Contains(host, ":") {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	trimmed := strings.TrimSuffix(host, ".")
	if trimmed == "" || len(trimmed) > 253 || !strings.Contains(trimmed, ".") {
		return false
	}
	labels := strings.Split(trimmed, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			isDigit := c >= '0' && c <= '9'
			isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
			if !isDigit && !isAlpha && c != '-' {
				return false
			}
		}
	}
	// Reject all-numeric TLD (catches malformed IPv4 like 999.999.999.999 or 127.0.0.1.5).
	tld := labels[len(labels)-1]
	for i := 0; i < len(tld); i++ {
		if tld[i] < '0' || tld[i] > '9' {
			return true
		}
	}
	return false
}

// BuildDaemonWSURL builds the outbound wss://.../relay/daemon URL from a relay base URL.
func BuildDaemonWSURL(rawBase string) string {
	httpBase := NormalizeRelayHTTPBase(rawBase)
	if httpBase == "" {
		return ""
	}
	u, err := url.Parse(httpBase)
	if err != nil {
		return ""
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/relay/daemon"
	return u.String()
}

// BuildPairingURL encodes a PairingPayload into a fragment-only URL: https://host/#pair=<b64u>.
func BuildPairingURL(p PairingPayload) (string, error) {
	base := NormalizeRelayHTTPBase(p.Relay)
	if base == "" {
		return "", ErrInvalidRelayURL
	}
	p.Version = 1
	p.Relay = base
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	return base + "/#pair=" + B64U(raw), nil
}
