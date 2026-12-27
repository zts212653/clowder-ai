package server

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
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
	if info.Size() > relay.DefaultMaxRoomFileBytes {
		return "", relay.ErrRoomFileTooLarge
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
	writeJSON(w, http.StatusOK, att)
}
