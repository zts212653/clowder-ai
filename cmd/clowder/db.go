package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runDBCLI(args []string, defaultDB string, in io.Reader, out io.Writer) error {
	if data := os.Getenv("CLOWDER_DATA_PATH"); data != "" {
		defaultDB = data
	}
	fs := flag.NewFlagSet("db", flag.ContinueOnError)
	data := fs.String("data", defaultDB, "same business database path as the Clowder server")
	snapshot := fs.Bool("snapshot", false, "save a standalone copy of the shared database")
	fs.Usage = func() {
		fmt.Fprintln(fs.Output(), "usage: clowder db [--data PATH] 'SQL' | - | --snapshot")
		fs.PrintDefaults()
	}
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	var query string
	switch {
	case *snapshot && fs.NArg() == 0:
	case !*snapshot && fs.NArg() == 1:
		query = fs.Arg(0)
		if query == "-" {
			raw, err := io.ReadAll(in)
			if err != nil {
				return err
			}
			query = string(raw)
		}
		if strings.TrimSpace(query) == "" || strings.ContainsRune(query, 0) {
			return fmt.Errorf("expected non-empty SQL without NUL bytes")
		}
	default:
		fs.Usage()
		return fmt.Errorf("provide one SQL argument, - for stdin, or --snapshot")
	}
	return store.RunCommons(context.Background(), *data, query, *snapshot, out)
}
