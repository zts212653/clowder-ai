package relay

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func (rs *RoomStore) resolveRoomOwnerTx(ctx context.Context, tx *sql.Tx, roomID string, persist bool) (string, error) {
	var owner string
	if err := tx.QueryRowContext(ctx, `SELECT owner_device_id FROM rooms WHERE room_id = ?`, roomID).Scan(&owner); err != nil {
		return "", err
	}
	owner = strings.TrimSpace(owner)
	if owner != "" {
		var exists int
		err := tx.QueryRowContext(ctx, `SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, owner).Scan(&exists)
		if err == nil {
			return owner, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	var fallback string
	err := tx.QueryRowContext(ctx, `SELECT device_id FROM room_members WHERE room_id = ? ORDER BY rowid ASC LIMIT 1`, roomID).Scan(&fallback)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	fallback = strings.TrimSpace(fallback)
	if persist && fallback != "" {
		if _, err := tx.ExecContext(ctx, `UPDATE rooms SET owner_device_id = ? WHERE room_id = ?`, fallback, roomID); err != nil {
			return "", err
		}
	}
	return fallback, nil
}

// LeaveRoom removes deviceID from roomID. If the owner leaves while members remain,
// ownership automatically passes to the earliest remaining member. If the last member leaves,
// the room, its messages, and all encrypted blobs on disk are immediately destroyed.
func (rs *RoomStore) LeaveRoom(ctx context.Context, roomID, deviceID string) (remaining []RoomMemberRecord, ownerDeviceID string, dissolved bool, err error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, "", false, err
	}
	// Keep the connection through RemoveAll: a new room can reuse the same ID.
	conn, err := rs.db.Conn(ctx)
	if err != nil {
		return nil, "", false, err
	}
	defer conn.Close()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, "", false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, deviceID); err != nil {
		return nil, "", false, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, deviceID); err != nil {
		return nil, "", false, err
	}
	var cnt int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE room_id = ?`, roomID).Scan(&cnt); err != nil {
		return nil, "", false, err
	}
	if cnt == 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM rooms WHERE room_id = ?`, roomID); err != nil {
			return nil, "", false, err
		}
		dissolved = true
	} else {
		ownerDeviceID, err = rs.resolveRoomOwnerTx(ctx, tx, roomID, true)
		if err != nil {
			return nil, "", false, err
		}
		_, _ = tx.ExecContext(ctx, `UPDATE rooms SET updated_at = ? WHERE room_id = ?`, nowUTCHour(), roomID)
		rs.pruneAckedMessagesTx(ctx, tx, roomID)
		remaining, err = rs.listMembersTx(ctx, tx, roomID)
		if err != nil {
			return nil, "", false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, "", false, err
	}
	if dissolved {
		_ = procutil.RemoveAll(filepath.Join(rs.blobDir, roomID))
	}
	return remaining, ownerDeviceID, dissolved, nil
}

// RemoveMember allows the current room owner to remove another member from the room,
// immediately pruning messages now synced by all remaining members.
func (rs *RoomStore) RemoveMember(ctx context.Context, roomID, actorDeviceID, targetDeviceID string) (remaining []RoomMemberRecord, ownerDeviceID string, err error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, "", err
	}
	actorDeviceID = strings.TrimSpace(actorDeviceID)
	targetDeviceID = strings.TrimSpace(targetDeviceID)
	if targetDeviceID == "" {
		return nil, "", ErrRoomMemberNotFound
	}
	if targetDeviceID == actorDeviceID {
		return nil, "", ErrRoomCannotRemoveSelf
	}

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, actorDeviceID); err != nil {
		return nil, "", err
	}
	ownerDeviceID, err = rs.resolveRoomOwnerTx(ctx, tx, roomID, true)
	if err != nil {
		return nil, "", err
	}
	if ownerDeviceID != actorDeviceID {
		return nil, "", ErrRoomOwnerOnly
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, targetDeviceID)
	if err != nil {
		return nil, "", err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return nil, "", ErrRoomMemberNotFound
	}
	_, _ = tx.ExecContext(ctx, `UPDATE rooms SET updated_at = ? WHERE room_id = ?`, nowUTCHour(), roomID)
	rs.pruneAckedMessagesTx(ctx, tx, roomID)
	remaining, err = rs.listMembersTx(ctx, tx, roomID)
	if err != nil {
		return nil, "", err
	}
	if err := tx.Commit(); err != nil {
		return nil, "", err
	}
	return remaining, ownerDeviceID, nil
}

// TransferOwner transfers room ownership from the current owner to another active member.
func (rs *RoomStore) TransferOwner(ctx context.Context, roomID, actorDeviceID, targetDeviceID string) (ownerDeviceID string, members []RoomMemberRecord, err error) {
	if err := validateRoomID(roomID); err != nil {
		return "", nil, err
	}
	actorDeviceID = strings.TrimSpace(actorDeviceID)
	targetDeviceID = strings.TrimSpace(targetDeviceID)
	if targetDeviceID == "" {
		return "", nil, ErrRoomMemberNotFound
	}

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return "", nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, actorDeviceID); err != nil {
		return "", nil, err
	}
	currentOwner, err := rs.resolveRoomOwnerTx(ctx, tx, roomID, true)
	if err != nil {
		return "", nil, err
	}
	if currentOwner != actorDeviceID {
		return "", nil, ErrRoomOwnerOnly
	}
	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, targetDeviceID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
		return "", nil, ErrRoomMemberNotFound
	} else if err != nil {
		return "", nil, err
	}
	if targetDeviceID != currentOwner {
		if _, err := tx.ExecContext(ctx, `UPDATE rooms SET owner_device_id = ?, updated_at = ? WHERE room_id = ?`, targetDeviceID, nowUTCHour(), roomID); err != nil {
			return "", nil, err
		}
	}
	members, err = rs.listMembersTx(ctx, tx, roomID)
	if err != nil {
		return "", nil, err
	}
	if err := tx.Commit(); err != nil {
		return "", nil, err
	}
	return targetDeviceID, members, nil
}
