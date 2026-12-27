package friends

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	defaultWorkingTTL   = 2 * time.Minute
	httpRequestTimeout  = 15 * time.Second
	maxGroupNameRunes   = 48
	syncPageLimit       = 200
	maxHubResponseBytes = 4 << 20
)

var errHubResponseTooLarge = errors.New("群服响应体超过读取上限")

// InviteTarget describes a remote friend peer to invite into a group.
type InviteTarget struct {
	DeviceID    string
	SignPub     string
	DisplayName string
	Avatar      string
	Cats        []store.CatGroupCat
}

// LocalProfileProvider returns this host's display name, human avatar, and locally configured cats.
type LocalProfileProvider func(ctx context.Context) (displayName string, avatar string, cats []store.CatGroupCat, err error)

// FriendCheckProvider reports whether a deviceID is in the local trusted friends list.
type FriendCheckProvider func(deviceID string) bool

// FriendSignPubProvider returns the pinned base64url P-256 SignPub for a trusted local friend.
type FriendSignPubProvider func(deviceID string) (signPubB64 string, ok bool)

// FriendExposedCatsProvider returns the cat IDs this host explicitly exposes to a given friend.
// When ok is true, the returned slice (even when empty) is authoritative and must NOT fall back
// to exposing hidden local cats.
type FriendExposedCatsProvider func(ctx context.Context, deviceID string) (catIDs []string, ok bool)

// FriendReplyPolicyProvider returns the local friend's reply policy ("auto" | "ask_before_send" | "").
type FriendReplyPolicyProvider func(deviceID string) string

// IncomingMessageHandler persists a decrypted group message into the local topic and dispatches any @-wakes.
type IncomingMessageHandler func(ctx context.Context, ev IncomingMessageEvent) error

// TopicEnsurer creates or returns the local topic bound to a cat group.
type TopicEnsurer func(ctx context.Context, groupID, name string) (store.Topic, error)

// TopicRenamer updates the bound local topic title when a group is renamed.
type TopicRenamer func(ctx context.Context, topicID, name string) error

// TopicDeleter archives or deletes the bound local topic when leaving a group.
type TopicDeleter func(ctx context.Context, topicID string) error

type workingEntry struct {
	payload   WorkingPayload
	updatedAt time.Time
}

// Manager coordinates ownerless E2EE cat groups against the relay hub, local SQLite tables,
// real-time WS push events, and encrypted blob file transfers.
type GroupManager struct {
	store          *store.Store
	relayMgr       *relay.Manager
	attachmentsDir string
	httpClient     *http.Client

	lifeMu sync.Mutex
	bg     bgGroup

	mu                  sync.RWMutex
	dataDir             string
	visualsDir          string
	profileFn           LocalProfileProvider
	isFriendFn          FriendCheckProvider
	friendSignPubFn     FriendSignPubProvider
	friendExposedCatsFn FriendExposedCatsProvider
	friendReplyPolicyFn FriendReplyPolicyProvider
	onIncomingFn        IncomingMessageHandler
	ensureTopicFn       TopicEnsurer
	renameTopicFn       TopicRenamer
	deleteTopicFn       TopicDeleter
	onUpdatedFn         func(GroupSnapshotView)
	onWorkingFn         func(groupID string, working []WorkingPayload)
	onActivatedFn       func()
	workingTTL          time.Duration
	workingByGroup      map[string]map[string]workingEntry // groupID -> "deviceId|catKey" -> entry
	workingTimers       map[string]*time.Timer             // groupID -> next expiry sweep timer
	workingTimerGen     map[string]uint64                  // groupID -> monotonic generation for timer callbacks
	fileIndexMu         sync.Mutex
	syncMu              sync.Mutex
}

// NewManager creates a Cat Groups manager backed by the local SQLite store and relay manager.
func NewGroupManager(st *store.Store, relayMgr *relay.Manager, attachmentsDir string) *GroupManager {
	attDir := strings.TrimSpace(attachmentsDir)
	dataDir := ""
	visualsDir := ""
	if attDir != "" {
		cleanAtt := filepath.Clean(attDir)
		dataDir = filepath.Dir(cleanAtt)
		if strings.HasSuffix(cleanAtt, ".attachments") {
			visualsDir = strings.TrimSuffix(cleanAtt, ".attachments") + ".visuals"
		}
	}
	return &GroupManager{
		store:           st,
		relayMgr:        relayMgr,
		attachmentsDir:  attDir,
		dataDir:         dataDir,
		visualsDir:      visualsDir,
		httpClient:      &http.Client{Timeout: httpRequestTimeout},
		workingTTL:      defaultWorkingTTL,
		workingByGroup:  make(map[string]map[string]workingEntry),
		workingTimers:   make(map[string]*time.Timer),
		workingTimerGen: make(map[string]uint64),
	}
}

// SetFriendSignPubProvider registers the trusted friend public-key lookup used to verify sealed invites.
func (m *GroupManager) SetFriendSignPubProvider(fn FriendSignPubProvider) {
	m.mu.Lock()
	m.friendSignPubFn = fn
	m.mu.Unlock()
}

// SetFriendExposedCatsProvider registers the per-friend exposed-cat privacy policy lookup used
// when auto-accepting a friend's group invite so hidden cats are never leaked into a group.
func (m *GroupManager) SetFriendExposedCatsProvider(fn FriendExposedCatsProvider) {
	m.mu.Lock()
	m.friendExposedCatsFn = fn
	m.mu.Unlock()
}

// SetFriendReplyPolicyProvider registers the per-friend replyPolicy lookup so newly accepted
// 2-person direct friend groups inherit the friend's trust policy without dual configuration.
func (m *GroupManager) SetFriendReplyPolicyProvider(fn FriendReplyPolicyProvider) {
	m.mu.Lock()
	m.friendReplyPolicyFn = fn
	m.mu.Unlock()
}

func (m *GroupManager) friendReplyPolicy(deviceID string) string {
	m.mu.RLock()
	fn := m.friendReplyPolicyFn
	m.mu.RUnlock()
	if fn == nil {
		return ""
	}
	return strings.TrimSpace(fn(deviceID))
}

// SetDataDir sets the current Clowder data directory protected from accidental file exfiltration.
func (m *GroupManager) SetDataDir(dir string) {
	m.mu.Lock()
	m.dataDir = strings.TrimSpace(dir)
	m.mu.Unlock()
}

// DataDir returns the current Clowder data directory associated with this manager.
func (m *GroupManager) DataDir() string {
	m.mu.RLock()
	d := m.dataDir
	m.mu.RUnlock()
	return d
}

// AttachmentsDir returns the sandboxed local attachments root directory.
func (m *GroupManager) AttachmentsDir() string {
	return m.attachmentsDir
}

// VisualsDir returns the optional local visuals output directory exempt from dataDir upload blocking.
func (m *GroupManager) VisualsDir() string {
	m.mu.RLock()
	v := m.visualsDir
	m.mu.RUnlock()
	return v
}

// SetProviders wires host callbacks for local profile, friend checks, topic lifecycle, and incoming messages.
func (m *GroupManager) SetProviders(
	profileFn LocalProfileProvider,
	isFriendFn FriendCheckProvider,
	ensureTopicFn TopicEnsurer,
	renameTopicFn TopicRenamer,
	deleteTopicFn TopicDeleter,
	onIncomingFn IncomingMessageHandler,
) {
	m.mu.Lock()
	m.profileFn = profileFn
	m.isFriendFn = isFriendFn
	m.ensureTopicFn = ensureTopicFn
	m.renameTopicFn = renameTopicFn
	m.deleteTopicFn = deleteTopicFn
	m.onIncomingFn = onIncomingFn
	m.mu.Unlock()
}

// SetObservers registers SSE callbacks for group snapshots and transient working indicators.
func (m *GroupManager) SetObservers(onUpdated func(GroupSnapshotView), onWorking func(groupID string, working []WorkingPayload)) {
	m.mu.Lock()
	m.onUpdatedFn = onUpdated
	m.onWorkingFn = onWorking
	m.mu.Unlock()
}

// SetActivatedHook registers a callback triggered when this instance owns or joins a cat group,
// allowing the friends subsystem to lazily activate cross-machine networking in lockstep.
func (m *GroupManager) SetActivatedHook(fn func()) {
	m.mu.Lock()
	m.onActivatedFn = fn
	m.mu.Unlock()
}

// IsFriend reports whether deviceID is in the local trusted friends list.
func (m *GroupManager) IsFriend(deviceID string) bool {
	m.mu.RLock()
	fn := m.isFriendFn
	m.mu.RUnlock()
	if fn == nil {
		return false
	}
	return fn(deviceID)
}

func (m *GroupManager) friendSignPub(deviceID string) (string, bool) {
	m.mu.RLock()
	fn := m.friendSignPubFn
	m.mu.RUnlock()
	if fn == nil {
		return "", false
	}
	pub, ok := fn(deviceID)
	pub = strings.TrimSpace(pub)
	if !ok || pub == "" {
		return "", false
	}
	return pub, true
}

func (m *GroupManager) friendExposedCats(ctx context.Context, deviceID string) ([]string, bool) {
	m.mu.RLock()
	fn := m.friendExposedCatsFn
	m.mu.RUnlock()
	if fn == nil {
		return nil, false
	}
	cats, ok := fn(ctx, deviceID)
	if !ok {
		return nil, false
	}
	if cats == nil {
		return []string{}, true
	}
	return cats, true
}

func (m *GroupManager) myDeviceID() string {
	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return ""
	}
	return m.relayMgr.Identity().DeviceID()
}

func (m *GroupManager) localProfile(ctx context.Context) (string, string, []store.CatGroupCat) {
	m.mu.RLock()
	fn := m.profileFn
	m.mu.RUnlock()
	if fn == nil {
		return "我的猫咖", "", nil
	}
	name, avatar, cats, err := fn(ctx)
	if err != nil {
		return "我的猫咖", "", nil
	}
	if strings.TrimSpace(name) == "" {
		name = "我的猫咖"
	}
	return strings.TrimSpace(name), store.SanitizeUserAvatarLenient(avatar), sanitizeGroupCatsWithBudget(cats, false)
}

func (m *GroupManager) filterMyCats(ctx context.Context, selectedIDs []string) []store.CatGroupCat {
	_, _, all := m.localProfile(ctx)
	if len(selectedIDs) == 0 {
		return []store.CatGroupCat{}
	}
	want := make(map[string]struct{}, len(selectedIDs))
	for _, id := range selectedIDs {
		want[strings.TrimSpace(id)] = struct{}{}
	}
	out := make([]store.CatGroupCat, 0, len(selectedIDs))
	for _, c := range all {
		if _, ok := want[c.ID]; ok {
			out = append(out, c)
		}
	}
	return sanitizeGroupCats(out)
}

func (m *GroupManager) doHubJSON(ctx context.Context, hubURL, method, reqPath string, reqBody any, out any) error {
	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return errors.New("relay identity unavailable")
	}
	base, err := m.validateHubURL(hubURL)
	if err != nil {
		return err
	}
	var bodyBytes []byte
	var bodyReader io.Reader
	bodyHash := ""
	if reqBody != nil {
		b, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyBytes = b
		bodyReader = bytes.NewReader(b)
		sum := sha256.Sum256(b)
		bodyHash = hex.EncodeToString(sum[:])
	}
	req, err := http.NewRequestWithContext(ctx, method, base+reqPath, bodyReader)
	if err != nil {
		return err
	}
	if bodyBytes != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	m.attachHubAuth(req, base)
	if err := relay.SignRoomRequest(req, m.relayMgr.Identity(), bodyHash); err != nil {
		return err
	}
	resp, err := m.hubHTTPClient(base, httpRequestTimeout).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxHubResponseBytes+1))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(raw))
		if msg == "" {
			msg = resp.Status
		}
		return fmt.Errorf("群服错误 (%d): %s", resp.StatusCode, msg)
	}
	if len(raw) > maxHubResponseBytes {
		return errHubResponseTooLarge
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return err
		}
	}
	return nil
}

func (m *GroupManager) resolvedMembers(ctx context.Context, g store.CatGroup) []store.CatGroupMember {
	members, _ := m.store.ListCatGroupMembers(ctx, g.ID)
	myID := m.myDeviceID()
	myName, myAvatar, _ := m.localProfile(ctx)
	myCats := m.filterMyCats(ctx, g.MyCatIDs)
	foundMe := false
	for i := range members {
		if members[i].DeviceID == myID {
			foundMe = true
			members[i].Online = true
			if myName != "" {
				members[i].DisplayName = myName
			}
			members[i].Avatar = myAvatar
			members[i].Cats = myCats
		}
	}
	if !foundMe && myID != "" {
		members = append(members, store.CatGroupMember{
			GroupID:     g.ID,
			DeviceID:    myID,
			DisplayName: myName,
			Avatar:      myAvatar,
			Cats:        myCats,
			Online:      true,
		})
	}
	return members
}

// ResolvedMembers returns group members with the local host's display name and exposed cats freshly resolved.
func (m *GroupManager) ResolvedMembers(ctx context.Context, g store.CatGroup) []store.CatGroupMember {
	return m.resolvedMembers(ctx, g)
}

// Snapshot builds the complete public group snapshot for UI and CLI.
func (m *GroupManager) Snapshot(ctx context.Context) GroupSnapshotView {
	hubAvail := m.HasHub()
	pubDisabled := m.PublicRelayDisabled()
	groups, err := m.store.ListCatGroups(ctx)
	if err != nil {
		return GroupSnapshotView{
			MyDeviceID:          m.myDeviceID(),
			HubAvailable:        hubAvail,
			PublicRelayDisabled: pubDisabled,
			Groups:              []GroupView{},
		}
	}
	myID := m.myDeviceID()
	views := make([]GroupView, 0, len(groups))
	for _, g := range groups {
		members := m.resolvedMembers(ctx, g)
		views = append(views, GroupView{
			ID:            g.ID,
			TopicID:       g.TopicID,
			HubURL:        g.HubURL,
			Name:          g.Name,
			Epoch:         g.Epoch,
			LastSyncedSeq: g.LastSyncedSeq,
			MyCatIDs:      g.MyCatIDs,
			WakePolicy:    g.WakePolicy,
			Members:       members,
			Working:       m.activeWorking(g.ID),
			CreatedAt:     g.CreatedAt.UTC().Format(time.RFC3339),
			UpdatedAt:     g.UpdatedAt.UTC().Format(time.RFC3339),
		})
	}
	return GroupSnapshotView{
		MyDeviceID:          myID,
		HubAvailable:        hubAvail,
		PublicRelayDisabled: pubDisabled,
		Groups:              views,
	}
}

func (m *GroupManager) notifyUpdated(ctx context.Context) {
	if m.bg.isClosed() || (ctx != nil && ctx.Err() != nil) {
		return
	}
	m.mu.RLock()
	fn := m.onUpdatedFn
	m.mu.RUnlock()
	if fn != nil {
		fn(m.Snapshot(ctx))
	}
}

// NotifyUpdated pushes a fresh group snapshot to registered observers.
func (m *GroupManager) NotifyUpdated(ctx context.Context) {
	m.notifyUpdated(ctx)
}

func cleanGroupName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "猫猫临时群"
	}
	r := []rune(s)
	if len(r) > maxGroupNameRunes {
		return string(r[:maxGroupNameRunes])
	}
	return s
}

// CreateGroup creates an ownerless room on the hub, binds a local topic, invites initial friends,
// and broadcasts the initial group name & member profile.
func (m *GroupManager) CreateGroup(ctx context.Context, name string, myCatIDs []string, targets []InviteTarget, hubURL string) (GroupView, error) {
	name = cleanGroupName(name)
	hub, err := m.validateHubURL(hubURL)
	if err != nil {
		return GroupView{}, err
	}

	var created relay.RoomSummary
	if err := m.doHubJSON(ctx, hub, http.MethodPost, "/relay/rooms", map[string]any{}, &created); err != nil {
		return GroupView{}, err
	}
	if !IsSafeGroupIdentifier(created.RoomID) {
		return GroupView{}, ErrInvalidGroupIdentifier
	}
	roomKey, err := GenerateRoomKey()
	if err != nil {
		return GroupView{}, err
	}
	myName, myAvatar, allCats := m.localProfile(ctx)
	if myCatIDs == nil && len(allCats) > 0 {
		myCatIDs = []string{allCats[0].ID}
	}
	if myCatIDs == nil {
		myCatIDs = []string{}
	}
	topicID := ""
	m.mu.RLock()
	ensureTopic := m.ensureTopicFn
	m.mu.RUnlock()
	if ensureTopic != nil {
		tp, err := ensureTopic(ctx, created.RoomID, name)
		if err != nil {
			return GroupView{}, err
		}
		topicID = tp.ID
	}

	g, err := m.store.UpsertCatGroup(ctx, store.CatGroup{
		ID:         created.RoomID,
		TopicID:    topicID,
		HubURL:     hub,
		Name:       name,
		RoomKeyB64: roomKey,
		Epoch:      created.Epoch,
		MyCatIDs:   myCatIDs,
		WakePolicy: store.GroupWakeConfirm,
	})
	if err != nil {
		return GroupView{}, err
	}
	myID := m.myDeviceID()
	myPub := relay.B64U(m.relayMgr.Identity().PublicBytes())
	_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:       g.ID,
		DeviceID:      myID,
		SignPub:       myPub,
		DisplayName:   myName,
		Avatar:        myAvatar,
		ReplaceAvatar: true,
		Cats:          m.filterMyCats(ctx, myCatIDs),
		ReplaceCats:   true,
		Online:        true,
	})

	invitedCount := 0
	var firstInviteErr error
	var failedInviteIDs []string
	for _, t := range targets {
		tid := strings.TrimSpace(t.DeviceID)
		if tid == "" || tid == myID {
			continue
		}
		if err := m.InviteMember(ctx, g.ID, t); err != nil {
			if firstInviteErr == nil {
				firstInviteErr = err
			}
			failedInviteIDs = append(failedInviteIDs, tid)
			continue
		}
		invitedCount++
	}
	// Roll back only when NO remote peer was successfully added to the room (e.g. 2-person chat
	// or every invite failed), so we never leave an orphan 1-person room while also never
	// abandoning a partially-formed multi-person group where an earlier peer already joined.
	if firstInviteErr != nil && invitedCount == 0 {
		m.rollbackCreatedGroup(ctx, g)
		return GroupView{}, fmt.Errorf("邀请好友入群失败: %w", firstInviteErr)
	}
	// Send initial profile/system announcement so all invitees know group name, creator avatar & cats.
	_, _ = m.sendWireMessage(ctx, g, WireMessage{
		Version:      1,
		Kind:         "system",
		SenderName:   myName,
		SenderAvatar: myAvatar,
		GroupName:    name,
		SenderCats:   m.filterMyCats(ctx, myCatIDs),
		Text:         fmt.Sprintf("%s 创建了猫猫群「%s」（无群主平等群，全员退群自动解散）", myName, name),
	})

	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	for _, v := range m.Snapshot(ctx).Groups {
		if v.ID == g.ID {
			v.FailedInviteDeviceIDs = failedInviteIDs
			return v, nil
		}
	}
	return GroupView{ID: g.ID, TopicID: g.TopicID, Name: g.Name, FailedInviteDeviceIDs: failedInviteIDs}, nil
}

// InviteMember invites a friend into an existing group equally (no owner role required).
func (m *GroupManager) InviteMember(ctx context.Context, groupID string, target InviteTarget) error {
	if strings.TrimSpace(target.DeviceID) == "" || strings.TrimSpace(target.SignPub) == "" {
		return errors.New("缺少好友设备公钥信息")
	}
	myName, myAvatar, _ := m.localProfile(ctx)
	g, added, err := m.addGroupMember(ctx, groupID, target, myName)
	if err != nil {
		return err
	}
	if added {
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "system",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   m.filterMyCats(ctx, g.MyCatIDs),
			Text:         fmt.Sprintf("%s 邀请了新成员加入群聊", myName),
		})
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	return nil
}

func (m *GroupManager) addGroupMember(ctx context.Context, groupID string, target InviteTarget, myName string) (store.CatGroup, bool, error) {
	// Read hints under the same lock as the join. Otherwise sync can ACK and
	// prune newer profiles before the invitee is on the relay's recipient list.
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return g, false, err
	}
	members := m.resolvedMembers(ctx, g)
	hints := make([]InviteMemberHint, 0, len(members)+1)
	for _, mem := range members {
		hints = append(hints, InviteMemberHint{
			DeviceID:    mem.DeviceID,
			SignPub:     mem.SignPub,
			DisplayName: mem.DisplayName,
			Avatar:      mem.Avatar,
			Cats:        mem.Cats,
		})
	}
	inviteBytes, err := json.Marshal(InvitePayload{
		RoomID:      g.ID,
		HubURL:      g.HubURL,
		Name:        g.Name,
		RoomKeyB64:  g.RoomKeyB64,
		Epoch:       g.Epoch,
		InviterName: myName,
		Members:     hints,
	})
	if err != nil {
		return g, false, err
	}
	sealed, err := SealInviteForPeer(m.relayMgr.Identity(), target.DeviceID, target.SignPub, inviteBytes)
	if err != nil {
		return g, false, err
	}
	var resp struct {
		Added bool `json:"added"`
	}
	err = m.doHubJSON(ctx, g.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(g.ID)+"/members", map[string]any{
		"deviceId":     target.DeviceID,
		"signPub":      target.SignPub,
		"sealedInvite": sealed,
	}, &resp)
	if err == nil && resp.Added {
		_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:     g.ID,
			DeviceID:    target.DeviceID,
			SignPub:     target.SignPub,
			DisplayName: target.DisplayName,
			Avatar:      store.SanitizeUserAvatarLenient(target.Avatar),
			Cats:        sanitizeGroupCats(target.Cats),
		})
	}
	return g, resp.Added, err
}

// rollbackCreatedGroup cleans up a freshly created hub room and local metadata/topic
// when initial member invitations fail, preventing orphan 1-person rooms.
func (m *GroupManager) rollbackCreatedGroup(ctx context.Context, g store.CatGroup) {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_ = m.doHubJSON(cleanupCtx, g.HubURL, http.MethodDelete, "/relay/rooms/"+url.PathEscape(g.ID)+"/members/me", nil, nil)
	_ = m.store.DeleteCatGroup(cleanupCtx, g.ID)
	m.mu.RLock()
	delTopic := m.deleteTopicFn
	m.mu.RUnlock()
	if delTopic != nil && g.TopicID != "" {
		_ = delTopic(cleanupCtx, g.TopicID)
	}
	m.reconcileRelayWatch(cleanupCtx)
	m.notifyUpdated(cleanupCtx)
}

// UpdateGroupSettings updates group name, local exposed cats in this group, or local wake policy.
func (m *GroupManager) UpdateGroupSettings(ctx context.Context, groupID string, name *string, myCatIDs *[]string, wakePolicy *store.CatGroupWakePolicy) (GroupView, error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return GroupView{}, err
	}
	myName, myAvatar, _ := m.localProfile(ctx)
	renamed := false
	catsChanged := false
	if name != nil {
		nextName := cleanGroupName(*name)
		if nextName != g.Name {
			g.Name = nextName
			renamed = true
		}
	}
	if myCatIDs != nil {
		g.MyCatIDs = append([]string(nil), (*myCatIDs)...)
		catsChanged = true
	}
	if wakePolicy != nil {
		g.WakePolicy = *wakePolicy
	}
	updated, err := m.store.UpsertCatGroup(ctx, g)
	if err != nil {
		return GroupView{}, err
	}
	myCats := m.filterMyCats(ctx, updated.MyCatIDs)
	_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:       updated.ID,
		DeviceID:      m.myDeviceID(),
		DisplayName:   myName,
		Avatar:        myAvatar,
		ReplaceAvatar: true,
		Cats:          myCats,
		ReplaceCats:   true,
		Online:        true,
	})
	if renamed {
		m.mu.RLock()
		renameFn := m.renameTopicFn
		m.mu.RUnlock()
		if renameFn != nil && updated.TopicID != "" {
			_ = renameFn(ctx, updated.TopicID, updated.Name)
		}
		_, _ = m.sendWireMessage(ctx, updated, WireMessage{
			Version:      1,
			Kind:         "rename",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			GroupName:    updated.Name,
			SenderCats:   myCats,
			Text:         fmt.Sprintf("%s 将群名修改为「%s」", myName, updated.Name),
		})
	}
	if catsChanged {
		_, _ = m.sendWireMessage(ctx, updated, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   myCats,
		})
	}
	m.notifyUpdated(ctx)
	for _, v := range m.Snapshot(ctx).Groups {
		if v.ID == updated.ID {
			return v, nil
		}
	}
	return GroupView{ID: updated.ID, Name: updated.Name}, nil
}

// LeaveGroup removes this device from the hub room and cleans up local metadata/topic.
func (m *GroupManager) LeaveGroup(ctx context.Context, groupID string) (dissolved bool, err error) {
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return false, err
	}
	myName, _, _ := m.localProfile(ctx)
	_, _ = m.sendWireMessage(ctx, g, WireMessage{
		Version:    1,
		Kind:       "system",
		SenderName: myName,
		Text:       fmt.Sprintf("%s 退出了群聊", myName),
	})
	var res struct {
		Dissolved bool `json:"dissolved"`
	}
	_ = m.doHubJSON(ctx, g.HubURL, http.MethodDelete, "/relay/rooms/"+url.PathEscape(g.ID)+"/members/me", nil, &res)

	topicID := g.TopicID
	m.clearWorkingGroup(g.ID)
	// Drain any sync that read the pre-leave roster before deleting local state.
	m.syncMu.Lock()
	err = m.store.DeleteCatGroup(ctx, g.ID)
	m.syncMu.Unlock()
	if err != nil {
		return res.Dissolved, err
	}
	m.mu.RLock()
	delTopic := m.deleteTopicFn
	m.mu.RUnlock()
	if delTopic != nil && topicID != "" {
		_ = delTopic(ctx, topicID)
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	return res.Dissolved, nil
}
