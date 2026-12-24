package server

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// Image gallery publication bounds (PR 1: server/API only).
const (
	maxWorkGalleryItems = 100
	maxWorkGalleryBytes = 64 * 1024 * 1024 // 64 MiB for the whole gallery
	// multipart overhead margin on top of the 64 MiB gallery payload.
	workGalleryMultipartSlack = 4 * 1024 * 1024
)

// workGalleryImageMIMEs maps the regular bitmap extensions accepted as gallery members.
// SVG stays out of galleries so active XML content never enters the image path.
var workGalleryImageMIMEs = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
}

// detectRegularImageMIME verifies that the file head really is one of the regular bitmap
// formats accepted by the gallery (extension alone is never trusted).
func detectRegularImageMIME(ext string, head []byte) (string, bool) {
	switch ext {
	case ".png":
		return "image/png", len(head) >= 8 && string(head[:8]) == "\x89PNG\r\n\x1a\n"
	case ".jpg", ".jpeg":
		return "image/jpeg", len(head) >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF
	case ".gif":
		return "image/gif", len(head) >= 6 && (string(head[:6]) == "GIF87a" || string(head[:6]) == "GIF89a")
	case ".webp":
		return "image/webp", len(head) >= 12 && string(head[:4]) == "RIFF" && string(head[8:12]) == "WEBP"
	default:
		return "", false
	}
}

// galleryItemFileName mirrors the snapshot on-disk name: zero-padded ordered index plus the
// sanitized original base name (keeps every member recognizable inside the ZIP bundle).
func galleryItemFileName(index int, name string) string {
	return fmt.Sprintf("%03d-%s", index+1, name)
}

// stageWorkGalleryItem stages one uploaded gallery member to a temp file after verifying
// its extension and real file signature, enforcing the per-item 32 MiB limit.
func stageWorkGalleryItem(worksRoot, rawName string, file io.Reader) (tmpPath string, item store.WorkImageItem, status int, err error) {
	name := sanitizeWorkFileName(rawName)
	if name == "" || name == "work.bin" {
		return "", store.WorkImageItem{}, http.StatusBadRequest, fmt.Errorf("invalid gallery file name %q", rawName)
	}
	ext := strings.ToLower(filepath.Ext(name))
	if _, ok := workGalleryImageMIMEs[ext]; !ok {
		return "", store.WorkImageItem{}, http.StatusBadRequest,
			fmt.Errorf("gallery member %q is not a supported image type (png, jpg, jpeg, gif, webp)", name)
	}
	head, headStatus, headErr := readWorkHead(file)
	if headErr != nil {
		return "", store.WorkImageItem{}, headStatus, headErr
	}
	mimeType, ok := detectRegularImageMIME(ext, head)
	if !ok {
		return "", store.WorkImageItem{}, http.StatusBadRequest,
			fmt.Errorf("gallery member %q content does not match its image extension", name)
	}
	if err := os.MkdirAll(worksRoot, 0o700); err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to prepare work storage directory")
		return "", store.WorkImageItem{}, status, safeErr
	}
	tmpFile, err := os.CreateTemp(worksRoot, ".upload-*")
	if err != nil {
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", store.WorkImageItem{}, status, safeErr
	}
	tmpPath = tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = procutil.Remove(tmpPath)
	}
	writtenHead, err := tmpFile.Write(head)
	if err != nil {
		cleanup()
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", store.WorkImageItem{}, status, safeErr
	}
	writtenTail, err := io.Copy(tmpFile, io.LimitReader(file, maxWorkFileBytes-int64(writtenHead)+1))
	if err != nil {
		cleanup()
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return "", store.WorkImageItem{}, http.StatusRequestEntityTooLarge,
				fmt.Errorf("gallery member %q exceeds limit of %d MB for images", name, maxWorkFileBytes/(1024*1024))
		}
		if hasHostPathError(err) {
			status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
			return "", store.WorkImageItem{}, status, safeErr
		}
		return "", store.WorkImageItem{}, http.StatusBadRequest, errors.New("failed to read uploaded file")
	}
	if err := tmpFile.Close(); err != nil {
		_ = procutil.Remove(tmpPath)
		status, safeErr := sanitizeStorageWriteError(err, "failed to stage uploaded work file")
		return "", store.WorkImageItem{}, status, safeErr
	}
	totalSize := int64(writtenHead) + writtenTail
	if totalSize > maxWorkFileBytes {
		_ = procutil.Remove(tmpPath)
		return "", store.WorkImageItem{}, http.StatusRequestEntityTooLarge,
			fmt.Errorf("gallery member %q exceeds limit of %d MB for images", name, maxWorkFileBytes/(1024*1024))
	}
	return tmpPath, store.WorkImageItem{Name: name, Mime: mimeType, Size: totalSize}, 0, nil
}

type stagedGalleryItem struct {
	tmpPath  string
	item     store.WorkImageItem
	fileName string // ordered on-disk name inside the version snapshot directory
}

// publishWorkGallery publishes an ordered image gallery as one immutable work version.
// All members are validated and staged outside the SQLite transaction; then the whole
// snapshot directory is materialized atomically and rolled back on any failure.
func (s *Server) publishWorkGallery(ctx context.Context, in workPublishInput) (workPublication, int, error) {
	files := in.Files
	if len(files) < 2 {
		return workPublication{}, http.StatusBadRequest, errors.New("gallery requires at least 2 image files")
	}
	if len(files) > maxWorkGalleryItems {
		return workPublication{}, http.StatusBadRequest,
			fmt.Errorf("gallery supports at most %d images", maxWorkGalleryItems)
	}

	topicID, topicTitle, projectName, status, err := s.resolveWorkTopicMeta(ctx, in.TopicID, in.AllowMissingTopic)
	if err != nil {
		return workPublication{}, status, err
	}
	agentID, agentName := s.resolveWorkAgentMeta(ctx, in.AgentID)

	staged := make([]stagedGalleryItem, 0, len(files))
	defer func() {
		for i := range staged {
			if staged[i].tmpPath != "" {
				_ = procutil.Remove(staged[i].tmpPath)
				staged[i].tmpPath = ""
			}
		}
	}()

	var totalSize int64
	for i, f := range files {
		tmpPath, item, stStatus, stErr := stageWorkGalleryItem(in.Root, f.FileName, f.File)
		if stErr != nil {
			return workPublication{}, stStatus, stErr
		}
		totalSize += item.Size
		staged = append(staged, stagedGalleryItem{
			tmpPath:  tmpPath,
			item:     item,
			fileName: galleryItemFileName(i, item.Name),
		})
		if totalSize > maxWorkGalleryBytes {
			return workPublication{}, http.StatusRequestEntityTooLarge,
				fmt.Errorf("gallery exceeds total limit of %d MB", maxWorkGalleryBytes/(1024*1024))
		}
	}

	cover := staged[0]
	workItems := make([]store.WorkImageItem, 0, len(staged))
	for _, st := range staged {
		workItems = append(workItems, st.item)
	}
	slug, title := buildWorkSlugAndTitle(in.Slug, in.Title, topicID, cover.item.Name)
	if err := store.CheckMaxRunes("title", title, store.MaxTitleRunes); err != nil {
		return workPublication{}, http.StatusBadRequest, err
	}
	if err := store.CheckMaxRunes("note", in.Note, store.MaxSummaryRunes); err != nil {
		return workPublication{}, http.StatusBadRequest, err
	}

	// Stage every member under a per-publish staging directory that this publish
	// exclusively owns, so the final atomic rename moves a complete snapshot into
	// place and rollback only ever deletes directories created by this publish.
	// ownedSnapshotDir tracks the directory this publish still owns: the staging dir
	// before the rename lands, then the newly materialized version dir until the
	// database transaction commits. A pre-existing version dir is never renamed over
	// and never recorded here, so rollback can never touch it.
	var ownedSnapshotDir string
	var createdWorkDir string
	work, ver, err := s.store.PublishWork(ctx, store.PublishWorkParams{
		Slug: slug, Title: title, Kind: store.WorkKindImage,
		TopicID: topicID, TopicTitle: topicTitle, ProjectName: projectName,
		AgentID: agentID, AgentName: agentName,
		FileName: cover.item.Name, MimeType: cover.item.Mime,
		Note: strings.TrimSpace(in.Note), SourcePath: strings.TrimSpace(in.SourcePath),
		ImageItems: workItems,
	}, func(workID string, version int) (string, int64, error) {
		workDir := filepath.Join(in.Root, workID)
		relDir := filepath.Join(workID, fmt.Sprintf("v%d", version))
		versionDir := filepath.Join(in.Root, relDir)
		// The version directory must not exist yet; never touch a pre-existing snapshot.
		if _, statErr := os.Stat(versionDir); statErr == nil {
			return "", 0, fmt.Errorf("snapshot directory %s already exists", relDir)
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return "", 0, statErr
		}
		_, workStatErr := os.Stat(workDir)
		workDirExisted := workStatErr == nil
		if workStatErr != nil && !errors.Is(workStatErr, os.ErrNotExist) {
			return "", 0, workStatErr
		}
		stageDir, mkTmpErr := os.MkdirTemp(in.Root, ".gallery-*")
		if mkTmpErr != nil {
			return "", 0, mkTmpErr
		}
		ownedSnapshotDir = stageDir
		if err := os.Chmod(stageDir, 0o700); err != nil {
			return "", 0, err
		}
		renameFn := s.osHooks.workSnapshotRename
		if renameFn == nil {
			renameFn = procutil.RenameWithRetry
		}
		for i := range staged {
			st := &staged[i]
			destPath := filepath.Join(stageDir, st.fileName)
			if mvErr := renameFn(st.tmpPath, destPath); mvErr != nil {
				return "", 0, mvErr
			}
			st.tmpPath = ""
		}
		if !workDirExisted {
			if mkErr := os.Mkdir(workDir, 0o700); mkErr != nil {
				if errors.Is(mkErr, os.ErrExist) {
					workDirExisted = true
				} else {
					return "", 0, mkErr
				}
			} else {
				createdWorkDir = workDir
			}
		}
		if mvErr := renameFn(stageDir, versionDir); mvErr != nil {
			return "", 0, mvErr
		}
		// The rename consumed the staging dir; ownership of the cleanup target moves
		// atomically to the version dir until PublishWork commits (or rolls back).
		ownedSnapshotDir = versionDir
		return filepath.ToSlash(filepath.Join(relDir, cover.fileName)), totalSize, nil
	})
	if err != nil {
		if ownedSnapshotDir != "" {
			_ = procutil.RemoveAll(ownedSnapshotDir)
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

// parseWorkItemIndex reads the optional 1-based gallery item selector. Returns 0 when absent.
func parseWorkItemIndex(raw string) (int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || n > maxWorkGalleryItems {
		return 0, fmt.Errorf("invalid item index %q (expected 1..%d)", raw, maxWorkGalleryItems)
	}
	return n, nil
}

// galleryVersionDir derives the immutable snapshot directory (works/<workId>/v<N>) from the
// version manifest, ignoring StorageRelPath's file component.
func galleryVersionDir(workID string, ver store.WorkVersion) string {
	return filepath.ToSlash(filepath.Join(workID, fmt.Sprintf("v%d", ver.Version)))
}

// resolveGalleryItemPath maps a manifest member to a snapshot file strictly through the
// version manifest and procutil.ResolveWithinRoot (never a caller supplied relative path).
func resolveGalleryItemPath(worksRoot, relDir, fileName string) (string, int, error) {
	resolved, err := procutil.ResolveWithinRoot(worksRoot, filepath.ToSlash(filepath.Join(relDir, fileName)), procutil.ResolveRootOptions{RequireExisting: true})
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", http.StatusNotFound, fmt.Errorf("snapshot file %q missing", fileName)
		}
		return "", http.StatusForbidden, errors.New("invalid work snapshot path")
	}
	return resolved, 0, nil
}

// resolveRequestedItem resolves one manifest member of a work version. rawIndex is the
// 0-based positional index used by the desktop download API; raw's 1-based ?item=N selector
// converts via rawIndex = itemIndex-1. A negative index means "no selector": gallery versions
// fall back to the cover (first member) so legacy clients never white-screen, and single-file
// versions keep their StorageRelPath behavior.
func resolveRequestedItem(worksRoot string, work store.Work, ver store.WorkVersion, rawIndex int) (store.WorkImageItem, string, int, error) {
	if len(ver.Items) == 0 {
		if rawIndex >= 1 {
			return store.WorkImageItem{}, "", http.StatusBadRequest, errors.New("single-file work version only has item=1")
		}
		resolved, err := procutil.ResolveWithinRoot(worksRoot, ver.StorageRelPath, procutil.ResolveRootOptions{RequireExisting: true})
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return store.WorkImageItem{}, "", http.StatusNotFound, errors.New("snapshot file missing")
			}
			return store.WorkImageItem{}, "", http.StatusForbidden, errors.New("invalid work snapshot path")
		}
		return store.WorkImageItem{Name: ver.FileName, Mime: ver.MimeType}, resolved, 0, nil
	}
	if rawIndex < 0 {
		rawIndex = 0
	}
	if rawIndex >= len(ver.Items) {
		return store.WorkImageItem{}, "", http.StatusBadRequest,
			fmt.Errorf("gallery item index %d out of range (1..%d)", rawIndex+1, len(ver.Items))
	}
	target := ver.Items[rawIndex]
	resolved, status, err := resolveGalleryItemPath(worksRoot, galleryVersionDir(work.ID, ver), galleryItemFileName(rawIndex, target.Name))
	return target, resolved, status, err
}

// galleryZipEntry is a pre-flighted gallery member opened before any response bytes are written.
type galleryZipEntry struct {
	file *os.File
	info os.FileInfo
	item store.WorkImageItem
}

// openGalleryZipEntries resolves, opens and manifest-checks every gallery member up front so a
// missing/truncated snapshot fails before a ZIP (HTTP or file) is started. Callers own closing
// the returned files.
func openGalleryZipEntries(worksRoot string, work store.Work, ver store.WorkVersion) ([]galleryZipEntry, int, error) {
	items := ver.Items
	entries := make([]galleryZipEntry, 0, len(items))
	closeAll := func() {
		for i := range entries {
			_ = entries[i].file.Close()
		}
	}
	for i, item := range items {
		path, status, resolveErr := resolveGalleryItemPath(worksRoot, galleryVersionDir(work.ID, ver), galleryItemFileName(i, item.Name))
		if resolveErr != nil {
			closeAll()
			return nil, status, resolveErr
		}
		f, openErr := os.Open(path)
		if openErr != nil {
			closeAll()
			if errors.Is(openErr, os.ErrNotExist) {
				return nil, http.StatusNotFound, fmt.Errorf("snapshot file %q missing", item.Name)
			}
			return nil, http.StatusInternalServerError, errors.New("failed to read snapshot file")
		}
		info, statErr := f.Stat()
		if statErr != nil || !info.Mode().IsRegular() {
			_ = f.Close()
			closeAll()
			return nil, http.StatusNotFound, fmt.Errorf("snapshot file %q unavailable", item.Name)
		}
		if info.Size() != item.Size {
			_ = f.Close()
			closeAll()
			return nil, http.StatusInternalServerError,
				fmt.Errorf("snapshot file %q size %d does not match manifest size %d", item.Name, info.Size(), item.Size)
		}
		entries = append(entries, galleryZipEntry{file: f, info: info, item: item})
	}
	return entries, 0, nil
}

// galleryZipArchiveName derives the download archive name from the version's cover file name.
func galleryZipArchiveName(ver store.WorkVersion) string {
	archiveName := sanitizeWorkFileName(ver.FileName)
	archiveName = strings.TrimSuffix(archiveName, filepath.Ext(archiveName))
	if archiveName == "" || archiveName == "work.bin" {
		archiveName = "gallery"
	}
	return archiveName + ".zip"
}

// writeGalleryZip streams the pre-flighted gallery entries into w as a stored-method ZIP.
// It returns an error (without writing a central directory) when the context is cancelled,
// a member read fails, or the copied size drifts from the manifest.
func writeGalleryZip(w io.Writer, ctx context.Context, entries []galleryZipEntry) error {
	zw := zip.NewWriter(w)
	for i := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		entry := &entries[i]
		header := &zip.FileHeader{Name: galleryItemFileName(i, entry.item.Name), Method: zip.Store}
		header.Modified = entry.info.ModTime()
		dst, err := zw.CreateHeader(header)
		if err != nil {
			return err
		}
		written, err := io.Copy(dst, entry.file)
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if written != entry.item.Size {
			return fmt.Errorf("snapshot file %q size %d does not match manifest size %d", entry.item.Name, written, entry.item.Size)
		}
	}
	return zw.Close()
}

// serveGalleryZip streams the ordered gallery members as an on-demand ZIP archive.
// Every member is resolved, opened and checked against the manifest size BEFORE any
// response header or ZIP byte is written; once streaming starts any error aborts the
// stream without emitting an error body or a central directory for a partial archive.
func (s *Server) serveGalleryZip(w http.ResponseWriter, r *http.Request, work store.Work, ver store.WorkVersion) {
	worksRoot, err := s.engineWorksRoot()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	entries, status, err := openGalleryZipEntries(worksRoot, work, ver)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	defer func() {
		for i := range entries {
			_ = entries[i].file.Close()
		}
	}()

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
	w.Header().Set("Content-Disposition", attachmentContentDisposition(galleryZipArchiveName(ver)))

	// Never write a central directory for a partial archive; the client observes a truncated stream.
	_ = writeGalleryZip(w, r.Context(), entries)
}

// workVersionItemCount mirrors store's gallery member count projection (0 = single file).
func workVersionItemCount(v store.WorkVersion) int {
	if v.ItemCount > 0 {
		return v.ItemCount
	}
	return len(v.Items)
}

// handlePublishWorkGallery collects the repeated multipart "file" fields in request order,
// then validates/publishes them as one immutable gallery version.
func (s *Server) handlePublishWorkGallery(w http.ResponseWriter, r *http.Request, worksRoot string) {
	headers := r.MultipartForm.File["file"]
	if len(headers) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("missing multipart field 'file'"))
		return
	}
	if len(headers) > maxWorkGalleryItems {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("gallery supports at most %d images", maxWorkGalleryItems))
		return
	}
	files := make([]workUploadFile, 0, len(headers))
	for _, hdr := range headers {
		f, err := hdr.Open()
		if err != nil {
			writeErr(w, http.StatusBadRequest, errors.New("failed to open uploaded file"))
			return
		}
		defer f.Close()
		files = append(files, workUploadFile{FileName: hdr.Filename, File: f})
	}
	silent := strings.TrimSpace(r.FormValue("silent"))
	openInApp := strings.TrimSpace(r.FormValue("open"))
	sourcePath := r.FormValue("sourcePath")
	if relay.IsRemoteTunnel(r.Context()) {
		sourcePath = ""
	}
	result, status, err := s.publishWorkGallery(r.Context(), workPublishInput{
		Root: worksRoot, Files: files, TopicID: r.FormValue("topicId"), AgentID: r.FormValue("agentId"),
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

type workUploadFile struct {
	FileName string
	File     io.Reader
}
