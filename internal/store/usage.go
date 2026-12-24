package store

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

const usageRowsSelectPrefix = `
	SELECT
		m.id,
		m.topic_id,
		COALESCE(t.title, ''),
		m.channel,
		m.agent_id,
		COALESCE(NULLIF(a.display_name, ''), NULLIF(m.sender_name, ''), m.agent_id),
		COALESCE(a.avatar, ''),
		COALESCE(a.color, ''),
		COALESCE(a.adapter, ''),
		COALESCE(a.model, ''),
		COALESCE((
			SELECT p.id
			FROM topic_projects tp
			JOIN projects p ON p.id = tp.project_id
			WHERE tp.topic_id = m.topic_id
			ORDER BY tp.position ASC, tp.added_at ASC
			LIMIT 1
		), ''),
		COALESCE((
			SELECT p.name
			FROM topic_projects tp
			JOIN projects p ON p.id = tp.project_id
			WHERE tp.topic_id = m.topic_id
			ORDER BY tp.position ASC, tp.added_at ASC
			LIMIT 1
		), ''),
		m.status,
		m.error_text,
		m.usage_json,
		m.created_at
	FROM messages m
	LEFT JOIN topics t ON t.id = m.topic_id
	LEFT JOIN agents a ON a.id = m.agent_id
	WHERE `

func parseStoredTime(raw string) time.Time {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t
	}
	return time.Time{}
}

// ListUsageRows returns finished agent messages (and errors/interruptions) joined with
// topic, agent, and primary project metadata. Both since and until are optional (zero = unbounded).
func (s *Store) ListUsageRows(ctx context.Context, since, until time.Time) ([]UsageCallRow, error) {
	where := []string{`m.sender_type = 'agent'`, `m.status != 'streaming'`}
	var args []any
	if !since.IsZero() {
		where = append(where, `m.created_at >= ?`)
		args = append(args, formatSortableTimestamp(since))
	}
	if !until.IsZero() {
		where = append(where, `m.created_at < ?`)
		args = append(args, formatSortableTimestamp(until))
	}

	query := usageRowsSelectPrefix + strings.Join(where, " AND ") + ` ORDER BY m.created_at ASC, m.seq ASC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]UsageCallRow, 0, 128)
	for rows.Next() {
		r, err := scanUsageCallRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func scanUsageCallRow(rows *sql.Rows) (UsageCallRow, error) {
	var (
		r          UsageCallRow
		channelRaw string
		statusRaw  string
		usageRaw   string
		createdRaw string
	)
	if err := rows.Scan(
		&r.MessageID, &r.TopicID, &r.TopicTitle, &channelRaw,
		&r.AgentID, &r.AgentName, &r.AgentAvatar, &r.AgentColor, &r.AgentAdapter, &r.AgentModel,
		&r.ProjectID, &r.ProjectName, &statusRaw, &r.ErrorText, &usageRaw, &createdRaw,
	); err != nil {
		return UsageCallRow{}, err
	}
	if channelRaw == "" {
		r.Channel = ChannelPublic
	} else {
		r.Channel = MessageChannel(channelRaw)
	}
	r.Status = MessageStatus(statusRaw)
	r.CreatedAt = parseStoredTime(createdRaw)
	if strings.TrimSpace(usageRaw) != "" {
		var u Usage
		unmarshalJSON(usageRaw, &u)
		r.Usage = &u
	}
	return r, nil
}

const (
	// DefaultQuotaSnapshotRetention bounds quota_snapshots history to 65 days
	// (covering the 60-day maximum query window in internal/usage with safety margin).
	DefaultQuotaSnapshotRetention = 65 * 24 * time.Hour
	quotaSnapshotPruneInterval    = 6 * time.Hour
)

// PruneQuotaSnapshots removes quota_snapshots rows recorded strictly before cutoff.
func (s *Store) PruneQuotaSnapshots(ctx context.Context, before time.Time) (int64, error) {
	if before.IsZero() {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM quota_snapshots WHERE recorded_at < ?`, formatSortableTimestamp(before))
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

func (s *Store) maybePruneQuotaSnapshots(ctx context.Context, now time.Time) {
	if DefaultQuotaSnapshotRetention <= 0 {
		return
	}
	nowUnix := now.Unix()
	last := s.lastQuotaPruneUnix.Load()
	if last > 0 && nowUnix-last < int64(quotaSnapshotPruneInterval/time.Second) {
		return
	}
	if !s.lastQuotaPruneUnix.CompareAndSwap(last, nowUnix) {
		return
	}
	_, _ = s.PruneQuotaSnapshots(ctx, now.Add(-DefaultQuotaSnapshotRetention))
}

// InsertQuotaSnapshot appends a quota window reading if it differs meaningfully from the
// latest stored reading or if at least minInterval has elapsed.
// It also periodically prunes snapshots older than DefaultQuotaSnapshotRetention.
func (s *Store) InsertQuotaSnapshot(ctx context.Context, snap QuotaSnapshot, minInterval time.Duration) error {
	if snap.RecordedAt.IsZero() {
		snap.RecordedAt = time.Now().UTC()
	}
	if minInterval > 0 {
		var lastPct float64
		var lastAtRaw string
		err := s.db.QueryRowContext(ctx, `
			SELECT used_percent, recorded_at
			FROM quota_snapshots
			WHERE provider = ? AND account = ? AND window_name = ?
			ORDER BY recorded_at DESC
			LIMIT 1
		`, snap.Provider, snap.Account, snap.WindowName).Scan(&lastPct, &lastAtRaw)
		if err == nil {
			lastAt := parseStoredTime(lastAtRaw)
			diff := snap.UsedPercent - lastPct
			if diff < 0 {
				diff = -diff
			}
			if !lastAt.IsZero() && snap.RecordedAt.Sub(lastAt) < minInterval && diff < 0.5 {
				return nil
			}
		} else if err != sql.ErrNoRows {
			return err
		}
	}

	resetsRaw := ""
	if snap.ResetsAt != nil && !snap.ResetsAt.IsZero() {
		resetsRaw = formatSortableTimestamp(*snap.ResetsAt)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO quota_snapshots(provider, account, window_name, used_percent, resets_at, recorded_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`, snap.Provider, snap.Account, snap.WindowName, snap.UsedPercent, resetsRaw, formatSortableTimestamp(snap.RecordedAt))
	if err != nil {
		return err
	}
	s.maybePruneQuotaSnapshots(ctx, snap.RecordedAt)
	return nil
}

// ListQuotaSnapshots returns quota window snapshots recorded since the given time (ordered oldest first).
func (s *Store) ListQuotaSnapshots(ctx context.Context, since time.Time) ([]QuotaSnapshot, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if since.IsZero() {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, provider, account, window_name, used_percent, resets_at, recorded_at
			FROM quota_snapshots
			ORDER BY recorded_at ASC, id ASC
		`)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, provider, account, window_name, used_percent, resets_at, recorded_at
			FROM quota_snapshots
			WHERE recorded_at >= ?
			ORDER BY recorded_at ASC, id ASC
		`, formatSortableTimestamp(since))
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]QuotaSnapshot, 0, 64)
	for rows.Next() {
		var (
			snap        QuotaSnapshot
			resetsRaw   string
			recordedRaw string
		)
		if err := rows.Scan(
			&snap.ID,
			&snap.Provider,
			&snap.Account,
			&snap.WindowName,
			&snap.UsedPercent,
			&resetsRaw,
			&recordedRaw,
		); err != nil {
			return nil, err
		}
		if resetsRaw != "" {
			t := parseStoredTime(resetsRaw)
			if !t.IsZero() {
				snap.ResetsAt = &t
			}
		}
		snap.RecordedAt = parseStoredTime(recordedRaw)
		out = append(out, snap)
	}
	return out, rows.Err()
}
