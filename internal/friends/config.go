package friends

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	DefaultLANPort     = 18991
	MaxStoredThreads   = 200
	MaxPendingRequests = 64
	MaxShareNoteRunes  = 200
)

const (
	ReplyPolicyAskBeforeSend = "ask_before_send"
	ReplyPolicyAuto          = "auto"
)

const (
	RequestDeliveryDelivered = "delivered"
	RequestDeliveryMailbox   = "mailbox"
	RequestDeliveryLocal     = "local"
)

// EffectiveRequestDelivery normalizes an outgoing request's delivery state (legacy empty values
// default to delivered).
func EffectiveRequestDelivery(raw string) string {
	switch strings.TrimSpace(raw) {
	case RequestDeliveryMailbox:
		return RequestDeliveryMailbox
	case RequestDeliveryLocal:
		return RequestDeliveryLocal
	default:
		return RequestDeliveryDelivered
	}
}

func EffectiveReplyPolicy(f Friend) string {
	switch f.ReplyPolicy {
	case "", ReplyPolicyAuto:
		return ReplyPolicyAuto
	default:
		return ReplyPolicyAskBeforeSend
	}
}

// NormalizeShareNote trims edges, converts line breaks to spaces, drops control
// characters, and rejects notes longer than MaxShareNoteRunes Unicode runes.
func NormalizeShareNote(raw string) (string, error) {
	var b strings.Builder
	for _, r := range strings.ReplaceAll(raw, "\r\n", " ") {
		switch {
		case r == '\r' || r == '\n':
			b.WriteRune(' ')
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	note := strings.TrimSpace(b.String())
	if len([]rune(note)) > MaxShareNoteRunes {
		return "", fmt.Errorf("shareNote 超过 %d 个字符上限", MaxShareNoteRunes)
	}
	return note, nil
}

// FriendCat describes one cat member exposed by a friend's Clowder instance.
type FriendCat struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Role      string `json:"role,omitempty"`
	Color     string `json:"color,omitempty"`
	Avatar    string `json:"avatar,omitempty"`
	Adapter   string `json:"adapter,omitempty"`
	IsDefault bool   `json:"isDefault,omitempty"`
}

// ProfileConfig stores the local host's public card and LAN direct listener settings.
type ProfileConfig struct {
	DisplayName    string   `json:"displayName"`
	Avatar         string   `json:"avatar,omitempty"`
	DefaultCatID   string   `json:"defaultCatId,omitempty"`
	ExposedCatIDs  []string `json:"exposedCatIds,omitempty"`
	AcceptRequests *bool    `json:"acceptRequests,omitempty"`
	LANEnabled     bool     `json:"lanEnabled"`
	LANPort        int      `json:"lanPort"`
	ExtraLANAddrs  []string `json:"extraLanAddrs,omitempty"`
}

// AcceptsRequests reports whether this host accepts incoming friend requests (defaults to true).
func (p ProfileConfig) AcceptsRequests() bool {
	return p.AcceptRequests == nil || *p.AcceptRequests
}

// Friend represents one trusted remote Clowder peer stored in <dataDir>/friends.json.
type Friend struct {
	ReplyPolicy    string      `json:"replyPolicy,omitempty"`
	DeviceID       string      `json:"deviceId"`
	SignPub        string      `json:"signPub"`
	Name           string      `json:"name"`
	Avatar         string      `json:"avatar,omitempty"`
	DeviceName     string      `json:"deviceName,omitempty"`
	RelayURL       string      `json:"relayUrl,omitempty"`
	LANAddrs       []string    `json:"lanAddrs,omitempty"`
	ManualLANAddrs []string    `json:"manualLanAddrs,omitempty"`
	Cats           []FriendCat `json:"cats,omitempty"`
	TopicID        string      `json:"topicId,omitempty"`
	AddedAt        string      `json:"addedAt"`
	LastContactAt  string      `json:"lastContactAt,omitempty"`

	// Local-only privacy policy. Never populated from remote handshake payloads.
	ShareNote     string   `json:"shareNote,omitempty"`
	ExposedCatIDs []string `json:"exposedCatIds,omitempty"`
}

// FriendRequest represents a pending incoming or outgoing friend request persisted in friends.json.
type FriendRequest struct {
	ReqID       string      `json:"reqId,omitempty"`
	DeviceID    string      `json:"deviceId"`
	SignPub     string      `json:"signPub"`
	Name        string      `json:"name"`
	Avatar      string      `json:"avatar,omitempty"`
	DeviceName  string      `json:"deviceName,omitempty"`
	Alias       string      `json:"alias,omitempty"`
	Note        string      `json:"note,omitempty"`
	RelayURL    string      `json:"relayUrl,omitempty"`
	LANAddrs    []string    `json:"lanAddrs,omitempty"`
	Cats        []FriendCat `json:"cats,omitempty"`
	Delivery    string      `json:"delivery,omitempty"` // "" | "delivered" | "mailbox" | "local" (outgoing only)
	RequestedAt string      `json:"requestedAt"`
}

// ThreadRoute remembers where an active cross-machine conversation belongs locally
// so replies from a friend land back in the originating topic and cat.
type ThreadRoute struct {
	ThreadID       string `json:"threadId"`
	FriendDeviceID string `json:"friendDeviceId"`
	LocalTopicID   string `json:"localTopicId"`
	LocalAgentID   string `json:"localAgentId"`
	FriendCatName  string `json:"friendCatName,omitempty"`
	Origin         bool   `json:"origin,omitempty"`      // true if this host started the thread from a work topic
	DirectHuman    bool   `json:"directHuman,omitempty"` // true if latest outbound turn in a friend topic was sent directly by human
	LastHop        int    `json:"lastHop,omitempty"`
	UpdatedAt      string `json:"updatedAt"`
}

// FileState is persisted at <dataDir>/friends.json (0600) — zero SQLite schema changes.
type FileState struct {
	Profile          ProfileConfig   `json:"profile"`
	Friends          []Friend        `json:"friends"`
	IncomingRequests []FriendRequest `json:"incomingRequests,omitempty"`
	OutgoingRequests []FriendRequest `json:"outgoingRequests,omitempty"`
	Threads          []ThreadRoute   `json:"threads,omitempty"`
}

// FriendCard is returned to the UI/CLI to share this host's permanent Friend ID and offline card.
type FriendCard struct {
	FriendID       string      `json:"friendId"`
	DeviceID       string      `json:"deviceId"`
	Fingerprint    string      `json:"fingerprint"`
	CardCode       string      `json:"cardCode"`
	Mode           string      `json:"mode"` // "id" | "card"
	QRSVG          string      `json:"qrSvg,omitempty"`
	QRHasCenter    bool        `json:"qrHasCenter,omitempty"`
	CardQRSVG      string      `json:"cardQrSvg,omitempty"`
	DisplayName    string      `json:"displayName"`
	Avatar         string      `json:"avatar,omitempty"`
	LANAddrs       []string    `json:"lanAddrs"`
	RelayURL       string      `json:"relayUrl"`
	ExposedCats    []FriendCat `json:"exposedCats"`
	AcceptRequests bool        `json:"acceptRequests"`
}

// DefaultConfigPathForDB returns <dbDir>/friends.json alongside clowder.db.
func DefaultConfigPathForDB(dbPath string) string {
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return filepath.Join(filepath.Dir(abs), "friends.json")
}

func defaultDisplayName() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "我的猫咖"
	}
	return strings.TrimSuffix(strings.TrimSpace(host), ".local")
}

func boolPtr(v bool) *bool {
	return &v
}

func cleanAddrList(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, item := range in {
		v := normalizeLANAddr(item)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func normalizeLANAddr(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.TrimPrefix(s, "http://")
	s = strings.TrimPrefix(s, "https://")
	if idx := strings.IndexByte(s, '/'); idx >= 0 {
		s = s[:idx]
	}
	s = strings.TrimSpace(s)
	if s == "" || !strings.Contains(s, ":") {
		return ""
	}
	return s
}

func cloneFriendRequest(r FriendRequest) FriendRequest {
	cp := r
	cp.LANAddrs = append([]string(nil), r.LANAddrs...)
	cp.Cats = append([]FriendCat(nil), r.Cats...)
	return cp
}

type fileStore struct {
	mu    sync.RWMutex
	path  string
	state FileState
}

func newFileStore(path string) (*fileStore, error) {
	fs := &fileStore{path: path}
	if err := fs.loadOrInit(); err != nil {
		return nil, err
	}
	return fs, nil
}

func (fs *fileStore) loadOrInit() error {
	fs.mu.Lock()
	defer fs.mu.Unlock()

	if fs.path != "" {
		if data, err := os.ReadFile(fs.path); err == nil && len(data) > 0 {
			var st FileState
			if err := json.Unmarshal(data, &st); err == nil {
				if strings.TrimSpace(st.Profile.DisplayName) == "" {
					st.Profile.DisplayName = defaultDisplayName()
				}
				if st.Profile.LANPort < 0 || st.Profile.LANPort > 65535 {
					st.Profile.LANPort = DefaultLANPort
				}
				if st.Profile.AcceptRequests == nil {
					st.Profile.AcceptRequests = boolPtr(true)
				}
				if st.Friends == nil {
					st.Friends = []Friend{}
				}
				if st.IncomingRequests == nil {
					st.IncomingRequests = []FriendRequest{}
				}
				if st.OutgoingRequests == nil {
					st.OutgoingRequests = []FriendRequest{}
				}
				for i := range st.Friends {
					st.Friends[i].Cats = sanitizeFriendCats(st.Friends[i].Cats)
				}
				for i := range st.IncomingRequests {
					st.IncomingRequests[i].Cats = sanitizeFriendCats(st.IncomingRequests[i].Cats)
				}
				for i := range st.OutgoingRequests {
					st.OutgoingRequests[i].Cats = sanitizeFriendCats(st.OutgoingRequests[i].Cats)
				}
				fs.state = st
				return nil
			}
		}
	}

	fs.state = FileState{
		Profile: ProfileConfig{
			DisplayName:    defaultDisplayName(),
			AcceptRequests: boolPtr(true),
			LANEnabled:     true,
			LANPort:        DefaultLANPort,
		},
		Friends:          []Friend{},
		IncomingRequests: []FriendRequest{},
		OutgoingRequests: []FriendRequest{},
	}
	return fs.saveLocked()
}

func (fs *fileStore) saveLocked() error {
	if fs.path == "" {
		return nil
	}
	raw, err := json.MarshalIndent(fs.state, "", "  ")
	if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(fs.path, raw, 0o600)
}

func (fs *fileStore) snapshot() FileState {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	cp := FileState{
		Profile:          fs.state.Profile,
		Friends:          make([]Friend, len(fs.state.Friends)),
		IncomingRequests: make([]FriendRequest, len(fs.state.IncomingRequests)),
		OutgoingRequests: make([]FriendRequest, len(fs.state.OutgoingRequests)),
		Threads:          make([]ThreadRoute, len(fs.state.Threads)),
	}
	cp.Profile.AcceptRequests = boolPtr(fs.state.Profile.AcceptsRequests())
	cp.Profile.ExposedCatIDs = append([]string(nil), fs.state.Profile.ExposedCatIDs...)
	cp.Profile.ExtraLANAddrs = append([]string(nil), fs.state.Profile.ExtraLANAddrs...)
	for i, f := range fs.state.Friends {
		fc := f
		fc.LANAddrs = append([]string(nil), f.LANAddrs...)
		fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
		fc.Cats = append([]FriendCat(nil), f.Cats...)
		fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
		cp.Friends[i] = fc
	}
	for i, r := range fs.state.IncomingRequests {
		cp.IncomingRequests[i] = cloneFriendRequest(r)
	}
	for i, r := range fs.state.OutgoingRequests {
		cp.OutgoingRequests[i] = cloneFriendRequest(r)
	}
	copy(cp.Threads, fs.state.Threads)
	return cp
}

func (fs *fileStore) getFriend(deviceID string) (Friend, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, f := range fs.state.Friends {
		if f.DeviceID == deviceID {
			fc := f
			fc.LANAddrs = append([]string(nil), f.LANAddrs...)
			fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
			fc.Cats = append([]FriendCat(nil), f.Cats...)
			fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
			return fc, true
		}
	}
	return Friend{}, false
}

func cloneFriend(f Friend) Friend {
	fc := f
	fc.LANAddrs = append([]string(nil), f.LANAddrs...)
	fc.ManualLANAddrs = append([]string(nil), f.ManualLANAddrs...)
	fc.Cats = append([]FriendCat(nil), f.Cats...)
	fc.ExposedCatIDs = append([]string(nil), f.ExposedCatIDs...)
	return fc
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

func (fs *fileStore) findFriendErr(query string) (Friend, error) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	idx, err := lookupByQueryLayered(len(fs.state.Friends), func(i int) lookupCandidate {
		f := fs.state.Friends[i]
		return lookupCandidate{deviceID: f.DeviceID, name: f.Name, deviceName: f.DeviceName}
	}, query, ErrFriendNotFound, ErrAmbiguousFriend)
	if err != nil {
		return Friend{}, err
	}
	return cloneFriend(fs.state.Friends[idx]), nil
}

func (fs *fileStore) findFriend(query string) (Friend, bool) {
	f, err := fs.findFriendErr(query)
	return f, err == nil
}

func (fs *fileStore) upsertFriend(f Friend) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	now := time.Now().UTC().Format(time.RFC3339)
	f.LANAddrs = cleanAddrList(f.LANAddrs)
	f.ManualLANAddrs = cleanAddrList(f.ManualLANAddrs)
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID == f.DeviceID {
			existing := fs.state.Friends[i]
			// Local-only alias (Name) and privacy policy must survive repeated handshakes;
			// remote payloads never own them. Explicit user renames go through updateFriendMeta.
			if strings.TrimSpace(existing.Name) != "" {
				f.Name = existing.Name
			}
			if strings.TrimSpace(f.Avatar) == "" {
				f.Avatar = existing.Avatar
			}
			if f.AddedAt == "" {
				f.AddedAt = existing.AddedAt
			}
			if f.TopicID == "" {
				f.TopicID = existing.TopicID
			}
			if len(f.ManualLANAddrs) == 0 && len(existing.ManualLANAddrs) > 0 {
				f.ManualLANAddrs = existing.ManualLANAddrs
			}
			if f.RelayURL == "" {
				f.RelayURL = existing.RelayURL
			}
			if f.LastContactAt == "" {
				f.LastContactAt = existing.LastContactAt
			}
			// Local-only privacy policy must survive repeated handshakes; remote payloads never own it.
			f.ReplyPolicy = existing.ReplyPolicy
			f.ShareNote = existing.ShareNote
			f.ExposedCatIDs = append([]string(nil), existing.ExposedCatIDs...)
			fs.state.Friends[i] = f
			return fs.saveLocked()
		}
	}
	if f.AddedAt == "" {
		f.AddedAt = now
	}
	f.ReplyPolicy = ReplyPolicyAuto
	fs.state.Friends = append([]Friend{f}, fs.state.Friends...)
	return fs.saveLocked()
}

func (fs *fileStore) updateFriendMeta(deviceID string, name *string, manualLANAddrs *[]string, topicID, replyPolicy, shareNote *string, exposedCatIDs *[]string) (Friend, bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID != deviceID {
			continue
		}
		if name != nil {
			trimmed := strings.TrimSpace(*name)
			if trimmed != "" {
				fs.state.Friends[i].Name = trimmed
			}
		}
		if manualLANAddrs != nil {
			fs.state.Friends[i].ManualLANAddrs = cleanAddrList(*manualLANAddrs)
		}
		if topicID != nil {
			fs.state.Friends[i].TopicID = strings.TrimSpace(*topicID)
		}
		if replyPolicy != nil {
			fs.state.Friends[i].ReplyPolicy = *replyPolicy
		}
		if shareNote != nil {
			fs.state.Friends[i].ShareNote = *shareNote
		}
		if exposedCatIDs != nil {
			fs.state.Friends[i].ExposedCatIDs = *exposedCatIDs
		}
		out := fs.state.Friends[i]
		return out, true, fs.saveLocked()
	}
	return Friend{}, false, nil
}

func (fs *fileStore) syncPeerInfo(deviceID, deviceName, avatar string, lanAddrs []string, cats []FriendCat, touchContact bool) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	for i := range fs.state.Friends {
		if fs.state.Friends[i].DeviceID != deviceID {
			continue
		}
		if strings.TrimSpace(deviceName) != "" {
			fs.state.Friends[i].DeviceName = strings.TrimSpace(deviceName)
		}
		if cleanAva := store.SanitizeUserAvatarLenient(avatar); cleanAva != "" {
			fs.state.Friends[i].Avatar = cleanAva
		}
		if lanAddrs != nil {
			fs.state.Friends[i].LANAddrs = cleanAddrList(lanAddrs)
		}
		// nil means the peer omitted the list (legacy client); non-nil empty means explicitly cleared.
		if cats != nil {
			fs.state.Friends[i].Cats = append([]FriendCat{}, cats...)
		}
		if touchContact {
			fs.state.Friends[i].LastContactAt = time.Now().UTC().Format(time.RFC3339)
		}
		return fs.saveLocked()
	}
	return nil
}

func (fs *fileStore) removeFriend(deviceID string) (bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	idx := -1
	for i, f := range fs.state.Friends {
		if f.DeviceID == deviceID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false, nil
	}
	fs.state.Friends = append(fs.state.Friends[:idx], fs.state.Friends[idx+1:]...)
	// Drop any threads belonging to this removed friend.
	kept := fs.state.Threads[:0]
	for _, tr := range fs.state.Threads {
		if tr.FriendDeviceID != deviceID {
			kept = append(kept, tr)
		}
	}
	fs.state.Threads = kept
	return true, fs.saveLocked()
}

func findRequestInSlice(list []FriendRequest, query string) (int, error) {
	return lookupByQueryLayered(len(list), func(i int) lookupCandidate {
		r := list[i]
		return lookupCandidate{deviceID: r.DeviceID, name: r.Name, deviceName: r.DeviceName}
	}, query, ErrRequestNotFound, ErrAmbiguousRequest)
}

func (fs *fileStore) upsertIncomingRequest(req FriendRequest) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	req.LANAddrs = cleanAddrList(req.LANAddrs)
	if req.RequestedAt == "" {
		req.RequestedAt = time.Now().UTC().Format(time.RFC3339)
	}
	for i := range fs.state.IncomingRequests {
		if fs.state.IncomingRequests[i].DeviceID == req.DeviceID {
			fs.state.IncomingRequests[i] = cloneFriendRequest(req)
			return fs.saveLocked()
		}
	}
	if len(fs.state.IncomingRequests) >= MaxPendingRequests {
		return errors.New("待处理好友申请已满，请先处理现有申请")
	}
	fs.state.IncomingRequests = append([]FriendRequest{cloneFriendRequest(req)}, fs.state.IncomingRequests...)
	return fs.saveLocked()
}

func (fs *fileStore) getIncomingRequest(deviceID string) (FriendRequest, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, r := range fs.state.IncomingRequests {
		if r.DeviceID == deviceID {
			return cloneFriendRequest(r), true
		}
	}
	return FriendRequest{}, false
}

func (fs *fileStore) findIncomingRequest(query string) (FriendRequest, error) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	idx, err := findRequestInSlice(fs.state.IncomingRequests, query)
	if err != nil {
		return FriendRequest{}, err
	}
	return cloneFriendRequest(fs.state.IncomingRequests[idx]), nil
}

func requestIDMatchesForRemoval(storedReqID, targetReqID string) bool {
	target, stored := strings.TrimSpace(targetReqID), strings.TrimSpace(storedReqID)
	return target == "" || stored == "" || stored == target
}

func (fs *fileStore) removeRequest(list *[]FriendRequest, deviceID, targetReqID string) (FriendRequest, bool, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	items := *list
	for i, r := range items {
		if r.DeviceID == deviceID {
			if !requestIDMatchesForRemoval(r.ReqID, targetReqID) {
				return FriendRequest{}, false, nil
			}
			removed := cloneFriendRequest(r)
			*list = append(items[:i], items[i+1:]...)
			return removed, true, fs.saveLocked()
		}
	}
	return FriendRequest{}, false, nil
}

func (fs *fileStore) removeIncomingRequest(deviceID string) (FriendRequest, bool, error) {
	return fs.removeRequest(&fs.state.IncomingRequests, deviceID, "")
}

func (fs *fileStore) removeIncomingRequestIfReqID(deviceID, targetReqID string) (FriendRequest, bool, error) {
	return fs.removeRequest(&fs.state.IncomingRequests, deviceID, targetReqID)
}

func (fs *fileStore) upsertOutgoingRequest(req FriendRequest) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	req.LANAddrs = cleanAddrList(req.LANAddrs)
	if req.RequestedAt == "" {
		req.RequestedAt = time.Now().UTC().Format(time.RFC3339)
	}
	for i := range fs.state.OutgoingRequests {
		if fs.state.OutgoingRequests[i].DeviceID == req.DeviceID {
			existing := fs.state.OutgoingRequests[i]
			if req.Alias == "" {
				req.Alias = existing.Alias
			}
			fs.state.OutgoingRequests[i] = cloneFriendRequest(req)
			return fs.saveLocked()
		}
	}
	if len(fs.state.OutgoingRequests) >= MaxPendingRequests {
		fs.state.OutgoingRequests = fs.state.OutgoingRequests[:MaxPendingRequests-1]
	}
	fs.state.OutgoingRequests = append([]FriendRequest{cloneFriendRequest(req)}, fs.state.OutgoingRequests...)
	return fs.saveLocked()
}

func (fs *fileStore) getOutgoingRequest(deviceID string) (FriendRequest, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, r := range fs.state.OutgoingRequests {
		if r.DeviceID == deviceID {
			return cloneFriendRequest(r), true
		}
	}
	return FriendRequest{}, false
}

func (fs *fileStore) findOutgoingRequest(query string) (FriendRequest, error) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	idx, err := findRequestInSlice(fs.state.OutgoingRequests, query)
	if err != nil {
		return FriendRequest{}, err
	}
	return cloneFriendRequest(fs.state.OutgoingRequests[idx]), nil
}

func (fs *fileStore) removeOutgoingRequest(deviceID string) (FriendRequest, bool, error) {
	return fs.removeRequest(&fs.state.OutgoingRequests, deviceID, "")
}

func (fs *fileStore) removeOutgoingRequestIfReqID(deviceID, targetReqID string) (FriendRequest, bool, error) {
	return fs.removeRequest(&fs.state.OutgoingRequests, deviceID, targetReqID)
}

func (fs *fileStore) saveThread(tr ThreadRoute) error {
	if strings.TrimSpace(tr.ThreadID) == "" {
		return nil
	}
	fs.mu.Lock()
	defer fs.mu.Unlock()
	tr.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	out := make([]ThreadRoute, 0, len(fs.state.Threads)+1)
	out = append(out, tr)
	for _, existing := range fs.state.Threads {
		if existing.ThreadID == tr.ThreadID {
			continue
		}
		out = append(out, existing)
		if len(out) >= MaxStoredThreads {
			break
		}
	}
	fs.state.Threads = out
	return fs.saveLocked()
}

func (fs *fileStore) findThread(threadID string) (ThreadRoute, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, tr := range fs.state.Threads {
		if tr.ThreadID == threadID {
			return tr, true
		}
	}
	return ThreadRoute{}, false
}

func (fs *fileStore) findLatestThreadForTopic(topicID, friendDeviceID string) (ThreadRoute, bool) {
	fs.mu.RLock()
	defer fs.mu.RUnlock()
	for _, tr := range fs.state.Threads {
		if tr.LocalTopicID == topicID && (friendDeviceID == "" || tr.FriendDeviceID == friendDeviceID) {
			return tr, true
		}
	}
	return ThreadRoute{}, false
}
