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
	var src io.Reader = body
	if maxBytes > 0 {
		src = io.LimitReader(body, maxBytes+1)
	}
	written, copyErr := io.Copy(io.MultiWriter(f, hasher), src)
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
	if maxBytes > 0 && written > maxBytes {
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

var cgf2BlockBuckets = [...]uint64{1, 2, 4, 8, 16, 32, 64, 128, 256, 321}

// CGF2PaddedBlockCount returns the discrete fixed-block bucket (>= dataBlocks) used by CGF2
// so relays observe only 10 coarse ciphertext sizes for files <= 20 MiB and exact block counts above.
func CGF2PaddedBlockCount(dataBlocks uint64) uint64 {
	if dataBlocks == 0 {
		dataBlocks = 1
	}
	for _, b := range cgf2BlockBuckets {
		if dataBlocks <= b {
			return b
		}
	}
	return dataBlocks
}

// CGF2CipherSize returns the exact CGF2 ciphertext byte length for a plaintext file of
// plainSize bytes (4B magic + padded 64 KiB GCM blocks), or -1 if negative or overflowing.
func CGF2CipherSize(plainSize int64) int64 {
	if plainSize < 0 {
		return -1
	}
	const (
		cgf2BlockCipherBytes = 64 << 10
		cgf2BlockDataCap     = cgf2BlockCipherBytes - 16 - 5
		maxSafePlain         = (1<<62 - 4) / 2
	)
	if plainSize > maxSafePlain {
		return -1
	}
	dataBlocks := uint64(plainSize)/cgf2BlockDataCap + 1
	return 4 + int64(CGF2PaddedBlockCount(dataBlocks))*cgf2BlockCipherBytes
}

// effectiveMaxCipherBytes converts configured plaintext MaxFileBytes (<0 = unlimited,
// 0 = DefaultMaxRoomFileBytes) into the CGF2 ciphertext byte ceiling, respecting global disk cap.
func (rs *RoomStore) effectiveMaxCipherBytes() int64 {
	var limit int64
	switch {
	case rs.opts.MaxFileBytes < 0:
		limit = 0 // unlimited per-file
	case rs.opts.MaxFileBytes == 0:
		limit = CGF2CipherSize(DefaultMaxRoomFileBytes)
	default:
		limit = CGF2CipherSize(rs.opts.MaxFileBytes)
	}
	// Preserve existing room blob-quota cap when MaxFileBytes is at or below the default 20 MiB;
	// custom operators raising MaxFileBytes above MaxBlobQuota can still store single large files
	// (LRU eviction keeps the newly committed blob).
	if limit > 0 && rs.opts.MaxFileBytes >= 0 && rs.opts.MaxFileBytes <= DefaultMaxRoomFileBytes &&
		rs.opts.MaxBlobQuota > 0 && limit > rs.opts.MaxBlobQuota {
		limit = rs.opts.MaxBlobQuota
	}
	if rs.opts.MaxTotalBlobBytes > 0 && (limit <= 0 || limit > rs.opts.MaxTotalBlobBytes) {
		limit = rs.opts.MaxTotalBlobBytes
	}
	return limit
}

// PutFileWithDigest streams an opaque encrypted file blob to disk and verifies expectedSHA256 (when non-empty)
// before committing the file or inserting metadata, leaving zero orphaned blobs or DB rows on mismatch.
func (rs *RoomStore) PutFileWithDigest(ctx context.Context, roomID, uploaderDeviceID string, body io.Reader, expectedSHA256 string) (RoomFileMeta, error) {
	return rs.putRoomFileWithQuota(ctx, roomID, uploaderDeviceID, body, expectedSHA256, nil)
}

func (rs *RoomStore) putRoomFileWithQuota(
	ctx context.Context,
	roomID, uploaderDeviceID string,
	body io.Reader,
	expectedSHA256 string,
	reserveBytes func(written int64) (func(), error),
) (RoomFileMeta, error) {
	if err := validateRoomID(roomID); err != nil {
		return RoomFileMeta{}, err
	}
	members, _, err := rs.ListMembers(ctx, roomID, uploaderDeviceID)
	if err != nil {
		return RoomFileMeta{}, err
	}
	if len(members) < 2 {
		return RoomFileMeta{}, ErrRoomSingleMemberUpload
	}

	rawID, err := RandomBytes(12)
	if err != nil {
		return RoomFileMeta{}, err
	}
	fileID := "rf_" + B64U(rawID)
	limit := rs.effectiveMaxCipherBytes()
	finalPath, written, actualHash, err := writeEncryptedBlob(filepath.Join(rs.blobDir, roomID), fileID, body, limit, expectedSHA256)
	if err != nil {
		return RoomFileMeta{}, err
	}

	var releaseQuota func()
	if reserveBytes != nil {
		rel, qerr := reserveBytes(written)
		if qerr != nil {
			_ = procutil.Remove(finalPath)
			return RoomFileMeta{}, qerr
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
	meta := RoomFileMeta{
		FileID:           fileID,
		RoomID:           roomID,
		UploaderDeviceID: uploaderDeviceID,
		SizeBytes:        written,
		SHA256:           actualHash,
		CreatedAt:        now.Truncate(time.Hour).Format(time.RFC3339),
		ExpiresAt:        now.Add(rs.opts.FileTTL).Format(time.RFC3339),
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		abortUpload()
		return RoomFileMeta{}, err
	}
	defer func() { _ = tx.Rollback() }()

	// Re-verify membership & >=2 members inside transaction (handles concurrent leave/dissolve).
	if _, err := rs.ensureMemberTx(ctx, tx, roomID, uploaderDeviceID); err != nil {
		abortUpload()
		return RoomFileMeta{}, err
	}
	var memberCnt int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE room_id = ?`, roomID).Scan(&memberCnt); err != nil {
		abortUpload()
		return RoomFileMeta{}, err
	}
	if memberCnt < 2 {
		abortUpload()
		return RoomFileMeta{}, ErrRoomSingleMemberUpload
	}
	blobSeq := rs.allocBlobSeqLocked()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room_files (file_id, room_id, uploader_device_id, size_bytes, sha256, blob_seq, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		meta.FileID, meta.RoomID, meta.UploaderDeviceID, meta.SizeBytes, meta.SHA256, blobSeq, meta.CreatedAt, meta.ExpiresAt,
	); err != nil {
		abortUpload()
		return RoomFileMeta{}, err
	}

	evictPaths := rs.pruneFilesLocked(ctx, tx, roomID, now)
	evictPaths = append(evictPaths, rs.pruneGlobalBlobsLocked(ctx, tx, "room", meta.FileID)...)
	if err := tx.Commit(); err != nil {
		abortUpload()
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
		rows, err := tx.QueryContext(ctx, `SELECT file_id, size_bytes FROM room_files WHERE room_id = ? ORDER BY rowid DESC`, roomID)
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

// pruneGlobalBlobsLocked enforces a global disk cap across room_files and peer_files via strict
// monotonic write-order (blob_seq) oldest-first LRU eviction, always preserving the newly committed blob.
func (rs *RoomStore) pruneGlobalBlobsLocked(ctx context.Context, tx *sql.Tx, protectKind, protectFileID string) []string {
	if rs.opts.MaxTotalBlobBytes <= 0 {
		return nil
	}
	type blobRow struct {
		kind    string
		roomID  string
		fileID  string
		size    int64
		blobSeq int64
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT 'room' AS kind, room_id, file_id, size_bytes, blob_seq FROM room_files
		UNION ALL
		SELECT 'peer' AS kind, '' AS room_id, file_id, size_bytes, blob_seq FROM peer_files
		ORDER BY blob_seq DESC
	`)
	if err != nil {
		return nil
	}
	var all []blobRow
	var total int64
	for rows.Next() {
		var r blobRow
		if rows.Scan(&r.kind, &r.roomID, &r.fileID, &r.size, &r.blobSeq) == nil {
			all = append(all, r)
			total += r.size
		}
	}
	rows.Close()
	if total <= rs.opts.MaxTotalBlobBytes {
		return nil
	}
	var toRemove []string
	// Evict oldest writes (tail) first until within global disk cap.
	for i := len(all) - 1; i >= 0 && total > rs.opts.MaxTotalBlobBytes; i-- {
		r := all[i]
		if r.kind == protectKind && r.fileID == protectFileID {
			continue
		}
		if r.kind == "room" {
			_, _ = tx.ExecContext(ctx, `DELETE FROM room_files WHERE file_id = ?`, r.fileID)
			toRemove = append(toRemove, filepath.Join(rs.blobDir, r.roomID, r.fileID+".enc"))
		} else {
			_, _ = tx.ExecContext(ctx, `DELETE FROM peer_files WHERE file_id = ?`, r.fileID)
			toRemove = append(toRemove, filepath.Join(rs.blobDir, peerFilesBlobSubdir, r.fileID+".enc"))
		}
		total -= r.size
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
