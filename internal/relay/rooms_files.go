package relay

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// ErrRoomFileDigestMismatch is returned when an uploaded encrypted blob does not match its signed SHA-256 digest.
var ErrRoomFileDigestMismatch = errors.New("uploaded digest mismatch")

// PutFile streams an opaque encrypted file blob to disk under per-file and per-room LRU quotas.
func (rs *RoomStore) PutFile(ctx context.Context, roomID, uploaderDeviceID string, body io.Reader) (RoomFileMeta, error) {
	return rs.PutFileWithDigest(ctx, roomID, uploaderDeviceID, body, "")
}

func writeEncryptedBlob(dir, fileID string, body io.Reader, maxBytes int64, expectedSHA256 string) (string, int64, string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", 0, "", err
	}
	tmpPath := filepath.Join(dir, "."+fileID+".tmp")
	finalPath := filepath.Join(dir, fileID+".enc")

	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", 0, "", err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(body, maxBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		_ = procutil.Remove(tmpPath)
		return "", 0, "", copyErr
	}
	if closeErr != nil {
		_ = procutil.Remove(tmpPath)
		return "", 0, "", closeErr
	}
	if written == 0 {
		_ = procutil.Remove(tmpPath)
		return "", 0, "", errors.New("empty file payload")
	}
	if written > maxBytes {
		_ = procutil.Remove(tmpPath)
		return "", 0, "", ErrRoomFileTooLarge
	}
	actualHash := hex.EncodeToString(hasher.Sum(nil))
	if exp := strings.TrimSpace(expectedSHA256); exp != "" && !strings.EqualFold(exp, actualHash) {
		_ = procutil.Remove(tmpPath)
		return "", 0, "", ErrRoomFileDigestMismatch
	}
	if err := procutil.RenameWithRetry(tmpPath, finalPath); err != nil {
		_ = procutil.Remove(tmpPath)
		return "", 0, "", err
	}
	return finalPath, written, actualHash, nil
}

// PutFileWithDigest streams an opaque encrypted file blob to disk and verifies expectedSHA256 (when non-empty)
// before committing the file or inserting metadata, leaving zero orphaned blobs or DB rows on mismatch.
func (rs *RoomStore) PutFileWithDigest(ctx context.Context, roomID, uploaderDeviceID string, body io.Reader, expectedSHA256 string) (RoomFileMeta, error) {
	if err := validateRoomID(roomID); err != nil {
		return RoomFileMeta{}, err
	}
	if _, err := rs.ListMembers(ctx, roomID, uploaderDeviceID); err != nil {
		return RoomFileMeta{}, err
	}

	rawID, err := RandomBytes(12)
	if err != nil {
		return RoomFileMeta{}, err
	}
	fileID := "rf_" + B64U(rawID)
	finalPath, written, actualHash, err := writeEncryptedBlob(filepath.Join(rs.blobDir, roomID), fileID, body, rs.opts.MaxFileBytes, expectedSHA256)
	if err != nil {
		return RoomFileMeta{}, err
	}

	now := time.Now().UTC()
	meta := RoomFileMeta{
		FileID:           fileID,
		RoomID:           roomID,
		UploaderDeviceID: uploaderDeviceID,
		SizeBytes:        written,
		SHA256:           actualHash,
		CreatedAt:        now.Format(time.RFC3339),
		ExpiresAt:        now.Add(rs.opts.FileTTL).Format(time.RFC3339),
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		_ = procutil.Remove(finalPath)
		return RoomFileMeta{}, err
	}
	defer func() { _ = tx.Rollback() }()

	// Re-verify membership inside transaction (handles concurrent leave/dissolve).
	if _, err := rs.ensureMemberTx(ctx, tx, roomID, uploaderDeviceID); err != nil {
		_ = procutil.Remove(finalPath)
		return RoomFileMeta{}, err
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room_files (file_id, room_id, uploader_device_id, size_bytes, sha256, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		meta.FileID, meta.RoomID, meta.UploaderDeviceID, meta.SizeBytes, meta.SHA256, meta.CreatedAt, meta.ExpiresAt,
	); err != nil {
		_ = procutil.Remove(finalPath)
		return RoomFileMeta{}, err
	}

	evictPaths := rs.pruneFilesLocked(ctx, tx, roomID, now)
	if err := tx.Commit(); err != nil {
		_ = procutil.Remove(finalPath)
		return RoomFileMeta{}, err
	}
	for _, p := range evictPaths {
		_ = procutil.Remove(p)
	}
	return meta, nil
}

func (rs *RoomStore) pruneFilesLocked(ctx context.Context, tx *sql.Tx, roomID string, now time.Time) []string {
	var toRemove []string
	nowStr := now.Format(time.RFC3339)

	if rows, err := tx.QueryContext(ctx, `SELECT file_id FROM room_files WHERE room_id = ? AND expires_at < ?`, roomID, nowStr); err == nil {
		var expired []string
		for rows.Next() {
			var fid string
			if rows.Scan(&fid) == nil {
				expired = append(expired, fid)
			}
		}
		rows.Close()
		for _, fid := range expired {
			_, _ = tx.ExecContext(ctx, `DELETE FROM room_files WHERE file_id = ?`, fid)
			toRemove = append(toRemove, filepath.Join(rs.blobDir, roomID, fid+".enc"))
		}
	}

	if rs.opts.MaxBlobQuota > 0 {
		rows, err := tx.QueryContext(ctx, `SELECT file_id, size_bytes FROM room_files WHERE room_id = ? ORDER BY created_at DESC, rowid DESC`, roomID)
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
				_, _ = tx.ExecContext(ctx, `DELETE FROM room_files WHERE file_id = ?`, fid)
				toRemove = append(toRemove, filepath.Join(rs.blobDir, roomID, fid+".enc"))
			}
		}
	}
	return toRemove
}

// OpenFile validates membership, expiration, and opens the encrypted blob for streaming download.
func (rs *RoomStore) OpenFile(ctx context.Context, roomID, fileID, requesterDeviceID string) (*os.File, RoomFileMeta, error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, RoomFileMeta{}, err
	}
	if !reSafeRoomIdentifier.MatchString(strings.TrimSpace(fileID)) {
		return nil, RoomFileMeta{}, ErrRoomFileNotFound
	}

	rs.mu.Lock()
	var meta RoomFileMeta
	err := func() error {
		tx, err := rs.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := rs.ensureMemberTx(ctx, tx, roomID, requesterDeviceID); err != nil {
			return err
		}
		err = tx.QueryRowContext(ctx,
			`SELECT file_id, room_id, uploader_device_id, size_bytes, sha256, created_at, expires_at FROM room_files WHERE room_id = ? AND file_id = ?`,
			roomID, fileID,
		).Scan(&meta.FileID, &meta.RoomID, &meta.UploaderDeviceID, &meta.SizeBytes, &meta.SHA256, &meta.CreatedAt, &meta.ExpiresAt)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrRoomFileNotFound
		}
		return err
	}()
	rs.mu.Unlock()
	if err != nil {
		return nil, RoomFileMeta{}, err
	}

	if exp, perr := time.Parse(time.RFC3339, meta.ExpiresAt); perr == nil && time.Now().UTC().After(exp) {
		return nil, RoomFileMeta{}, ErrRoomFileNotFound
	}
	blobPath := filepath.Join(rs.blobDir, roomID, fileID+".enc")
	f, err := os.Open(blobPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, RoomFileMeta{}, ErrRoomFileNotFound
		}
		return nil, RoomFileMeta{}, err
	}
	return f, meta, nil
}
