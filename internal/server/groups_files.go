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
	if s.remoteState.friends != nil {
		return s.remoteState.friends.ValidateUploadPath(rawPath)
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
	http.ServeContent(w, r, safeName, info.ModTime(), f)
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
