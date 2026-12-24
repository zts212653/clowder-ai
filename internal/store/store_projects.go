package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// --- Projects ---

func (s *Store) ListProjects(ctx context.Context) ([]Project, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+groupProjectColumns+groupProjectFrom+` ORDER BY p.name ASC, p.created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		p, err := scanGroupProject(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) getProjectByPath(ctx context.Context, cleanPath string) (Project, error) {
	pathKey := s.projectPathKey(cleanPath)
	var existing Project
	var createdRaw string
	err := s.db.QueryRowContext(ctx,
		`SELECT id, name, path, created_at, topic_groups_json
		 FROM projects
		 WHERE path_key = ? OR (path_key = '' AND path = ?)
		 ORDER BY CASE WHEN path_key = ? THEN 0 ELSE 1 END, created_at ASC, id ASC
		 LIMIT 1`,
		pathKey, cleanPath, pathKey,
	).Scan(&existing.ID, &existing.Name, &existing.Path, &createdRaw, groupList{&existing.TopicGroups})
	if err == nil {
		existing.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) || pathKey == "" {
		return Project{}, err
	}
	// ADR 014 hot-handover fallback: an older draining binary may insert a legacy
	// row with path_key = '' and an un-normalized path (e.g., Windows 8.3 short
	// name, trailing dot, or case/slash variant). Scan only unbackfilled rows
	// (empty in steady state) and match by canonical path_key.
	return s.findLegacyProjectByPathKey(ctx, pathKey)
}

func (s *Store) findLegacyProjectByPathKey(ctx context.Context, pathKey string) (Project, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, name, path, created_at, topic_groups_json
		 FROM projects
		 WHERE path_key = ''
		 ORDER BY created_at ASC, id ASC`,
	)
	if err != nil {
		return Project{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var cand Project
		var createdRaw string
		if err := rows.Scan(&cand.ID, &cand.Name, &cand.Path, &createdRaw, groupList{&cand.TopicGroups}); err != nil {
			return Project{}, err
		}
		if s.projectPathKey(cand.Path) == pathKey {
			cand.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
			return cand, nil
		}
	}
	if err := rows.Err(); err != nil {
		return Project{}, err
	}
	return Project{}, sql.ErrNoRows
}

// ValidateProjectPath validates and normalizes a local project directory path.
// It rejects empty paths, UNC/device/remote file:// paths, relative paths,
// filesystem/drive roots, and paths that do not exist or are not directories.
func ValidateProjectPath(dirPath string) (string, error) {
	res, err := procutil.ValidateLocalDir(dirPath, procutil.LocalDirOptions{})
	if err != nil {
		clean := filepath.Clean(strings.TrimSpace(dirPath))
		switch {
		case errors.Is(err, procutil.ErrPathEmpty):
			return "", fmt.Errorf("%w: project path is required", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathUNCOrDevice):
			return "", fmt.Errorf("%w: UNC, device, and remote file:// paths are not supported", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathNotAbs):
			return "", fmt.Errorf("%w: project path must be an absolute directory path", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathIsRoot):
			return "", fmt.Errorf("%w: filesystem or drive root cannot be used as a project directory", ErrInvalidProjectPath)
		case errors.Is(err, procutil.ErrPathNotDir):
			return "", fmt.Errorf("%w: project path is not a directory: %s", ErrInvalidProjectPath, clean)
		case errors.Is(err, os.ErrNotExist):
			return "", fmt.Errorf("%w: project directory does not exist: %s", ErrInvalidProjectPath, clean)
		default:
			return "", fmt.Errorf("%w: cannot access project directory %s: %v", ErrInvalidProjectPath, clean, err)
		}
	}
	return res.Path, nil
}

func (s *Store) EnsureProject(ctx context.Context, name, dirPath string) (Project, error) {
	cleanPath, err := ValidateProjectPath(dirPath)
	if err != nil {
		return Project{}, err
	}
	pathKey := s.projectPathKey(cleanPath)
	if pathKey == "" {
		return Project{}, ErrInvalidProjectPath
	}

	if existing, err := s.getProjectByPath(ctx, cleanPath); err == nil {
		return existing, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return Project{}, err
	}

	cleanName := strings.TrimSpace(name)
	if cleanName != "" {
		if err := CheckMaxRunes("name", cleanName, MaxTitleRunes); err != nil {
			return Project{}, err
		}
	} else {
		cleanName = filepath.Base(cleanPath)
		if clipped, ok := ClipRunes(cleanName, MaxTitleRunes); ok {
			cleanName = clipped
		}
	}

	// Atomically insert-or-ignore on UNIQUE(path_key) / UNIQUE(path), then read back the
	// authoritative row so concurrent callers racing on the same directory (including
	// Windows case variants) converge on the single project row while preserving the
	// first-registered canonical display path.
	for attempt := 0; attempt < 2; attempt++ {
		_, err := s.db.ExecContext(ctx,
			`INSERT INTO projects (id, name, path, path_key, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
			uuid.NewString()[:8], cleanName, cleanPath, pathKey, formatSortableTimestamp(time.Now().UTC()),
		)
		if err != nil {
			return Project{}, err
		}
		existing, err := s.getProjectByPath(ctx, cleanPath)
		if err == nil {
			return existing, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return Project{}, err
		}
	}
	return Project{}, errors.New("project disappeared during creation")
}

func (s *Store) DeleteProject(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `UPDATE topics SET group_name='' WHERE group_name<>'' AND `+primaryProject+`=?`, id); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `UPDATE ingress_sources SET default_project_id = '' WHERE default_project_id = ?`, id); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM settings WHERE key=?`, autoGroupPrefix+id); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM projects WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return tx.Commit()
}
