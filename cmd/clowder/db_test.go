package main

import (
	"bytes"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCommonsCLI(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "猫 café #1.db")
	t.Setenv("CLOWDER_DATA_PATH", data)
	other := filepath.Join(root, "other.db")
	business, err := sql.Open("sqlite", data)
	if err != nil {
		t.Fatal(err)
	}
	defer business.Close()
	if _, err = business.Exec("CREATE TABLE messages(secret TEXT)"); err != nil {
		t.Fatal(err)
	}
	run := func(stdin string, args ...string) string {
		t.Helper()
		var b bytes.Buffer
		if err := runDBCLI(args, other, strings.NewReader(stdin), &b); err != nil {
			t.Fatal(err)
		}
		return b.String()
	}
	if got := run("", "SELECT name FROM sqlite_schema"); got != "[\"name\"]\n" {
		t.Fatal(got)
	}
	run("CREATE TABLE idea(x); INSERT INTO idea VALUES('猫;咖'), (NULL);", "-")
	if got := run("", "SELECT x,x FROM idea ORDER BY rowid"); got != "[\"x\",\"x\"]\n[\"猫;咖\",\"猫;咖\"]\n[null,null]\n" {
		t.Fatal(got)
	}
	if got := run("", "--data", other, "SELECT count(*) FROM sqlite_schema"); got != "[\"count(*)\"]\n[0]\n" {
		t.Fatal(got)
	}
	for _, args := range [][]string{
		nil, {" "}, {"-"}, {"SELECT 1\x00"}, {"--snapshot", "DROP TABLE idea"},
		{"INSERT INTO idea VALUES (3); bad SQL"},
		{"DELETE FROM idea; COMMIT"},
		{"SELECT * FROM messages"},
		{"ATTACH DATABASE '" + data + "' AS biz; DROP TABLE biz.messages"},
	} {
		if err := runDBCLI(args, other, strings.NewReader(""), io.Discard); err == nil {
			t.Errorf("unexpected success: %q", args)
		}
	}
	if _, err = business.Exec("SELECT * FROM messages"); err != nil {
		t.Fatal(err)
	}
	if got := run("", "SELECT count(*) FROM idea"); got != "[\"count(*)\"]\n[2]\n" {
		t.Fatal(got)
	}
	manual := strings.TrimSpace(run("", "--snapshot"))
	run("", "DROP TABLE idea")
	for _, path := range []string{manual, filepath.Join(data+".commons", time.Now().Format("Mon")+".db")} {
		if _, err = os.Stat(path); err != nil {
			t.Fatal(err)
		}
		copy, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		var value string
		err = copy.QueryRow("SELECT x FROM idea WHERE x IS NOT NULL").Scan(&value)
		copy.Close()
		if err != nil || value != "猫;咖" {
			t.Fatalf("snapshot %s: %q %v", path, value, err)
		}
	}
}

func TestCommonsConcurrentFirstUse(t *testing.T) {
	t.Setenv("CLOWDER_DATA_PATH", "")
	data := filepath.Join(t.TempDir(), "clowder.db")
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() {
			query := fmt.Sprintf("CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES(%d)", i)
			if err := runDBCLI([]string{query}, data, nil, io.Discard); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	var b bytes.Buffer
	if err := runDBCLI([]string{"SELECT count(*) FROM items"}, data, nil, &b); err != nil || b.String() != "[\"count(*)\"]\n[12]\n" {
		t.Fatalf("concurrent writes: %q %v", b.String(), err)
	}
}

func TestCommonsRefusesBusinessFileAlias(t *testing.T) {
	data := filepath.Join(t.TempDir(), "main.db")
	t.Setenv("CLOWDER_DATA_PATH", data)
	if err := os.WriteFile(data, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(data+".commons", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(data, filepath.Join(data+".commons", "workspace.db")); err != nil {
		t.Fatal(err)
	}
	if err := runDBCLI([]string{"CREATE TABLE bad(x)"}, data, nil, io.Discard); err == nil {
		t.Fatal("allowed alias of business file")
	}
}
