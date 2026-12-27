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
	// 20 MiB of plaintext encrypted in fixed 64 KiB CGF2 blocks (4-byte magic + 321 * 65536 bytes).
	// This also comfortably covers legacy CGF1 streams (20 MiB + 4 + 321*21).
	MaxPeerCipherBytes      = 4 + 321*(64<<10)
	HeaderPeerFileSender    = "X-Clowder-Uploader"
	HeaderPeerFileRecipient = "X-Clowder-Recipient"
	peerFilesBlobSubdir     = "peer_files"
)

// PutPeerFileWithDigest streams an opaque encrypted 1v1 peer file blob to disk under
// per-file and per-uploader LRU quotas, verifying expectedSHA256 before committing.
func (rs *RoomStore) PutPeerFileWithDigest(ctx context.Context, uploaderDeviceID, recipientDeviceID string, body io.Reader, expectedSHA256 string) (PeerFileMeta, error) {
	return rs.putPeerFileWithQuota(ctx, uploaderDeviceID, recipientDeviceID, body, expectedSHA256, nil)
}

func (rs *RoomStore) putPeerFileWithQuota(
	ctx context.Context,
	uploaderDeviceID, recipientDeviceID string,
	body io.Reader,
	expectedSHA256 string,
	reserveBytes func(written int64) (func(), error),
) (PeerFileMeta, error) {
	uploaderDeviceID = strings.ToLower(strings.TrimSpace(uploaderDeviceID))
	recipientDeviceID = strings.ToLower(strings.TrimSpace(recipientDeviceID))
	if !rePeerDeviceIDHex.MatchString(uploaderDeviceID) {
		return PeerFileMeta{}, errors.New("invalid uploader deviceId")
	}
	if !rePeerDeviceIDHex.MatchString(recipientDeviceID) {
		return PeerFileMeta{}, errors.New("invalid recipient deviceId")
	}
	if uploaderDeviceID == recipientDeviceID {
		return PeerFileMeta{}, ErrPeerFileSelfUpload
	}
	// Pre-check that the recipient device is a real registered peer before accepting upload bytes.
	if !rs.hasPeerDirectoryEntry(ctx, recipientDeviceID) {
		return PeerFileMeta{}, ErrPeerFileRecipientUnknown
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
	if rs.opts.MaxTotalBlobBytes > 0 && limit > rs.opts.MaxTotalBlobBytes {
		limit = rs.opts.MaxTotalBlobBytes
	}
	finalPath, written, actualHash, err := writeEncryptedBlob(filepath.Join(rs.blobDir, peerFilesBlobSubdir), fileID, body, limit, expectedSHA256)
	if err != nil {
		return PeerFileMeta{}, err
	}

	var releaseQuota func()
	if reserveBytes != nil {
		rel, qerr := reserveBytes(written)
		if qerr != nil {
			_ = procutil.Remove(finalPath)
			return PeerFileMeta{}, qerr
		}
		releaseQuota = rel
	}
	abortUpload := func() {
		if releaseQuota != nil {
			releaseQuota()
		}
		_ = procutil.Remove(finalPath)
	}

	now := time.Now().UTC()
	ttl := rs.opts.PeerFileTTL
	if ttl <= 0 {
		ttl = DefaultPeerFileTTL
	}
	meta := PeerFileMeta{
		FileID:            fileID,
		UploaderDeviceID:  uploaderDeviceID,
		RecipientDeviceID: recipientDeviceID,
		SizeBytes:         written,
		SHA256:            actualHash,
		CreatedAt:         now.Truncate(time.Hour).Format(time.RFC3339),
		ExpiresAt:         now.Add(ttl + time.Second - time.Nanosecond).Format(time.RFC3339),
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		abortUpload()
		return PeerFileMeta{}, err
	}
	defer func() { _ = tx.Rollback() }()

	blobSeq := rs.allocBlobSeqLocked()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO peer_files (file_id, uploader_device_id, recipient_device_id, size_bytes, sha256, blob_seq, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		meta.FileID, meta.UploaderDeviceID, meta.RecipientDeviceID, meta.SizeBytes, meta.SHA256, blobSeq, meta.CreatedAt, meta.ExpiresAt,
	); err != nil {
		abortUpload()
		return PeerFileMeta{}, err
	}

	evictPaths := rs.prunePeerFilesLocked(ctx, tx, uploaderDeviceID)
	evictPaths = append(evictPaths, rs.pruneGlobalBlobsLocked(ctx, tx, "peer", meta.FileID)...)
	if err := tx.Commit(); err != nil {
		abortUpload()
		return PeerFileMeta{}, err
	}
	for _, p := range evictPaths {
		_ = procutil.Remove(p)
	}
	return meta, nil
}

func (rs *RoomStore) hasPeerDirectoryEntry(ctx context.Context, deviceID string) bool {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	var exists int
	err := rs.db.QueryRowContext(ctx, `SELECT 1 FROM peer_directory WHERE device_id = ?`, deviceID).Scan(&exists)
	return err == nil && exists == 1
}

// expireAll reclaims expired peer files, room files, room messages, and mailbox entries on disk
// even when no new traffic arrives.
func (rs *RoomStore) expireAll() {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if rs.peerExpiry == nil {
		return
	}
	defer rs.peerExpiry.Reset(rs.expiryInterval())
	rs.expireAllLocked()
}

// expirePeerFiles retains the legacy test helper entry point while executing the unified expiry sweep.
func (rs *RoomStore) expirePeerFiles() {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	rs.expireAllLocked()
}

func (rs *RoomStore) expireAllLocked() {
	now := nowUTC()
	if rows, err := rs.db.Query("DELETE FROM peer_files WHERE expires_at <= ? RETURNING file_id", now); err == nil {
		for rows.Next() {
			var fid string
			if rows.Scan(&fid) == nil {
				_ = procutil.Remove(filepath.Join(rs.blobDir, peerFilesBlobSubdir, fid+".enc"))
			}
		}
		rows.Close()
	}
	if rows, err := rs.db.Query("DELETE FROM room_files WHERE expires_at <= ? RETURNING room_id, file_id", now); err == nil {
		for rows.Next() {
			var rid, fid string
			if rows.Scan(&rid, &fid) == nil {
				_ = procutil.Remove(filepath.Join(rs.blobDir, rid, fid+".enc"))
			}
		}
		rows.Close()
	}
	if rs.opts.MessageTTL > 0 {
		cutoff := time.Now().UTC().Add(-rs.opts.MessageTTL).Format(time.RFC3339)
		_, _ = rs.db.Exec("DELETE FROM room_messages WHERE created_at < ?", cutoff)
	}
	_, _ = rs.db.Exec("DELETE FROM peer_mailbox WHERE expires_at <= ?", now)
	_, _ = rs.db.Exec("DELETE FROM blind_invites WHERE expires_at <= ?", now)
	_, _ = rs.db.Exec("DELETE FROM room_msg_dedup WHERE expires_at <= ?", now)
}

func (rs *RoomStore) prunePeerFilesLocked(ctx context.Context, tx *sql.Tx, uploaderDeviceID string) []string {
	var toRemove []string
	peerBlobDir := filepath.Join(rs.blobDir, peerFilesBlobSubdir)
	if rs.opts.MaxBlobQuota > 0 {
		rows, err := tx.QueryContext(ctx,
			`SELECT file_id, size_bytes FROM peer_files WHERE uploader_device_id = ? ORDER BY rowid DESC`,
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

// OpenPeerFile verifies that requesterDeviceID is the designated recipient (uploaders cannot self-download
// to prevent single-party cloud-drive abuse), checks expiration, and opens the encrypted blob.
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
	if requesterDeviceID != meta.RecipientDeviceID {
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

// DeletePeerFile lets the designated recipient immediately burn a downloaded 1v1 encrypted blob.
func (rs *RoomStore) DeletePeerFile(ctx context.Context, fileID, requesterDeviceID string) error {
	fileID = strings.TrimSpace(fileID)
	requesterDeviceID = strings.ToLower(strings.TrimSpace(requesterDeviceID))
	if !reSafeRoomIdentifier.MatchString(fileID) {
		return ErrRoomFileNotFound
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	var recipient string
	err := rs.db.QueryRowContext(ctx, `SELECT recipient_device_id FROM peer_files WHERE file_id = ?`, fileID).Scan(&recipient)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrRoomFileNotFound
	}
	if err != nil {
		return err
	}
	if requesterDeviceID != recipient {
		return ErrRoomForbidden
	}
	if _, err := rs.db.ExecContext(ctx, `DELETE FROM peer_files WHERE file_id = ?`, fileID); err != nil {
		return err
	}
	_ = procutil.Remove(filepath.Join(rs.blobDir, peerFilesBlobSubdir, fileID+".enc"))
	return nil
}

func (h *Hub) registerPeerFileRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /relay/peer-files", h.handlePeerFileUpload)
	mux.HandleFunc("GET /relay/peer-files/{fileId}", h.handlePeerFileDownload)
	mux.HandleFunc("DELETE /relay/peer-files/{fileId}", h.handlePeerFileDelete)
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
	clientIP := extractClientIP(r)
	if !h.allowFileUploadStart(clientIP, r.ContentLength) {
		http.Error(w, "upload rate or daily quota limit exceeded", http.StatusTooManyRequests)
		return
	}
	meta, err := rs.putPeerFileWithQuota(r.Context(), devID, recipient, r.Body, bodyHash, h.makeUploadByteReserver(clientIP))
	if err != nil {
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusCreated, meta)
}

func (h *Hub) handlePeerFileDelete(w http.ResponseWriter, r *http.Request) {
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
	if err := rs.DeletePeerFile(r.Context(), fileID, devID); err != nil {
		if errors.Is(err, ErrRoomFileNotFound) {
			writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
			return
		}
		writeRoomError(w, err)
		return
	}
	writeRoomJSON(w, http.StatusOK, map[string]any{"ok": true})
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
