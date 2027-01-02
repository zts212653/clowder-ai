package friends

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	ErrFriendNotFound            = errors.New("friend not found")
	ErrAmbiguousFriend           = errors.New("ambiguous friend query")
	ErrFriendOffline             = errors.New("friend is offline")
	ErrSelfFriend                = errors.New("cannot add this device as a friend")
	ErrRelayNotReady             = errors.New("relay manager unavailable")
	ErrInvalidReply              = errors.New("unauthenticated or invalid peer reply")
	ErrRequestNotFound           = errors.New("friend request not found")
	ErrAmbiguousRequest          = errors.New("ambiguous friend request query")
	ErrRequestCancelled          = errors.New("对方已撤回该好友申请")
	ErrRequestsDisabled          = errors.New("对方暂未开启接收好友申请")
	ErrNoExposedCat              = errors.New("no exposed cat available for this friend")
	ErrTargetCatNotExposed       = errors.New("requested cat is not exposed to this friend")
	ErrRateLimited               = errors.New("friend message rate limit exceeded")
	ErrPeerDirectChatUnsupported = errors.New("对方猫咖版本较旧，暂不支持点对点直接聊天，请对方更新至最新版本后再试")
	ErrTooManyFriendFiles        = errors.New("单条好友消息最多发送 8 个附件")
	ErrFriendFileNotFound        = errors.New("好友文件不存在或已过期")
	ErrFriendFileForbidden       = errors.New("无权访问该好友文件")
	ErrManagerClosed             = errors.New("friends manager closed")
)

type relayDisconnectedError struct {
	detail string
}

func (e relayDisconnectedError) Error() string {
	if e.detail != "" {
		return fmt.Sprintf("本机尚未连接中继服务器（%s），请检查网络或代理设置", e.detail)
	}
	return "本机尚未连接中继服务器，请检查网络或代理设置"
}

func (e relayDisconnectedError) Unwrap() error {
	return relay.ErrRelayDisconnected
}

func (m *Manager) relayDisconnectedErr() error {
	var detail string
	if m.relayMgr != nil {
		detail = sanitizeDisplayLabel(m.relayMgr.Status().LastError, 120)
	}
	return relayDisconnectedError{detail: detail}
}

const (
	MaxFriendFilesPerMessage     = 8
	PeerFileTransportLAN         = "lan"
	PeerFileTransportRelay       = "relay"
	dedupCacheTTL                = 10 * time.Minute
	dedupCacheMaxItems           = 512
	defaultFriendMsgRateLimit    = 60
	defaultFriendMsgRateWindow   = time.Minute
	maxTrackedRatePeers          = 1024
	lanRebindWindow              = 2500 * time.Millisecond
	lanRebindInterval            = 40 * time.Millisecond
	relayConnectWaitTimeout      = 3 * time.Second
	defaultSendOfflineRetryDelay = 1800 * time.Millisecond
	lanFailCooldown              = 5 * time.Minute
)

var reSafeIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// TransportVia indicates which route carried a message or probe.
type TransportVia string

const (
	ViaLAN     TransportVia = "lan"
	ViaRelay   TransportVia = "relay"
	ViaOffline TransportVia = "offline"
)

// LivePeerState holds transient reachability and latency observed for a friend.
type LivePeerState struct {
	RelayOnline bool         `json:"relayOnline"`
	Status      TransportVia `json:"status"` // lan | relay | offline
	LatencyMS   int64        `json:"latencyMs,omitempty"`
	ActiveAddr  string       `json:"activeAddr,omitempty"`
	CheckedAt   string       `json:"checkedAt,omitempty"`

	lanFailSig   string
	lanFailUntil time.Time
}

// FriendView is the public view returned to the UI and CLI.
type FriendView struct {
	ReplyPolicy     string       `json:"replyPolicy"`
	DeviceID        string       `json:"deviceId"`
	FriendID        string       `json:"friendId"`
	Fingerprint     string       `json:"fingerprint"`
	ShareNote       string       `json:"shareNote,omitempty"`
	ExposedCatIDs   []string     `json:"exposedCatIds"`
	Muted           bool         `json:"muted"`
	IncomingCatWake string       `json:"incomingCatWake"`
	Source          string       `json:"source,omitempty"`
	SourceLabel     string       `json:"sourceLabel,omitempty"`
	SourceNote      string       `json:"sourceNote,omitempty"`
	Name            string       `json:"name"`
	Avatar          string       `json:"avatar,omitempty"`
	DeviceName      string       `json:"deviceName,omitempty"`
	RelayURL        string       `json:"relayUrl,omitempty"`
	LANAddrs        []string     `json:"lanAddrs"`
	ManualLANAddrs  []string     `json:"manualLanAddrs"`
	Cats            []FriendCat  `json:"cats"`
	AddedAt         string       `json:"addedAt"`
	LastContactAt   string       `json:"lastContactAt,omitempty"`
	Status          TransportVia `json:"status"`
	LatencyMS       int64        `json:"latencyMs,omitempty"`
	ActiveAddr      string       `json:"activeAddr,omitempty"`
}

// FriendRequestView is the public view of a pending incoming or outgoing friend request.
type FriendRequestView struct {
	DeviceID    string      `json:"deviceId"`
	FriendID    string      `json:"friendId"`
	Fingerprint string      `json:"fingerprint"`
	Name        string      `json:"name"`
	Avatar      string      `json:"avatar,omitempty"`
	DeviceName  string      `json:"deviceName,omitempty"`
	Alias       string      `json:"alias,omitempty"`
	Note        string      `json:"note,omitempty"`
	Source      string      `json:"source,omitempty"`
	SourceLabel string      `json:"sourceLabel,omitempty"`
	Cats        []FriendCat `json:"cats"`
	Delivery    string      `json:"delivery,omitempty"` // "delivered" | "mailbox" | "local" (outgoing only)
	RequestedAt string      `json:"requestedAt"`
}

// AddFriendResult reports the outcome of sending a friend request via permanent ID or offline card.
type AddFriendResult struct {
	Status  string             `json:"status"` // "pending" | "accepted" | "queued"
	Friend  *FriendView        `json:"friend,omitempty"`
	Request *FriendRequestView `json:"request,omitempty"`
	Via     TransportVia       `json:"via"`
}

// SnapshotView is the complete public snapshot returned by GET /api/v1/friends.
type SnapshotView struct {
	Activated           bool                `json:"activated"`
	DeviceID            string              `json:"deviceId"`
	FriendID            string              `json:"friendId"`
	Fingerprint         string              `json:"fingerprint"`
	Profile             ProfileConfig       `json:"profile"`
	ExposedCats         []FriendCat         `json:"exposedCats"`
	EffectivePort       int                 `json:"effectiveLanPort"`
	DetectedLAN         []string            `json:"detectedLanAddrs"`
	LANListening        bool                `json:"lanListening"`
	LANError            string              `json:"lanError,omitempty"`
	RelayURL            string              `json:"relayUrl"`
	RelayConnected      bool                `json:"relayConnected"`
	RelayError          string              `json:"relayError,omitempty"`
	PublicRelayDisabled bool                `json:"publicRelayDisabled,omitempty"`
	Friends             []FriendView        `json:"friends"`
	IncomingRequests    []FriendRequestView `json:"incomingRequests"`
	OutgoingRequests    []FriendRequestView `json:"outgoingRequests"`
	BlockedDeviceIDs    []string            `json:"blockedDeviceIds"`
}

// PeerFileRef carries end-to-end encrypted file metadata inside a 1v1 friend message.
type PeerFileRef struct {
	FileID     string `json:"fileId"`
	Transport  string `json:"transport"` // "lan" | "relay"
	HubURL     string `json:"hubUrl,omitempty"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	SHA256     string `json:"sha256"`
	FileKeyB64 string `json:"fileKey"`
	NonceB64   string `json:"nonce"`
	IsSticker  bool   `json:"isSticker,omitempty"`
}

// SendRequest describes a local request to send a text and/or file message to a friend.
type SendRequest struct {
	FileNames      []string            `json:"-"`
	ApprovedSHA256 []string            `json:"-"`
	FriendDeviceID string              `json:"-"`
	FriendQuery    string              `json:"friend"`
	TargetCat      string              `json:"cat,omitempty"`
	Text           string              `json:"text"`
	FilePaths      []string            `json:"filePaths,omitempty"`
	ThreadID       string              `json:"threadId,omitempty"`
	LocalTopicID   string              `json:"topicId,omitempty"`
	LocalAgentID   string              `json:"agentId,omitempty"`
	LocalCatName   string              `json:"catName,omitempty"`
	CatColor       string              `json:"catColor,omitempty"`
	CatAdapter     string              `json:"catAdapter,omitempty"`
	ReplyTo        string              `json:"replyTo,omitempty"`
	Quote          *store.MessageQuote `json:"quote,omitempty"`
	Mentions       []GroupMention      `json:"mentions,omitempty"`
	IsFriendTopic  bool                `json:"isFriendTopic,omitempty"`
	DirectHuman    bool                `json:"directHuman,omitempty"`
	DirectChat     bool                `json:"directChat,omitempty"`
}

// SentFile deliberately omits private decryption material from CLI and approval receipts.
type SentFile struct {
	FileID    string `json:"fileId"`
	Transport string `json:"transport"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
}

// SendResult reports synchronous delivery outcome.
type SendResult struct {
	Delivered      bool         `json:"delivered"`
	Offline        bool         `json:"offline,omitempty"`
	FriendDeviceID string       `json:"friendDeviceId"`
	FriendName     string       `json:"friendName"`
	TargetCat      string       `json:"targetCat"`
	ThreadID       string       `json:"threadId"`
	Via            TransportVia `json:"via"`
	LatencyMS      int64        `json:"latencyMs,omitempty"`
	Files          []SentFile   `json:"files,omitempty"`
	Error          string       `json:"error,omitempty"`
}

// IncomingMessage is delivered to the engine when an authenticated friend message arrives.
type IncomingMessage struct {
	Friend             Friend
	DirectChat         bool
	FromCatID          string
	FromCatName        string
	CatColor           string
	CatAdapter         string
	ReplyTo            string
	Quote              *store.MessageQuote
	Mentions           []GroupMention
	FromHuman          bool
	TargetCatID        string
	TargetCatName      string
	Text               string
	Files              []PeerFileRef
	ThreadID           string
	Hop                int
	Via                TransportVia
	MatchedRoute       *ThreadRoute // non-nil when replying to an existing local thread
	MatchedDirectHuman bool         // true when replying to a thread whose latest local turn was human direct-send
}

// IncomingResult is returned by the engine after persisting/dispatching an incoming message.
type IncomingResult struct {
	LocalTopicID string
	LocalAgentID string
	TargetCat    string
}

// AgentProvider returns currently configured local agents (read from store).
type AgentProvider func(ctx context.Context) ([]store.Agent, error)

// IncomingHandler persists and dispatches an authenticated incoming message from a friend.
type IncomingHandler func(ctx context.Context, msg IncomingMessage) (IncomingResult, error)

type friendRequestPayload struct {
	ReqID       string      `json:"reqId"`
	Name        string      `json:"name"`
	Avatar      string      `json:"avatar,omitempty"`
	DeviceName  string      `json:"deviceName,omitempty"`
	Note        string      `json:"note,omitempty"`
	Source      string      `json:"source,omitempty"`
	SourceLabel string      `json:"sourceLabel,omitempty"`
	RelayURL    string      `json:"relayUrl,omitempty"`
	LANAddrs    []string    `json:"lanAddrs,omitempty"`
	Cats        []FriendCat `json:"cats,omitempty"`
}

type friendRequestRespPayload struct {
	ReqID      string      `json:"reqId"`
	Status     string      `json:"status"` // "pending" | "accepted"
	Name       string      `json:"name"`
	Avatar     string      `json:"avatar,omitempty"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats"`
}

type friendAcceptPayload struct {
	ReqID      string      `json:"reqId"`
	Name       string      `json:"name"`
	Avatar     string      `json:"avatar,omitempty"`
	DeviceName string      `json:"deviceName,omitempty"`
	RelayURL   string      `json:"relayUrl,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats"`
}

type friendAcceptAckPayload struct {
	ReqID    string `json:"reqId"`
	Accepted bool   `json:"accepted"`
}

type friendRejectPayload struct {
	ReqID       string `json:"reqId"`
	TargetReqID string `json:"targetReqId,omitempty"`
}

type friendCancelPayload struct {
	ReqID       string `json:"reqId"`
	TargetReqID string `json:"targetReqId,omitempty"`
}

type pingPayload struct {
	ReqID      string      `json:"reqId"`
	Name       string      `json:"name"`
	Avatar     string      `json:"avatar,omitempty"`
	DeviceName string      `json:"deviceName,omitempty"`
	LANAddrs   []string    `json:"lanAddrs,omitempty"`
	Cats       []FriendCat `json:"cats"`
}

type messagePayload struct {
	ReqID          string              `json:"reqId"`
	ThreadID       string              `json:"threadId"`
	Hop            int                 `json:"hop"`
	FromCatID      string              `json:"fromCatId,omitempty"`
	FromCatName    string              `json:"fromCatName,omitempty"`
	CatColor       string              `json:"catColor,omitempty"`
	CatAdapter     string              `json:"catAdapter,omitempty"`
	ReplyTo        string              `json:"replyTo,omitempty"`
	Quote          *store.MessageQuote `json:"quote,omitempty"`
	Mentions       []GroupMention      `json:"mentions,omitempty"`
	FromHuman      bool                `json:"fromHuman,omitempty"`
	ToCatName      string              `json:"toCatName,omitempty"`
	Text           string              `json:"text"`
	Files          []PeerFileRef       `json:"files,omitempty"`
	SenderName     string              `json:"senderName,omitempty"`
	SenderAvatar   string              `json:"senderAvatar,omitempty"`
	SenderLANAddrs []string            `json:"senderLanAddrs,omitempty"`
	SenderCats     []FriendCat         `json:"senderCats"`
}

type messageAckPayload struct {
	ReqID     string      `json:"reqId"`
	Accepted  bool        `json:"accepted"`
	TargetCat string      `json:"targetCat,omitempty"`
	Avatar    string      `json:"avatar,omitempty"`
	LANAddrs  []string    `json:"lanAddrs,omitempty"`
	Cats      []FriendCat `json:"cats"`
}

type dedupEntry struct {
	reply     []byte
	expiresAt time.Time
}

type dedupFlight struct {
	done  chan struct{}
	reply []byte
}

// IsSafeIdentifier reports whether s is a safe ASCII identifier usable in protocol IDs and CLI flags.
func IsSafeIdentifier(s string) bool {
	return reSafeIdentifier.MatchString(strings.TrimSpace(s))
}

const (
	// MaxFriendCatAvatarBytes caps a single friend/group cat's custom raster data-URL avatar.
	MaxFriendCatAvatarBytes = 16 * 1024
	// MaxFriendCatAvatarsTotalBytes caps the combined size of all custom raster data-URL avatars
	// in one exposed-cat roster so 1:1 and group packets stay well below the 256 KiB wire cap.
	MaxFriendCatAvatarsTotalBytes = 64 * 1024
)

func sanitizeFriendCats(in []FriendCat) []FriendCat {
	if in == nil {
		return nil
	}
	out := make([]FriendCat, 0, len(in))
	usedBytes := 0
	for _, c := range in {
		name := sanitizeDisplayLabel(c.Name, 32)
		if name == "" {
			continue
		}
		out = append(out, FriendCat{
			ID:        sanitizeDisplayLabel(c.ID, 48),
			Name:      name,
			Role:      sanitizeDisplayLabel(c.Role, 64),
			Color:     sanitizeDisplayLabel(c.Color, 24),
			Avatar:    applyCatAvatarBudget(c.Avatar, &usedBytes),
			Adapter:   sanitizeDisplayLabel(c.Adapter, 32),
			IsDefault: c.IsDefault,
		})
	}
	return out
}

func capFriendCatAvatarBudget(cats []FriendCat) {
	usedBytes := 0
	for i := range cats {
		cats[i].Avatar = applyCatAvatarBudget(cats[i].Avatar, &usedBytes)
	}
}

func applyCatAvatarBudget(raw string, usedBytes *int) string {
	clean := sanitizeFriendCatAvatar(raw)
	if !strings.HasPrefix(clean, "data:image/") {
		return clean
	}
	if *usedBytes+len(clean) > MaxFriendCatAvatarsTotalBytes {
		return ""
	}
	*usedBytes += len(clean)
	return clean
}

func sanitizeDisplayLabel(s string, maxRunes int) string {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(s) {
		if r == '<' || r == '>' || r == '\r' || r == '\n' || r == '\t' || unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
		count++
		if maxRunes > 0 && count >= maxRunes {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

// sanitizeFriendCatAvatar whitelists safe avatar formats suitable for cross-machine
// friend exchange: builtin paths (/avatars/...), emoji:..., mono:..., glyph:, and
// complete PNG/JPEG/WebP data URLs within MaxFriendCatAvatarBytes. SVG, external URLs,
// truncated/malformed payloads, and oversized images are cleared so AgentAvatar falls
// back cleanly to a preset or CLI glyph.
func sanitizeFriendCatAvatar(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if s == "glyph:" {
		return s
	}
	if strings.HasPrefix(s, "/avatars/") {
		if len(s) <= len("/avatars/") || len(s) > 128 || strings.Contains(s, "..") || strings.Contains(s, "//") {
			return ""
		}
		for i := 0; i < len(s); i++ {
			c := s[i]
			ok := (c >= 'a' && c <= 'z') ||
				(c >= 'A' && c <= 'Z') ||
				(c >= '0' && c <= '9') ||
				c == '/' || c == '.' || c == '_' || c == '-'
			if !ok {
				return ""
			}
		}
		if strings.HasPrefix(s, "/avatars/family/") && strings.HasSuffix(s, ".png") {
			s = strings.TrimSuffix(s, ".png") + ".webp"
		}
		return s
	}
	if strings.HasPrefix(s, "emoji:") {
		val := sanitizeDisplayLabel(strings.TrimPrefix(s, "emoji:"), 16)
		if val == "" {
			return ""
		}
		return "emoji:" + val
	}
	if strings.HasPrefix(s, "mono:") {
		val := sanitizeDisplayLabel(strings.TrimPrefix(s, "mono:"), 8)
		if val == "" {
			return ""
		}
		return "mono:" + val
	}
	if strings.HasPrefix(s, "data:image/") {
		clean, err := store.SanitizeAvatarDataURL(s, MaxFriendCatAvatarBytes)
		if err != nil {
			return ""
		}
		return clean
	}
	return ""
}

type lookupCandidate struct {
	deviceID   string
	name       string
	deviceName string
}

// lookupByQueryLayered resolves a query against a slice of peer records in strict priority order:
//  1. Exact DeviceID, normalized FriendID, or Fingerprint (unique identity; never shadowed by a spoofed name).
//     If the query itself is strictly a device/friend ID literal and misses Pass 1, return notFoundErr
//     instead of falling back to another peer whose display name mimics that ID.
//  2. Exact Name match (case-sensitive first, then case-insensitive); multiple hits return ambiguousErr.
//  3. DeviceID prefix or exact DeviceName match; multiple hits return ambiguousErr.
func lookupByQueryLayered(n int, at func(i int) lookupCandidate, query string, notFoundErr, ambiguousErr error) (int, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return -1, notFoundErr
	}
	qLower := strings.ToLower(q)
	normDevID, _, hasNorm := NormalizeFriendID(q)

	// Pass 1: exact unique identity match only.
	for i := 0; i < n; i++ {
		c := at(i)
		if strings.EqualFold(c.deviceID, q) ||
			(hasNorm && strings.EqualFold(c.deviceID, normDevID)) ||
			strings.EqualFold(relay.FormatFingerprint(c.deviceID), q) {
			return i, nil
		}
	}
	if IsExactFriendIDSyntax(q) {
		return -1, notFoundErr
	}

	formatAmbiguous := func(indices []int) error {
		parts := make([]string, 0, len(indices))
		for _, idx := range indices {
			c := at(idx)
			parts = append(parts, fmt.Sprintf("%s (%s)", c.deviceID, strings.TrimSpace(c.name)))
		}
		return fmt.Errorf("%w: %q matches multiple records: %s (specify device ID)", ambiguousErr, q, strings.Join(parts, ", "))
	}

	// Pass 2: exact Name match (case-sensitive first, then case-insensitive).
	var exactName, foldName []int
	for i := 0; i < n; i++ {
		name := strings.TrimSpace(at(i).name)
		if name == "" {
			continue
		}
		if name == q {
			exactName = append(exactName, i)
		} else if strings.EqualFold(name, q) {
			foldName = append(foldName, i)
		}
	}
	if len(exactName) == 1 {
		return exactName[0], nil
	}
	if len(exactName) > 1 {
		return -1, formatAmbiguous(exactName)
	}
	if len(foldName) == 1 {
		return foldName[0], nil
	}
	if len(foldName) > 1 {
		return -1, formatAmbiguous(foldName)
	}

	// Pass 3: DeviceID prefix or exact DeviceName match.
	var fallback []int
	for i := 0; i < n; i++ {
		c := at(i)
		devName := strings.TrimSpace(c.deviceName)
		if strings.HasPrefix(strings.ToLower(c.deviceID), qLower) || (devName != "" && strings.EqualFold(devName, q)) {
			fallback = append(fallback, i)
		}
	}
	if len(fallback) == 1 {
		return fallback[0], nil
	}
	if len(fallback) > 1 {
		return -1, formatAmbiguous(fallback)
	}
	return -1, notFoundErr
}

func lanCooldownSig(peerAddrs, localAddrs []string) string {
	return strings.Join(peerAddrs, ",") + "|" + strings.Join(localAddrs, ",")
}

func (m *Manager) liveStateFor(deviceID string) LivePeerState {
	m.liveMu.RLock()
	cur := m.live[deviceID]
	m.liveMu.RUnlock()
	return cur
}

func (m *Manager) liveStateSnapshot() map[string]LivePeerState {
	m.liveMu.RLock()
	cp := make(map[string]LivePeerState, len(m.live))
	for k, v := range m.live {
		cp[k] = v
	}
	m.liveMu.RUnlock()
	return cp
}

func (m *Manager) clearLiveState(deviceID string) {
	m.liveMu.Lock()
	delete(m.live, deviceID)
	m.liveMu.Unlock()
}

func (m *Manager) recordPeerLiveSeen(deviceID string, online bool) bool {
	m.liveMu.Lock()
	defer m.liveMu.Unlock()
	if m.isClosed() {
		return false
	}
	cur := m.live[deviceID]
	cur.RelayOnline = online
	if !online {
		cur.lanFailSig = ""
		cur.lanFailUntil = time.Time{}
	}
	if !online && cur.Status == ViaRelay {
		cur.Status = ViaOffline
		cur.LatencyMS = 0
	} else if online && (cur.Status == "" || cur.Status == ViaOffline) {
		cur.Status = ViaRelay
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	return true
}

func (m *Manager) shouldSkipLANCooldown(deviceID, sig string, now time.Time) bool {
	if deviceID == "" || sig == "" {
		return false
	}
	m.liveMu.RLock()
	cur := m.live[deviceID]
	m.liveMu.RUnlock()
	return cur.RelayOnline && cur.lanFailSig == sig && now.Before(cur.lanFailUntil)
}

func (m *Manager) recordLANCooldown(deviceID, sig string, now time.Time) {
	if deviceID == "" || sig == "" {
		return
	}
	m.liveMu.Lock()
	cur := m.live[deviceID]
	cur.RelayOnline = true
	cur.lanFailSig = sig
	cur.lanFailUntil = now.Add(lanFailCooldown)
	m.live[deviceID] = cur
	m.liveMu.Unlock()
}

func (m *Manager) clearLANCooldown(deviceID string) {
	if deviceID == "" {
		return
	}
	m.liveMu.Lock()
	if cur, ok := m.live[deviceID]; ok && (cur.lanFailSig != "" || !cur.lanFailUntil.IsZero()) {
		cur.lanFailSig = ""
		cur.lanFailUntil = time.Time{}
		m.live[deviceID] = cur
	}
	m.liveMu.Unlock()
}

func (m *Manager) recordLiveState(deviceID string, via TransportVia, latency time.Duration, activeAddr string, relayOnline bool) {
	m.liveMu.Lock()
	cur := m.live[deviceID]
	cur.Status = via
	cur.LatencyMS = latency.Milliseconds()
	cur.ActiveAddr = activeAddr
	if via == ViaLAN || via == ViaOffline {
		cur.lanFailSig = ""
		cur.lanFailUntil = time.Time{}
	}
	if relayOnline {
		cur.RelayOnline = true
	} else if via == ViaOffline {
		cur.RelayOnline = false
	}
	cur.CheckedAt = time.Now().UTC().Format(time.RFC3339)
	m.live[deviceID] = cur
	m.liveMu.Unlock()
}

func (m *Manager) canRetryRelayDelivery() bool {
	return m.relayMgr != nil && m.relayMgr.EffectiveRelayURL() != ""
}

func (m *Manager) sendRetryDelay() time.Duration {
	if m.sendOfflineRetryDelay > 0 {
		return m.sendOfflineRetryDelay
	}
	return defaultSendOfflineRetryDelay
}

func (m *Manager) relayConnectWaitDur() time.Duration {
	if m.relayConnectWait > 0 {
		return m.relayConnectWait
	}
	return relayConnectWaitTimeout
}
