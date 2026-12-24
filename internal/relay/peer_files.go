package relay

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	// 20 MiB of plaintext plus the 4-byte header and 321 framed chunks
	// (5 bytes of framing and 16 bytes of GCM overhead, including the terminator).
	MaxPeerCipherBytes      = DefaultMaxRoomFileBytes + 4 + 321*21
	HeaderPeerFileSender    = "X-Clowder-Uploader"
	HeaderPeerFileRecipient = "X-Clowder-Recipient"
	peerFilesBlobSubdir     = "peer_files"
)

// PutPeerFileWithDigest streams an opaque encrypted 1v1 peer file blob to disk under
// per-file and per-uploader LRU quotas, verifying expectedSHA256 before committing.
func (rs *RoomStore) PutPeerFileWithDigest(ctx context.Context, uploaderDeviceID, recipientDeviceID string, body io.Reader, expectedSHA256 string) (PeerFileMeta, error) {
	uploaderDeviceID = strings.ToLower(strings.TrimSpace(uploaderDeviceID))
	recipientDeviceID = strings.ToLower(strings.TrimSpace(recipientDeviceID))
	if !rePeerDeviceIDHex.MatchString(uploaderDeviceID) {
		return PeerFileMeta{}, errors.New("invalid uploader deviceId")
	}
	if !rePeerDeviceIDHex.MatchString(recipientDeviceID) {
		return PeerFileMeta{}, errors.New("invalid recipient deviceId")
	}

	rawID, err := RandomBytes(12)
	if err != nil {
		return PeerFileMeta{}, err
	}
	fileID := "pf_" + B64U(rawID)
	limit := rs.opts.MaxFileBytes
	if limit == DefaultMaxRoomFileBytes {
		limit = MaxPeerCipherBytes
	}
	if rs.opts.MaxBlobQuota > 0 && limit > rs.opts.MaxBlobQuota {
		limit = rs.opts.MaxBlobQuota
	}
	finalPath, written, actualHash, err := writeEncryptedBlob(filepath.Join(rs.blobDir, peerFilesBlobSubdir), fileID, body, limit, expectedSHA256)
	if err != nil {
		return PeerFileMeta{}, err
	}

	now := time.Now().UTC()
	meta := PeerFileMeta{
		FileID:            fileID,
		UploaderDeviceID:  uploaderDeviceID,
		RecipientDeviceID: recipientDeviceID,
		SizeBytes:         written,
		SHA256:            actualHash,
		CreatedAt:         now.Format(time.RFC3339),
		ExpiresAt:         now.Add(rs.opts.FileTTL + time.Second - time.Nanosecond).Format(time.RFC3339),
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		_ = procutil.Remove(finalPath)
		return PeerFileMeta{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO peer_files (file_id, uploader_device_id, recipient_device_id, size_bytes, sha256, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		meta.FileID, meta.UploaderDeviceID, meta.RecipientDeviceID, meta.SizeBytes, meta.SHA256, meta.CreatedAt, meta.ExpiresAt,
	); err != nil {
		_ = procutil.Remove(finalPath)
		return PeerFileMeta{}, err
	}

	evictPaths := rs.prunePeerFilesLocked(ctx, tx, uploaderDeviceID)
	if err := tx.Commit(); err != nil {
		_ = procutil.Remove(finalPath)
		return PeerFileMeta{}, err
	}
	for _, p := range evictPaths {
		_ = procutil.Remove(p)
	}
	return meta, nil
}

// Expiration must reclaim disk even when no other uploads arrive.
func (rs *RoomStore) expirePeerFiles() {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if rs.peerExpiry == nil {
		return
	}
	defer rs.peerExpiry.Reset(min(time.Hour, rs.opts.FileTTL))
	rows, err := rs.db.Query("DELETE FROM peer_files WHERE expires_at <= ? RETURNING file_id", nowUTC())
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var fid string
		if rows.Scan(&fid) == nil {
			_ = procutil.Remove(filepath.Join(rs.blobDir, peerFilesBlobSubdir, fid+".enc"))
		}
	}
}

func (rs *RoomStore) prunePeerFilesLocked(ctx context.Context, tx *sql.Tx, uploaderDeviceID string) []string {
	var toRemove []string
	peerBlobDir := filepath.Join(rs.blobDir, peerFilesBlobSubdir)
	if rs.opts.MaxBlobQuota > 0 {
		rows, err := tx.QueryContext(ctx,
			`SELECT file_id, size_bytes FROM peer_files WHERE uploader_device_id = ? ORDER BY created_at DESC, rowid DESC`,
			uploaderDeviceID,
		)
		if err == nil {
			var total int64
			var over []string
			for rows.Next() {
				var fid string
				var sz int64
				if rows.Scan(&fid, &sz) == nil {
					if total+sz > rs.opts.MaxBlobQuota && total > 0 {
						over = append(over, fid)
					} else {
						total += sz
					}
				}
			}
			rows.Close()
			for _, fid := range over {
				_, _ = tx.ExecContext(ctx, `DELETE FROM peer_files WHERE file_id = ?`, fid)
				toRemove = append(toRemove, filepath.Join(peerBlobDir, fid+".enc"))
			}
		}
	}
	return toRemove
}

// OpenPeerFile verifies that requesterDeviceID is either the uploader or designated recipient,
// checks expiration, and opens the encrypted blob for streaming download.
func (rs *RoomStore) OpenPeerFile(ctx context.Context, fileID, requesterDeviceID string) (*os.File, PeerFileMeta, error) {
	fileID = strings.TrimSpace(fileID)
	requesterDeviceID = strings.ToLower(strings.TrimSpace(requesterDeviceID))
	if !reSafeRoomIdentifier.MatchString(fileID) {
		return nil, PeerFileMeta{}, ErrRoomFileNotFound
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()
	var meta PeerFileMeta
	err := rs.db.QueryRowContext(ctx,
		`SELECT file_id, uploader_device_id, recipient_device_id, size_bytes, sha256, created_at, expires_at FROM peer_files WHERE file_id = ?`,
		fileID,
	).Scan(&meta.FileID, &meta.UploaderDeviceID, &meta.RecipientDeviceID, &meta.SizeBytes, &meta.SHA256, &meta.CreatedAt, &meta.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, PeerFileMeta{}, ErrRoomFileNotFound
	}
	if err != nil {
		return nil, PeerFileMeta{}, err
	}
	if requesterDeviceID != meta.UploaderDeviceID && requesterDeviceID != meta.RecipientDeviceID {
		return nil, PeerFileMeta{}, ErrRoomForbidden
	}
	if exp, perr := time.Parse(time.RFC3339, meta.ExpiresAt); perr == nil && time.Now().UTC().After(exp) {
		return nil, PeerFileMeta{}, ErrRoomFileNotFound
	}
	blobPath := filepath.Join(rs.blobDir, peerFilesBlobSubdir, fileID+".enc")
	f, err := os.Open(blobPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, PeerFileMeta{}, ErrRoomFileNotFound
		}
		return nil, PeerFileMeta{}, err
	}
	return f, meta, nil
}

func (h *Hub) registerPeerFileRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /relay/peer-files", h.handlePeerFileUpload)
	mux.HandleFunc("GET /relay/peer-files/{fileId}", h.handlePeerFileDownload)
}

func (h *Hub) handlePeerFileUpload(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	bodyHash := strings.TrimSpace(r.Header.Get(HeaderRoomBodyHash))
	if !isValidSHA256Hex(bodyHash) {
		http.Error(w, "missing or invalid X-Clowder-Body-Sha256 header", http.StatusBadRequest)
		return
	}
	recipient := strings.ToLower(strings.TrimSpace(r.Header.Get(HeaderPeerFileRecipient)))
	if !rePeerDeviceIDHex.MatchString(recipient) {
		http.Error(w, "missing or invalid X-Clowder-Recipient header", http.StatusBadRequest)
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, bodyHash)
	if !ok {
		http.Error(w, msg, st)
		return
	}
	meta, err := rs.PutPeerFileWithDigest(r.Context(), devID, recipient, r.Body, bodyHash)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, meta)
}

func (h *Hub) handlePeerFileDownload(w http.ResponseWriter, r *http.Request) {
	rs := h.requireRooms(w)
	if rs == nil {
		return
	}
	devID, _, ok, st, msg := h.authenticateRoomRequest(r, "")
	if !ok {
		http.Error(w, msg, st)
		return
	}
	fileID := strings.TrimSpace(r.PathValue("fileId"))
	f, meta, err := rs.OpenPeerFile(r.Context(), fileID, devID)
	if err != nil {
		writeRoomError(w, err)
		return
	}
	defer f.Close()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(meta.SizeBytes, 10))
	w.Header().Set("X-Clowder-File-Sha256", meta.SHA256)
	w.Header().Set(HeaderPeerFileSender, meta.UploaderDeviceID)
	w.Header().Set(HeaderPeerFileRecipient, meta.RecipientDeviceID)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
}
