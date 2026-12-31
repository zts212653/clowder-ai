package relay

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

const (
	DefaultWebhookMaxItemsPerRoute   = 100
	DefaultWebhookMaxRoutesPerDevice = 16
	DefaultWebhookMaxBodyBytes       = 64 << 10  // 64 KiB
	DefaultWebhookInboxPageBytes     = 512 << 10 // 512 KiB bounded page budget (well below 1 MiB client JSON cap)
	DefaultWebhookItemTTL            = 7 * 24 * time.Hour

	DefaultWebhookIngestPerIPMin    = 240
	DefaultWebhookIngestPerTokenMin = 120
	webhookInboxMaxPages            = 512
	webhookTimestampFormat          = "2006-01-02T15:04:05.000000000Z"
)

const webhookSchemaDDL = `
CREATE TABLE IF NOT EXISTS webhook_routes (
	route_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	sign_pub TEXT NOT NULL,
	next_seq INTEGER NOT NULL DEFAULT 0,
	dropped_count INTEGER NOT NULL DEFAULT 0,
	dropped_first_at TEXT NOT NULL DEFAULT '',
	dropped_last_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (device_id, route_id)
);
CREATE INDEX IF NOT EXISTS idx_webhook_routes_device ON webhook_routes(device_id);
CREATE TABLE IF NOT EXISTS webhook_items (
	id TEXT PRIMARY KEY,
	device_id TEXT NOT NULL,
	route_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	ciphertext TEXT NOT NULL,
	received_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	FOREIGN KEY (device_id, route_id) REFERENCES webhook_routes(device_id, route_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_webhook_items_route_seq ON webhook_items(device_id, route_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_webhook_items_device ON webhook_items(device_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_webhook_items_expires ON webhook_items(expires_at);
`

// WebhookInboxItem is one encrypted webhook message awaiting daemon pickup.
type WebhookInboxItem struct {
	ID         string `json:"id"`
	Seq        int64  `json:"seq"`
	Ciphertext string `json:"ct"`
	ReceivedAt string `json:"receivedAt"`
	ExpiresAt  string `json:"expiresAt"`
}

// WebhookInboxRoute groups pending encrypted items and ring-buffer overflow summary for one route.
type WebhookInboxRoute struct {
	RouteID        string             `json:"routeId"`
	DroppedCount   int                `json:"droppedCount,omitempty"`
	DroppedFirstAt string             `json:"droppedFirstAt,omitempty"`
	DroppedLastAt  string             `json:"droppedLastAt,omitempty"`
	Items          []WebhookInboxItem `json:"items"`
}

// WebhookDroppedAck acknowledges consumption of a route's dropped overflow counter.
type WebhookDroppedAck struct {
	RouteID string `json:"routeId"`
	Count   int    `json:"count"`
}

// webhookStore manages encrypted webhook routes and bounded ring-buffer items using a single
// SQLite backend: either the attached rooms.db or a lazy in-memory SQLite instance.
type webhookStore struct {
	mu               sync.Mutex
	db               *sql.DB
	ownedDB          bool
	maxItemsPerRoute int
	maxRoutesPerDev  int
	maxBodyBytes     int64
	itemTTL          time.Duration
}

func newWebhookStore() *webhookStore {
	return &webhookStore{
		maxItemsPerRoute: DefaultWebhookMaxItemsPerRoute,
		maxRoutesPerDev:  DefaultWebhookMaxRoutesPerDevice,
		maxBodyBytes:     DefaultWebhookMaxBodyBytes,
		itemTTL:          DefaultWebhookItemTTL,
	}
}

func (s *webhookStore) ensureDBLocked() (*sql.DB, error) {
	if s.db != nil {
		return s.db, nil
	}
	db, err := sqliteutil.OpenMemory()
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("PRAGMA foreign_keys = ON;\n" + webhookSchemaDDL); err != nil {
		_ = db.Close()
		return nil, err
	}
	s.db = db
	s.ownedDB = true
	return db, nil
}

func (s *webhookStore) attachDB(db *sql.DB) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, wasOwned := s.db, s.ownedDB
	if wasOwned && prev != nil && db != nil {
		migrateWebhookDB(prev, db)
	}
	if wasOwned && prev != nil {
		_ = prev.Close()
	}
	s.db = db
	s.ownedDB = false
}

func migrateWebhookDB(src, dst *sql.DB) {
	ctx := context.Background()
	if rows, err := src.QueryContext(ctx,
		`SELECT route_id, device_id, token_hash, sign_pub, next_seq, dropped_count, dropped_first_at, dropped_last_at, created_at, updated_at FROM webhook_routes`); err == nil {
		for rows.Next() {
			var rid, dev, th, sp, df, dl, ca, ua string
			var ns int64
			var dc int
			if rows.Scan(&rid, &dev, &th, &sp, &ns, &dc, &df, &dl, &ca, &ua) == nil {
				_, _ = dst.ExecContext(ctx,
					`INSERT INTO webhook_routes(route_id, device_id, token_hash, sign_pub, next_seq, dropped_count, dropped_first_at, dropped_last_at, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(device_id, route_id) DO UPDATE SET
					   token_hash = excluded.token_hash, sign_pub = excluded.sign_pub,
					   next_seq = MAX(webhook_routes.next_seq, excluded.next_seq),
					   dropped_count = webhook_routes.dropped_count + excluded.dropped_count,
					   updated_at = excluded.updated_at`,
					rid, dev, th, sp, ns, dc, df, dl, ca, ua)
			}
		}
		rows.Close()
	}
	if rows, err := src.QueryContext(ctx,
		`SELECT id, device_id, route_id, seq, ciphertext, received_at, expires_at FROM webhook_items`); err == nil {
		for rows.Next() {
			var id, dev, rid, ct, ra, ea string
			var seq int64
			if rows.Scan(&id, &dev, &rid, &seq, &ct, &ra, &ea) == nil {
				_, _ = dst.ExecContext(ctx,
					`INSERT OR IGNORE INTO webhook_items(id, device_id, route_id, seq, ciphertext, received_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					id, dev, rid, seq, ct, ra, ea)
			}
		}
		rows.Close()
	}
}

func (s *webhookStore) UpsertRoute(ctx context.Context, deviceID, routeID, tokenHash, signPub string) error {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	routeID = strings.TrimSpace(routeID)
	tokenHash = strings.ToLower(strings.TrimSpace(tokenHash))
	signPub = strings.TrimSpace(signPub)
	if !rePeerDeviceIDHex.MatchString(deviceID) || !reWebhookRouteID.MatchString(routeID) {
		return ErrWebhookInvalidRoute
	}
	if !isValidSHA256Hex(tokenHash) {
		return ErrWebhookInvalidToken
	}
	pubRaw, err := DecodeB64U(signPub)
	if err != nil || len(pubRaw) != 65 || KeyIDFromPublicBytes(pubRaw) != deviceID {
		return errors.New("invalid device signPub")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	db, err := s.ensureDBLocked()
	if err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var ownerDev, ownerRoute string
	err = tx.QueryRowContext(ctx, `SELECT device_id, route_id FROM webhook_routes WHERE token_hash = ?`, tokenHash).Scan(&ownerDev, &ownerRoute)
	if err == nil && (ownerDev != deviceID || ownerRoute != routeID) {
		return ErrWebhookTokenConflict
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM webhook_routes WHERE device_id = ? AND route_id = ?`, deviceID, routeID).Scan(&exists); err != nil {
		return err
	}
	if exists == 0 && s.maxRoutesPerDev > 0 {
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM webhook_routes WHERE device_id = ?`, deviceID).Scan(&count); err != nil {
			return err
		}
		if count >= s.maxRoutesPerDev {
			return ErrWebhookRouteLimit
		}
	}

	now := nowUTCHour()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO webhook_routes(route_id, device_id, token_hash, sign_pub, next_seq, dropped_count, dropped_first_at, dropped_last_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 0, 0, '', '', ?, ?)
		 ON CONFLICT(device_id, route_id) DO UPDATE SET
		   token_hash = excluded.token_hash, sign_pub = excluded.sign_pub, updated_at = excluded.updated_at`,
		routeID, deviceID, tokenHash, signPub, now, now,
	); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *webhookStore) DeleteRoute(ctx context.Context, deviceID, routeID string) error {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	routeID = strings.TrimSpace(routeID)
	if !rePeerDeviceIDHex.MatchString(deviceID) || !reWebhookRouteID.MatchString(routeID) {
		return ErrWebhookInvalidRoute
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM webhook_routes WHERE device_id = ? AND route_id = ?`, deviceID, routeID)
	return err
}

func (s *webhookStore) ListRoutes(ctx context.Context, deviceID string) ([]string, error) {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	if !rePeerDeviceIDHex.MatchString(deviceID) {
		return []string{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []string{}, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT route_id FROM webhook_routes WHERE device_id = ? ORDER BY route_id ASC`, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]string, 0)
	for rows.Next() {
		var rid string
		if err := rows.Scan(&rid); err != nil {
			return nil, err
		}
		out = append(out, rid)
	}
	return out, rows.Err()
}

func (s *webhookStore) LookupRouteByTokenHash(ctx context.Context, tokenHash string) (deviceID, routeID, signPub string, ok bool, err error) {
	tokenHash = strings.ToLower(strings.TrimSpace(tokenHash))
	if !isValidSHA256Hex(tokenHash) {
		return "", "", "", false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return "", "", "", false, nil
	}
	err = s.db.QueryRowContext(ctx, `SELECT device_id, route_id, sign_pub FROM webhook_routes WHERE token_hash = ?`, tokenHash).
		Scan(&deviceID, &routeID, &signPub)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", "", false, nil
	}
	if err != nil {
		return "", "", "", false, err
	}
	return deviceID, routeID, signPub, true, nil
}

// EnqueueSealed stores an already-encrypted webhook box under the route matching tokenHash,
// enforcing ring-buffer retention of the newest maxItemsPerRoute items and tracking drops.
func (s *webhookStore) EnqueueSealed(ctx context.Context, tokenHash, deviceID, routeID, ciphertext string, now time.Time) (string, error) {
	randBytes, err := RandomBytes(12)
	if err != nil {
		return "", err
	}
	itemID := "whi_" + B64U(randBytes)
	nowUTC := now.UTC()
	receivedStr := nowUTC.Format(webhookTimestampFormat)
	expiresStr := nowUTC.Add(s.itemTTL).Format(webhookTimestampFormat)

	s.mu.Lock()
	defer s.mu.Unlock()
	db, err := s.ensureDBLocked()
	if err != nil {
		return "", err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()

	var nextSeq int64
	var droppedCount int
	var droppedFirst, droppedLast string
	err = tx.QueryRowContext(ctx,
		`SELECT next_seq, dropped_count, dropped_first_at, dropped_last_at
		 FROM webhook_routes WHERE device_id = ? AND route_id = ? AND token_hash = ?`,
		deviceID, routeID, tokenHash,
	).Scan(&nextSeq, &droppedCount, &droppedFirst, &droppedLast)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrWebhookRouteNotFound
	}
	if err != nil {
		return "", err
	}

	_, _ = tx.ExecContext(ctx, `DELETE FROM webhook_items WHERE device_id = ? AND route_id = ? AND expires_at <= ?`, deviceID, routeID, receivedStr)

	seq := nextSeq + 1
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO webhook_items(id, device_id, route_id, seq, ciphertext, received_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		itemID, deviceID, routeID, seq, ciphertext, receivedStr, expiresStr,
	); err != nil {
		return "", err
	}

	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM webhook_items WHERE device_id = ? AND route_id = ?`, deviceID, routeID).Scan(&count); err != nil {
		return "", err
	}
	if overflow := count - s.maxItemsPerRoute; overflow > 0 {
		rows, err := tx.QueryContext(ctx,
			`SELECT id, received_at FROM webhook_items WHERE device_id = ? AND route_id = ? ORDER BY seq ASC LIMIT ?`,
			deviceID, routeID, overflow,
		)
		if err != nil {
			return "", err
		}
		var dropIDs []string
		var firstAt, lastAt string
		for rows.Next() {
			var did, rat string
			if err := rows.Scan(&did, &rat); err != nil {
				rows.Close()
				return "", err
			}
			dropIDs = append(dropIDs, did)
			if firstAt == "" {
				firstAt = rat
			}
			lastAt = rat
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return "", err
		}
		rows.Close()
		for _, did := range dropIDs {
			if _, err := tx.ExecContext(ctx, `DELETE FROM webhook_items WHERE id = ?`, did); err != nil {
				return "", err
			}
		}
		droppedCount += len(dropIDs)
		if droppedFirst == "" {
			droppedFirst = firstAt
		}
		if lastAt != "" {
			droppedLast = lastAt
		}
	}

	if _, err := tx.ExecContext(ctx,
		`UPDATE webhook_routes SET next_seq = ?, dropped_count = ?, dropped_first_at = ?, dropped_last_at = ? WHERE device_id = ? AND route_id = ?`,
		seq, droppedCount, droppedFirst, droppedLast, deviceID, routeID,
	); err != nil {
		return "", err
	}
	return itemID, tx.Commit()
}

func (s *webhookStore) FetchInbox(ctx context.Context, deviceID string, now time.Time) ([]WebhookInboxRoute, error) {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	if !rePeerDeviceIDHex.MatchString(deviceID) {
		return []WebhookInboxRoute{}, nil
	}
	nowCutoff := now.UTC().Format(webhookTimestampFormat)

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []WebhookInboxRoute{}, nil
	}
	_, _ = s.db.ExecContext(ctx, `DELETE FROM webhook_items WHERE device_id = ? AND expires_at <= ?`, deviceID, nowCutoff)

	rRows, err := s.db.QueryContext(ctx,
		`SELECT route_id, dropped_count, dropped_first_at, dropped_last_at FROM webhook_routes WHERE device_id = ? ORDER BY route_id ASC`, deviceID)
	if err != nil {
		return nil, err
	}
	defer rRows.Close()

	byRoute := make(map[string]*WebhookInboxRoute)
	order := make([]string, 0)
	for rRows.Next() {
		var r WebhookInboxRoute
		if err := rRows.Scan(&r.RouteID, &r.DroppedCount, &r.DroppedFirstAt, &r.DroppedLastAt); err != nil {
			return nil, err
		}
		r.Items = []WebhookInboxItem{}
		byRoute[r.RouteID] = &r
		order = append(order, r.RouteID)
	}
	if err := rRows.Err(); err != nil {
		return nil, err
	}

	iRows, err := s.db.QueryContext(ctx,
		`SELECT id, route_id, seq, ciphertext, received_at, expires_at
		 FROM webhook_items WHERE device_id = ? AND expires_at > ? ORDER BY route_id ASC, seq ASC`,
		deviceID, nowCutoff,
	)
	if err != nil {
		return nil, err
	}
	defer iRows.Close()
	for iRows.Next() {
		var it WebhookInboxItem
		var rid string
		if err := iRows.Scan(&it.ID, &rid, &it.Seq, &it.Ciphertext, &it.ReceivedAt, &it.ExpiresAt); err != nil {
			return nil, err
		}
		if rb := byRoute[rid]; rb != nil {
			rb.Items = append(rb.Items, it)
		}
	}
	if err := iRows.Err(); err != nil {
		return nil, err
	}

	out := make([]WebhookInboxRoute, 0, len(order))
	for _, rid := range order {
		if rb := byRoute[rid]; rb != nil && (len(rb.Items) > 0 || rb.DroppedCount > 0) {
			out = append(out, *rb)
		}
	}
	return out, nil
}

func (s *webhookStore) Ack(ctx context.Context, deviceID string, itemIDs []string, droppedAcks []WebhookDroppedAck) error {
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	if !rePeerDeviceIDHex.MatchString(deviceID) || (len(itemIDs) == 0 && len(droppedAcks) == 0) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	for _, id := range itemIDs {
		if id = strings.TrimSpace(id); id != "" {
			if _, err := tx.ExecContext(ctx, `DELETE FROM webhook_items WHERE id = ? AND device_id = ?`, id, deviceID); err != nil {
				return err
			}
		}
	}
	for _, da := range droppedAcks {
		rid := strings.TrimSpace(da.RouteID)
		if rid == "" || da.Count <= 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE webhook_routes
			 SET dropped_count = MAX(0, dropped_count - ?),
			     dropped_first_at = CASE WHEN dropped_count <= ? THEN '' ELSE dropped_first_at END,
			     dropped_last_at  = CASE WHEN dropped_count <= ? THEN '' ELSE dropped_last_at END
			 WHERE device_id = ? AND route_id = ?`,
			da.Count, da.Count, da.Count, deviceID, rid,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}
