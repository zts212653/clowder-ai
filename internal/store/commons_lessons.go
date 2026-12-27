package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

// CommonsLesson is a compact read-only projection of a row from the shared workspace `lessons` table.
type CommonsLesson struct {
	ID              int64
	Day             string
	AgentName       string
	AgentID         string
	Situation       string
	Did             string
	Should          string
	Tags            string
	OccurrenceCount int
	LastOccurredAt  string
}

// CommonsLessonsSnapshot holds a bounded read-only overview of recurring and recent lessons
// from the shared workspace database without ever creating the file or table.
type CommonsLessonsSnapshot struct {
	TableExists bool
	TotalCount  int
	Recurring   []CommonsLesson
	Recent      []CommonsLesson
}

// ReadCommonsLessonsSnapshot inspects the optional `lessons` table in the shared workspace DB.
// Missing workspace DB or missing `lessons` table returns an empty snapshot with nil error.
func ReadCommonsLessonsSnapshot(ctx context.Context, dataPath string, recurringLimit, recentLimit int) (CommonsLessonsSnapshot, error) {
	if strings.TrimSpace(dataPath) == "" {
		return CommonsLessonsSnapshot{}, nil
	}
	_, path, err := commonsPaths(dataPath)
	if err != nil {
		return CommonsLessonsSnapshot{}, err
	}
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return CommonsLessonsSnapshot{}, nil
		}
		return CommonsLessonsSnapshot{}, err
	}
	if err = ensureDistinctCommons(dataPath, path); err != nil {
		return CommonsLessonsSnapshot{}, err
	}
	if info.Size() == 0 {
		return CommonsLessonsSnapshot{}, nil
	}

	db, err := sqliteutil.OpenReadOnly(sqliteutil.FileURI(path), 1000)
	if err != nil {
		return CommonsLessonsSnapshot{}, err
	}
	defer db.Close()

	var exists int
	if err = db.QueryRowContext(ctx, `SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'lessons'`).Scan(&exists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return CommonsLessonsSnapshot{}, nil
		}
		return CommonsLessonsSnapshot{}, err
	}

	snap := CommonsLessonsSnapshot{TableExists: true}
	if err = db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lessons`).Scan(&snap.TotalCount); err != nil {
		return CommonsLessonsSnapshot{}, err
	}
	if snap.TotalCount == 0 {
		return snap, nil
	}

	cols, err := commonsTableColumnSet(ctx, db, "lessons")
	if err != nil {
		return CommonsLessonsSnapshot{}, err
	}
	// Require core columns before projecting row summaries; custom incompatible schemas still report TableExists/TotalCount.
	if !cols["situation"] || !cols["should"] {
		return snap, nil
	}

	colExpr := func(name, fallback string) string {
		if cols[name] {
			return "COALESCE(" + name + ", " + fallback + ")"
		}
		return fallback
	}
	idExpr := "rowid"
	if cols["id"] {
		idExpr = "id"
	}
	countExpr := "1"
	if cols["occurrence_count"] {
		countExpr = "COALESCE(occurrence_count, 1)"
	}
	lastExpr := "''"
	switch {
	case cols["last_occurred_at"]:
		lastExpr = "COALESCE(last_occurred_at, '')"
	case cols["logged_at"]:
		lastExpr = "COALESCE(logged_at, '')"
	case cols["day"]:
		lastExpr = "COALESCE(day, '')"
	}

	selectCols := fmt.Sprintf(
		"%s, %s, %s, %s, %s, %s, %s, %s, %s, %s",
		idExpr,
		colExpr("day", "''"),
		colExpr("agent_name", "''"),
		colExpr("agent_id", "''"),
		colExpr("situation", "''"),
		colExpr("did", "''"),
		colExpr("should", "''"),
		colExpr("tags", "'[]'"),
		countExpr,
		lastExpr,
	)

	seen := map[int64]bool{}
	if recurringLimit > 0 && cols["occurrence_count"] {
		q := fmt.Sprintf(
			"SELECT %s FROM lessons WHERE COALESCE(occurrence_count, 1) >= 2 ORDER BY COALESCE(occurrence_count, 1) DESC, %s DESC, %s DESC LIMIT ?",
			selectCols, lastExpr, idExpr,
		)
		items, qErr := scanCommonsLessons(ctx, db, q, recurringLimit)
		if qErr != nil {
			return CommonsLessonsSnapshot{}, qErr
		}
		snap.Recurring = items
		for _, item := range items {
			seen[item.ID] = true
		}
	}

	if recentLimit > 0 {
		fetchLimit := recentLimit + len(seen)
		q := fmt.Sprintf(
			"SELECT %s FROM lessons ORDER BY %s DESC, %s DESC LIMIT ?",
			selectCols, lastExpr, idExpr,
		)
		items, qErr := scanCommonsLessons(ctx, db, q, fetchLimit)
		if qErr != nil {
			return CommonsLessonsSnapshot{}, qErr
		}
		for _, item := range items {
			if seen[item.ID] {
				continue
			}
			snap.Recent = append(snap.Recent, item)
			if len(snap.Recent) >= recentLimit {
				break
			}
		}
	}

	return snap, nil
}

func commonsTableColumnSet(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%q)", table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var (
			cid        int
			name, kind string
			notNull    int
			dflt       sql.NullString
			pk         int
		)
		if err = rows.Scan(&cid, &name, &kind, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols[strings.ToLower(strings.TrimSpace(name))] = true
	}
	return cols, rows.Err()
}

func scanCommonsLessons(ctx context.Context, db *sql.DB, query string, limit int) ([]CommonsLesson, error) {
	rows, err := db.QueryContext(ctx, query, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CommonsLesson
	for rows.Next() {
		var item CommonsLesson
		if err = rows.Scan(
			&item.ID,
			&item.Day,
			&item.AgentName,
			&item.AgentID,
			&item.Situation,
			&item.Did,
			&item.Should,
			&item.Tags,
			&item.OccurrenceCount,
			&item.LastOccurredAt,
		); err != nil {
			return nil, err
		}
		if item.OccurrenceCount < 1 {
			item.OccurrenceCount = 1
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
