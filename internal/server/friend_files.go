package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) materializeIncomingFriendAttachments(
	ctx context.Context,
	mgr *friends.Manager,
	senderDeviceID, topicID string,
	files []friends.PeerFileRef,
) ([]store.Attachment, error) {
	if len(files) == 0 || s.engine == nil || strings.TrimSpace(topicID) == "" {
		return nil, nil
	}
	targetDir, err := s.engine.TopicAttachmentsDir(topicID)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(targetDir, 0o700); err != nil {
		return nil, err
	}
	atts := make([]store.Attachment, 0, len(files))
	for _, ref := range files {
		attID := uuid.NewString()
		safeName := friends.SanitizeFileName(ref.Name)
		destPath := filepath.Join(targetDir, attID+"__"+safeName)
		if _, err := mgr.MaterializeIncomingFile(ctx, senderDeviceID, ref, destPath); err != nil {
			removeFriendAttachments(atts)
			return nil, err
		}
		att := inspectFriendAttachment(attID, safeName, destPath, topicID)
		atts = append(atts, att)
	}
	return atts, nil
}

func inspectFriendAttachment(id, name, path, topicID string) store.Attachment {
	att := inspectAttachmentFile(id, name, path, topicID)
	att.IsImage = false
	if friends.IsSafeGroupImageMIME(att.MimeType) {
		if f, err := os.Open(path); err == nil {
			var head [512]byte
			n, _ := f.Read(head[:])
			_ = f.Close()
			att.IsImage = friends.IsSafeGroupImageMIME(http.DetectContentType(head[:n]))
		}
	}
	return att
}

// Topic attachments on disk are named <uuid>__<original>. Keep the original
// name on resend, including when the original name contains "__".
func friendAttachmentName(fp string) string {
	name := filepath.Base(fp)
	if prefix, rest, ok := strings.Cut(name, "__"); ok && len(prefix) == 36 {
		if _, err := uuid.Parse(prefix); err == nil {
			name = rest
		}
	}
	return friends.SanitizeFileName(name)
}

func removeFriendAttachments(atts []store.Attachment) {
	for _, att := range atts {
		_ = procutil.Remove(att.Path)
	}
}

// Snapshot once before network I/O. The outgoing trace and retries use the
// same bytes even when a project file is replaced during the transfer.
func (s *Server) snapshotFriendAttachments(topicID string, req *friends.SendRequest) ([]store.Attachment, error) {
	dir, err := s.engine.TopicAttachmentsDir(topicID)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	var atts []store.Attachment
	for i, fp := range req.FilePaths {
		id, name := uuid.NewString(), friendAttachmentName(fp)
		dest := filepath.Join(dir, id+"__"+name)
		if err := copyFriendAttachment(fp, dest); err != nil {
			removeFriendAttachments(atts)
			return nil, err
		}
		atts = append(atts, inspectFriendAttachment(id, name, dest, topicID))
		req.FilePaths[i] = dest
		req.FileNames = append(req.FileNames, name)
	}
	return atts, nil
}

func copyFriendAttachment(fp, dest string) error {
	src, err := os.Open(fp)
	if err != nil {
		return err
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return err
	}
	real, err := procutil.EvalPath(fp)
	if err != nil {
		return err
	}
	current, err := os.Stat(real)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !procutil.SamePath(real, fp) || !os.SameFile(info, current) {
		return errors.New("附件路径已变更")
	}
	dst, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	n, err := io.Copy(dst, io.LimitReader(src, relay.DefaultMaxRoomFileBytes+1))
	if closeErr := dst.Close(); err == nil {
		err = closeErr
	}
	if n > relay.DefaultMaxRoomFileBytes {
		err = relay.ErrRoomFileTooLarge
	}
	if err != nil {
		_ = procutil.Remove(dest)
	}
	return err
}

func (s *Server) sendFriendMessage(ctx context.Context, p friendSendPayload, topicID, agentID string, approved bool) (friends.SendResult, error) {
	return s.sendFriendMessageWithOpts(ctx, p, topicID, agentID, approved, "", false)
}

func (s *Server) sendFriendMessageWithOpts(ctx context.Context, p friendSendPayload, topicID, agentID string, approved bool, displayContent string, directHuman bool) (friends.SendResult, error) {
	var fromCatName string
	if !directHuman && agentID != "" && s.store != nil {
		if agents, err := s.listResolvedAgents(ctx); err == nil {
			for _, a := range agents {
				if a.ID == agentID {
					fromCatName = a.DisplayName
					if strings.TrimSpace(fromCatName) == "" {
						fromCatName = a.Name
					}
					break
				}
			}
		}
	}

	isFriendTopic := false
	if strings.TrimSpace(topicID) != "" && s.store != nil {
		if tp, terr := s.store.GetTopic(ctx, topicID); terr == nil {
			isFriendTopic = store.IsFriendTopicExternalKey(tp.ExternalKey)
		}
	}

	req := friends.SendRequest{
		ApprovedSHA256: p.FileSHA256,
		FriendDeviceID: p.FriendDeviceID,
		TargetCat:      p.TargetCat,
		Text:           p.Text,
		FilePaths:      append([]string(nil), p.FilePaths...),
		ThreadID:       p.ThreadID,
		LocalTopicID:   topicID,
		LocalAgentID:   agentID,
		LocalCatName:   fromCatName,
		IsFriendTopic:  isFriendTopic,
		DirectHuman:    directHuman,
	}
	var outboundAtts []store.Attachment
	record := s.engine != nil && strings.TrimSpace(topicID) != ""
	if record && len(req.FilePaths) > 0 {
		var err error
		outboundAtts, err = s.snapshotFriendAttachments(topicID, &req)
		if err != nil {
			return friends.SendResult{}, err
		}
	}
	fm := s.friendsManager()
	if fm == nil {
		return friends.SendResult{}, errors.New("friends manager unavailable")
	}
	res, err := fm.SendMessage(ctx, req)
	if record && (err == nil || !approved && errors.Is(err, friends.ErrFriendOffline)) {
		_, recordErr := s.engine.RecordFriendOutbound(ctx, engine.FriendOutboundRecord{
			TopicID:        topicID,
			FromAgentID:    agentID,
			FromCatName:    fromCatName,
			FriendDeviceID: res.FriendDeviceID,
			FriendName:     res.FriendName,
			TargetCatName:  res.TargetCat,
			Via:            string(res.Via),
			LatencyMS:      res.LatencyMS,
			ThreadID:       res.ThreadID,
			Text:           p.Text,
			DisplayContent: displayContent,
			Attachments:    outboundAtts,
			DirectHuman:    directHuman,
			Approved:       approved,
			Offline:        res.Offline,
			ErrorText:      res.Error,
		})
		if recordErr == nil {
			return res, err
		}
	}
	removeFriendAttachments(outboundAtts)
	return res, err
}
