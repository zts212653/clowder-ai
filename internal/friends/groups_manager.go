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
	MaxGroupNameRunes   = 48
	syncPageLimit       = 200
	maxHubResponseBytes = 4 << 20
)

var (
	errHubResponseTooLarge = errors.New("群服响应体超过读取上限")
	errHubRouteUnsupported = errors.New("hub route unsupported")
)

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

	lifeMu sync.Mutex
	bg     bgGroup

	mu                  sync.RWMutex
	dataDir             string
	visualsDir          string
	profileFn           LocalProfileProvider
	isFriendFn          FriendCheckProvider
	friendSignPubFn     FriendSignPubProvider
	friendExposedCatsFn FriendExposedCatsProvider
	onIncomingFn        IncomingMessageHandler
	ensureTopicFn       TopicEnsurer
	renameTopicFn       TopicRenamer
	deleteTopicFn       TopicDeleter
	onUpdatedFn         func(GroupSnapshotView)
	onWorkingFn         func(groupID string, working []WorkingPayload)
	onActivatedFn       func()
	applyTopicMutedFn   func(ctx context.Context, topicID string, muted bool)
	lanMgr              *Manager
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

// AttachLANManager binds the local friends.Manager so 1v1 friend conversations and same-LAN
// groups can stream files of arbitrary size directly over LAN without hitting public relay limits.
func (m *GroupManager) AttachLANManager(fm *Manager) {
	m.mu.Lock()
	m.lanMgr = fm
	m.mu.Unlock()
	if fm != nil {
		fm.SetGroupLANFileHandler(m.receiveLANGroupFile)
	}
}

// SetApplyTopicMutedHook registers a host callback to set and broadcast a topic's muted state.
func (m *GroupManager) SetApplyTopicMutedHook(fn func(ctx context.Context, topicID string, muted bool)) {
	m.mu.Lock()
	m.applyTopicMutedFn = fn
	m.mu.Unlock()
}

func (m *GroupManager) applyInitialDirectMute(ctx context.Context, directPeerID, topicID string) {
	peerID := strings.TrimSpace(directPeerID)
	tid := strings.TrimSpace(topicID)
	if peerID == "" || peerID == store.CatGroupModeMulti || tid == "" {
		return
	}
	m.mu.RLock()
	fm := m.lanMgr
	applyFn := m.applyTopicMutedFn
	m.mu.RUnlock()
	if fm == nil {
		return
	}
	f, ok := fm.GetFriend(peerID)
	if !ok || !f.Muted {
		return
	}
	if applyFn != nil {
		applyFn(ctx, tid, true)
		return
	}
	if m.store != nil {
		_, _ = m.store.SetTopicMuted(ctx, tid, true)
	}
}

// SetFriendExposedCatsProvider registers the per-friend exposed-cat privacy policy lookup used
// when auto-accepting a friend's group invite so hidden cats are never leaked into a group.
func (m *GroupManager) SetFriendExposedCatsProvider(fn FriendExposedCatsProvider) {
	m.mu.Lock()
	m.friendExposedCatsFn = fn
	m.mu.Unlock()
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

func filterGroupCats(all []store.CatGroupCat, selectedIDs []string) []store.CatGroupCat {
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

func (m *GroupManager) filterMyCats(ctx context.Context, selectedIDs []string) []store.CatGroupCat {
	_, _, all := m.localProfile(ctx)
	return filterGroupCats(all, selectedIDs)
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
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxHubResponseBytes+1))
	if err != nil {
		return fmt.Errorf("读取群服响应失败（%s %s）：%w", method, reqPath, err)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && len(raw) > maxHubResponseBytes {
		if ierr := relay.CheckRelayInterception(method, reqPath, resp, raw); ierr != nil {
			return ierr
		}
		return errHubResponseTooLarge
	}
	if err := relay.DecodeRelayJSONResponse(method, reqPath, resp, raw, out); err != nil {
		return classifyHubError(resp.StatusCode, raw, err)
	}
	return nil
}

func (m *GroupManager) resolvedMembersWithProfile(ctx context.Context, g store.CatGroup, myID, myName, myAvatar string, allCats []store.CatGroupCat) []store.CatGroupMember {
	members, _ := m.store.ListCatGroupMembers(ctx, g.ID)
	myCats := filterGroupCats(allCats, g.MyCatIDs)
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

func (m *GroupManager) resolvedMembers(ctx context.Context, g store.CatGroup) []store.CatGroupMember {
	myID := m.myDeviceID()
	myName, myAvatar, allCats := m.localProfile(ctx)
	return m.resolvedMembersWithProfile(ctx, g, myID, myName, myAvatar, allCats)
}

// ResolvedMembers returns group members with the local host's display name and exposed cats freshly resolved.
func (m *GroupManager) ResolvedMembers(ctx context.Context, g store.CatGroup) []store.CatGroupMember {
	return m.resolvedMembers(ctx, g)
}

// Snapshot builds the complete public group snapshot for UI and CLI.
func (m *GroupManager) Snapshot(ctx context.Context) GroupSnapshotView {
	hubAvail := m.HasHub()
	pubDisabled := m.PublicRelayDisabled()
	preferDirect := m.PreferDirectFriendTopic()
	groups, err := m.store.ListCatGroups(ctx)
	if err != nil {
		return GroupSnapshotView{
			MyDeviceID:              m.myDeviceID(),
			HubAvailable:            hubAvail,
			PublicRelayDisabled:     pubDisabled,
			PreferDirectFriendTopic: preferDirect,
			Groups:                  []GroupView{},
		}
	}
	myID := m.myDeviceID()
	var myName, myAvatar string
	var allCats []store.CatGroupCat
	if len(groups) > 0 {
		myName, myAvatar, allCats = m.localProfile(ctx)
	}
	views := make([]GroupView, 0, len(groups))
	for _, g := range groups {
		members := m.resolvedMembersWithProfile(ctx, g, myID, myName, myAvatar, allCats)
		isDirect := m.IsDirectChatWithMembers(g, members)
		ownerID := ""
		if !isDirect {
			ownerID = strings.TrimSpace(g.OwnerDeviceID)
		}
		views = append(views, GroupView{
			ID:            g.ID,
			TopicID:       g.TopicID,
			HubURL:        g.HubURL,
			Name:          g.Name,
			Epoch:         g.Epoch,
			LastSyncedSeq: g.LastSyncedSeq,
			MyCatIDs:      g.MyCatIDs,
			WakePolicy:    store.EffectiveGroupWakePolicy(g, isDirect),
			IsDirect:      isDirect,
			OwnerDeviceID: ownerID,
			Members:       members,
			Working:       m.activeWorking(g.ID),
			CreatedAt:     g.CreatedAt.UTC().Format(time.RFC3339),
			UpdatedAt:     g.UpdatedAt.UTC().Format(time.RFC3339),
		})
	}
	return GroupSnapshotView{
		MyDeviceID:              myID,
		HubAvailable:            hubAvail,
		PublicRelayDisabled:     pubDisabled,
		PreferDirectFriendTopic: preferDirect,
		Groups:                  views,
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
	if len(r) > MaxGroupNameRunes {
		return string(r[:MaxGroupNameRunes])
	}
	return s
}

// CreateGroup creates an ownerless room on the hub, binds a local topic, invites initial friends,
// and broadcasts the initial group name & member profile.
func (m *GroupManager) CreateGroup(ctx context.Context, name string, myCatIDs []string, targets []InviteTarget, hubURL string) (GroupView, error) {
	return m.createRoom(ctx, name, myCatIDs, targets, hubURL, false)
}

// CreateDirectChat creates a 1:1 direct friend conversation backed by an E2EE room on the hub.
// Unlike multi-person groups, it does not post a noisy group-creation banner and blocks 3rd-party invites.
func (m *GroupManager) CreateDirectChat(ctx context.Context, name string, myCatIDs []string, target InviteTarget, hubURL string) (GroupView, error) {
	return m.createRoom(ctx, name, myCatIDs, []InviteTarget{target}, hubURL, true)
}

func (m *GroupManager) createRoom(ctx context.Context, name string, myCatIDs []string, targets []InviteTarget, hubURL string, isDirect bool) (GroupView, error) {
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

	directPeerID := store.CatGroupModeMulti
	if isDirect && len(targets) > 0 {
		directPeerID = strings.TrimSpace(targets[0].DeviceID)
	}
	g, err := m.store.UpsertCatGroup(ctx, store.CatGroup{
		ID:            created.RoomID,
		TopicID:       topicID,
		HubURL:        hub,
		Name:          name,
		RoomKeyB64:    roomKey,
		Epoch:         created.Epoch,
		MyCatIDs:      myCatIDs,
		WakePolicy:    store.GroupWakeConfirm,
		DirectPeerID:  directPeerID,
		OwnerDeviceID: strings.TrimSpace(created.OwnerDeviceID),
	})
	if err != nil {
		return GroupView{}, err
	}
	m.applyInitialDirectMute(ctx, directPeerID, topicID)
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
		if _, _, err := m.addGroupMember(ctx, g.ID, t, myName); err != nil {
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
		return GroupView{}, fmt.Errorf("邀请好友失败: %w", firstInviteErr)
	}
	if isDirect {
		// Silently publish profile & exposed cats without a noisy "created a cat group" banner.
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   m.filterMyCats(ctx, myCatIDs),
		})
	} else {
		// Send initial profile/system announcement so all invitees know group name, creator avatar & cats.
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "system",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			GroupName:    name,
			SenderCats:   m.filterMyCats(ctx, myCatIDs),
			Text:         fmt.Sprintf("%s 创建了猫猫群「%s」（全员退群自动解散）", myName, name),
		})
	}

	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	for _, v := range m.Snapshot(ctx).Groups {
		if v.ID == g.ID {
			v.FailedInviteDeviceIDs = failedInviteIDs
			return v, nil
		}
	}
	return GroupView{ID: g.ID, TopicID: g.TopicID, Name: g.Name, IsDirect: isDirect, FailedInviteDeviceIDs: failedInviteIDs}, nil
}

// InviteMember invites a friend into an existing group equally (no owner role required).
// Direct 1:1 friend chats reject third-party invites to preserve private conversation boundaries.
func (m *GroupManager) InviteMember(ctx context.Context, groupID string, target InviteTarget) error {
	if strings.TrimSpace(target.DeviceID) == "" || strings.TrimSpace(target.SignPub) == "" {
		return errors.New("缺少好友设备公钥信息")
	}
	existing, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return err
	}
	if m.IsDirectChat(ctx, existing) {
		return ErrDirectChatNoInvite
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
	if strings.TrimSpace(target.DeviceID) == "" || strings.TrimSpace(target.SignPub) == "" {
		return store.CatGroup{}, false, errors.New("缺少好友设备公钥信息")
	}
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
	roomKind := "group"
	if pid := strings.TrimSpace(g.DirectPeerID); pid != "" && pid != store.CatGroupModeMulti {
		roomKind = "direct"
	}
	inviteBytes, err := json.Marshal(InvitePayload{
		RoomID:      g.ID,
		HubURL:      g.HubURL,
		Name:        g.Name,
		RoomKeyB64:  g.RoomKeyB64,
		Epoch:       g.Epoch,
		RoomKind:    roomKind,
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
