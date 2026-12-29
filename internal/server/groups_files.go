package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) validateUploadPathBase(rawPath string) (string, error) {
	if fm := s.friendsManager(); fm != nil {
		return fm.ValidateUploadPath(rawPath)
	}
	if s.remoteState.groups != nil {
		return s.remoteState.groups.ValidateUploadPath(rawPath)
	}
	dataDir, attDir, visDir := s.resolveStorageDirsForUpload()
	return friends.ValidateUploadPathWithDirs(rawPath, dataDir, attDir, visDir)
}

func (s *Server) resolveStorageDirsForUpload() (dataDir, attDir, visDir string) {
	var dbPath string
	if s.engine != nil {
		dbPath = strings.TrimSpace(s.engine.DataPath())
	}
	if dbPath == "" && s.store != nil {
		dbPath = strings.TrimSpace(s.store.Path())
	}
	if dbPath != "" && dbPath != ":memory:" {
		if abs, err := filepath.Abs(dbPath); err == nil {
			dataDir = filepath.Dir(abs)
			attDir = abs + ".attachments"
			visDir = abs + ".visuals"
		}
	}
	return dataDir, attDir, visDir
}

func (s *Server) validateFriendUploadPath(rawPath string) (string, error) {
	realPath, err := s.validateUploadPathBase(rawPath)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(realPath)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("仅支持发送普通文件")
	}
	return realPath, nil
}

func (s *Server) handleGetGroupFile(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	groupID := strings.TrimSpace(r.PathValue("id"))
	fileID := strings.TrimSpace(r.PathValue("fileId"))
	if !friends.IsSafeGroupIdentifier(groupID) || !friends.IsSafeGroupIdentifier(fileID) {
		writeErr(w, http.StatusBadRequest, friends.ErrInvalidGroupIdentifier)
		return
	}
	att, err := s.remoteState.groups.DownloadGroupFile(r.Context(), groupID, fileID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	f, err := os.Open(att.Path)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Never trust remote-declared att.MimeType / att.IsImage: sniff actual decrypted bytes.
	head := make([]byte, 512)
	n, _ := f.Read(head)
	if _, serr := f.Seek(0, io.SeekStart); serr != nil {
		writeErr(w, http.StatusInternalServerError, serr)
		return
	}
	safeName := friends.SanitizeFileName(att.Name)
	ext := strings.ToLower(filepath.Ext(safeName))
	sniffed := ""
	if n > 0 {
		sniffed = parseBaseMediaType(http.DetectContentType(head[:n]))
	}
	isSafeInlineImage := friends.IsSafeGroupImageMIME(sniffed) &&
		!isActiveDocumentType(ext, sniffed) &&
		ext != ".svg" && ext != ".svgz"

	if r.URL.Query().Get("preview") == "1" || r.URL.Query().Get("preview") == "true" {
		serveGroupFilePreview(w, r, groupID, fileID, att.Path, safeName, sniffed, isSafeInlineImage, info)
		return
	}

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	forceDownload := r.URL.Query().Get("download") == "1" || r.URL.Query().Get("download") == "true"
	if isSafeInlineImage {
		w.Header().Set("Content-Type", sniffed)
		w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
		if forceDownload {
			w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape(safeName)))
		} else {
			w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", url.PathEscape(safeName)))
		}
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape(safeName)))
	}
	serveFileOrRemotePreview(w, r, f, info, safeName, isSafeInlineImage, forceDownload)
}

func serveGroupFilePreview(
	w http.ResponseWriter,
	r *http.Request,
	groupID, fileID, diskPath, safeName, sniffedMIME string,
	isSafeInlineImage bool,
	info os.FileInfo,
) {
	rawURL := fmt.Sprintf("/api/v1/groups/%s/files/%s", url.PathEscape(groupID), url.PathEscape(fileID))
	downloadURL := rawURL + "?download=1"
	isRemote := relay.IsRemoteTunnel(r.Context())
	respPath := diskPath
	if isRemote {
		// Never leak host absolute paths over the remote tunnel.
		respPath = ""
	}
	if isSafeInlineImage {
		writeJSON(w, http.StatusOK, map[string]any{
			"path":            respPath,
			"relPath":         safeName,
			"name":            safeName,
			"size":            info.Size(),
			"isImage":         true,
			"isBinary":        false,
			"previewKind":     "image",
			"mimeType":        sniffedMIME,
			"rawUrl":          rawURL,
			"downloadUrl":     downloadURL,
			"canPublishLocal": false,
		})
		return
	}
	// External group files never get an executable HTML sandboxUrl; HTML renders as plain source text.
	startLine := parsePositiveInt(r.URL.Query().Get("start"), 0)
	endLine := parsePositiveInt(r.URL.Query().Get("end"), 0)
	if endLine > 0 && startLine > 0 && endLine < startLine {
		endLine = startLine
	}
	serveTextPreviewJSON(w, safeName, diskPath, respPath, safeName, safeName, rawURL, downloadURL, info, startLine, endLine, false, false)
}

func (s *Server) handleMaterializeGroupFile(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	fileID := strings.TrimSpace(r.PathValue("fileId"))
	if !friends.IsSafeGroupIdentifier(fileID) {
		writeErr(w, http.StatusBadRequest, friends.ErrInvalidGroupIdentifier)
		return
	}
	g, err := s.resolveGroupForRead(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if !friends.IsSafeGroupIdentifier(g.ID) {
		writeErr(w, http.StatusBadRequest, friends.ErrInvalidGroupIdentifier)
		return
	}
	att, err := s.remoteState.groups.DownloadGroupFile(r.Context(), g.ID, fileID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, att)
}

type groupFileListItem struct {
	Seq        int64     `json:"seq"`
	MessageID  string    `json:"messageId"`
	Sender     string    `json:"sender"`
	Timestamp  time.Time `json:"timestamp"`
	FileID     string    `json:"fileId,omitempty"`
	Name       string    `json:"name"`
	MimeType   string    `json:"mimeType,omitempty"`
	Size       int64     `json:"size"`
	Downloaded bool      `json:"downloaded"`
	Path       string    `json:"path,omitempty"`
}

func (s *Server) handleListGroupFiles(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	g, err := s.resolveGroupForRead(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	label, isDirect := s.resolveGroupDisplayContext(r.Context(), g, s.remoteState.groups.ResolvedMembers(r.Context(), g))
	topicID := strings.TrimSpace(g.TopicID)
	if topicID == "" {
		if tp, terr := s.store.GetTopicByExternalKey(r.Context(), store.GroupTopicExternalKey(g.ID)); terr == nil {
			topicID = strings.TrimSpace(tp.ID)
		}
	}
	files := []groupFileListItem{}
	if topicID != "" {
		attMsgs, err := s.store.ListPublicAttachmentMessages(r.Context(), topicID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		attDir := s.remoteState.groups.AttachmentsDir()
		isRemote := relay.IsRemoteTunnel(r.Context())
		for _, m := range attMsgs {
			sender := strings.TrimSpace(m.SenderName)
			if sender == "" {
				sender = strings.TrimSpace(m.AgentID)
			}
			if sender == "" {
				sender = string(m.SenderType)
			}
			for _, att := range m.Attachments {
				_, fid := friends.ParseGroupFileURL(att.URL)
				if fid == "" && strings.TrimSpace(att.URL) == "" && strings.TrimSpace(att.Path) == "" && friends.IsSafeGroupIdentifier(att.ID) {
					fid = strings.TrimSpace(att.ID)
				}
				localPath := resolveLiveGroupAttachmentPath(attDir, topicID, fid, att)
				respPath := localPath
				if isRemote {
					respPath = ""
				}
				files = append(files, groupFileListItem{
					Seq: m.Seq, MessageID: m.MessageID, Sender: sender, Timestamp: m.CreatedAt,
					FileID: fid, Name: att.Name, MimeType: strings.TrimSpace(att.MimeType),
					Size: att.Size, Downloaded: localPath != "", Path: respPath,
				})
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"groupId": g.ID, "groupName": label, "topicId": topicID, "isDirect": isDirect, "files": files,
	})
}

func (s *Server) resolveGroupForRead(ctx context.Context, query string) (store.CatGroup, error) {
	id := strings.TrimSpace(query)
	if id == "" {
		return store.CatGroup{}, errors.New("群标识不能为空")
	}
	if g, err := s.store.GetCatGroup(ctx, id); err == nil {
		return g, nil
	}
	all, err := s.store.ListCatGroups(ctx)
	if err != nil {
		return store.CatGroup{}, errors.New("未找到该猫猫群")
	}
	byID := make(map[string]store.CatGroup, len(all))
	targets := make([]friends.NamedTarget, 0, len(all))
	for _, g := range all {
		byID[g.ID] = g
		disp := strings.TrimSpace(g.Name)
		names := []string{disp}
		var alts []string
		if s.remoteState.groups != nil {
			members := s.remoteState.groups.ResolvedMembers(ctx, g)
			if lbl, isDirect := s.resolveGroupDisplayContext(ctx, g, members); isDirect {
				if lbl != "" {
					alts = append(alts, lbl)
					if disp != "" && !strings.EqualFold(disp, lbl) {
						disp = disp + " · " + lbl
					} else if disp == "" {
						disp = lbl
					}
				}
				if peerID, ok := store.ResolveDirectChatPeer(g, members, s.groupMyDeviceID()); ok && peerID != "" {
					alts = append(alts, peerID)
				}
			}
		}
		targets = append(targets, friends.NamedTarget{ID: g.ID, DisplayName: disp, Names: names, AltNames: alts})
	}
	chosen, err := friends.MatchNamedTarget("group", id, targets, false)
	if err != nil {
		return store.CatGroup{}, err
	}
	return byID[chosen.ID], nil
}

func resolveLiveGroupAttachmentPath(attDir, topicID, fileID string, att store.Attachment) string {
	for _, candidate := range []string{strings.TrimSpace(att.Path), func() string {
		if fileID == "" || strings.TrimSpace(attDir) == "" || strings.TrimSpace(topicID) == "" {
			return ""
		}
		p, _ := friends.GroupFileLocalPath(attDir, topicID, fileID, att.Name)
		return p
	}()} {
		if candidate != "" {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate
			}
		}
	}
	return ""
}
