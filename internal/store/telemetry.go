package store

import (
	"context"
	"strings"
	"time"
)

// TelemetryStats holds strictly aggregated, non-identifying local counts and 24h token usage.
type TelemetryStats struct {
	TopicsTotal        int64
	ActiveTopics24h    int64
	ProjectsTotal      int64
	AgentsTotal        int64
	MessagesTotal      int64
	AgentTurns24h      int64
	TokensTotal        int64
	Tokens24h          int64
	InputTokens24h     int64
	OutputTokens24h    int64
	CacheReadTokens24h int64
	CLITokens24h       map[string]int64
}

// TelemetrySnapshot computes strictly aggregated, non-identifying local counts
// and 24-hour usage metrics using a fixed O(1) number of SQL queries.
func (s *Store) TelemetrySnapshot(ctx context.Context, since time.Time) (TelemetryStats, []string, error) {
	var stats TelemetryStats
	sinceRaw := formatSortableTimestamp(since)

	if err := s.db.QueryRowContext(ctx, `
		SELECT
			(SELECT COUNT(*) FROM topics),
			(SELECT COUNT(*) FROM projects),
			(SELECT COUNT(*) FROM agents WHERE available = 1),
			(SELECT COUNT(*) FROM messages WHERE sender_type IN ('user', 'agent'))
	`).Scan(&stats.TopicsTotal, &stats.ProjectsTotal, &stats.AgentsTotal, &stats.MessagesTotal); err != nil {
		return TelemetryStats{}, nil, err
	}

	if err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(DISTINCT topic_id),
			COALESCE(SUM(CASE WHEN sender_type = 'agent' AND status != 'streaming' THEN 1 ELSE 0 END), 0)
		FROM messages
		WHERE created_at >= ? AND sender_type IN ('user', 'agent')
	`, sinceRaw).Scan(&stats.ActiveTopics24h, &stats.AgentTurns24h); err != nil {
		return TelemetryStats{}, nil, err
	}

	cliRows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT LOWER(TRIM(adapter))
		FROM agents
		WHERE available = 1 AND TRIM(adapter) != ''
		ORDER BY 1 ASC
	`)
	if err != nil {
		return TelemetryStats{}, nil, err
	}
	var enabledCLIs []string
	for cliRows.Next() {
		var adapter string
		if err := cliRows.Scan(&adapter); err != nil {
			_ = cliRows.Close()
			return TelemetryStats{}, nil, err
		}
		if adapter != "" {
			enabledCLIs = append(enabledCLIs, adapter)
		}
	}
	if err := cliRows.Err(); err != nil {
		_ = cliRows.Close()
		return TelemetryStats{}, nil, err
	}
	_ = cliRows.Close()

	if err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(
			COALESCE(CAST(json_extract(usage_json, '$.inputTokens') AS INTEGER), 0) +
			COALESCE(CAST(json_extract(usage_json, '$.outputTokens') AS INTEGER), 0) +
			COALESCE(CAST(json_extract(usage_json, '$.cacheReadTokens') AS INTEGER), 0) +
			COALESCE(CAST(json_extract(usage_json, '$.cacheWriteTokens') AS INTEGER), 0) +
			COALESCE(CAST(json_extract(usage_json, '$.reasoningTokens') AS INTEGER), 0)
		), 0)
		FROM messages
		WHERE sender_type = 'agent'
		  AND status != 'streaming'
		  AND usage_json != ''
		  AND json_valid(usage_json)
	`).Scan(&stats.TokensTotal); err != nil {
		return TelemetryStats{}, nil, err
	}

	usageRows, err := s.db.QueryContext(ctx, `
		SELECT
			LOWER(TRIM(COALESCE(NULLIF(CAST(json_extract(m.usage_json, '$.adapter') AS TEXT), ''), a.adapter, ''))),
			COALESCE(SUM(COALESCE(CAST(json_extract(m.usage_json, '$.inputTokens') AS INTEGER), 0)), 0),
			COALESCE(SUM(COALESCE(CAST(json_extract(m.usage_json, '$.outputTokens') AS INTEGER), 0)), 0),
			COALESCE(SUM(COALESCE(CAST(json_extract(m.usage_json, '$.cacheReadTokens') AS INTEGER), 0)), 0),
			COALESCE(SUM(COALESCE(CAST(json_extract(m.usage_json, '$.cacheWriteTokens') AS INTEGER), 0)), 0),
			COALESCE(SUM(COALESCE(CAST(json_extract(m.usage_json, '$.reasoningTokens') AS INTEGER), 0)), 0)
		FROM messages m
		LEFT JOIN agents a ON a.id = m.agent_id
		WHERE m.sender_type = 'agent'
		  AND m.status != 'streaming'
		  AND m.created_at >= ?
		  AND m.usage_json != ''
		  AND json_valid(m.usage_json)
		GROUP BY 1
	`, sinceRaw)
	if err != nil {
		return TelemetryStats{}, nil, err
	}
	defer usageRows.Close()

	cliTokens := make(map[string]int64)
	for usageRows.Next() {
		var (
			adapter                          string
			inp, out, cacheR, cacheW, reason int64
		)
		if err := usageRows.Scan(&adapter, &inp, &out, &cacheR, &cacheW, &reason); err != nil {
			return TelemetryStats{}, nil, err
		}
		total := inp + out + cacheR + cacheW + reason
		stats.InputTokens24h += inp
		stats.OutputTokens24h += out
		stats.CacheReadTokens24h += cacheR
		stats.Tokens24h += total
		adapter = strings.TrimSpace(adapter)
		if adapter != "" && total > 0 {
			cliTokens[adapter] += total
		}
	}
	if err := usageRows.Err(); err != nil {
		return TelemetryStats{}, nil, err
	}
	if len(cliTokens) > 0 {
		stats.CLITokens24h = cliTokens
	}

	return stats, enabledCLIs, nil
}
