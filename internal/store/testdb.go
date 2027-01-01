package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

var (
	testTemplateOnce  sync.Once
	testTemplateBytes []byte
	testTemplateErr   error
)

func loadTestTemplateDB() ([]byte, error) {
	testTemplateOnce.Do(func() {
		dir, err := os.MkdirTemp("", "clowder-store-tpl-*")
		if err != nil {
			testTemplateErr = err
			return
		}
		defer func() { _ = procutil.RemoveAll(dir) }()
		tplPath := filepath.Join(dir, "template.db")
		st, err := Open(tplPath)
		if err != nil {
			testTemplateErr = err
			return
		}
		// Flush WAL into the single main DB file and switch to DELETE journal mode so
		// cloning the template only requires writing one standalone file.
		if _, err := st.db.ExecContext(context.Background(), `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode(DELETE);`); err != nil {
			_ = st.Close()
			testTemplateErr = err
			return
		}
		if err := st.Close(); err != nil {
			testTemplateErr = err
			return
		}
		testTemplateBytes, testTemplateErr = os.ReadFile(tplPath)
	})
	return testTemplateBytes, testTemplateErr
}

// OpenTest opens an isolated on-disk SQLite Store for tests by cloning a one-time
// migrated schema template and using synchronous(OFF) for ephemeral test DBs.
// If dbPath already exists (e.g. restart/reopen tests), it opens the existing DB intact.
func OpenTest(dbPath string) (*Store, error) {
	if dbPath == ":memory:" {
		return Open(dbPath)
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, fmt.Errorf("mkdir db dir: %w", err)
	}
	_, statErr := os.Stat(dbPath)
	fresh := os.IsNotExist(statErr)
	if fresh {
		tpl, err := loadTestTemplateDB()
		if err != nil {
			return nil, fmt.Errorf("prepare template db: %w", err)
		}
		if err := os.WriteFile(dbPath, tpl, 0o600); err != nil {
			return nil, fmt.Errorf("clone template db: %w", err)
		}
	}
	s := &Store{path: dbPath}
	s.rev.Store(initialTopicRev())
	db, err := openSQLiteWithRev(sqliteutil.WALDSN(sqliteutil.FileURI(dbPath), "_pragma=foreign_keys(ON)&_pragma=synchronous(OFF)&_pragma=temp_store(MEMORY)"), &s.rev)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	s.db = db
	if fresh {
		s.hasStreamRevCol = true
		s.hasQuoteCol = true
		s.hasQueueQuoteCol = true
		s.hasTitleHistoryCol.Store(true)
		s.hasTopicArchivedCol.Store(true)
		s.hasProjectPathKeyCol.Store(true)
		s.hasAttachmentsCol.Store(true)
	} else {
		s.initSchemaCapabilities()
	}
	return s, nil
}
