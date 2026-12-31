package store

import (
	"context"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

// WorkSearchHit represents a matched item in the works library.
type WorkSearchHit struct {
	WorkID      string    `json:"workId"`
	Slug        string    `json:"slug"`
	Title       string    `json:"title"`
	Kind        string    `json:"kind"`
	Version     int       `json:"version"`
	TopicID     string    `json:"topicId,omitempty"`
	TopicTitle  string    `json:"topicTitle,omitempty"`
	ProjectName string    `json:"projectName,omitempty"`
	Archived    bool      `json:"archived,omitempty"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func (s *Store) searchWorks(ctx context.Context, terms []string, opts SearchOptions, limit int) ([]WorkSearchHit, error) {
	if limit <= 0 {
		limit = 5
	}
	hasArchived := s.hasTopicArchivedCol.Load()
	var where []string
	var args []any
	for _, term := range terms {
		where = append(where, sqliteutil.LowerFunc(term)+`(w.title || char(10) || w.slug || char(10) || w.topic_title) LIKE ? ESCAPE '\'`)
		args = append(args, "%"+escapeLike(strings.ToLower(term))+"%")
	}
	if opts.ProjectID != "" {
		where = append(where, `EXISTS (SELECT 1 FROM topic_projects tp WHERE tp.topic_id = w.topic_id AND tp.project_id = ?)`)
		args = append(args, opts.ProjectID)
	}
	if opts.ProjectPath != "" {
		where, args = s.appendProjectPathPredicate(ctx, where, args, "w.topic_id", opts.ProjectPath)
	}
	if !opts.Since.IsZero() {
		where = append(where, `w.updated_at >= ?`)
		args = append(args, formatSortableTimestamp(opts.Since))
	}
	archivedSelect := `''`
	if hasArchived {
		archivedSelect = `COALESCE(t.archived_at, '')`
		switch opts.Archived {
		case "only":
			where = append(where, `(t.id IS NOT NULL AND t.archived_at != '')`)
		case "exclude":
			where = append(where, `(t.id IS NULL OR t.archived_at = '')`)
		}
	} else if opts.Archived == "only" {
		return []WorkSearchHit{}, nil
	}
	sqlQuery := `SELECT w.id, w.slug, w.title, w.kind, w.latest_version, w.topic_id, w.topic_title, w.project_name, ` + archivedSelect + `, w.updated_at
		FROM works w
		LEFT JOIN topics t ON t.id = w.topic_id
		WHERE ` + strings.Join(where, " AND ") + `
		ORDER BY w.updated_at DESC
		LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hits := []WorkSearchHit{}
	for rows.Next() {
		var h WorkSearchHit
		var archivedRaw, updated string
		if err := rows.Scan(
			&h.WorkID, &h.Slug, &h.Title, &h.Kind, &h.Version,
			&h.TopicID, &h.TopicTitle, &h.ProjectName, &archivedRaw, &updated,
		); err != nil {
			return nil, err
		}
		h.Archived = strings.TrimSpace(archivedRaw) != ""
		h.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updated)
		hits = append(hits, h)
	}
	return hits, rows.Err()
}
