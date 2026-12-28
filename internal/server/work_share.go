package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func groupSendHTTPStatus(err error) int {
	switch {
	case err == nil:
		return http.StatusOK
	case errors.Is(err, relay.ErrRoomFileTooLarge):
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

type stagedWorkShareFile struct {
	Path           string
	Name           string
	MimeType       string
	Size           int64
	ApprovedSHA256 string
}

// parseWorkShareSelector parses "<id|slug>" or "<id|slug>:v<N>" into (query, version).
func parseWorkShareSelector(raw string) (string, int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", 0, errors.New("作品标识不能为空")
	}
	if idx := strings.LastIndex(trimmed, ":v"); idx > 0 && idx+2 < len(trimmed) {
		verStr := trimmed[idx+2:]
		if v, err := strconv.Atoi(verStr); err == nil && v > 0 {
			return strings.TrimSpace(trimmed[:idx]), v, nil
		}
	}
	return trimmed, 0, nil
}

// stageWorkFilesForTransfer resolves an immutable work version snapshot and stages its file(s)
// into targetDir (typically staging attachments dir for immediate sends, or topic attachments dir
// for pending approvals) with clean "<uuid>__<fileName>" names so existing upload validators and
// friendAttachmentName work without widening upload allowlists to .works/.
func (s *Server) stageWorkFilesForTransfer(
	ctx context.Context,
	rawSelector string,
	explicitVersion int,
	targetDir string,
) (store.Work, store.WorkVersion, []stagedWorkShareFile, func(), int, error) {
	worksRoot, err := s.engineWorksRoot()
	if err != nil {
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusServiceUnavailable, err
	}
	query, parsedVer, err := parseWorkShareSelector(rawSelector)
	if err != nil {
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusBadRequest, err
	}
	work, err := s.store.GetWork(ctx, query)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusNotFound, fmt.Errorf("未找到作品 %q", query)
		}
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusInternalServerError, err
	}
	verNum := explicitVersion
	if verNum <= 0 {
		verNum = parsedVer
	}
	if verNum <= 0 {
		verNum = work.LatestVersion
	}
	ver, err := s.store.GetWorkVersion(ctx, work.ID, verNum)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusNotFound, fmt.Errorf("未找到作品版本 v%d", verNum)
		}
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusInternalServerError, err
	}

	if err := os.MkdirAll(targetDir, 0o700); err != nil {
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusInternalServerError, errors.New("failed to prepare share staging directory")
	}
	realTargetDir, err := procutil.EvalPath(targetDir)
	if err != nil {
		realTargetDir = filepath.Clean(targetDir)
	}

	var staged []stagedWorkShareFile
	cleanup := func() {
		for _, f := range staged {
			_ = procutil.Remove(f.Path)
		}
	}

	copySnapshotFile := func(srcPath, displayName, mimeType string) (stagedWorkShareFile, int, error) {
		safeName := friends.SanitizeFileName(displayName)
		src, oerr := os.Open(srcPath)
		if oerr != nil {
			if errors.Is(oerr, os.ErrNotExist) {
				return stagedWorkShareFile{}, http.StatusNotFound, errors.New("作品快照文件不存在")
			}
			return stagedWorkShareFile{}, http.StatusInternalServerError, errors.New("读取作品快照失败")
		}
		defer src.Close()
		info, serr := src.Stat()
		if serr != nil || !info.Mode().IsRegular() {
			return stagedWorkShareFile{}, http.StatusNotFound, errors.New("作品快照文件不可用")
		}
		if info.Size() > relay.DefaultMaxRoomFileBytes {
			return stagedWorkShareFile{}, http.StatusRequestEntityTooLarge,
				fmt.Errorf("作品文件 %q 超过单文件 20 MiB 传输上限", safeName)
		}
		destPath := filepath.Join(realTargetDir, uuid.NewString()+"__"+safeName)
		dst, cerr := os.OpenFile(destPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if cerr != nil {
			return stagedWorkShareFile{}, http.StatusInternalServerError, errors.New("暂存作品文件失败")
		}
		n, copyErr := io.Copy(dst, io.LimitReader(src, relay.DefaultMaxRoomFileBytes+1))
		closeErr := dst.Close()
		if copyErr != nil || closeErr != nil {
			_ = procutil.Remove(destPath)
			return stagedWorkShareFile{}, http.StatusInternalServerError, errors.New("暂存作品文件失败")
		}
		if n > relay.DefaultMaxRoomFileBytes {
			_ = procutil.Remove(destPath)
			return stagedWorkShareFile{}, http.StatusRequestEntityTooLarge,
				fmt.Errorf("作品文件 %q 超过单文件 20 MiB 传输上限", safeName)
		}
		return stagedWorkShareFile{
			Path:     destPath,
			Name:     safeName,
			MimeType: strings.TrimSpace(mimeType),
			Size:     n,
		}, 0, nil
	}

	// Single-file work version.
	if len(ver.Items) <= 1 {
		target, resolved, stStatus, stErr := resolveRequestedItem(worksRoot, work, ver, 0)
		if stErr != nil {
			return store.Work{}, store.WorkVersion{}, nil, func() {}, stStatus, stErr
		}
		item, cStatus, cErr := copySnapshotFile(resolved, target.Name, target.Mime)
		if cErr != nil {
			return store.Work{}, store.WorkVersion{}, nil, func() {}, cStatus, cErr
		}
		staged = append(staged, item)
		return work, ver, staged, cleanup, 0, nil
	}

	// Small gallery (<= 8 images): send individual images directly so recipient views them inline.
	if len(ver.Items) <= friends.MaxFriendFilesPerMessage {
		for i := range ver.Items {
			target, resolved, stStatus, stErr := resolveRequestedItem(worksRoot, work, ver, i)
			if stErr != nil {
				cleanup()
				return store.Work{}, store.WorkVersion{}, nil, func() {}, stStatus, stErr
			}
			item, cStatus, cErr := copySnapshotFile(resolved, target.Name, target.Mime)
			if cErr != nil {
				cleanup()
				return store.Work{}, store.WorkVersion{}, nil, func() {}, cStatus, cErr
			}
			staged = append(staged, item)
		}
		return work, ver, staged, cleanup, 0, nil
	}

	// Large gallery (> 8 images): bundle as a single ZIP archive (capped at 20 MiB).
	entries, openStatus, openErr := openGalleryZipEntries(worksRoot, work, ver)
	if openErr != nil {
		return store.Work{}, store.WorkVersion{}, nil, func() {}, openStatus, openErr
	}
	defer func() {
		for i := range entries {
			_ = entries[i].file.Close()
		}
	}()

	zipName := friends.SanitizeFileName(galleryZipArchiveName(ver))
	destPath := filepath.Join(realTargetDir, uuid.NewString()+"__"+zipName)
	dst, err := os.OpenFile(destPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusInternalServerError, errors.New("创建图集压缩包失败")
	}
	lim := &limitedWriter{w: dst, max: relay.DefaultMaxRoomFileBytes}
	writeErr := writeGalleryZip(lim, ctx, entries)
	closeErr := dst.Close()
	if writeErr != nil || closeErr != nil {
		_ = procutil.Remove(destPath)
		if errors.Is(writeErr, relay.ErrRoomFileTooLarge) {
			return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusRequestEntityTooLarge,
				errors.New("图集打包后超过单文件 20 MiB 传输上限")
		}
		return store.Work{}, store.WorkVersion{}, nil, func() {}, http.StatusInternalServerError, errors.New("打包图集失败")
	}
	staged = append(staged, stagedWorkShareFile{
		Path:     destPath,
		Name:     zipName,
		MimeType: "application/zip",
		Size:     lim.written,
	})
	return work, ver, staged, cleanup, 0, nil
}

type limitedWriter struct {
	w       io.Writer
	max     int64
	written int64
}

func (lw *limitedWriter) Write(p []byte) (int, error) {
	if lw.written+int64(len(p)) > lw.max {
		return 0, relay.ErrRoomFileTooLarge
	}
	n, err := lw.w.Write(p)
	lw.written += int64(n)
	return n, err
}

func (s *Server) stageWorkRefsForTransfer(ctx context.Context, refs []string, targetDir string) ([]stagedWorkShareFile, func(), int, error) {
	if len(refs) == 0 {
		return nil, func() {}, 0, nil
	}
	var all []stagedWorkShareFile
	var cleanups []func()
	cleanupAll := func() {
		for _, fn := range cleanups {
			fn()
		}
	}
	for _, raw := range refs {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		_, _, files, cleanup, status, err := s.stageWorkFilesForTransfer(ctx, raw, 0, targetDir)
		if err != nil {
			cleanupAll()
			return nil, func() {}, status, err
		}
		cleanups = append(cleanups, cleanup)
		all = append(all, files...)
	}
	return all, cleanupAll, 0, nil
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
	if len(opts.requiredMembers) > 0 && len(files) > 0 {
		if !s.remoteState.groups.VerifyRoomMembersSubset(ctx, g.ID, opts.requiredMembers) {
			_ = s.remoteState.groups.SyncAll(ctx)
			return 0, g.TopicID, relay.ErrRoomMembersChanged
		}
	}
	refs := make([]friends.GroupFileRef, 0, len(files))
	localAtts := make([]store.Attachment, 0, len(files))
	for _, f := range files {
		ref, uerr := s.remoteState.groups.UploadGroupFileWithSHA256(ctx, g.ID, f.Path, f.Name, f.MimeType, f.ApprovedSHA256)
		if uerr != nil {
			return 0, g.TopicID, uerr
		}
		refs = append(refs, ref)
		localAtts = append(localAtts, friends.BuildLazyAttachment(g.ID, ref))
	}

	// Re-verify live policy and roster right before broadcasting references/keys so a room
	// expansion or policy tightening during slow file upload can never widen the recipient set.
	enforceAutoPolicy := !opts.approved && !opts.isExplicitHuman
	var allowedMembers []string
	if len(opts.requiredMembers) > 0 {
		if !s.remoteState.groups.VerifyRoomMembersSubset(ctx, g.ID, opts.requiredMembers) {
			_ = s.remoteState.groups.SyncAll(ctx)
			return 0, g.TopicID, relay.ErrRoomMembersChanged
		}
		allowedMembers = opts.requiredMembers
	}
	if enforceAutoPolicy {
		needApproval, friendMembers := s.authorizeGroupAutoSend(ctx, g.ID)
		if needApproval {
			return 0, g.TopicID, errGroupSendApprovalRequired
		}
		if len(allowedMembers) == 0 {
			allowedMembers = friendMembers
		}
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
			if errors.Is(serr, relay.ErrRoomMembersChanged) {
				_ = s.remoteState.groups.SyncAll(ctx)
				if len(opts.requiredMembers) > 0 {
					return 0, g.TopicID, serr
				}
				if enforceAutoPolicy {
					return 0, g.TopicID, errGroupSendApprovalRequired
				}
			}
			return 0, g.TopicID, serr
		}
		if rec.Seq > 0 && s.engine != nil {
			delivery := engineGroupDeliveryFromCatSend(g, rec.Seq, s.groupMyDeviceID(), wire, localAtts)
			delivery.AutoAuth = !opts.approved
			_, _ = s.engine.DeliverGroupIncoming(ctx, delivery)
		}
		return rec.Seq, g.TopicID, nil
	}

	rec, wire, serr := s.remoteState.groups.SendHumanMessage(ctx, g.ID, text, refs, allowedMembers...)
	if serr != nil {
		if errors.Is(serr, relay.ErrRoomMembersChanged) {
			_ = s.remoteState.groups.SyncAll(ctx)
			if len(opts.requiredMembers) > 0 {
				return 0, g.TopicID, serr
			}
			if enforceAutoPolicy {
				return 0, g.TopicID, errGroupSendApprovalRequired
			}
		}
		return 0, g.TopicID, serr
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

type shareWorkRequest struct {
	TargetKind  string `json:"targetKind"` // "friend" | "group"
	TargetID    string `json:"targetId"`
	Version     int    `json:"version,omitempty"`
	Text        string `json:"text,omitempty"`
	Cat         string `json:"cat,omitempty"`
	TopicID     string `json:"topicId,omitempty"`
	AgentID     string `json:"agentId,omitempty"`
	DirectHuman bool   `json:"directHuman,omitempty"`
}

func (s *Server) stageFriendSendWorkRefs(
	ctx context.Context,
	f friends.Friend,
	rawWorks []string,
	topicID string,
	needApproval bool,
) (paths []string, resolvedTopicID string, cleanup func(), status int, err error) {
	resolvedTopicID = topicID
	cleanup = func() {}
	if len(rawWorks) == 0 {
		return nil, resolvedTopicID, cleanup, 0, nil
	}
	if s.engine == nil {
		return nil, resolvedTopicID, cleanup, http.StatusServiceUnavailable, errors.New("work storage unavailable")
	}
	if needApproval && resolvedTopicID == "" {
		fm := s.friendsManager()
		if fm == nil {
			return nil, resolvedTopicID, cleanup, http.StatusServiceUnavailable, errors.New("friends manager unavailable")
		}
		_, def := fm.ExposedCatsForFriend(ctx, f.DeviceID)
		tp, terr := s.engine.EnsureFriendTopic(ctx, f.DeviceID, f.Name, def)
		if terr != nil {
			return nil, resolvedTopicID, cleanup, http.StatusInternalServerError, terr
		}
		resolvedTopicID = tp.ID
	}
	var stageDir string
	if needApproval {
		stageDir, err = s.engine.TopicAttachmentsDir(resolvedTopicID)
	} else {
		stageDir, err = s.engine.StagingAttachmentsDir()
	}
	if err != nil {
		return nil, resolvedTopicID, cleanup, http.StatusServiceUnavailable, errors.New("attachment storage unavailable")
	}
	stagedWorks, cleanupFn, stStatus, stErr := s.stageWorkRefsForTransfer(ctx, rawWorks, stageDir)
	if stErr != nil {
		return nil, resolvedTopicID, cleanup, stStatus, stErr
	}
	paths = make([]string, 0, len(stagedWorks))
	for _, sf := range stagedWorks {
		paths = append(paths, sf.Path)
	}
	return paths, resolvedTopicID, cleanupFn, 0, nil
}

func (s *Server) handleShareWork(w http.ResponseWriter, r *http.Request) {
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("work storage unavailable"))
		return
	}
	workID := strings.TrimSpace(r.PathValue("id"))
	var body shareWorkRequest
	if err := decodeJSONWithLimit(r, &body, defaultJSONBodyLimitBytes); err != nil {
		writeDecodeErr(w, err, "invalid json body")
		return
	}
	targetKind := strings.ToLower(strings.TrimSpace(body.TargetKind))
	body.TargetID = strings.TrimSpace(body.TargetID)
	if targetKind != "friend" && targetKind != "group" {
		writeErr(w, http.StatusBadRequest, errors.New("targetKind 必须是 friend 或 group"))
		return
	}
	if body.TargetID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("targetId 不能为空"))
		return
	}
	if body.DirectHuman && strings.TrimSpace(body.AgentID) != "" {
		writeErr(w, http.StatusBadRequest, errors.New("directHuman 与 agentId 不能同时指定"))
		return
	}
	body.Text = strings.TrimSpace(body.Text)
	if body.Text != "" {
		if err := store.CheckMaxRunes("text", body.Text, store.MaxSummaryRunes); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
	}
	stagingDir, err := s.engine.StagingAttachmentsDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
		return
	}
	if targetKind == "group" {
		s.shareWorkToGroup(w, r, workID, body, stagingDir)
		return
	}
	s.shareWorkToFriend(w, r, workID, body, stagingDir)
}

func (s *Server) shareWorkToGroup(w http.ResponseWriter, r *http.Request, workID string, body shareWorkRequest, stagingDir string) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	g, gerr := s.resolveGroupByIDOrName(r.Context(), body.TargetID)
	if gerr != nil {
		writeErr(w, http.StatusNotFound, gerr)
		return
	}
	aid := strings.TrimSpace(body.AgentID)
	if aid != "" {
		if _, aerr := s.store.GetAgent(r.Context(), aid); aerr != nil {
			writeErr(w, http.StatusBadRequest, errors.New("未找到指定的本机猫成员"))
			return
		}
	}
	isHumanUI := body.DirectHuman && aid == "" && !isAgentOrCLIRequest(r)
	needApproval := false
	if !isHumanUI {
		needApproval, _ = s.authorizeGroupAutoSend(r.Context(), g.ID)
	}
	approvalTopicID := strings.TrimSpace(body.TopicID)
	if needApproval && approvalTopicID == "" {
		if tp, terr := s.engine.EnsureGroupTopic(r.Context(), g.ID, g.Name); terr == nil && tp.ID != "" {
			approvalTopicID = tp.ID
		}
	}
	stageDir := stagingDir
	if needApproval && approvalTopicID != "" {
		attDir, derr := s.engine.TopicAttachmentsDir(approvalTopicID)
		if derr != nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
			return
		}
		stageDir = attDir
	}
	work, ver, files, cleanup, stStatus, stErr := s.stageWorkFilesForTransfer(r.Context(), workID, body.Version, stageDir)
	if stErr != nil {
		writeErr(w, stStatus, stErr)
		return
	}
	if !needApproval {
		defer cleanup()
	}
	if needApproval {
		s.requestGroupSendApprovalFromStaged(w, r, g, body.Text, files, approvalTopicID, aid, cleanup)
		return
	}

	seq, topicID, serr := s.sendStagedFilesToGroupWithOpts(r.Context(), g, body.Text, files, aid, groupSendOpts{isExplicitHuman: isHumanUI})
	if serr != nil {
		if errors.Is(serr, errGroupSendApprovalRequired) {
			s.downgradeGroupSendToApproval(w, r, g, body.Text, files, body.TopicID, aid)
			return
		}
		writeErr(w, groupSendHTTPStatus(serr), serr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "status": "sent", "targetKind": "group",
		"targetId": g.ID, "targetName": g.Name, "groupId": g.ID,
		"topicId": topicID, "seq": seq, "files": len(files),
		"workId": work.ID, "version": ver.Version,
	})
}

func (s *Server) shareWorkToFriend(w http.ResponseWriter, r *http.Request, workID string, body shareWorkRequest, stagingDir string) {
	fm := s.friendsManager()
	if fm == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("friends manager unavailable"))
		return
	}
	f, ferr := fm.ResolveFriend(body.TargetID)
	if ferr != nil {
		if errors.Is(ferr, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, ferr)
			return
		}
		writeErr(w, http.StatusBadRequest, ferr)
		return
	}

	isHumanUI := body.DirectHuman && strings.TrimSpace(body.AgentID) == "" && strings.TrimSpace(body.Cat) == "" && !isAgentOrCLIRequest(r)
	if isHumanUI && s.remoteState.groups != nil && s.remoteState.groups.UseDirectFriendGroup() {
		work, ver, files, cleanup, stStatus, stErr := s.stageWorkFilesForTransfer(r.Context(), workID, body.Version, stagingDir)
		if stErr != nil {
			writeErr(w, stStatus, stErr)
			return
		}
		defer cleanup()

		tp, tpStatus, tpErr := s.ensureDirectFriendGroupTopic(r.Context(), f)
		if tpErr != nil {
			writeErr(w, tpStatus, tpErr)
			return
		}
		groupID := store.GroupIDFromExternalKey(tp.ExternalKey)
		g, gerr := s.store.GetCatGroup(r.Context(), groupID)
		if gerr != nil {
			writeErr(w, http.StatusInternalServerError, gerr)
			return
		}
		myID := strings.TrimSpace(s.groupMyDeviceID())
		seq, topicID, serr := s.sendStagedFilesToGroupWithOpts(r.Context(), g, body.Text, files, "", groupSendOpts{
			isExplicitHuman: true,
			requiredMembers: []string{myID, f.DeviceID},
		})
		if serr != nil {
			if errors.Is(serr, relay.ErrRoomMembersChanged) {
				writeErr(w, http.StatusConflict, fmt.Errorf("该对话已拉入新成员，不再是与「%s」的双人私聊，已取消直发以防泄露", f.Name))
				return
			}
			writeErr(w, groupSendHTTPStatus(serr), serr)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "status": "sent", "targetKind": "friend",
			"targetId": f.DeviceID, "targetName": f.Name, "groupId": g.ID,
			"topicId": topicID, "seq": seq, "files": len(files),
			"workId": work.ID, "version": ver.Version,
		})
		return
	}

	topicID := strings.TrimSpace(body.TopicID)
	needApproval := !isHumanUI && friends.EffectiveReplyPolicy(f) == friends.ReplyPolicyAskBeforeSend
	if topicID == "" && (isHumanUI || needApproval) {
		_, defCatID := fm.ExposedCatsForFriend(r.Context(), f.DeviceID)
		tp, terr := s.engine.EnsureFriendTopic(r.Context(), f.DeviceID, f.Name, defCatID)
		if terr != nil {
			writeErr(w, http.StatusInternalServerError, terr)
			return
		}
		topicID = tp.ID
	}
	stageDir := stagingDir
	if needApproval {
		attDir, derr := s.engine.TopicAttachmentsDir(topicID)
		if derr != nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("attachment storage unavailable"))
			return
		}
		stageDir = attDir
	}

	work, ver, files, cleanup, stStatus, stErr := s.stageWorkFilesForTransfer(r.Context(), workID, body.Version, stageDir)
	if stErr != nil {
		writeErr(w, stStatus, stErr)
		return
	}
	if !needApproval {
		defer cleanup()
	}

	filePaths := make([]string, 0, len(files))
	for _, sf := range files {
		filePaths = append(filePaths, sf.Path)
	}
	p := friendSendPayload{
		FriendDeviceID: f.DeviceID,
		TargetCat:      strings.TrimSpace(body.Cat),
		Text:           body.Text,
		FilePaths:      filePaths,
	}
	if needApproval {
		s.requestFriendApprovalWithCleanup(w, r, f, p, topicID, strings.TrimSpace(body.AgentID), cleanup)
		return
	}
	res, serr := s.sendFriendMessageWithOpts(r.Context(), p, topicID, strings.TrimSpace(body.AgentID), false, body.Text, isHumanUI)
	if serr != nil {
		if errors.Is(serr, friends.ErrFriendOffline) {
			writeJSON(w, http.StatusConflict, res)
			return
		}
		if errors.Is(serr, friends.ErrFriendNotFound) {
			writeErr(w, http.StatusNotFound, serr)
			return
		}
		writeErr(w, http.StatusBadRequest, serr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "status": "sent", "targetKind": "friend",
		"targetId": f.DeviceID, "targetName": f.Name, "topicId": topicID,
		"via": res.Via, "latencyMs": res.LatencyMS, "threadId": res.ThreadID,
		"files": len(files), "workId": work.ID, "version": ver.Version,
	})
}
