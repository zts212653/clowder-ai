package memory

import (
	"context"
	"database/sql"
	"strings"
)

func (s *Store) Archive(ctx context.Context, id string, version int64) error {
	return s.changeArchive(ctx, id, version, "", "archived")
}
func (s *Store) Restore(ctx context.Context, id string, version int64) error {
	return s.changeArchive(ctx, id, version, "archived", "")
}
func (s *Store) changeArchive(ctx context.Context, id string, version int64, from, to string) error {
	id = strings.TrimSpace(id)
	if id == "" || version <= 0 {
		return ErrInvalid
	}
	return s.write(ctx, func(tx *sql.Tx) error {
		m, err := loadMemory(ctx, tx, id)
		if err == sql.ErrNoRows || (err == nil && m.Archived != from) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if m.Version != version {
			return ErrVersionConflict
		}
		m.Archived, m.Updated = to, s.now().UnixMilli()
		if to == "" {
			blocked, err := forgottenFence(ctx, tx, m.Scope, m.Owner, m.Text)
			if err != nil {
				return err
			}
			if blocked {
				return ErrDenied
			}
			m.Updated, err = s.activeWriteUpdated(ctx, tx, m.Scope, m.Owner, true)
			if err != nil {
				return err
			}
		}
		return s.put(ctx, tx, &m)
	})
}
