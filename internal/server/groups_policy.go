package server

import (
	"context"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func friendReplyPolicyToGroupWake(policy string) store.CatGroupWakePolicy {
	if strings.TrimSpace(policy) == friends.ReplyPolicyAuto {
		return store.GroupWakeFriends
	}
	return store.GroupWakeConfirm
}

func groupWakeToFriendReplyPolicy(wake store.CatGroupWakePolicy) string {
	if wake == store.GroupWakeConfirm {
		return friends.ReplyPolicyAskBeforeSend
	}
	return friends.ReplyPolicyAuto
}

func (s *Server) syncDirectFriendGroupWakePolicy(ctx context.Context, peerDeviceID, replyPolicy string) {
	if s.store == nil || s.remoteState.groups == nil {
		return
	}
	myID := strings.TrimSpace(s.groupMyDeviceID())
	peerID := strings.TrimSpace(peerDeviceID)
	if myID == "" || peerID == "" {
		return
	}
	targetWake := friendReplyPolicyToGroupWake(replyPolicy)
	groups, err := s.store.ListCatGroups(ctx)
	if err != nil {
		return
	}
	for _, g := range groups {
		members, merr := s.store.ListCatGroupMembers(ctx, g.ID)
		if merr != nil {
			continue
		}
		ids := make([]string, 0, len(members))
		for _, m := range members {
			ids = append(ids, m.DeviceID)
		}
		if isExactDirectPairMembers(ids, myID, peerID) && g.WakePolicy != targetWake {
			_, _ = s.remoteState.groups.UpdateGroupSettings(ctx, g.ID, nil, nil, &targetWake)
		}
	}
}

func (s *Server) syncFriendReplyPolicyFromDirectGroup(ctx context.Context, groupID string, wake store.CatGroupWakePolicy) {
	fm := s.friendsManager()
	if fm == nil || s.store == nil {
		return
	}
	myID := strings.TrimSpace(s.groupMyDeviceID())
	if myID == "" {
		return
	}
	members, err := s.store.ListCatGroupMembers(ctx, groupID)
	if err != nil {
		return
	}
	var otherIDs []string
	seen := make(map[string]struct{}, len(members))
	for _, m := range members {
		id := strings.TrimSpace(m.DeviceID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		if id != myID {
			otherIDs = append(otherIDs, id)
		}
	}
	if _, hasMe := seen[myID]; !hasMe || len(otherIDs) != 1 {
		return
	}
	peerID := otherIDs[0]
	f, ok := fm.GetFriend(peerID)
	if !ok {
		return
	}
	targetPolicy := groupWakeToFriendReplyPolicy(wake)
	curPolicy := strings.TrimSpace(f.ReplyPolicy)
	if curPolicy == "" {
		curPolicy = friends.ReplyPolicyAskBeforeSend
	}
	if curPolicy == targetPolicy {
		return
	}
	_, _ = fm.UpdateFriendFields(ctx, peerID, nil, nil, &targetPolicy, nil, nil)
}
