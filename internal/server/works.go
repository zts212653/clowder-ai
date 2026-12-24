package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxWorkHTMLBytes  = 20 * 1024 * 1024   // 20 MiB (aligned with friend/group single-file transfer)
	maxWorkFileBytes  = 32 * 1024 * 1024   // 32 MB for images & documents
	maxWorkMediaBytes = 64 * 1024 * 1024   // 64 MB for audio
	maxWorkVideoBytes = 1024 * 1024 * 1024 // 1 GiB for video works
	workSVGSandboxCSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"
)

var workAudioVideoMIMEs = map[string]string{
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".m4a":  "audio/mp4",
	".ogg":  "audio/ogg",
	".flac": "audio/flac",
	".aac":  "audio/aac",
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".mov":  "video/quicktime",
	".m4v":  "video/x-m4v",
	".ogv":  "video/ogg",
}

func workMediaType(value string) string {
	typ, _, _ := mime.ParseMediaType(value)
	return typ
}

func classifyWorkFile(fileName string, head []byte) (store.WorkKind, string, int64) {
	ext := strings.ToLower(filepath.Ext(fileName))
	if ext == ".html" || ext == ".htm" {
		return store.WorkKindHTML, "text/html; charset=utf-8", maxWorkHTMLBytes
	}
	if m, ok := safeMediaMIMEs[ext]; ok {
		return store.WorkKindImage, m, maxWorkFileBytes
	}
	if m, ok := workAudioVideoMIMEs[ext]; ok {
		if strings.HasPrefix(m, "video/") {
			return store.WorkKindMedia, m, maxWorkVideoBytes
		}
		return store.WorkKindMedia, m, maxWorkMediaBytes
	}
	if ext == ".pdf" {
		return store.WorkKindDoc, "application/pdf", maxWorkFileBytes
	}
	if ext == ".json" {
		return store.WorkKindDoc, "application/json; charset=utf-8", maxWorkFileBytes
	}
	if m, ok := safeTextMIMEs[ext]; ok {
		return store.WorkKindDoc, m + "; charset=utf-8", maxWorkFileBytes
	}
	if _, ok := extToLang[ext]; ok && !activeDocumentExts[ext] {
		return store.WorkKindDoc, "text/plain; charset=utf-8", maxWorkFileBytes
	}

	detected := http.DetectContentType(head)
	// Non-HTML active documents (.xhtml, .shtml, .mhtml, .xsl, .svgz, etc.) must never
	// be promoted to WorkKindHTML even if content sniffing or OS MIME tables report text/html.
	if isNonHTMLActiveDocument(ext, "") {
		if byExt := mime.TypeByExtension(ext); byExt != "" && workMediaType(byExt) != "text/html" {
			return store.WorkKindDoc, byExt, maxWorkFileBytes
		}
		if workMediaType(detected) != "text/html" {
			return store.WorkKindDoc, detected, maxWorkFileBytes
		}
		return store.WorkKindDoc, "application/octet-stream", maxWorkFileBytes
	}
	if workMediaType(detected) == "text/html" {
		return store.WorkKindHTML, detected, maxWorkHTMLBytes
	}
	if strings.HasPrefix(detected, "image/") {
		return store.WorkKindImage, detected, maxWorkFileBytes
	}
	if strings.HasPrefix(detected, "video/") {
		return store.WorkKindMedia, detected, maxWorkVideoBytes
	}
	if strings.HasPrefix(detected, "audio/") {
		return store.WorkKindMedia, detected, maxWorkMediaBytes
	}
	if ext != "" {
		if byExt := mime.TypeByExtension(ext); byExt != "" {
			if workMediaType(byExt) == "text/html" {
				return store.WorkKindHTML, byExt, maxWorkHTMLBytes
			}
			return store.WorkKindDoc, byExt, maxWorkFileBytes
		}
	}
	return store.WorkKindDoc, detected, maxWorkFileBytes
}

func sanitizeWorkFileName(name string) string {
	return sanitizeCrossPlatformFileName(name, "work.bin", 160)
}

func (s *Server) decorateWork(w *store.Work) {
	decorateWorkURLs(w)
	v := w.Latest
	if w.Kind != store.WorkKindDoc || v == nil || v.Excerpt != "" || v.StorageRelPath == "" {
		return
	}
	ok, md := isTextExcerptCandidate(v.FileName, v.MimeType)
	if !ok {
		return
	}
	root, err := s.engineWorksRoot()
	if err != nil {
		return
	}
	path, err := procutil.ResolveWithinRoot(root, v.StorageRelPath, procutil.ResolveRootOptions{RequireExisting: true})
	if err != nil {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, excerptBytes+1))
	if err != nil {
		return
	}
	v.Excerpt = extractDocExcerpt(data[:min(len(data), excerptBytes)], len(data) > excerptBytes, md)
	for i := range w.Versions {
		if w.Versions[i].Version == v.Version {
			w.Versions[i].Excerpt = v.Excerpt
		}
	}
}

func decorateWorkURLs(w *store.Work) {
	if w == nil {
		return
	}
	if w.Latest != nil {
		w.Latest.RawURL = fmt.Sprintf("/api/v1/works/%s/versions/%d/raw", url.PathEscape(w.ID), w.Latest.Version)
		w.Latest.ItemCount = workVersionItemCount(*w.Latest)
	}
	for i := range w.Versions {
		w.Versions[i].RawURL = fmt.Sprintf("/api/v1/works/%s/versions/%d/raw", url.PathEscape(w.ID), w.Versions[i].Version)
		w.Versions[i].ItemCount = workVersionItemCount(w.Versions[i])
	}
}

func (s *Server) handleListWorks(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := 0
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	filter := store.ListWorksFilter{
		TopicID: strings.TrimSpace(q.Get("topicId")),
		Kind:    store.WorkKind(strings.TrimSpace(q.Get("kind"))),
		Query:   strings.TrimSpace(q.Get("q")),
		Limit:   limit,
	}
	list, err := s.store.ListWorks(r.Context(), filter)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list {
		s.decorateWork(&list[i])
	}
	clipWorksForRead(list)
	writeJSON(w, http.StatusOK, map[string]any{"works": list})
}

func (s *Server) handleGetWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	work, err := s.store.GetWork(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	s.decorateWork(&work)
	clipWorkForRead(&work)
	writeJSON(w, http.StatusOK, work)
}

func (s *Server) handlePublishWork(w http.ResponseWriter, r *http.Request) {
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("work storage unavailable"))
		return
	}
	worksRoot, err := s.engine.WorksRootDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}

	galleryMode := r.URL.Query().Get("gallery") == "1" || strings.EqualFold(r.URL.Query().Get("gallery"), "true")
	maxUploadBody := int64(maxWorkVideoBytes + 512*1024)
	if galleryMode {
		maxUploadBody = maxWorkGalleryBytes + workGalleryMultipartSlack
	}
	r.Body = http.MaxBytesReader(unwrapResponseWriter(w), r.Body, maxUploadBody)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("upload exceeds maximum allowed size"))
			return
		}
		if hasHostPathError(err) {
			writeErr(w, http.StatusInternalServerError, errors.New("failed to parse multipart upload"))
			return
		}
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid multipart upload: %w", err))
		return
	}
	if r.MultipartForm != nil {
		defer func() { _ = r.MultipartForm.RemoveAll() }()
	}

	if galleryMode || (r.MultipartForm != nil && len(r.MultipartForm.File["file"]) > 1) {
		s.handlePublishWorkGallery(w, r, worksRoot)
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("missing multipart field 'file'"))
		return
	}
	defer file.Close()

	silent := strings.TrimSpace(r.FormValue("silent"))
	openInApp := strings.TrimSpace(r.FormValue("open"))
	sourcePath := r.FormValue("sourcePath")
	if relay.IsRemoteTunnel(r.Context()) {
		sourcePath = ""
	}
	result, status, err := s.publishWork(r.Context(), workPublishInput{
		Root: worksRoot, File: file, FileName: header.Filename, TopicID: r.FormValue("topicId"), AgentID: r.FormValue("agentId"),
		Slug: r.FormValue("slug"), Title: r.FormValue("title"), Note: r.FormValue("note"), SourcePath: sourcePath,
		Silent: silent == "1" || strings.EqualFold(silent, "true"),
		Open:   openInApp == "1" || strings.EqualFold(openInApp, "true"),
	})
	if err != nil {
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

type workPublishInput struct {
	Root, FileName, TopicID, AgentID, Slug, Title, Note, SourcePath string
	File                                                            io.Reader
	Files                                                           []workUploadFile
	Silent                                                          bool
	Open                                                            bool
	AllowMissingTopic                                               bool
}

type workPublication struct {
	Work      store.Work        `json:"work"`
	Version   store.WorkVersion `json:"version"`
	MessageID string            `json:"messageId,omitempty"`
}

func (s *Server) publishWork(ctx context.Context, in workPublishInput) (workPublication, int, error) {
	fileName := sanitizeWorkFileName(in.FileName)
	head, status, err := readWorkHead(in.File)
	if err != nil {
		return workPublication{}, status, err
	}
	kind, mimeType, maxBytes := classifyWorkFile(fileName, head)

	topicID, topicTitle, projectName, status, err := s.resolveWorkTopicMeta(ctx, in.TopicID, in.AllowMissingTopic)
	if err != nil {
		return workPublication{}, status, err
	}
	agentID, agentName := s.resolveWorkAgentMeta(ctx, in.AgentID)
	slug, title := buildWorkSlugAndTitle(in.Slug, in.Title, topicID, fileName)
	if err := store.CheckMaxRunes("title", title, store.MaxTitleRunes); err != nil {
		return workPublication{}, http.StatusBadRequest, err
	}
	if err := store.CheckMaxRunes("note", in.Note, store.MaxSummaryRunes); err != nil {
		return workPublication{}, http.StatusBadRequest, err
	}

	tmpPath, totalSize, writtenTail, status, err := stageWorkUploadTemp(in.Root, head, in.File, maxBytes, kind)
	if err != nil {
		return workPublication{}, status, err
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = procutil.Remove(tmpPath)
		}
	}()

	excerpt := ""
	if ok, md := isTextExcerptCandidate(fileName, mimeType); kind == store.WorkKindDoc && ok {
		excerpt = extractDocExcerpt(head, writtenTail > 0, md)
	}

	var createdWorkDir, createdVersionDir, movedDestPath string
	work, ver, err := s.store.PublishWork(ctx, store.PublishWorkParams{
		Slug: slug, Title: title, Kind: kind,
		TopicID: topicID, TopicTitle: topicTitle, ProjectName: projectName,
		AgentID: agentID, AgentName: agentName,
		FileName: fileName, MimeType: mimeType,
		Note: strings.TrimSpace(in.Note), Excerpt: excerpt, SourcePath: strings.TrimSpace(in.SourcePath),
	}, func(workID string, version int) (string, int64, error) {
		workDir := filepath.Join(in.Root, workID)
		relDir := filepath.Join(workID, fmt.Sprintf("v%d", version))
		versionDir := filepath.Join(in.Root, relDir)
		if _, statErr := os.Stat(workDir); errors.Is(statErr, os.ErrNotExist) {
			createdWorkDir = workDir
		}
		if _, statErr := os.Stat(versionDir); errors.Is(statErr, os.ErrNotExist) {
			createdVersionDir = versionDir
		}
		if mkErr := os.MkdirAll(versionDir, 0o700); mkErr != nil {
			return "", 0, mkErr
		}
		relPath := filepath.Join(relDir, fileName)
		destPath := filepath.Join(in.Root, relPath)
		renameFn := s.osHooks.workSnapshotRename
		if renameFn == nil {
			renameFn = procutil.RenameWithRetry
		}
		if mvErr := renameFn(tmpPath, destPath); mvErr != nil {
			return "", 0, mvErr
		}
		movedDestPath = destPath
		cleanupTmp = false
		return filepath.ToSlash(relPath), totalSize, nil
	})
	if err != nil {
		if movedDestPath != "" {
			_ = procutil.Remove(movedDestPath)
		}
		if createdVersionDir != "" {
			_ = procutil.Remove(createdVersionDir)
		}
		if createdWorkDir != "" {
			_ = procutil.Remove(createdWorkDir)
		}
		if errors.Is(err, store.ErrFieldTooLong) {
			return workPublication{}, http.StatusBadRequest, err
		}
		if hasHostPathError(err) || strings.Contains(err.Error(), in.Root) {
			status, safeErr := sanitizeStorageWriteError(err, "failed to save work snapshot")
			return workPublication{}, status, safeErr
		}
		return workPublication{}, http.StatusInternalServerError, err
	}

	if topicID != "" && !in.Silent {
		s.attachWorkCardToTopic(ctx, topicID, agentID, agentName, &work, &ver)
	}
	if fullWork, gErr := s.store.GetWork(ctx, work.ID); gErr == nil {
		work = fullWork
	}
	s.decorateWork(&work)
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "work_published", Data: work})
	if in.Open {
		s.publishWorkOpenEvent(work, ver.Version, topicID)
	}
	return workPublication{work, ver, ver.MessageID}, http.StatusCreated, nil
}

func readWorkHead(file io.Reader) ([]byte, int, error) {
	rawHead := make([]byte, excerptBytes)
	nHead, readErr := io.ReadFull(file, rawHead)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return nil, http.StatusBadRequest, fmt.Errorf("read uploaded file: %w", readErr)
	}
	head := rawHead[:nHead]
	if len(head) == 0 {
		return nil, http.StatusBadRequest, errors.New("uploaded file is empty")
	}
	return head, 0, nil
}

func (s *Server) resolveWorkTopicMeta(ctx context.Context, rawTopicID string, allowMissing bool) (topicID, topicTitle, projectName string, status int, err error) {
	topicID = strings.TrimSpace(rawTopicID)
	if topicID == "" {
		return "", "", "", 0, nil
	}
	topic, tErr := s.store.GetTopic(ctx, topicID)
	if allowMissing && errors.Is(tErr, store.ErrNotFound) {
		return "", "", "", 0, nil
	}
	if tErr != nil {
		if errors.Is(tErr, store.ErrNotFound) {
			return "", "", "", http.StatusNotFound, fmt.Errorf("topic %q not found", topicID)
		}
		return "", "", "", http.StatusInternalServerError, tErr
	}
	if len(topic.Projects) > 0 {
		projectName = topic.Projects[0].Name
	}
	return topicID, topic.Title, projectName, 0, nil
}

func (s *Server) resolveWorkAgentMeta(ctx context.Context, rawAgentID string) (string, string) {
	agentID := strings.TrimSpace(rawAgentID)
	if agentID == "" {
		return "", ""
	}
	ag, err := s.store.GetResolvedAgent(ctx, agentID)
	if err != nil {
		return agentID, agentID
	}
	if ag.DisplayName != "" {
		return agentID, ag.DisplayName
	}
	return agentID, ag.Name
}

func buildWorkSlugAndTitle(rawSlug, rawTitle, topicID, fileName string) (string, string) {
	stem := strings.TrimSuffix(fileName, filepath.Ext(fileName))
	fallbackSeed := stem
	if topicID != "" {
		prefix := topicID
		if len(prefix) > 8 {
			prefix = prefix[:8]
		}
		fallbackSeed = prefix + "-" + stem
	}
	slug := store.NormalizeWorkSlug(strings.TrimSpace(rawSlug), fallbackSeed)
	title := strings.TrimSpace(rawTitle)
	if title == "" {
		title = stem
		if title == "" {
			title = fileName
		}
	}
	return slug, title
}

func stageWorkUploadTemp(worksRoot string, head []byte, file io.Reader, maxBytes int64, kind store.WorkKind) (string, int64, int64, int, error) {
	// Stage to a temporary file first to validate size before opening the SQLite write transaction.
	if err := os.MkdirAll(worksRoot, 0o700); err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to prepare work storage directory")
		return "", 0, 0, status, safeErr
	}
	tmpFile, err := os.CreateTemp(worksRoot, ".upload-*")
	if err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", 0, 0, status, safeErr
	}
	tmpPath := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = procutil.Remove(tmpPath)
	}
	writtenHead, err := tmpFile.Write(head)
	if err != nil {
		cleanup()
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", 0, 0, status, safeErr
	}
	writtenTail, err := io.Copy(tmpFile, io.LimitReader(file, maxBytes-int64(writtenHead)+1))
	if err != nil {
		cleanup()
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return "", 0, 0, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds limit of %d MB for kind %s", maxBytes/(1024*1024), kind)
		}
		if hasHostPathError(err) {
			status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
			return "", 0, 0, status, safeErr
		}
		return "", 0, 0, http.StatusBadRequest, errors.New("failed to read uploaded file")
	}
	if err := tmpFile.Close(); err != nil {
		_ = procutil.Remove(tmpPath)
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", 0, 0, status, safeErr
	}
	totalSize := int64(writtenHead) + writtenTail
	if totalSize > maxBytes {
		_ = procutil.Remove(tmpPath)
		return "", 0, 0, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds limit of %d MB for kind %s", maxBytes/(1024*1024), kind)
	}
	return tmpPath, totalSize, writtenTail, 0, nil
}

func (s *Server) attachWorkCardToTopic(ctx context.Context, topicID, agentID, agentName string, work *store.Work, ver *store.WorkVersion) {
	// Anchor the work card directly onto the agent's active reply message (merging same-turn
	// v1→v2 iterations in place); fall back to a standalone system card when published outside a turn.
	cardRef := store.NewWorkCardRef(*work, *ver)
	activeMsgID, activeCh, turnActive := s.engine.ActiveTurnInfo(topicID, agentID)
	if activeMsgID != "" {
		if updatedMsg, uErr := s.store.UpsertMessageWorkRef(ctx, activeMsgID, cardRef); uErr == nil {
			_ = s.store.SetWorkVersionMessageID(ctx, ver.ID, updatedMsg.ID)
			ver.MessageID = updatedMsg.ID
			if work.Latest != nil {
				work.Latest.MessageID = updatedMsg.ID
			}
			s.engine.Broker().Publish(topicID, engine.SSEEvent{
				Type: "message_works_updated",
				Data: map[string]any{"messageId": updatedMsg.ID, "workRefs": updatedMsg.WorkRefs},
			})
			return
		}
	}
	// Never inject a bare standalone public system card from an active quiet DM turn.
	if turnActive && activeCh == store.ChannelDM {
		return
	}
	msg, mErr := s.store.CreateMessage(ctx, store.Message{
		TopicID:    topicID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderSystem,
		SenderName: agentName,
		AgentID:    agentID,
		WorkRefs:   []store.WorkCardRef{cardRef},
		Status:     store.StatusComplete,
	})
	if mErr != nil {
		return
	}
	_ = s.store.SetWorkVersionMessageID(ctx, ver.ID, msg.ID)
	ver.MessageID = msg.ID
	if work.Latest != nil {
		work.Latest.MessageID = msg.ID
	}
	s.engine.Broker().Publish(topicID, engine.SSEEvent{Type: "message_created", Data: msg})
	if freshTopic, tErr := s.store.GetTopic(ctx, topicID); tErr == nil {
		ev := engine.SSEEvent{Type: "topic_updated", Data: freshTopic}
		s.engine.Broker().Publish(topicID, ev)
		s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	}
}

func (s *Server) handleUpdateWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req struct {
		Title string `json:"title"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, err := s.store.UpdateWorkTitle(r.Context(), id, req.Title)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	s.decorateWork(&updated)
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "work_updated",
			Data: updated,
		})
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	deleted, err := s.deleteWork(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": deleted.ID})
}

func (s *Server) deleteWork(ctx context.Context, id string) (store.Work, error) {
	deleted, err := s.store.DeleteWork(ctx, id)
	if err != nil {
		return store.Work{}, err
	}
	if s.engine != nil {
		if worksRoot, err := s.engine.WorksRootDir(); err == nil {
			if resolved, rErr := procutil.ResolveWithinRoot(worksRoot, deleted.ID, procutil.ResolveRootOptions{
				RequireExisting:     true,
				PreserveLeafSymlink: true,
			}); rErr == nil {
				if rmErr := procutil.RemoveAll(resolved); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					applog.Warn("works", "delete.cleanup_failed", "workId", deleted.ID, "err", rmErr.Error())
				}
			}
		}
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "work_deleted",
			Data: map[string]string{
				"id":      deleted.ID,
				"slug":    deleted.Slug,
				"topicId": deleted.TopicID,
			},
		})
	}
	return deleted, nil
}

func attachmentContentDisposition(fileName string) string {
	if v := mime.FormatMediaType("attachment", map[string]string{"filename": fileName}); v != "" {
		return v
	}
	return "attachment"
}

func (s *Server) handleGetWorkVersionRaw(w http.ResponseWriter, r *http.Request) {
	worksRoot, err := s.engineWorksRoot()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	work, ver, status, err := s.resolveWorkVersion(r)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	q := r.URL.Query()
	download := q.Get("download") == "1" || q.Get("download") == "true"

	// An on-demand ZIP of the whole gallery is streamed straight from the immutable snapshot
	// directory; no second archive is persisted and images keep their original bytes.
	if (q.Get("bundle") == "zip" || q.Get("bundle") == "1") && len(ver.Items) > 0 {
		if q.Get("item") != "" {
			writeErr(w, http.StatusBadRequest, errors.New("bundle=zip cannot be combined with item"))
			return
		}
		s.serveGalleryZip(w, r, work, ver)
		return
	}

	itemIndex, idxErr := parseWorkItemIndex(q.Get("item"))
	if idxErr != nil {
		writeErr(w, http.StatusBadRequest, idxErr)
		return
	}
	target, resolved, itemStatus, itemErr := resolveRequestedItem(worksRoot, work, ver, itemIndex-1)
	if itemErr != nil {
		writeErr(w, itemStatus, itemErr)
		return
	}

	targetExt := strings.ToLower(filepath.Ext(target.Name))
	targetMIME := strings.TrimSpace(target.Mime)
	if targetMIME == "" {
		if m, ok := deterministicAttachmentMIME(targetExt); ok {
			targetMIME = m
		} else if byExt := mime.TypeByExtension(targetExt); byExt != "" {
			targetMIME = byExt
		} else {
			targetMIME = "application/octet-stream"
		}
	}
	targetSize := target.Size
	if targetSize <= 0 && len(ver.Items) == 0 {
		targetSize = ver.SizeBytes
	}
	targetMediaType := parseBaseMediaType(targetMIME)
	isVideoTarget := strings.HasPrefix(targetMediaType, "video/") || safeVideoMIMEs[targetExt] != ""
	isRemoteTunnel := relay.IsRemoteTunnel(r.Context())
	if isVideoTarget && isRemoteTunnel && targetSize > relay.MaxTunnelRawMediaBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": "video too large for remote tunnel",
			"code":  "remote_video_too_large",
		})
		return
	}

	f, err := os.Open(resolved)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("snapshot file missing"))
			return
		}
		writeErr(w, http.StatusInternalServerError, errors.New("failed to read snapshot file"))
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() {
		writeErr(w, http.StatusNotFound, errors.New("snapshot file unavailable"))
		return
	}
	if isVideoTarget && isRemoteTunnel && info.Size() > relay.MaxTunnelRawMediaBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": "video too large for remote tunnel",
			"code":  "remote_video_too_large",
		})
		return
	}

	// Security headers are derived strictly from the requested immutable member's own file
	// extension and MIME type—never from the mutable work-level Kind of the latest version.
	ext := targetExt
	contentType := targetMIME
	mediaType := targetMediaType

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("Content-Type", contentType)

	switch {
	case download:
		w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
		w.Header().Set("Content-Disposition", attachmentContentDisposition(target.Name))
	case isNonHTMLActiveDocument(ext, contentType):
		w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
		w.Header().Set("Content-Disposition", attachmentContentDisposition(target.Name))
	case ext == ".svg" || mediaType == "image/svg+xml":
		w.Header().Set("Content-Security-Policy", workSVGSandboxCSP)
	case mediaType == "text/html" || ext == ".html" || ext == ".htm":
		w.Header().Set("Content-Security-Policy", visualHTMLCSP)
	case strings.HasPrefix(mediaType, "image/") || safeMediaMIMEs[ext] != "":
		w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
	case mediaType == "application/pdf" || strings.HasPrefix(mediaType, "video/") || strings.HasPrefix(mediaType, "audio/"):
		// Native PDF/audio/video viewers render inline without sandbox CSP breaking playback.
	default:
		w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
	}

	http.ServeContent(w, r, target.Name, info.ModTime(), f)
}

func (s *Server) engineWorksRoot() (string, error) {
	if s.engine == nil {
		return "", errors.New("work storage unavailable")
	}
	worksRoot, err := s.engine.WorksRootDir()
	if err != nil {
		return "", err
	}
	return worksRoot, nil
}

func (s *Server) resolveWorkVersion(r *http.Request) (store.Work, store.WorkVersion, int, error) {
	id := strings.TrimSpace(r.PathValue("id"))
	verNum, err := strconv.Atoi(strings.TrimSpace(r.PathValue("ver")))
	if err != nil || verNum <= 0 {
		return store.Work{}, store.WorkVersion{}, http.StatusBadRequest, errors.New("invalid version number")
	}
	work, err := s.store.GetWork(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Work{}, store.WorkVersion{}, http.StatusNotFound, err
		}
		return store.Work{}, store.WorkVersion{}, http.StatusInternalServerError, err
	}
	ver, err := s.store.GetWorkVersion(r.Context(), work.ID, verNum)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Work{}, store.WorkVersion{}, http.StatusNotFound, err
		}
		return store.Work{}, store.WorkVersion{}, http.StatusInternalServerError, err
	}
	return work, ver, 0, nil
}

func (s *Server) resolveWorkVersionSnapshot(r *http.Request, worksRoot string) (store.Work, store.WorkVersion, string, int, error) {
	work, ver, status, err := s.resolveWorkVersion(r)
	if err != nil {
		return store.Work{}, store.WorkVersion{}, "", status, err
	}
	resolved, err := procutil.ResolveWithinRoot(worksRoot, ver.StorageRelPath, procutil.ResolveRootOptions{RequireExisting: true})
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return store.Work{}, store.WorkVersion{}, "", http.StatusNotFound, errors.New("snapshot file missing")
		}
		return store.Work{}, store.WorkVersion{}, "", http.StatusForbidden, errors.New("invalid work snapshot path")
	}
	return work, ver, resolved, 0, nil
}
