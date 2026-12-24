package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	_ "modernc.org/sqlite"
)

const (
	DefaultMaxRoomMembers   = 50
	DefaultMaxRoomMessages  = 2000
	DefaultMaxRoomFileBytes = 20 << 20  // 20 MiB per encrypted file
	DefaultMaxRoomBlobQuota = 200 << 20 // 200 MiB total blob quota per room (LRU eviction)
	DefaultRoomFileTTL      = 7 * 24 * time.Hour
	DefaultRoomMessageTTL   = 30 * 24 * time.Hour
)

var (
	ErrRoomNotFound      = errors.New("room not found")
	ErrRoomForbidden     = errors.New("not a member of this room")
	ErrRoomFull          = errors.New("room member limit reached")
	ErrRoomFileTooLarge  = errors.New("file exceeds room limit")
	ErrRoomFileNotFound  = errors.New("room file not found")
	ErrInvalidRoomID     = errors.New("invalid room identifier")
	reSafeRoomIdentifier = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)
)

// RoomStoreOptions tunes retention and quota limits for a relay room store.
type RoomStoreOptions struct {
	MaxMembers   int
	MaxMessages  int
	MaxFileBytes int64
	MaxBlobQuota int64
	FileTTL      time.Duration
	MessageTTL   time.Duration
}

// RoomMemberRecord describes one authenticated peer device inside a room.
type RoomMemberRecord struct {
	DeviceID string `json:"deviceId"`
	SignPub  string `json:"signPub"`
	JoinedAt string `json:"joinedAt"`
}

// RoomSummary describes one room visible to a member device (including optional sealed invite).
type RoomSummary struct {
	RoomID       string             `json:"roomId"`
	Epoch        int                `json:"epoch"`
	LatestSeq    int64              `json:"latestSeq"`
	Members      []RoomMemberRecord `json:"members"`
	SealedInvite string             `json:"sealedInvite,omitempty"`
	UpdatedAt    string             `json:"updatedAt"`
}

// RoomMessageRecord is one opaque E2EE message stored in the relay room hub.
type RoomMessageRecord struct {
	RoomID         string `json:"roomId"`
	Seq            int64  `json:"seq"`
	MsgID          string `json:"msgId"`
	SenderDeviceID string `json:"senderDeviceId"`
	Epoch          int    `json:"epoch"`
	Ciphertext     string `json:"ct"` // b64u opaque ciphertext
	CreatedAt      string `json:"createdAt"`
}

// RoomFileMeta describes one opaque encrypted file blob stored on disk.
type RoomFileMeta struct {
	FileID           string `json:"fileId"`
	RoomID           string `json:"roomId"`
	UploaderDeviceID string `json:"uploaderDeviceId"`
	SizeBytes        int64  `json:"sizeBytes"`
	SHA256           string `json:"sha256"`
	CreatedAt        string `json:"createdAt"`
	ExpiresAt        string `json:"expiresAt"`
}

// PeerFileMeta describes one opaque encrypted 1v1 peer file blob stored on disk.
type PeerFileMeta struct {
	FileID            string `json:"fileId"`
	UploaderDeviceID  string `json:"uploaderDeviceId"`
	RecipientDeviceID string `json:"recipientDeviceId"`
	SizeBytes         int64  `json:"sizeBytes"`
	SHA256            string `json:"sha256"`
	CreatedAt         string `json:"createdAt"`
	ExpiresAt         string `json:"expiresAt"`
}

// RoomStore persists ownerless E2EE group rooms, members, encrypted message streams,
// and TTL-bounded encrypted blob files for `clowder relay`.
type RoomStore struct {
	peerExpiry *time.Timer
	mu         sync.Mutex
	db         *sql.DB
	blobDir    string
	opts       RoomStoreOptions
}

// OpenRoomStore initializes <dir>/rooms.db and <dir>/blobs for encrypted group room storage.
func OpenRoomStore(dir string, opts ...RoomStoreOptions) (*RoomStore, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil, errors.New("empty rooms directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create rooms dir: %w", err)
	}
	blobDir := filepath.Join(dir, "blobs")
	if err := os.MkdirAll(blobDir, 0o700); err != nil {
		return nil, fmt.Errorf("create rooms blob dir: %w", err)
	}

	dbPath := filepath.Join(dir, "rooms.db")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)", filepath.ToSlash(dbPath))
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open rooms db: %w", err)
	}
	db.SetMaxOpenConns(1)

	opt := RoomStoreOptions{
		MaxMembers:   DefaultMaxRoomMembers,
		MaxMessages:  DefaultMaxRoomMessages,
		MaxFileBytes: DefaultMaxRoomFileBytes,
		MaxBlobQuota: DefaultMaxRoomBlobQuota,
		FileTTL:      DefaultRoomFileTTL,
		MessageTTL:   DefaultRoomMessageTTL,
	}
	if len(opts) > 0 {
		o := opts[0]
		if o.MaxMembers > 0 {
			opt.MaxMembers = o.MaxMembers
		}
		if o.MaxMessages > 0 {
			opt.MaxMessages = o.MaxMessages
		}
		if o.MaxFileBytes > 0 {
			opt.MaxFileBytes = o.MaxFileBytes
		}
		if o.MaxBlobQuota > 0 {
			opt.MaxBlobQuota = o.MaxBlobQuota
		}
		if o.FileTTL > 0 {
			opt.FileTTL = o.FileTTL
		}
		if o.MessageTTL > 0 {
			opt.MessageTTL = o.MessageTTL
		}
	}

	rs := &RoomStore{db: db, blobDir: blobDir, opts: opt}
	if err := rs.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	rs.peerExpiry = time.AfterFunc(min(time.Hour, opt.FileTTL), rs.expirePeerFiles)
	return rs, nil
}

// Close closes the underlying SQLite database handle.
func (rs *RoomStore) Close() error {
	if rs == nil || rs.db == nil {
		return nil
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if rs.peerExpiry != nil {
		rs.peerExpiry.Stop()
		rs.peerExpiry = nil
	}
	return rs.db.Close()
}

func (rs *RoomStore) migrate() error {
	schema := `
CREATE TABLE IF NOT EXISTS rooms (
	room_id TEXT PRIMARY KEY,
	epoch INTEGER NOT NULL DEFAULT 1,
	max_members INTEGER NOT NULL DEFAULT 50,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
	room_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	sign_pub TEXT NOT NULL,
	sealed_invite TEXT NOT NULL DEFAULT '',
	joined_at TEXT NOT NULL,
	PRIMARY KEY (room_id, device_id),
	FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_room_members_device ON room_members(device_id);

CREATE TABLE IF NOT EXISTS room_messages (
	room_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	msg_id TEXT NOT NULL,
	sender_device_id TEXT NOT NULL,
	epoch INTEGER NOT NULL DEFAULT 1,
	ciphertext TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (room_id, seq),
	UNIQUE (room_id, msg_id),
	FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS room_files (
	file_id TEXT PRIMARY KEY,
	room_id TEXT NOT NULL,
	uploader_device_id TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_room_files_room_created ON room_files(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_room_files_expires ON room_files(expires_at);

CREATE TABLE IF NOT EXISTS peer_directory (
	device_id TEXT PRIMARY KEY,
	sign_pub TEXT NOT NULL,
	device_name TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_mailbox (
	id TEXT PRIMARY KEY,
	to_device_id TEXT NOT NULL,
	from_device_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	payload TEXT NOT NULL,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	UNIQUE (from_device_id, to_device_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_peer_mailbox_to ON peer_mailbox(to_device_id, created_at);
CREATE INDEX IF NOT EXISTS idx_peer_mailbox_expires ON peer_mailbox(expires_at);

CREATE TABLE IF NOT EXISTS peer_files (
	file_id TEXT PRIMARY KEY,
	uploader_device_id TEXT NOT NULL,
	recipient_device_id TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_files_uploader_created ON peer_files(uploader_device_id, created_at);
CREATE INDEX IF NOT EXISTS idx_peer_files_recipient ON peer_files(recipient_device_id, created_at);
CREATE INDEX IF NOT EXISTS idx_peer_files_expires ON peer_files(expires_at);
`
	_, err := rs.db.Exec(schema)
	return err
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339)
}

func validateRoomID(id string) error {
	if !reSafeRoomIdentifier.MatchString(strings.TrimSpace(id)) {
		return ErrInvalidRoomID
	}
	return nil
}

// CreateRoom creates an ownerless room and registers the creator as its initial member.
func (rs *RoomStore) CreateRoom(ctx context.Context, roomID, creatorDeviceID, creatorSignPub string) (RoomSummary, error) {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		raw, err := RandomBytes(12)
		if err != nil {
			return RoomSummary{}, err
		}
		roomID = "rg_" + B64U(raw)
	}
	if err := validateRoomID(roomID); err != nil {
		return RoomSummary{}, err
	}
	creatorDeviceID = strings.TrimSpace(creatorDeviceID)
	creatorSignPub = strings.TrimSpace(creatorSignPub)
	if creatorDeviceID == "" || creatorSignPub == "" {
		return RoomSummary{}, errors.New("missing creator identity")
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	now := nowUTC()
	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return RoomSummary{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO rooms (room_id, epoch, max_members, created_at, updated_at) VALUES (?, 1, ?, ?, ?)`,
		roomID, rs.opts.MaxMembers, now, now,
	); err != nil {
		return RoomSummary{}, err
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room_members (room_id, device_id, sign_pub, sealed_invite, joined_at) VALUES (?, ?, ?, '', ?)`,
		roomID, creatorDeviceID, creatorSignPub, now,
	); err != nil {
		return RoomSummary{}, err
	}
	if err := tx.Commit(); err != nil {
		return RoomSummary{}, err
	}
	return RoomSummary{
		RoomID:    roomID,
		Epoch:     1,
		LatestSeq: 0,
		Members: []RoomMemberRecord{{
			DeviceID: creatorDeviceID,
			SignPub:  creatorSignPub,
			JoinedAt: now,
		}},
		UpdatedAt: now,
	}, nil
}

func (rs *RoomStore) ensureMemberTx(ctx context.Context, tx *sql.Tx, roomID, deviceID string) (int, error) {
	var maxMembers int
	err := tx.QueryRowContext(ctx, `SELECT max_members FROM rooms WHERE room_id = ?`, roomID).Scan(&maxMembers)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrRoomNotFound
	}
	if err != nil {
		return 0, err
	}
	var exists int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, deviceID).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrRoomForbidden
	}
	if err != nil {
		return 0, err
	}
	return maxMembers, nil
}

// AddMember lets any existing room member invite another device equally (ownerless model).
// sealedInvite is an optional E2EE packet sealed to targetSignPub so offline invitees auto-join on reconnect.
func (rs *RoomStore) AddMember(ctx context.Context, roomID, inviterDeviceID, targetDeviceID, targetSignPub, sealedInvite string) ([]RoomMemberRecord, bool, error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, false, err
	}
	targetDeviceID = strings.TrimSpace(targetDeviceID)
	targetSignPub = strings.TrimSpace(targetSignPub)
	if targetDeviceID == "" || targetSignPub == "" {
		return nil, false, errors.New("missing target member identity")
	}
	if pubRaw, err := DecodeB64U(targetSignPub); err != nil || KeyIDFromPublicBytes(pubRaw) != targetDeviceID {
		return nil, false, errors.New("target signPub does not match deviceId")
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback() }()

	maxMembers, err := rs.ensureMemberTx(ctx, tx, roomID, inviterDeviceID)
	if err != nil {
		return nil, false, err
	}

	var already int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, targetDeviceID).Scan(&already)
	added := false
	now := nowUTC()
	if errors.Is(err, sql.ErrNoRows) {
		var cnt int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE room_id = ?`, roomID).Scan(&cnt); err != nil {
			return nil, false, err
		}
		if cnt >= maxMembers {
			return nil, false, ErrRoomFull
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO room_members (room_id, device_id, sign_pub, sealed_invite, joined_at) VALUES (?, ?, ?, ?, ?)`,
			roomID, targetDeviceID, targetSignPub, strings.TrimSpace(sealedInvite), now,
		); err != nil {
			return nil, false, err
		}
		added = true
	} else if err != nil {
		return nil, false, err
	}
	// Existing members already joined (or already hold their initial invite); never overwrite their sealed_invite.
	_, _ = tx.ExecContext(ctx, `UPDATE rooms SET updated_at = ? WHERE room_id = ?`, now, roomID)

	members, err := rs.listMembersTx(ctx, tx, roomID)
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	return members, added, nil
}

// ClearSealedInvite wipes the stored sealed invite once the invitee has decrypted and joined locally.
func (rs *RoomStore) ClearSealedInvite(ctx context.Context, roomID, deviceID string) error {
	if err := validateRoomID(roomID); err != nil {
		return err
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	_, err := rs.db.ExecContext(ctx,
		`UPDATE room_members SET sealed_invite = '' WHERE room_id = ? AND device_id = ?`,
		roomID, deviceID,
	)
	return err
}

// LeaveRoom removes deviceID from roomID. If the last member leaves, the room, its messages,
// and all encrypted blobs on disk are immediately destroyed.
func (rs *RoomStore) LeaveRoom(ctx context.Context, roomID, deviceID string) (remaining []RoomMemberRecord, dissolved bool, err error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, false, err
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, deviceID); err != nil {
		return nil, false, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM room_members WHERE room_id = ? AND device_id = ?`, roomID, deviceID); err != nil {
		return nil, false, err
	}
	var cnt int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE room_id = ?`, roomID).Scan(&cnt); err != nil {
		return nil, false, err
	}
	if cnt == 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM rooms WHERE room_id = ?`, roomID); err != nil {
			return nil, false, err
		}
		dissolved = true
	} else {
		_, _ = tx.ExecContext(ctx, `UPDATE rooms SET updated_at = ? WHERE room_id = ?`, nowUTC(), roomID)
		remaining, err = rs.listMembersTx(ctx, tx, roomID)
		if err != nil {
			return nil, false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	if dissolved {
		_ = procutil.RemoveAll(filepath.Join(rs.blobDir, roomID))
	}
	return remaining, dissolved, nil
}

// ListRoomsForDevice returns all rooms the device belongs to (used on reconnect to discover offline invites).
func (rs *RoomStore) ListRoomsForDevice(ctx context.Context, deviceID string) ([]RoomSummary, error) {
	rs.mu.Lock()
	defer rs.mu.Unlock()

	rows, err := rs.db.QueryContext(ctx, `
		SELECT r.room_id, r.epoch, r.updated_at, m.sealed_invite,
		       COALESCE((SELECT MAX(seq) FROM room_messages msg WHERE msg.room_id = r.room_id), 0)
		FROM rooms r
		JOIN room_members m ON m.room_id = r.room_id
		WHERE m.device_id = ?
		ORDER BY r.updated_at DESC
	`, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []RoomSummary
	for rows.Next() {
		var s RoomSummary
		if err := rows.Scan(&s.RoomID, &s.Epoch, &s.UpdatedAt, &s.SealedInvite, &s.LatestSeq); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		members, err := rs.listMembersQuery(ctx, out[i].RoomID)
		if err != nil {
			return nil, err
		}
		out[i].Members = members
	}
	return out, nil
}

// ListMembers verifies requester membership and returns all member records for roomID.
func (rs *RoomStore) ListMembers(ctx context.Context, roomID, requesterDeviceID string) ([]RoomMemberRecord, error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, err
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := rs.ensureMemberTx(ctx, tx, roomID, requesterDeviceID); err != nil {
		return nil, err
	}
	return rs.listMembersTx(ctx, tx, roomID)
}

func (rs *RoomStore) listMembersTx(ctx context.Context, tx *sql.Tx, roomID string) ([]RoomMemberRecord, error) {
	rows, err := tx.QueryContext(ctx, `SELECT device_id, sign_pub, joined_at FROM room_members WHERE room_id = ? ORDER BY joined_at ASC`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RoomMemberRecord, 0)
	for rows.Next() {
		var m RoomMemberRecord
		if err := rows.Scan(&m.DeviceID, &m.SignPub, &m.JoinedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (rs *RoomStore) listMembersQuery(ctx context.Context, roomID string) ([]RoomMemberRecord, error) {
	rows, err := rs.db.QueryContext(ctx, `SELECT device_id, sign_pub, joined_at FROM room_members WHERE room_id = ? ORDER BY joined_at ASC`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RoomMemberRecord, 0)
	for rows.Next() {
		var m RoomMemberRecord
		if err := rows.Scan(&m.DeviceID, &m.SignPub, &m.JoinedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// AppendMessage verifies membership, deduplicates by msgID, assigns the next monotonic seq,
// and applies rolling message retention.
func (rs *RoomStore) AppendMessage(ctx context.Context, roomID, senderDeviceID, msgID string, epoch int, ciphertext string) (RoomMessageRecord, []RoomMemberRecord, bool, error) {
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

	// Idempotent deduplication by (room_id, msg_id)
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

	var maxSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM room_messages WHERE room_id = ?`, roomID).Scan(&maxSeq); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	nextSeq := maxSeq + 1
	now := nowUTC()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room_messages (room_id, seq, msg_id, sender_device_id, epoch, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		roomID, nextSeq, msgID, senderDeviceID, epoch, ciphertext, now,
	); err != nil {
		return RoomMessageRecord{}, nil, false, err
	}
	_, _ = tx.ExecContext(ctx, `UPDATE rooms SET updated_at = ? WHERE room_id = ?`, now, roomID)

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
		SenderDeviceID: senderDeviceID,
		Epoch:          epoch,
		Ciphertext:     ciphertext,
		CreatedAt:      now,
	}
	return rec, members, true, nil
}

// SyncMessages returns messages strictly after afterSeq for an authenticated room member.
func (rs *RoomStore) SyncMessages(ctx context.Context, roomID, requesterDeviceID string, afterSeq int64, limit int) ([]RoomMessageRecord, []RoomMemberRecord, error) {
	if err := validateRoomID(roomID); err != nil {
		return nil, nil, err
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := rs.ensureMemberTx(ctx, tx, roomID, requesterDeviceID); err != nil {
		return nil, nil, err
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT room_id, seq, msg_id, sender_device_id, epoch, ciphertext, created_at
		FROM room_messages
		WHERE room_id = ? AND seq > ?
		ORDER BY seq ASC
		LIMIT ?
	`, roomID, afterSeq, limit)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	msgs := make([]RoomMessageRecord, 0)
	for rows.Next() {
		var m RoomMessageRecord
		if err := rows.Scan(&m.RoomID, &m.Seq, &m.MsgID, &m.SenderDeviceID, &m.Epoch, &m.Ciphertext, &m.CreatedAt); err != nil {
			return nil, nil, err
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	members, err := rs.listMembersTx(ctx, tx, roomID)
	if err != nil {
		return nil, nil, err
	}
	return msgs, members, nil
}
