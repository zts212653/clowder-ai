package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	sessionKindAll          = "all"
	sessionKindTopic        = "topic"
	sessionKindFriend       = "friend"
	sessionKindFriendThread = "friend_thread"
	sessionKindGroup        = "group"
	sessionKindDevice       = "device"
)

var sessionKindLabels = map[string]string{
	sessionKindTopic:        "工作话题",
	sessionKindFriend:       "好友 1v1",
	sessionKindFriendThread: "好友线程",
	sessionKindGroup:        "群聊",
	sessionKindDevice:       "我的设备",
}

type relatedSessionRef struct {
	Ref       string `json:"ref"`
	Kind      string `json:"kind"`
	KindLabel string `json:"kindLabel"`
	Title     string `json:"title,omitempty"`
}

type sessionReadMeta struct {
	Title, Kind, KindLabel, GroupID string
	Related                         []relatedSessionRef
}

type sessionGroupInfo struct {
	Group     store.CatGroup
	IsDirect  bool
	PeerID    string
	PeerLabel string
}

type sessionCatalog struct {
	friendByID      map[string]friends.Friend
	nodeByID        map[string]relay.OwnedNode
	groups          map[string]sessionGroupInfo
	directGroupKeys []string
}

func normalizeSessionKindFilter(raw string) (string, error) {
	switch k := strings.ToLower(strings.TrimSpace(raw)); k {
	case "", sessionKindAll:
		return sessionKindAll, nil
	case sessionKindTopic, "work":
		return sessionKindTopic, nil
	case sessionKindFriend, sessionKindGroup, sessionKindDevice:
		return k, nil
	case sessionKindFriendThread, "friend-thread":
		return sessionKindFriendThread, nil
	default:
		return "", fmt.Errorf("invalid --kind %q (expected: all|topic|friend|friend_thread|group|device)", raw)
	}
}

func sessionKindLabel(kind string) string { return sessionKindLabels[kind] }

func sessionKindMatchesFilter(kind, filter string) bool {
	return filter == "" || filter == sessionKindAll || kind == filter ||
		(filter == sessionKindFriend && kind == sessionKindFriendThread)
}

func readJSONFile(path string, dst any) bool {
	raw, err := os.ReadFile(path)
	return err == nil && len(raw) > 0 && json.Unmarshal(raw, dst) == nil
}

func loadSessionCatalog(ctx context.Context, ro *store.Store, dataPath string) *sessionCatalog {
	cat := &sessionCatalog{
		friendByID: map[string]friends.Friend{},
		nodeByID:   map[string]relay.OwnedNode{},
		groups:     map[string]sessionGroupInfo{},
	}
	var identityD string
	if strings.TrimSpace(dataPath) != "" {
		var fs friends.FileState
		if readJSONFile(friends.DefaultConfigPathForDB(dataPath), &fs) {
			for _, f := range fs.Friends {
				if id := strings.TrimSpace(f.DeviceID); id != "" {
					cat.friendByID[id] = f
				}
			}
		}
		var rc relay.Config
		if readJSONFile(relay.DefaultConfigPathForDB(dataPath), &rc) {
			identityD = strings.TrimSpace(rc.IdentityD)
			for _, n := range rc.Nodes {
				if id := strings.TrimSpace(n.DeviceID); id != "" {
					cat.nodeByID[id] = n
				}
			}
		}
	}
	if ro == nil {
		return cat
	}
	groups, err := ro.ListCatGroups(ctx)
	if err != nil || len(groups) == 0 {
		return cat
	}
	myID := ""
	if identityD != "" {
		if rawD, err := relay.DecodeB64U(identityD); err == nil {
			if idKey, err := relay.ParseIdentityPrivateKey(rawD); err == nil {
				myID = idKey.DeviceID()
			}
		}
	}
	allMembers, _ := ro.ListAllCatGroupMembers(ctx)
	for _, g := range groups {
		members := allMembers[g.ID]
		peerID, isDirect := store.ResolveDirectChatPeer(g, members, myID)
		info := sessionGroupInfo{Group: g, IsDirect: isDirect, PeerID: peerID}
		if isDirect {
			if peerID == "" && len(members) == 2 {
				var known []string
				for _, m := range members {
					if _, ok := cat.friendByID[strings.TrimSpace(m.DeviceID)]; ok {
						known = append(known, strings.TrimSpace(m.DeviceID))
					}
				}
				if len(known) == 1 {
					info.PeerID = known[0]
				}
			}
			info.PeerLabel = resolveMemberPeerLabel(info.PeerID, myID, members, cat.friendByID)
			cat.directGroupKeys = append(cat.directGroupKeys, store.GroupTopicExternalKey(g.ID))
		}
		cat.groups[g.ID] = info
	}
	sort.Strings(cat.directGroupKeys)
	return cat
}

func resolveMemberPeerLabel(peerID, myID string, members []store.CatGroupMember, friendByID map[string]friends.Friend) string {
	if f, ok := friendByID[peerID]; ok && strings.TrimSpace(f.Name) != "" {
		return strings.TrimSpace(f.Name)
	}
	for _, m := range members {
		devID := strings.TrimSpace(m.DeviceID)
		if devID == "" || (peerID != "" && devID != peerID) || (peerID == "" && myID != "" && devID == myID) {
			continue
		}
		if f, ok := friendByID[devID]; ok && strings.TrimSpace(f.Name) != "" {
			return strings.TrimSpace(f.Name)
		}
		if pub := strings.TrimSpace(m.DisplayName); pub != "" && pub != "我的猫咖" && pub != "My Clowder" {
			return pub
		}
	}
	return ""
}

func (c *sessionCatalog) classifyExternalKey(externalKey string) (string, string) {
	switch {
	case store.IsFriendTopicExternalKey(externalKey):
		return sessionKindFriend, ""
	case store.IsFriendThreadTopicExternalKey(externalKey):
		return sessionKindFriendThread, ""
	case store.IsDeviceTopicExternalKey(externalKey):
		return sessionKindDevice, ""
	}
	if gid := store.GroupIDFromExternalKey(externalKey); gid != "" {
		if c != nil && c.groups[gid].IsDirect {
			return sessionKindFriend, gid
		}
		return sessionKindGroup, gid
	}
	return sessionKindTopic, ""
}

func (c *sessionCatalog) classifyMessageHit(externalKey, peerTopicID string) (string, string) {
	kind, gid := c.classifyExternalKey(externalKey)
	if kind == sessionKindTopic {
		if strings.HasPrefix(peerTopicID, "device:") {
			return sessionKindDevice, ""
		}
		if strings.HasPrefix(peerTopicID, "friend:") {
			return sessionKindFriendThread, ""
		}
	}
	return kind, gid
}

func (c *sessionCatalog) displayTitle(externalKey, fallback string) string {
	if c == nil {
		return fallback
	}
	if gid := store.GroupIDFromExternalKey(externalKey); gid != "" {
		if info := c.groups[gid]; info.IsDirect && info.PeerLabel != "" {
			return "好友 · " + info.PeerLabel
		}
		return firstNonEmpty(fallback, c.groups[gid].Group.Name)
	}
	if peerID := store.FriendDeviceIDFromExternalKey(externalKey); peerID != "" {
		if name := strings.TrimSpace(c.friendByID[peerID].Name); name != "" {
			return "好友 · " + name
		}
	}
	if store.IsDeviceTopicExternalKey(externalKey) {
		devID := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(externalKey), store.DeviceTopicExternalKeyPrefix))
		if name := strings.TrimSpace(c.nodeByID[devID].Name); name != "" {
			return "跨机协同 · " + name
		}
	}
	return fallback
}

func (c *sessionCatalog) friendPeerIDForTopic(externalKey string) string {
	if peerID := store.FriendDeviceIDFromExternalKey(externalKey); peerID != "" {
		return peerID
	}
	if devID, _, ok := store.ParseFriendThreadExternalKey(externalKey); ok {
		return devID
	}
	if gid := store.GroupIDFromExternalKey(externalKey); gid != "" && c != nil && c.groups[gid].IsDirect {
		return c.groups[gid].PeerID
	}
	return ""
}

func stripTitlePrefix(title string, prefixes ...string) string {
	s := strings.TrimSpace(title)
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return strings.TrimSpace(strings.TrimPrefix(s, p))
		}
	}
	return s
}

func sortedNamedTargets(byID map[string]*friends.NamedTarget) []friends.NamedTarget {
	out := make([]friends.NamedTarget, 0, len(byID))
	for _, t := range byID {
		out = append(out, *t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (c *sessionCatalog) resolveReadTarget(ctx context.Context, ro *store.Store, source, selector, viewer string) (store.Topic, []relatedSessionRef, error) {
	switch source {
	case "clowder":
		resolvedID, err := ro.ResolveTopicID(ctx, selector)
		if err != nil {
			if errors.Is(err, store.ErrAmbiguousTopicID) {
				return store.Topic{}, nil, err
			}
			return store.Topic{}, nil, fmt.Errorf("topic not found: %s", selector)
		}
		tp, err := ro.GetTopic(ctx, resolvedID)
		if err != nil {
			return store.Topic{}, nil, fmt.Errorf("topic not found: %s", selector)
		}
		return tp, c.relatedTopicsFor(ctx, ro, tp, viewer), nil
	case "friend":
		return c.resolveFriendReadTarget(ctx, ro, selector, viewer)
	case "group":
		return c.resolveGroupReadTarget(ctx, ro, selector, viewer)
	case "device":
		return c.resolveDeviceReadTarget(ctx, ro, selector, viewer)
	default:
		return store.Topic{}, nil, fmt.Errorf("unsupported target source %q", source)
	}
}

func (c *sessionCatalog) resolveFriendReadTarget(ctx context.Context, ro *store.Store, selector, viewer string) (store.Topic, []relatedSessionRef, error) {
	keyed, err := ro.ListKeyedTopics(ctx, "")
	if err != nil {
		return store.Topic{}, nil, err
	}
	byDev := map[string]*friends.NamedTarget{}
	ensure := func(id string) *friends.NamedTarget {
		if e, ok := byDev[id]; ok {
			return e
		}
		e := &friends.NamedTarget{ID: id, DisplayName: id}
		byDev[id] = e
		return e
	}
	for id, f := range c.friendByID {
		e := ensure(id)
		if name := strings.TrimSpace(f.Name); name != "" {
			e.DisplayName = name
			e.Names = append(e.Names, name)
		}
		e.AltNames = append(e.AltNames, f.DeviceName)
		e.ExactIDs = append(e.ExactIDs, relay.FormatFingerprint(id))
	}
	for _, t := range keyed {
		peerID := c.friendPeerIDForTopic(t.ExternalKey)
		if peerID == "" {
			continue
		}
		e := ensure(peerID)
		hint := ""
		if gid := store.GroupIDFromExternalKey(t.ExternalKey); gid != "" {
			hint = c.groups[gid].PeerLabel
		} else if store.IsFriendTopicExternalKey(t.ExternalKey) {
			hint = stripTitlePrefix(t.Title, "好友 · ", "Friend · ")
		}
		if _, inFile := c.friendByID[peerID]; !inFile && hint != "" && hint != peerID {
			e.DisplayName = firstNonEmpty(hint, e.DisplayName)
			e.Names = append(e.Names, hint)
		} else if hint != "" {
			e.AltNames = append(e.AltNames, hint)
		}
		e.AltNames = append(e.AltNames, t.Title)
	}
	chosen, err := friends.MatchNamedTarget("friend", selector, sortedNamedTargets(byDev), friends.IsExactFriendIDSyntax(selector))
	if err != nil {
		if !strings.Contains(err.Error(), "matches multiple") {
			candID := strings.TrimSpace(selector)
			if devID, _, ok := friends.NormalizeFriendID(candID); ok {
				candID = devID
			}
			if work, werr := ro.ListTopicsByPeerTopic(ctx, "friend:"+candID, true, viewer, time.Time{}, 0); werr == nil && len(work) > 0 {
				return work[0], c.toRelatedRefs(work[1:], sessionKindFriendThread), nil
			}
		}
		return store.Topic{}, nil, err
	}
	ordered := c.collectFriendTopics(ctx, ro, chosen.ID, viewer, keyed)
	if len(ordered) == 0 {
		return store.Topic{}, nil, fmt.Errorf("no chat history found for friend %q (%s)", selector, chosen.ID)
	}
	return ordered[0], c.toRelatedRefs(ordered[1:], sessionKindFriendThread), nil
}

func (c *sessionCatalog) collectFriendTopics(ctx context.Context, ro *store.Store, peerID, viewer string, keyed []store.Topic) []store.Topic {
	var direct, threads []store.Topic
	seen := map[string]bool{}
	for _, t := range keyed {
		if c.friendPeerIDForTopic(t.ExternalKey) != peerID {
			continue
		}
		seen[t.ID] = true
		if store.IsFriendThreadTopicExternalKey(t.ExternalKey) {
			threads = append(threads, t)
		} else {
			direct = append(direct, t)
		}
	}
	if work, err := ro.ListTopicsByPeerTopic(ctx, "friend:"+peerID, true, viewer, time.Time{}, 0); err == nil {
		for _, t := range work {
			if !seen[t.ID] {
				seen[t.ID] = true
				threads = append(threads, t)
			}
		}
	}
	if len(direct) > 1 {
		best, bestHasMsg := 0, false
		var bestAt time.Time
		for i, t := range direct {
			msgs, _ := ro.ListRecentMessages(ctx, t.ID, 1)
			hasMsg, ts := len(msgs) > 0, t.LastActivityAt
			if hasMsg {
				ts = msgs[0].CreatedAt
			}
			if i == 0 || (hasMsg && !bestHasMsg) || (hasMsg == bestHasMsg && ts.After(bestAt)) {
				best, bestHasMsg, bestAt = i, hasMsg, ts
			}
		}
		direct[0], direct[best] = direct[best], direct[0]
	}
	return append(direct, threads...)
}

func (c *sessionCatalog) resolveGroupReadTarget(ctx context.Context, ro *store.Store, selector, viewer string) (store.Topic, []relatedSessionRef, error) {
	groupTopics, err := ro.ListKeyedTopics(ctx, store.GroupTopicExternalKeyPrefix)
	if err != nil {
		return store.Topic{}, nil, err
	}
	topicByGID := map[string]store.Topic{}
	for _, t := range groupTopics {
		if gid := store.GroupIDFromExternalKey(t.ExternalKey); gid != "" {
			topicByGID[gid] = t
		}
	}
	byID := map[string]*friends.NamedTarget{}
	for gid, info := range c.groups {
		disp := strings.TrimSpace(info.Group.Name)
		names := []string{disp}
		var alts []string
		if info.IsDirect {
			if info.PeerLabel != "" {
				alts = append(alts, info.PeerLabel)
				if disp != "" && !strings.EqualFold(disp, info.PeerLabel) {
					disp = disp + " · " + info.PeerLabel
				} else if disp == "" {
					disp = info.PeerLabel
				}
			}
			alts = append(alts, info.PeerID)
		}
		if tp, ok := topicByGID[gid]; ok {
			alts = append(alts, tp.Title)
		}
		byID[gid] = &friends.NamedTarget{ID: gid, DisplayName: firstNonEmpty(disp, gid), Names: names, AltNames: alts}
	}
	for gid, tp := range topicByGID {
		if _, ok := byID[gid]; !ok {
			byID[gid] = &friends.NamedTarget{ID: gid, DisplayName: firstNonEmpty(tp.Title, gid), Names: []string{tp.Title}}
		}
	}
	chosen, err := friends.MatchNamedTarget("group", selector, sortedNamedTargets(byID), false)
	if err != nil {
		return store.Topic{}, nil, err
	}
	if tp, ok := topicByGID[chosen.ID]; ok {
		return tp, c.relatedTopicsFor(ctx, ro, tp, viewer), nil
	}
	if tid := strings.TrimSpace(c.groups[chosen.ID].Group.TopicID); tid != "" {
		if tp, err := ro.GetTopic(ctx, tid); err == nil {
			return tp, c.relatedTopicsFor(ctx, ro, tp, viewer), nil
		}
	}
	return store.Topic{}, nil, fmt.Errorf("no chat history found for group %q (%s)", selector, chosen.ID)
}

func (c *sessionCatalog) resolveDeviceReadTarget(ctx context.Context, ro *store.Store, selector, viewer string) (store.Topic, []relatedSessionRef, error) {
	devTopics, err := ro.ListKeyedTopics(ctx, store.DeviceTopicExternalKeyPrefix)
	if err != nil {
		return store.Topic{}, nil, err
	}
	topicByDev := map[string]store.Topic{}
	byID := map[string]*friends.NamedTarget{}
	for id, n := range c.nodeByID {
		byID[id] = &friends.NamedTarget{ID: id, DisplayName: firstNonEmpty(n.Name, id), Names: []string{n.Name}}
	}
	for _, t := range devTopics {
		devID := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(t.ExternalKey), store.DeviceTopicExternalKeyPrefix))
		if devID == "" {
			continue
		}
		topicByDev[devID] = t
		hint := stripTitlePrefix(t.Title, "跨机协同 · ", "Device · ")
		if e, ok := byID[devID]; ok {
			e.AltNames = append(e.AltNames, t.Title, hint)
		} else {
			byID[devID] = &friends.NamedTarget{ID: devID, DisplayName: firstNonEmpty(hint, devID), Names: []string{hint}, AltNames: []string{t.Title}}
		}
	}
	chosen, err := friends.MatchNamedTarget("device", selector, sortedNamedTargets(byID), false)
	if err != nil {
		if !strings.Contains(err.Error(), "matches multiple") {
			if work, werr := ro.ListTopicsByPeerTopic(ctx, "device:"+strings.TrimSpace(selector), true, viewer, time.Time{}, 0); werr == nil && len(work) > 0 {
				return work[0], c.toRelatedRefs(work[1:], sessionKindDevice), nil
			}
		}
		return store.Topic{}, nil, err
	}
	var ordered []store.Topic
	seen := map[string]bool{}
	if tp, ok := topicByDev[chosen.ID]; ok {
		ordered, seen[tp.ID] = append(ordered, tp), true
	}
	if work, err := ro.ListTopicsByPeerTopic(ctx, "device:"+chosen.ID, true, viewer, time.Time{}, 0); err == nil {
		for _, t := range work {
			if !seen[t.ID] {
				ordered = append(ordered, t)
			}
		}
	}
	if len(ordered) == 0 {
		return store.Topic{}, nil, fmt.Errorf("no chat history found for device %q (%s)", selector, chosen.ID)
	}
	return ordered[0], c.toRelatedRefs(ordered[1:], sessionKindDevice), nil
}

func (c *sessionCatalog) relatedTopicsFor(ctx context.Context, ro *store.Store, primary store.Topic, viewer string) []relatedSessionRef {
	var all []store.Topic
	fallbackKind := ""
	if peerID := c.friendPeerIDForTopic(primary.ExternalKey); peerID != "" {
		keyed, _ := ro.ListKeyedTopics(ctx, "")
		all, fallbackKind = c.collectFriendTopics(ctx, ro, peerID, viewer, keyed), sessionKindFriendThread
	} else if store.IsDeviceTopicExternalKey(primary.ExternalKey) {
		devID := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(primary.ExternalKey), store.DeviceTopicExternalKeyPrefix))
		all, fallbackKind = func() ([]store.Topic, string) {
			t, _ := ro.ListTopicsByPeerTopic(ctx, "device:"+devID, true, viewer, time.Time{}, 0)
			return t, sessionKindDevice
		}()
	}
	var rest []store.Topic
	for _, t := range all {
		if t.ID != primary.ID {
			rest = append(rest, t)
		}
	}
	return c.toRelatedRefs(rest, fallbackKind)
}

func (c *sessionCatalog) toRelatedRefs(topics []store.Topic, workFallbackKind string) []relatedSessionRef {
	if len(topics) == 0 {
		return nil
	}
	out := make([]relatedSessionRef, 0, len(topics))
	for _, t := range topics {
		kind, gid := c.classifyExternalKey(t.ExternalKey)
		label := sessionKindLabel(kind)
		switch {
		case kind == sessionKindFriend && gid != "":
			label = "好友 1v1 · 房间"
		case kind == sessionKindFriend:
			label = "好友 1v1 · P2P"
		case kind == sessionKindTopic && workFallbackKind != "":
			kind, label = workFallbackKind, sessionKindLabel(workFallbackKind)+" · 工作话题"
		}
		out = append(out, relatedSessionRef{
			Ref: "clowder:" + t.ID, Kind: kind, KindLabel: label, Title: c.displayTitle(t.ExternalKey, t.Title),
		})
	}
	return out
}
