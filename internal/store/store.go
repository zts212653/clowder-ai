package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
	_ "github.com/meow-club/clowder-ai-air/internal/sqliteutil/unicodelower"
	sqlite "modernc.org/sqlite"
)

var (
	ErrNotFound           = errors.New("not found")
	ErrAmbiguousTopicID   = errors.New("ambiguous topic id prefix")
	ErrInvalidProjectPath = errors.New("invalid project path")
	ErrInvalidTopicStatus = errors.New("invalid topic status")
)

// Store is the single owner of SQLite persistence.
type Store struct {
	db                   *sql.DB
	path                 string
	pathKeyFn            func(string) string
	nowFn                func() time.Time
	lastNowUnixNano      atomic.Int64
	hasStreamRevCol      bool
	hasQuoteCol          bool
	hasQueueQuoteCol     bool
	hasTitleHistoryCol   atomic.Bool
	hasTopicArchivedCol  atomic.Bool
	hasProjectPathKeyCol atomic.Bool
	hasAttachmentsCol    atomic.Bool
	lastQuotaPruneUnix   atomic.Int64
	lastReceiptPruneUnix atomic.Int64
	publicSeqMu          sync.Mutex
	publicMaxSeq         map[string]int64
	profileWriteMu       sync.Mutex
	topicListCapHint     atomic.Int32
	rev                  atomic.Int64
}

func initialTopicRev() int64 {
	return max(int64(1), time.Now().UnixMicro())
}

// revConnector registers SQLite's commit hook on every physical connection opened
// for a Store so every committed write (content, status, read/unread, quiet clear,
// reorder, etc.) atomically advances Store.rev inside SQLite's own commit path.
type revConnector struct {
	driver.Connector
	rev *atomic.Int64
}

func (c revConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	if hr, ok := conn.(sqlite.HookRegisterer); ok {
		hr.RegisterCommitHook(func() int32 {
			c.rev.Add(1)
			return 0
		})
	}
	return conn, nil
}

func openSQLiteWithRev(dsn string, rev *atomic.Int64) (*sql.DB, error) {
	base, err := sqlite.NewConnector(dsn)
	if err != nil {
		return nil, err
	}
	db := sql.OpenDB(revConnector{Connector: base, rev: rev})
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return db, nil
}

// queryTopicRow scans a single topic row while capturing Store.rev before rows.Close()
// releases the sole MaxOpenConns(1) connection, pairing the row with its exact commit rev.
func (s *Store) queryTopicRow(ctx context.Context, query string, args ...any) (Topic, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return Topic{}, err
	}
	defer rows.Close()
	rev := s.rev.Load()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return Topic{}, err
		}
		return Topic{}, sql.ErrNoRows
	}
	t, err := scanTopic(rows)
	if err != nil {
		return Topic{}, err
	}
	t.Rev = rev
	return t, nil
}

func shouldRunPeriodicPrune(last *atomic.Int64, now time.Time, interval time.Duration) bool {
	nowUnix := now.Unix()
	prev := last.Load()
	if prev > 0 && nowUnix-prev < int64(interval/time.Second) {
		return false
	}
	return last.CompareAndSwap(prev, nowUnix)
}

// nowUTC returns a strictly monotonic UTC timestamp within this Store instance
// so consecutive writes remain deterministically ordered even on coarse OS
// clocks (for example Windows CI VMs where adjacent time.Now() calls can tie).
func (s *Store) nowUTC() time.Time {
	base := time.Now
	if s != nil && s.nowFn != nil {
		base = s.nowFn
	}
	now := base().UTC().UnixNano()
	if s == nil {
		return time.Unix(0, now).UTC()
	}
	for {
		prev := s.lastNowUnixNano.Load()
		next := now
		if next <= prev {
			next = prev + 1
		}
		if s.lastNowUnixNano.CompareAndSwap(prev, next) {
			return time.Unix(0, next).UTC()
		}
	}
}

// setNowFn installs a deterministic clock for tests and clears any monotonic
// watermark seeded by Open/migrate so past synthetic dates are not clamped to wall time.
func (s *Store) setNowFn(fn func() time.Time) {
	s.nowFn = fn
	s.lastNowUnixNano.Store(0)
}

func (s *Store) projectPathKey(p string) string {
	if s != nil && s.pathKeyFn != nil {
		return s.pathKeyFn(p)
	}
	return procutil.CanonicalPathKey(p)
}

// InterruptedSlot identifies an upstream (topicID, agentID, messageID) execution slot
// left unacknowledged when its draining predecessor disconnected.
type InterruptedSlot struct {
	TopicID   string
	AgentID   string
	MessageID string
}

type scanner interface {
	Scan(dest ...any) error
}

func Open(dbPath string) (*Store, error) {
	s := &Store{path: dbPath}
	s.rev.Store(initialTopicRev())
	var dsn string
	if dbPath == ":memory:" {
		dsn = sqliteutil.MemoryDSN()
	} else {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
			return nil, fmt.Errorf("mkdir db dir: %w", err)
		}
		dsn = sqliteutil.WALDSN("file:"+dbPath, "_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)")
	}
	db, err := openSQLiteWithRev(dsn, &s.rev)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	s.db = db
	if err := s.migrate(context.Background()); err != nil {
		_ = db.Close()
		return nil, err
	}
	s.initSchemaCapabilities()
	return s, nil
}

// initSchemaCapabilities caches one-time PRAGMA column probes at Open/OpenReadOnly
// so search and list hot paths never re-query table structure per request.
func (s *Store) initSchemaCapabilities() {
	ctx := context.Background()
	s.hasStreamRevCol = s.hasMessageColumn(ctx, "stream_rev")
	s.hasQuoteCol = s.hasMessageColumn(ctx, "quote_json")
	s.hasQueueQuoteCol = s.hasTableColumn(ctx, "queue_entries", "quote_json")
	s.hasTitleHistoryCol.Store(s.hasTableColumn(ctx, "topics", "title_history"))
	s.hasTopicArchivedCol.Store(s.hasTableColumn(ctx, "topics", "archived_at"))
	s.hasProjectPathKeyCol.Store(s.hasTableColumn(ctx, "projects", "path_key"))
	s.hasAttachmentsCol.Store(s.hasTableColumn(ctx, "messages", "attachments_json"))
}

func (s *Store) markAllSchemaCapabilitiesPresent() {
	s.hasStreamRevCol = true
	s.hasQuoteCol = true
	s.hasQueueQuoteCol = true
	s.hasTitleHistoryCol.Store(true)
	s.hasTopicArchivedCol.Store(true)
	s.hasProjectPathKeyCol.Store(true)
	s.hasAttachmentsCol.Store(true)
}

func (s *Store) supportsTopicArchived() bool { return s.hasTopicArchivedCol.Load() }
func (s *Store) supportsAttachments() bool   { return s.hasAttachmentsCol.Load() }

// Path returns the underlying database path passed to Open.
func (s *Store) Path() string {
	if s == nil {
		return ""
	}
	return s.path
}

func (s *Store) Close() error {
	return s.db.Close()
}

const (
	interruptedTopicStatusNote         = "上次运行意外中断"
	predecessorCrashTopicStatusNote    = "旧实例异常退出，部分运行已中断"
	scheduledTopicLatestTriggerExprSQL = `COALESCE((
		SELECT m.sender_type FROM messages m
		WHERE m.topic_id = topics.id
		  AND (m.channel = '' OR m.channel = 'public')
		  AND m.sender_type IN ('user', 'schedule', 'event')
		ORDER BY m.seq DESC
		LIMIT 1
	), CASE WHEN topics.schedule_id != '' THEN 'schedule' ELSE '' END) = 'schedule'`
)

// MarkInterruptedStreamingMessages resets any dangling streaming messages from a previous run
// and updates any stuck `working` topics so nothing ever silently hangs.
// Scheduled runs settle quietly to `idle` without surfacing Inbox errors; regular topics
// transition to `error` with a factual interruption note.
func (s *Store) MarkInterruptedStreamingMessages(ctx context.Context) (int64, error) {
	n, _, err := s.MarkInterruptedStreamingMessagesExcept(ctx, nil, nil)
	return n, err
}

// MarkInterruptedStreamingMessagesExcept resets dangling streaming messages and stuck
// `working` topics while sparing messages/topics still actively draining in a predecessor
// instance during hot handover.
func (s *Store) MarkInterruptedStreamingMessagesExcept(ctx context.Context, keepTopicIDs, keepMessageIDs []string) (int64, []string, error) {
	nowStr := formatSortableTimestamp(s.nowUTC())
	exclude := func(column string, ids []string, args *[]any) string {
		if len(ids) == 0 {
			return ""
		}
		for _, id := range ids {
			*args = append(*args, id)
		}
		return fmt.Sprintf(" AND %s NOT IN (%s)", column, placeholders(len(ids)))
	}
	args := []any{StatusInterrupted, nowStr, StatusStreaming}
	query := `UPDATE messages SET status = ?, updated_at = ? WHERE status = ?` + exclude("id", keepMessageIDs, &args) + exclude("topic_id", keepTopicIDs, &args)
	res, err := s.db.ExecContext(ctx, query, args...)
	if err != nil {
		return 0, nil, err
	}

	topicUpdateSQL := `UPDATE topics
		SET status = CASE WHEN ` + scheduledTopicLatestTriggerExprSQL + ` THEN ? ELSE ? END,
		    status_note = CASE WHEN ` + scheduledTopicLatestTriggerExprSQL + ` THEN '' ELSE ? END
		WHERE status = ?`
	args = []any{TopicIdle, TopicError, interruptedTopicStatusNote, TopicWorking}
	topicUpdateSQL += exclude("id", keepTopicIDs, &args)
	rows, err := s.db.QueryContext(ctx, topicUpdateSQL+` RETURNING id, status='error' AND source_topic_id!='' AND archived_at='' AND
        ((SELECT channel FROM messages WHERE topic_id=topics.id ORDER BY seq DESC LIMIT 1) IS NOT 'dm'
         OR EXISTS(SELECT 1 FROM messages WHERE topic_id=topics.id AND channel!='dm' AND status='interrupted' AND updated_at=?))`, append(args, nowStr)...)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		var public bool
		if err := rows.Scan(&id, &public); err != nil {
			return 0, nil, err
		}
		if public {
			ids = append(ids, id)
		}
	}
	if err := rows.Err(); err != nil {
		return 0, nil, err
	}
	n, err := res.RowsAffected()
	return n, ids, err
}

// MarkSpecificStreamingMessagesInterrupted cleans up only the specific streaming messages
// owned by a crashed draining predecessor and returns the topic IDs where at least one
// streaming message was actually interrupted. Other active runs in the same topic on
// healthy instances remain untouched.
func (s *Store) MarkSpecificStreamingMessagesInterrupted(ctx context.Context, slots []InterruptedSlot) []string {
	if len(slots) == 0 {
		return nil
	}
	nowStr := formatSortableTimestamp(s.nowUTC())
	affectedSeen := make(map[string]struct{}, len(slots))
	var affectedTopics []string
	for _, sl := range slots {
		var (
			res sql.Result
			err error
		)
		switch {
		case sl.MessageID != "":
			res, err = s.db.ExecContext(ctx,
				`UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND id = ?`,
				string(StatusInterrupted), nowStr, string(StatusStreaming), sl.MessageID,
			)
		case sl.TopicID != "" && sl.AgentID != "":
			res, err = s.db.ExecContext(ctx,
				`UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND topic_id = ? AND agent_id = ?`,
				string(StatusInterrupted), nowStr, string(StatusStreaming), sl.TopicID, sl.AgentID,
			)
		case sl.TopicID != "":
			res, err = s.db.ExecContext(ctx,
				`UPDATE messages SET status = ?, updated_at = ? WHERE status = ? AND topic_id = ?`,
				string(StatusInterrupted), nowStr, string(StatusStreaming), sl.TopicID,
			)
		}
		if err != nil || res == nil {
			continue
		}
		if n, _ := res.RowsAffected(); n > 0 && sl.TopicID != "" {
			if _, ok := affectedSeen[sl.TopicID]; !ok {
				affectedSeen[sl.TopicID] = struct{}{}
				affectedTopics = append(affectedTopics, sl.TopicID)
			}
		}
	}
	if len(affectedTopics) > 0 {
		tArgs := []any{string(TopicIdle), string(TopicError), predecessorCrashTopicStatusNote, string(TopicWorking)}
		for _, id := range affectedTopics {
			tArgs = append(tArgs, id)
		}
		tQuery := fmt.Sprintf(`UPDATE topics
			SET status = CASE WHEN `+scheduledTopicLatestTriggerExprSQL+` THEN ? ELSE ? END,
			    status_note = CASE WHEN `+scheduledTopicLatestTriggerExprSQL+` THEN '' ELSE ? END
			WHERE status = ? AND id IN (%s)`,
			placeholders(len(affectedTopics)),
		)
		_, _ = s.db.ExecContext(ctx, tQuery, tArgs...)
	}
	return affectedTopics
}

// --- Settings ---

func (s *Store) GetSetting(ctx context.Context, key string) (string, error) {
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return val, err
}

const upsertSettingSQL = `
		INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	now := formatSortableTimestamp(s.nowUTC())
	_, err := s.db.ExecContext(ctx, upsertSettingSQL,
		key, value, now,
	)
	return err
}

// DeleteSetting removes a setting key if present.
func (s *Store) DeleteSetting(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, key)
	return err
}

// ConsumeSetting atomically reads and deletes a setting key inside a single transaction.
// Returns ("", false, nil) when the key does not exist.
func (s *Store) ConsumeSetting(ctx context.Context, key string) (string, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", false, err
	}
	defer func() { _ = tx.Rollback() }()

	var val string
	err = tx.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, key); err != nil {
		return "", false, err
	}
	if err := tx.Commit(); err != nil {
		return "", false, err
	}
	return val, true, nil
}

// --- Shared helpers ---

func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.Repeat("?,", n-1) + "?"
}

// formatSortableTimestamp emits a fixed-width UTC RFC3339Nano timestamp so SQLite string
// comparisons stay strictly monotonic even across whole-second boundaries.
func formatSortableTimestamp(ts time.Time) string {
	return ts.UTC().Format("2006-01-02T15:04:05.000000000Z")
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

// ClearInterruptedSubtopic clears only the startup interruption seen before the quiet turn.
func (s *Store) ClearInterruptedSubtopic(ctx context.Context, tp Topic) (Topic, error) {
	if tp.AttentionAgentID == "" || (tp.StatusNote != interruptedTopicStatusNote && tp.StatusNote != predecessorCrashTopicStatusNote) {
		return Topic{}, nil
	}
	res, err := s.db.ExecContext(ctx, `UPDATE topics AS t SET status='idle', status_note=''
		WHERE id=? AND archived_at='' AND status='error' AND status_note=? AND needs_reply_note=''
		  AND `+subtopicPredicateSQL+`
		  AND NOT EXISTS (SELECT 1 FROM queue_entries WHERE topic_id=t.id)
		  AND (SELECT m.agent_id=? AND ((?<>'' AND m.id=?) OR (?='' AND m.channel='dm' AND m.status='interrupted'))
		       FROM messages AS m WHERE m.topic_id=t.id AND m.status IN ('error','interrupted')
		       ORDER BY m.seq DESC LIMIT 1)`,
		tp.ID, tp.StatusNote, tp.AttentionAgentID, tp.AttentionMessageID, tp.AttentionMessageID, tp.AttentionMessageID)
	if err != nil {
		return Topic{}, err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		return Topic{}, err
	}
	return s.GetTopic(ctx, tp.ID)
}
