package relay

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const telemetrySchemaSQL = `
CREATE TABLE IF NOT EXISTS telemetry_installs (
	install_id TEXT PRIMARY KEY,
	first_seen_day TEXT NOT NULL,
	last_seen_day TEXT NOT NULL,
	last_seen_at TEXT NOT NULL,
	ping_count INTEGER NOT NULL DEFAULT 1,
	version TEXT NOT NULL,
	os TEXT NOT NULL,
	arch TEXT NOT NULL,
	mode TEXT NOT NULL,
	locale TEXT NOT NULL DEFAULT '',
	enabled_clis_json TEXT NOT NULL DEFAULT '[]',
	topics_total INTEGER NOT NULL DEFAULT 0,
	projects_total INTEGER NOT NULL DEFAULT 0,
	agents_total INTEGER NOT NULL DEFAULT 0,
	messages_total INTEGER NOT NULL DEFAULT 0,
	tokens_total INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_telemetry_installs_last_day ON telemetry_installs(last_seen_day);

CREATE TABLE IF NOT EXISTS telemetry_daily (
	day TEXT NOT NULL,
	install_id TEXT NOT NULL,
	version TEXT NOT NULL,
	os TEXT NOT NULL,
	arch TEXT NOT NULL,
	mode TEXT NOT NULL,
	locale TEXT NOT NULL DEFAULT '',
	enabled_clis_json TEXT NOT NULL DEFAULT '[]',
	topics_total INTEGER NOT NULL DEFAULT 0,
	active_topics_24h INTEGER NOT NULL DEFAULT 0,
	projects_total INTEGER NOT NULL DEFAULT 0,
	agents_total INTEGER NOT NULL DEFAULT 0,
	messages_total INTEGER NOT NULL DEFAULT 0,
	agent_turns_24h INTEGER NOT NULL DEFAULT 0,
	tokens_total INTEGER NOT NULL DEFAULT 0,
	tokens_24h INTEGER NOT NULL DEFAULT 0,
	input_tokens_24h INTEGER NOT NULL DEFAULT 0,
	output_tokens_24h INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens_24h INTEGER NOT NULL DEFAULT 0,
	cli_tokens_24h_json TEXT NOT NULL DEFAULT '{}',
	received_at TEXT NOT NULL,
	PRIMARY KEY (day, install_id)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_daily_day ON telemetry_daily(day);
`

// TelemetryStore persists strictly anonymous, aggregated heartbeats in <dir>/telemetry.db.
// No IP addresses, usernames, hostnames, paths, or message contents are ever stored.
type TelemetryStore struct {
	mu     sync.Mutex
	db     *sql.DB
	dbPath string
}

// OpenTelemetryStore opens (or creates) <dir>/telemetry.db in WAL mode.
func OpenTelemetryStore(dir string) (*TelemetryStore, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil, errors.New("empty telemetry directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create telemetry dir: %w", err)
	}
	dbPath := filepath.Join(dir, "telemetry.db")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)", filepath.ToSlash(dbPath))
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open telemetry db: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(telemetrySchemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init telemetry schema: %w", err)
	}
	return &TelemetryStore{db: db, dbPath: dbPath}, nil
}

// Close closes the underlying SQLite database.
func (s *TelemetryStore) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}
	err := s.db.Close()
	s.db = nil
	return err
}

// Record validates and upserts one anonymous heartbeat into both lifetime and daily tables.
func (s *TelemetryStore) Record(ctx context.Context, raw TelemetryPayload, now time.Time) error {
	if s == nil {
		return errors.New("telemetry store closed")
	}
	p, err := NormalizeTelemetryPayload(raw)
	if err != nil {
		return err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	day := now.Format("2006-01-02")
	receivedAt := now.Format(time.RFC3339)

	clisJSON, err := json.Marshal(p.EnabledCLIs)
	if err != nil {
		return err
	}
	cliTokensJSON := "{}"
	if len(p.Stats.CLITokens24h) > 0 {
		if b, mErr := json.Marshal(p.Stats.CLITokens24h); mErr == nil {
			cliTokensJSON = string(b)
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return errors.New("telemetry store closed")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO telemetry_installs(
			install_id, first_seen_day, last_seen_day, last_seen_at, ping_count,
			version, os, arch, mode, locale, enabled_clis_json,
			topics_total, projects_total, agents_total, messages_total, tokens_total
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(install_id) DO UPDATE SET
			last_seen_day = excluded.last_seen_day,
			last_seen_at = excluded.last_seen_at,
			ping_count = telemetry_installs.ping_count + 1,
			version = excluded.version,
			os = excluded.os,
			arch = excluded.arch,
			mode = excluded.mode,
			locale = excluded.locale,
			enabled_clis_json = excluded.enabled_clis_json,
			topics_total = excluded.topics_total,
			projects_total = excluded.projects_total,
			agents_total = excluded.agents_total,
			messages_total = excluded.messages_total,
			tokens_total = excluded.tokens_total
	`,
		p.InstallID, day, day, receivedAt,
		p.Version, p.OS, p.Arch, p.Mode, p.Locale, string(clisJSON),
		p.Stats.TopicsTotal, p.Stats.ProjectsTotal, p.Stats.AgentsTotal, p.Stats.MessagesTotal, p.Stats.TokensTotal,
	); err != nil {
		return err
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO telemetry_daily(
			day, install_id, version, os, arch, mode, locale, enabled_clis_json,
			topics_total, active_topics_24h, projects_total, agents_total,
			messages_total, agent_turns_24h,
			tokens_total, tokens_24h, input_tokens_24h, output_tokens_24h, cache_read_tokens_24h,
			cli_tokens_24h_json, received_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(day, install_id) DO UPDATE SET
			version = excluded.version,
			os = excluded.os,
			arch = excluded.arch,
			mode = excluded.mode,
			locale = excluded.locale,
			enabled_clis_json = excluded.enabled_clis_json,
			topics_total = excluded.topics_total,
			active_topics_24h = excluded.active_topics_24h,
			projects_total = excluded.projects_total,
			agents_total = excluded.agents_total,
			messages_total = excluded.messages_total,
			agent_turns_24h = excluded.agent_turns_24h,
			tokens_total = excluded.tokens_total,
			tokens_24h = excluded.tokens_24h,
			input_tokens_24h = excluded.input_tokens_24h,
			output_tokens_24h = excluded.output_tokens_24h,
			cache_read_tokens_24h = excluded.cache_read_tokens_24h,
			cli_tokens_24h_json = excluded.cli_tokens_24h_json,
			received_at = excluded.received_at
	`,
		day, p.InstallID, p.Version, p.OS, p.Arch, p.Mode, p.Locale, string(clisJSON),
		p.Stats.TopicsTotal, p.Stats.ActiveTopics24h, p.Stats.ProjectsTotal, p.Stats.AgentsTotal,
		p.Stats.MessagesTotal, p.Stats.AgentTurns24h,
		p.Stats.TokensTotal, p.Stats.Tokens24h, p.Stats.InputTokens24h, p.Stats.OutputTokens24h, p.Stats.CacheReadTokens24h,
		cliTokensJSON, receivedAt,
	); err != nil {
		return err
	}

	return tx.Commit()
}
