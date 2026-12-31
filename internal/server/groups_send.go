package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func groupSendHTTPStatus(err error) int {
	switch {
	case err == nil:
		return http.StatusOK
	case errors.Is(err, relay.ErrRoomFileTooLarge),
		errors.Is(err, friends.ErrDirectLANRequired):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, relay.ErrRoomMembersChanged):
		return http.StatusConflict
	case errors.Is(err, friends.ErrSensitiveUploadPath),
		errors.Is(err, friends.ErrInvalidGroupIdentifier),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, store.ErrNotFound):
		return http.StatusBadRequest
	default:
		return http.StatusBadGateway
	}
}

func (s *Server) resolveGroupByIDOrName(ctx context.Context, query string) (store.CatGroup, error) {
	id := strings.TrimSpace(query)
	if id == "" {
		return store.CatGroup{}, errors.New("群标识不能为空")
	}
	g, err := s.store.GetCatGroup(ctx, id)
	if err == nil {
		return g, nil
	}
	all, listErr := s.store.ListCatGroups(ctx)
	if listErr != nil {
		return store.CatGroup{}, errors.New("未找到该猫猫群")
	}
	for _, item := range all {
		if strings.EqualFold(strings.TrimSpace(item.Name), id) {
			return item, nil
		}
	}
	return store.CatGroup{}, errors.New("未找到该猫猫群")
}

var errGroupSendApprovalRequired = errors.New("group send requires owner approval")

type groupSendOpts struct {
	approved        bool
	isExplicitHuman bool
	callerTopicID   string
	// requiredMembers pins the broadcast to this exact allowed member set (e.g. a direct 1:1
	// friend work share pinned to {self, friend}) so a concurrent room join cannot silently
	// widen a single-friend send into a multi-person broadcast.
	requiredMembers []string
}

// authorizeGroupAutoSend evaluates whether an unapproved, non-human group send must pause for
// a group.send approval card. It always re-reads the current wakePolicy from store and, under
// GroupWakeFriends, verifies live hub membership fail-closed, returning the verified allowed
// recipient roster to bind the subsequent broadcast against concurrent room joins.
func (s *Server) authorizeGroupAutoSend(ctx context.Context, groupID string) (needApproval bool, allowedMembers []string) {
	g, err := s.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return true, nil
	}
	isDirect := false
	if s.remoteState.groups != nil {
		isDirect = s.remoteState.groups.IsDirectChat(ctx, g)
	}
	switch store.EffectiveGroupWakePolicy(g, isDirect) {
	case store.GroupWakeAll:
		return false, nil
	case store.GroupWakeFriends:
		if s.remoteState.groups == nil {
			return true, nil
		}
		members, ok := s.remoteState.groups.VerifyAllRemoteMembersAreFriends(ctx, g.ID)
		if !ok {
			return true, nil
		}
		return false, members
	default:
		return true, nil
	}
}

func evalOrCleanPath(p string) string {
	if eval, err := procutil.EvalPath(p); err == nil {
		return eval
	}
	return filepath.Clean(p)
}

func (s *Server) downgradeGroupSendToApproval(
	w http.ResponseWriter,
	r *http.Request,
	g store.CatGroup,
	text string,
	stagedFiles []stagedWorkShareFile,
	requestedTopicID, agentID string,
) {
	if s.engine == nil {
		writeErr(w, http.StatusConflict, errors.New("群成员或权限已变更，请重新发起审批发送"))
		return
	}
	approvalTopicID := strings.TrimSpace(requestedTopicID)
	if approvalTopicID == "" {
		if tp, terr := s.engine.EnsureGroupTopic(r.Context(), g.ID, g.Name); terr == nil && tp.ID != "" {
			approvalTopicID = tp.ID
		}
	}
	persisted := make([]stagedWorkShareFile, len(stagedFiles))
	copy(persisted, stagedFiles)
	var moved []string
	cleanupMoved := func() {
		for _, p := range moved {
			_ = procutil.Remove(p)
		}
	}
	if stagingDir, serr := s.engine.StagingAttachmentsDir(); serr == nil && strings.TrimSpace(stagingDir) != "" && len(persisted) > 0 {
		stagingReal := evalOrCleanPath(stagingDir)
		var attDir string
		for i, f := range persisted {
			fReal := evalOrCleanPath(f.Path)
			if !isPathWithin(fReal, stagingReal) {
				continue
			}
			if attDir == "" {
				d, derr := s.engine.TopicAttachmentsDir(approvalTopicID)
				if approvalTopicID == "" || derr != nil || os.MkdirAll(d, 0o700) != nil {
					cleanupMoved()
					writeErr(w, http.StatusConflict, errors.New("群成员或权限已变更，请重新发起审批发送"))
					return
				}
				attDir = d
			}
			dst := filepath.Join(attDir, filepath.Base(fReal))
			if procutil.RenameWithRetry(fReal, dst) != nil {
				cleanupMoved()
				writeErr(w, http.StatusConflict, errors.New("群成员或权限已变更，请重新发起审批发送"))
				return
			}
			moved = append(moved, dst)
			persisted[i].Path = dst
		}
	}
	s.requestGroupSendApprovalFromStaged(w, r, g, text, persisted, approvalTopicID, agentID, cleanupMoved)
}

func (s *Server) verifyGroupSendRecipients(ctx context.Context, groupID string, opts groupSendOpts) ([]string, error) {
	var allowed []string
	if len(opts.requiredMembers) > 0 {
		if !s.remoteState.groups.VerifyRoomMembersSubset(ctx, groupID, opts.requiredMembers) {
			_ = s.remoteState.groups.SyncAll(ctx)
			return nil, relay.ErrRoomMembersChanged
		}
		allowed = opts.requiredMembers
	}
	if !opts.approved && !opts.isExplicitHuman {
		needApproval, friendMembers := s.authorizeGroupAutoSend(ctx, groupID)
		if needApproval {
			return nil, errGroupSendApprovalRequired
		}
		if len(allowed) == 0 {
			allowed = friendMembers
		}
	}
	return allowed, nil
}

// normalizeGroupSendMembersChanged syncs the local roster when the hub rejects a send due to
// concurrent membership drift, downgrading unpinned auto-policy sends to approval cards.
func (s *Server) normalizeGroupSendMembersChanged(ctx context.Context, err error, opts groupSendOpts, enforceAutoPolicy bool) error {
	if !errors.Is(err, relay.ErrRoomMembersChanged) {
		return err
	}
	_ = s.remoteState.groups.SyncAll(ctx)
	if len(opts.requiredMembers) == 0 && enforceAutoPolicy {
		return errGroupSendApprovalRequired
	}
	return err
}

func (s *Server) sendStagedFilesToGroupWithOpts(
	ctx context.Context,
	g store.CatGroup,
	text string,
	files []stagedWorkShareFile,
	agentID string,
	opts groupSendOpts,
) (seq int64, topicID string, err error) {
	if s.remoteState.groups == nil {
		return 0, "", errors.New("cat groups unavailable")
	}
	if s.engine != nil {
		if tp, terr := s.engine.EnsureGroupTopic(ctx, g.ID, g.Name); terr == nil && tp.ID != "" {
			g.TopicID = tp.ID
		}
	}
	if len(opts.requiredMembers) == 0 {
		if peerID, isDirect := s.remoteState.groups.DirectChatPeer(ctx, g); isDirect && peerID != "" {
			opts.requiredMembers = []string{s.groupMyDeviceID(), peerID}
		}
	}
	enforceAutoPolicy := !opts.approved && !opts.isExplicitHuman

	// Authorize live policy and bind the exact allowed recipient roster BEFORE uploading or
	// LAN-pushing any file bytes (a LAN push delivers decrypted files straight to recipients).
	allowedMembers, authErr := s.verifyGroupSendRecipients(ctx, g.ID, opts)
	if authErr != nil {
		return 0, g.TopicID, authErr
	}

	refs := make([]friends.GroupFileRef, 0, len(files))
	localAtts := make([]store.Attachment, 0, len(files))
	for _, f := range files {
		ref, uerr := s.remoteState.groups.UploadGroupFileWithSHA256(ctx, g.ID, f.Path, f.Name, f.MimeType, f.ApprovedSHA256, allowedMembers...)
		if uerr != nil {
			return 0, g.TopicID, s.normalizeGroupSendMembersChanged(ctx, uerr, opts, enforceAutoPolicy)
		}
		refs = append(refs, ref)
		localAtts = append(localAtts, friends.BuildLazyAttachment(g.ID, ref))
	}

	// Re-verify live policy and roster right before broadcasting references/keys so a room
	// expansion or policy tightening during slow file upload can never widen the recipient set.
	allowedMembers, authErr = s.verifyGroupSendRecipients(ctx, g.ID, opts)
	if authErr != nil {
		return 0, g.TopicID, authErr
	}

	aid := strings.TrimSpace(agentID)
	if aid != "" {
		ag, aerr := s.store.GetAgent(ctx, aid)
		if aerr != nil {
			return 0, g.TopicID, aerr
		}
		catName := strings.TrimSpace(ag.DisplayName)
		if catName == "" {
			catName = strings.TrimSpace(ag.Name)
		}
		rec, wire, serr := s.remoteState.groups.SendCatMessage(ctx, g.ID, ag.ID, catName, ag.Color, ag.Adapter, "", text, refs, allowedMembers...)
		if serr != nil {
			return 0, g.TopicID, s.normalizeGroupSendMembersChanged(ctx, serr, opts, enforceAutoPolicy)
		}
		if rec.Seq > 0 && s.engine != nil {
			delivery := engineGroupDeliveryFromCatSend(g, rec.Seq, s.groupMyDeviceID(), wire, localAtts)
			delivery.AutoAuth = !opts.approved
			_, _ = s.engine.DeliverGroupIncoming(ctx, delivery)
		}
		if !opts.isExplicitHuman && strings.TrimSpace(text) != "" && (opts.callerTopicID == "" || opts.callerTopicID == g.TopicID) && s.engine != nil {
			s.engine.MarkPeerReplySentOutOfBand(g.TopicID, ag.ID)
		}
		return rec.Seq, g.TopicID, nil
	}

	rec, wire, serr := s.remoteState.groups.SendHumanMessage(ctx, g.ID, text, refs, allowedMembers...)
	if serr != nil {
		return 0, g.TopicID, s.normalizeGroupSendMembersChanged(ctx, serr, opts, enforceAutoPolicy)
	}
	if g.TopicID != "" && s.engine != nil {
		myID := s.groupMyDeviceID()
		members := s.remoteState.groups.ResolvedMembers(ctx, g)
		localTargets := resolveLocalGroupWakeTargets(friends.IncomingMessageEvent{
			Group:   g,
			Members: members,
			Wire:    wire,
		}, myID)
		_, _ = s.engine.PostGroupHumanMessage(ctx, g.TopicID, wire.SenderName, text, localAtts, g.ID, rec.Seq, localTargets)
	}
	return rec.Seq, g.TopicID, nil
}

func (s *Server) handleRemoveGroupMember(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "仅主人本人可移出群成员") {
		return
	}
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	snap, err := s.remoteState.groups.RemoveMember(r.Context(), id, deviceID)
	if err != nil {
		writeGroupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleTransferGroupOwner(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "仅主人本人可转让群主") {
		return
	}
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		DeviceID string `json:"deviceId"`
	}
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, err := s.remoteState.groups.TransferOwner(r.Context(), id, body.DeviceID)
	if err != nil {
		writeGroupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}
