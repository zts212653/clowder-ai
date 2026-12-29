package relay

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const defaultRoomMsgDedupTTL = 24 * time.Hour

// AppendMessage verifies membership, deduplicates by msgID (including recently burned messages),
// assigns the next monotonic seq, and applies rolling retention. When hideSender is true AND every
// current member supports protocol v2+, sender_device_id is omitted from storage and broadcasts.
// When allowedMembers is non-empty, the append fails closed with ErrRoomMembersChanged if any
// current room member is outside the allowed set inside the same transaction.
func (rs *RoomStore) AppendMessage(ctx context.Context, roomID, senderDeviceID, msgID string, epoch int, ciphertext string, hideSender bool, allowedMembers ...string) (RoomMessageRecord, []RoomMemberRecord, bool, error) {
	if err := validateRoomID(roomID); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	msgID = strings.TrimSpace(msgID)
	if msgID == "" || len(msgID) > 96 {
		return RoomMessageRecord{}, nil, false, errors.New("invalid msgId")
	}
	ciphertext = strings.TrimSpace(ciphertext)
	if ciphertext == "" || len(ciphertext) > 128<<10 {
		return RoomMessageRecord{}, nil, false, errors.New("invalid ciphertext size")
	}
	if epoch <= 0 {
		epoch = 1
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, senderDeviceID); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}

	if len(allowedMembers) > 0 {
		allowedSet := make(map[string]struct{}, len(allowedMembers)+1)
		allowedSet[senderDeviceID] = struct{}{}
		for _, id := range allowedMembers {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				allowedSet[trimmed] = struct{}{}
			}
		}
		currentMembers, merr := rs.listMembersTx(ctx, tx, roomID)
		if merr != nil {
			return RoomMessageRecord{}, nil, false, merr
		}
		for _, cm := range currentMembers {
			if _, ok := allowedSet[cm.DeviceID]; !ok {
				return RoomMessageRecord{}, nil, false, ErrRoomMembersChanged
			}
		}
	}

	// Idempotent deduplication by (room_id, msg_id) against active messages.
	var existing RoomMessageRecord
	err = tx.QueryRowContext(ctx,
		`SELECT room_id, seq, msg_id, sender_device_id, epoch, ciphertext, created_at FROM room_messages WHERE room_id = ? AND msg_id = ?`,
		roomID, msgID,
	).Scan(&existing.RoomID, &existing.Seq, &existing.MsgID, &existing.SenderDeviceID, &existing.Epoch, &existing.Ciphertext, &existing.CreatedAt)
	if err == nil {
		members, merr := rs.listMembersTx(ctx, tx, roomID)
		if merr != nil {
			return RoomMessageRecord{}, nil, false, merr
		}
		return existing, members, false, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return RoomMessageRecord{}, nil, false, err
	}

	// Idempotent deduplication against recently burned messages so retries never assign a new seq.
	var dedupSeq int64
	err = tx.QueryRowContext(ctx,
		`SELECT seq FROM room_msg_dedup WHERE room_id = ? AND msg_id = ? AND expires_at > ?`,
		roomID, msgID, nowUTC(),
	).Scan(&dedupSeq)
	if err == nil {
		members, merr := rs.listMembersTx(ctx, tx, roomID)
		if merr != nil {
			return RoomMessageRecord{}, nil, false, merr
		}
		return RoomMessageRecord{
			RoomID:    roomID,
			Seq:       dedupSeq,
			MsgID:     msgID,
			Epoch:     epoch,
			CreatedAt: nowUTCHour(),
		}, members, false, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return RoomMessageRecord{}, nil, false, err
	}

	var lastSeq int64
	if err := tx.QueryRowContext(ctx, `
		SELECT MAX(r.last_seq, COALESCE((SELECT MAX(seq) FROM room_messages WHERE room_id = r.room_id), 0))
		FROM rooms r
		WHERE r.room_id = ?
	`, roomID).Scan(&lastSeq); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	nextSeq := lastSeq + 1
	now := nowUTCHour()

	// Only omit outer sender_device_id when every current room member supports protocol v2+,
	// preserving seamless interop with legacy v1 clients in mixed rooms.
	storedSender := senderDeviceID
	if hideSender {
		var minProto int
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MIN(proto_ver), 1) FROM room_members WHERE room_id = ?`, roomID).Scan(&minProto); err == nil && minProto >= 2 {
			storedSender = ""
		}
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room_messages (room_id, seq, msg_id, sender_device_id, epoch, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		roomID, nextSeq, msgID, storedSender, epoch, ciphertext, now,
	); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	dedupExp := time.Now().UTC().Add(defaultRoomMsgDedupTTL).Format(time.RFC3339)
	_, _ = tx.ExecContext(ctx,
		`INSERT OR REPLACE INTO room_msg_dedup (room_id, msg_id, seq, expires_at) VALUES (?, ?, ?, ?)`,
		roomID, msgID, nextSeq, dedupExp,
	)
	_, _ = tx.ExecContext(ctx, `UPDATE rooms SET last_seq = ?, updated_at = ? WHERE room_id = ?`, nextSeq, now, roomID)
	// Advance sender's sync watermark only if contiguous so unsynced earlier messages are never skipped.
	_, _ = tx.ExecContext(ctx,
		`UPDATE room_members SET synced_seq = ? WHERE room_id = ? AND device_id = ? AND synced_seq = ?`,
		nextSeq, roomID, senderDeviceID, nextSeq-1,
	)

	// Rolling retention by max message count & TTL
	if rs.opts.MaxMessages > 0 && nextSeq > int64(rs.opts.MaxMessages) {
		cutoffSeq := nextSeq - int64(rs.opts.MaxMessages)
		_, _ = tx.ExecContext(ctx, `DELETE FROM room_messages WHERE room_id = ? AND seq <= ?`, roomID, cutoffSeq)
	}
	if rs.opts.MessageTTL > 0 {
		cutoffTime := time.Now().UTC().Add(-rs.opts.MessageTTL).Format(time.RFC3339)
		_, _ = tx.ExecContext(ctx, `DELETE FROM room_messages WHERE room_id = ? AND created_at < ?`, roomID, cutoffTime)
	}

	members, err := rs.listMembersTx(ctx, tx, roomID)
	if err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	rec := RoomMessageRecord{
		RoomID:         roomID,
		Seq:            nextSeq,
		MsgID:          msgID,
		SenderDeviceID: storedSender,
		Epoch:          epoch,
		Ciphertext:     ciphertext,
		CreatedAt:      now,
	}
	return rec, members, true, nil
}

// SyncMessages is strictly read-only: it returns messages after afterSeq, current members,
// and the room owner for an authenticated member without mutating sync watermarks or deleting messages.
func (rs *RoomStore) SyncMessages(ctx context.Context, roomID, requesterDeviceID string, afterSeq int64, limit int) ([]RoomMessageRecord, []RoomMemberRecord, string, error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, nil, "", err
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, "", err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, requesterDeviceID); err != nil {
		return nil, nil, "", err
	}
	var joinedSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT joined_seq FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, requesterDeviceID).Scan(&joinedSeq); err != nil {
		return nil, nil, "", err
	}
	effectiveAfter := afterSeq
	if joinedSeq > effectiveAfter {
		effectiveAfter = joinedSeq
	}

	rows, err := tx.QueryContext(ctx, `
		SELECT room_id, seq, msg_id, sender_device_id, epoch, ciphertext, created_at
		FROM room_messages
		WHERE room_id = ? AND seq > ?
		ORDER BY seq ASC
		LIMIT ?
	`, roomID, effectiveAfter, limit)
	if err != nil {
		return nil, nil, "", err
	}
	defer rows.Close()

	msgs := make([]RoomMessageRecord, 0)
	for rows.Next() {
		var m RoomMessageRecord
		if err := rows.Scan(&m.RoomID, &m.Seq, &m.MsgID, &m.SenderDeviceID, &m.Epoch, &m.Ciphertext, &m.CreatedAt); err != nil {
			return nil, nil, "", err
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, "", err
	}
	members, err := rs.listMembersTx(ctx, tx, roomID)
	if err != nil {
		return nil, nil, "", err
	}
	owner, err := rs.resolveRoomOwnerTx(ctx, tx, roomID, false)
	if err != nil {
		return nil, nil, "", err
	}
	return msgs, members, owner, nil
}

// AckMessages records that requesterDeviceID has durably persisted messages up to seq,
// immediately pruning ciphertext messages that every current room member has synced.
func (rs *RoomStore) AckMessages(ctx context.Context, roomID, requesterDeviceID string, seq int64) (int64, error) {
	if err := validateRoomID(roomID); err != nil {
		return 0, err
	}
	if seq < 0 {
		seq = 0
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, requesterDeviceID); err != nil {
		return 0, err
	}
	clamped, err := rs.advanceMemberWatermarkTx(ctx, tx, roomID, requesterDeviceID, seq)
	if err != nil {
		return 0, err
	}
	rs.pruneAckedMessagesTx(ctx, tx, roomID)
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return clamped, nil
}

func (rs *RoomStore) advanceMemberWatermarkTx(ctx context.Context, tx *sql.Tx, roomID, deviceID string, seq int64) (int64, error) {
	var roomLastSeq int64
	if err := tx.QueryRowContext(ctx, `
		SELECT MAX(r.last_seq, COALESCE((SELECT MAX(seq) FROM room_messages WHERE room_id = r.room_id), 0))
		FROM rooms r
		WHERE r.room_id = ?
	`, roomID).Scan(&roomLastSeq); err != nil {
		return 0, err
	}
	clamped := seq
	if clamped > roomLastSeq {
		clamped = roomLastSeq
	}
	if clamped < 0 {
		clamped = 0
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE room_members SET synced_seq = MAX(synced_seq, ?) WHERE room_id = ? AND device_id = ?`,
		clamped, roomID, deviceID,
	); err != nil {
		return 0, err
	}
	var cur int64
	_ = tx.QueryRowContext(ctx, `SELECT synced_seq FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, deviceID).Scan(&cur)
	return cur, nil
}

// pruneAckedMessagesTx physically deletes messages that every current room member has synced
// once the room has at least 2 members (preserving initial bootstrap messages before the first invitee joins).
func (rs *RoomStore) pruneAckedMessagesTx(ctx context.Context, tx *sql.Tx, roomID string) {
	var memberCnt int
	var minSynced int64
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(MIN(synced_seq), 0) FROM room_members WHERE room_id = ?`,
		roomID,
	).Scan(&memberCnt, &minSynced); err != nil {
		return
	}
	if memberCnt < 2 || minSynced <= 0 {
		return
	}
	_, _ = tx.ExecContext(ctx, `DELETE FROM room_messages WHERE room_id = ? AND seq <= ?`, roomID, minSynced)
}
