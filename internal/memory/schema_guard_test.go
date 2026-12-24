package memory

import (
	"slices"
	"testing"
)

func TestMemorySchemaTableAllowlist(t *testing.T) {
	t.Parallel()
	store, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	rows, err := store.db.Query(`SELECT name FROM sqlite_schema
 WHERE type = 'table' AND name NOT GLOB 'sqlite_*'
 AND name NOT IN ('memories_fts_data', 'memories_fts_idx', 'memories_fts_content',
                  'memories_fts_docsize', 'memories_fts_config')
 ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()

	var got []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		got = append(got, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}

	want := []string{"dream_runs", "memories", "memories_fts", "settings"}
	if !slices.Equal(got, want) {
		t.Fatalf("memory.db tables = %v, want %v (see ADR 022)", got, want)
	}
}
