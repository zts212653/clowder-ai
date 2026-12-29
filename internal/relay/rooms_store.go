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
	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
	_ "modernc.org/sqlite"
)

const (
	DefaultMaxRoomMembers    = 50
	DefaultMaxRoomMessages   = 2000
	DefaultMaxRoomFileBytes  = 20 << 20  // 20 MiB per encrypted file
	DefaultMaxRoomBlobQuota  = 200 << 20 // 200 MiB total blob quota per room (LRU eviction)
	DefaultMaxTotalBlobBytes = 2 << 30   // 2 GiB global encrypted blob cap across all rooms & peer files
	DefaultMaxRoomsPerDevice = 50        // max active rooms a single device can belong to when creating
	DefaultRoomFileTTL       = 7 * 24 * time.Hour
	DefaultPeerFileTTL       = 24 * time.Hour
	DefaultRoomMessageTTL    = 30 * 24 * time.Hour
)

var (
	ErrRoomNotFound             = errors.New("room not found")
	ErrRoomForbidden            = errors.New("not a member of this room")
	ErrRoomFull                 = errors.New("room member limit reached")
	ErrRoomMembersChanged       = errors.New("room members changed")
	ErrRoomLimitReached         = errors.New("device active room limit reached")
	ErrRoomSingleMemberUpload   = errors.New("room requires at least two members before uploading files")
	ErrPeerFileSelfUpload       = errors.New("cannot upload peer file addressed to self")
	ErrPeerFileRecipientUnknown = errors.New("recipient device is not registered on relay")
	ErrRoomFileTooLarge         = errors.New("file exceeds room limit")
	ErrRoomFileNotFound         = errors.New("room file not found")
	ErrUploadQuotaExceeded      = errors.New("daily upload byte quota exceeded")
	ErrInvalidRoomID            = errors.New("invalid room identifier")
	reSafeRoomIdentifier        = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)
)

// RoomStoreOptions tunes retention and quota limits for a relay room store.
type RoomStoreOptions struct {
	MaxMembers        int
	MaxMessages       int
	MaxFileBytes      int64
	MaxBlobQuota      int64
	MaxTotalBlobBytes int64
	MaxRoomsPerDevice int
	FileTTL           time.Duration
	PeerFileTTL       time.Duration
	MessageTTL        time.Duration
}

// RoomMemberRecord describes one authenticated peer device inside a room.
type RoomMemberRecord struct {
	DeviceID string `json:"deviceId"`
	SignPub  string `json:"signPub"`
	ProtoVer int    `json:"protoVer,omitempty"`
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
	peerExpiry  *time.Timer
	mu          sync.Mutex
	db          *sql.DB
	blobDir     string
	opts        RoomStoreOptions
	nextBlobSeq int64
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
	db, err := sqliteutil.OpenWAL("file:"+filepath.ToSlash(dbPath), "_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, fmt.Errorf("open rooms db: %w", err)
	}
	db.SetMaxOpenConns(1)

	opt := RoomStoreOptions{
		MaxMembers:        DefaultMaxRoomMembers,
		MaxMessages:       DefaultMaxRoomMessages,
		MaxFileBytes:      DefaultMaxRoomFileBytes,
		MaxBlobQuota:      DefaultMaxRoomBlobQuota,
		MaxTotalBlobBytes: DefaultMaxTotalBlobBytes,
		MaxRoomsPerDevice: DefaultMaxRoomsPerDevice,
		FileTTL:           DefaultRoomFileTTL,
		PeerFileTTL:       DefaultPeerFileTTL,
		MessageTTL:        DefaultRoomMessageTTL,
	}
	if len(opts) > 0 {
		o := opts[0]
		if o.MaxMembers > 0 {
			opt.MaxMembers = o.MaxMembers
		}
		if o.MaxMessages > 0 {
			opt.MaxMessages = o.MaxMessages
		}
		if o.MaxFileBytes != 0 {
			opt.MaxFileBytes = o.MaxFileBytes
		}
		if o.MaxBlobQuota > 0 {
			opt.MaxBlobQuota = o.MaxBlobQuota
		}
		if o.MaxTotalBlobBytes > 0 {
			opt.MaxTotalBlobBytes = o.MaxTotalBlobBytes
		}
		if o.MaxRoomsPerDevice > 0 {
			opt.MaxRoomsPerDevice = o.MaxRoomsPerDevice
		}
		if o.FileTTL > 0 {
			opt.FileTTL = o.FileTTL
			if o.PeerFileTTL <= 0 {
				opt.PeerFileTTL = o.FileTTL
			}
		}
		if o.PeerFileTTL > 0 {
			opt.PeerFileTTL = o.PeerFileTTL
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
	rs.cleanStaleTempBlobs()
	rs.peerExpiry = time.AfterFunc(rs.expiryInterval(), rs.expireAll)
	return rs, nil
}

// cleanStaleTempBlobs removes abandoned .*.tmp upload files left behind after an unclean process exit.
func (rs *RoomStore) cleanStaleTempBlobs() {
	_ = filepath.WalkDir(rs.blobDir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") && strings.HasSuffix(name, ".tmp") {
			_ = procutil.Remove(path)
		}
		return nil
	})
}

func (rs *RoomStore) expiryInterval() time.Duration {
	d := time.Hour
	if rs.opts.FileTTL > 0 && rs.opts.FileTTL < d {
		d = rs.opts.FileTTL
	}
	if rs.opts.PeerFileTTL > 0 && rs.opts.PeerFileTTL < d {
		d = rs.opts.PeerFileTTL
	}
	if d < 50*time.Millisecond {
		d = 50 * time.Millisecond
	}
	return d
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
	last_seq INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
	room_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	sign_pub TEXT NOT NULL,
	sealed_invite TEXT NOT NULL DEFAULT '',
	synced_seq INTEGER NOT NULL DEFAULT 0,
	joined_seq INTEGER NOT NULL DEFAULT 0,
	proto_ver INTEGER NOT NULL DEFAULT 1,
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

CREATE TABLE IF NOT EXISTS room_msg_dedup (
	room_id TEXT NOT NULL,
	msg_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	expires_at TEXT NOT NULL,
	PRIMARY KEY (room_id, msg_id),
	FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_room_msg_dedup_expires ON room_msg_dedup(expires_at);

CREATE TABLE IF NOT EXISTS room_files (
	file_id TEXT PRIMARY KEY,
	room_id TEXT NOT NULL,
	uploader_device_id TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	blob_seq INTEGER NOT NULL DEFAULT 0,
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
	proto_ver INTEGER NOT NULL DEFAULT 1,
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
	blob_seq INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_peer_files_uploader_created ON peer_files(uploader_device_id, created_at);
CREATE INDEX IF NOT EXISTS idx_peer_files_recipient ON peer_files(recipient_device_id, created_at);
CREATE INDEX IF NOT EXISTS idx_peer_files_expires ON peer_files(expires_at);

CREATE TABLE IF NOT EXISTS blind_invites (
	id TEXT PRIMARY KEY,
	blob TEXT NOT NULL,
	delete_hash TEXT NOT NULL DEFAULT '',
	expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blind_invites_expires ON blind_invites(expires_at);
`
	if _, err := rs.db.Exec(schema); err != nil {
		return err
	}
	// Backwards-compatible column migrations for existing relay databases.
	for _, stmt := range []string{
		`ALTER TABLE rooms ADD COLUMN last_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE room_members ADD COLUMN synced_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE room_members ADD COLUMN joined_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE room_members ADD COLUMN proto_ver INTEGER NOT NULL DEFAULT 1`,
		`ALTER TABLE room_files ADD COLUMN blob_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE peer_files ADD COLUMN blob_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE peer_directory ADD COLUMN proto_ver INTEGER NOT NULL DEFAULT 1`,
	} {
		if _, err := rs.db.Exec(stmt); err != nil && !strings.Contains(strings.ToLower(err.Error()), "duplicate column") {
			return err
		}
	}
	// Backfill monotonic room last_seq so pruning all acked messages never resets seq to 0.
	if _, err := rs.db.Exec(`
		UPDATE rooms
		SET last_seq = MAX(last_seq, COALESCE((SELECT MAX(seq) FROM room_messages WHERE room_messages.room_id = rooms.room_id), 0))
	`); err != nil {
		return err
	}
	// Initialize monotonic blob_seq counter across room_files and peer_files for true write-order global LRU.
	var maxRoomSeq, maxPeerSeq int64
	_ = rs.db.QueryRow(`SELECT COALESCE(MAX(blob_seq), 0) FROM room_files`).Scan(&maxRoomSeq)
	_ = rs.db.QueryRow(`SELECT COALESCE(MAX(blob_seq), 0) FROM peer_files`).Scan(&maxPeerSeq)
	rs.nextBlobSeq = max(maxRoomSeq, maxPeerSeq)
	// Scrub historical plaintext hostnames from peer_directory for metadata minimization.
	_, _ = rs.db.Exec(`UPDATE peer_directory SET device_name = '' WHERE device_name != ''`)
	return nil
}

func (rs *RoomStore) allocBlobSeqLocked() int64 {
	rs.nextBlobSeq++
	return rs.nextBlobSeq
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// nowUTCHour coarsens persisted relay metadata timestamps to UTC hour boundaries
// (still valid RFC3339) so stored rows do not leak second-level activity timing.
func nowUTCHour() string {
	return time.Now().UTC().Truncate(time.Hour).Format(time.RFC3339)
}

func validateRoomID(id string) error {
	if !reSafeRoomIdentifier.MatchString(strings.TrimSpace(id)) {
		return ErrInvalidRoomID
	}
	return nil
}

// CreateRoom creates an ownerless room and registers the creator as its initial member.
func (rs *RoomStore) CreateRoom(ctx context.Context, roomID, creatorDeviceID, creatorSignPub string) (RoomSummary, error) {
	return rs.CreateRoomWithProto(ctx, roomID, creatorDeviceID, creatorSignPub, 1)
}

// CreateRoomWithProto creates an ownerless room recording creatorProtoVer for v1/v2 capability negotiation.
func (rs *RoomStore) CreateRoomWithProto(ctx context.Context, roomID, creatorDeviceID, creatorSignPub string, creatorProtoVer int) (RoomSummary, error) {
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
	if creatorProtoVer < 1 {
		creatorProtoVer = 1
	}

	rs.mu.Lock()
	defer rs.mu.Unlock()

	now := nowUTCHour()
	tx, err := rs.db.BeginTx(ctx, nil)
	if err != nil {
		return RoomSummary{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if rs.opts.MaxRoomsPerDevice > 0 {
		var devRooms int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE device_id = ?`, creatorDeviceID).Scan(&devRooms); err != nil {
			return RoomSummary{}, err
		}
		if devRooms >= rs.opts.MaxRoomsPerDevice {
			return RoomSummary{}, ErrRoomLimitReached
		}
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO rooms (room_id, epoch, max_members, last_seq, created_at, updated_at) VALUES (?, 1, ?, 0, ?, ?)`,
		roomID, rs.opts.MaxMembers, now, now,
	); err != nil {
		return RoomSummary{}, err
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room_members (room_id, device_id, sign_pub, sealed_invite, synced_seq, joined_seq, proto_ver, joined_at) VALUES (?, ?, ?, '', 0, 0, ?, ?)`,
		roomID, creatorDeviceID, creatorSignPub, creatorProtoVer, now,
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
			ProtoVer: creatorProtoVer,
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
	now := nowUTCHour()
	if errors.Is(err, sql.ErrNoRows) {
		var cnt int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE room_id = ?`, roomID).Scan(&cnt); err != nil {
			return nil, false, err
		}
		if cnt >= maxMembers {
			return nil, false, ErrRoomFull
		}
		if rs.opts.MaxRoomsPerDevice > 0 {
			var targetRooms int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM room_members WHERE device_id = ?`, targetDeviceID).Scan(&targetRooms); err != nil {
				return nil, false, err
			}
			if targetRooms >= rs.opts.MaxRoomsPerDevice {
				return nil, false, ErrRoomLimitReached
			}
		}
		var joinSeq int64
		if err := tx.QueryRowContext(ctx, `
			SELECT MAX(r.last_seq, COALESCE((SELECT MAX(seq) FROM room_messages WHERE room_id = r.room_id), 0))
			FROM rooms r WHERE r.room_id = ?
		`, roomID).Scan(&joinSeq); err != nil {
			return nil, false, err
		}
		targetProto := 1
		_ = tx.QueryRowContext(ctx, `SELECT proto_ver FROM peer_directory WHERE device_id = ?`, strings.ToLower(targetDeviceID)).Scan(&targetProto)
		if targetProto < 1 {
			targetProto = 1
		}
		// Anchor new members at the room's current seq so they cannot retroactively read
		// unpruned pre-join messages/file keys while preserving offline sync for existing members.
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO room_members (room_id, device_id, sign_pub, sealed_invite, synced_seq, joined_seq, proto_ver, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			roomID, targetDeviceID, targetSignPub, strings.TrimSpace(sealedInvite), joinSeq, joinSeq, targetProto, now,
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
		_, _ = tx.ExecContext(ctx, `UPDATE rooms SET updated_at = ? WHERE room_id = ?`, nowUTCHour(), roomID)
		rs.pruneAckedMessagesTx(ctx, tx, roomID)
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
		       MAX(r.last_seq, COALESCE((SELECT MAX(seq) FROM room_messages msg WHERE msg.room_id = r.room_id), 0))
		FROM rooms r
		JOIN room_members m ON m.room_id = r.room_id
		WHERE m.device_id = ?
		ORDER BY r.updated_at DESC, r.rowid DESC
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
	rows, err := tx.QueryContext(ctx, `SELECT device_id, sign_pub, proto_ver, joined_at FROM room_members WHERE room_id = ? ORDER BY joined_at ASC`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RoomMemberRecord, 0)
	for rows.Next() {
		var m RoomMemberRecord
		if err := rows.Scan(&m.DeviceID, &m.SignPub, &m.ProtoVer, &m.JoinedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (rs *RoomStore) listMembersQuery(ctx context.Context, roomID string) ([]RoomMemberRecord, error) {
	rows, err := rs.db.QueryContext(ctx, `SELECT device_id, sign_pub, proto_ver, joined_at FROM room_members WHERE room_id = ? ORDER BY joined_at ASC`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RoomMemberRecord, 0)
	for rows.Next() {
		var m RoomMemberRecord
		if err := rows.Scan(&m.DeviceID, &m.SignPub, &m.ProtoVer, &m.JoinedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// UpdateMemberProto records the highest protocol version observed for a member device.
func (rs *RoomStore) UpdateMemberProto(ctx context.Context, roomID, deviceID string, protoVer int) {
	if protoVer <= 1 || validateRoomID(roomID) != nil {
		return
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	_, _ = rs.db.ExecContext(ctx,
		`UPDATE room_members SET proto_ver = ? WHERE room_id = ? AND device_id = ? AND proto_ver < ?`,
		protoVer, roomID, deviceID, protoVer,
	)
}

// UpdateDeviceProtoAcrossRooms bumps proto_ver across all rooms a device currently belongs to.
func (rs *RoomStore) UpdateDeviceProtoAcrossRooms(ctx context.Context, deviceID string, protoVer int) {
	if protoVer <= 1 || strings.TrimSpace(deviceID) == "" {
		return
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	_, _ = rs.db.ExecContext(ctx,
		`UPDATE room_members SET proto_ver = ? WHERE device_id = ? AND proto_ver < ?`,
		protoVer, deviceID, protoVer,
	)
}
