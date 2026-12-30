package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/migration"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runMigrateCLI(args []string, db string, out io.Writer) error {
	const usage = "clowder migrate detect [dir] [--include-profiles] | start [dir] | import-providers <dir> | import-avatar <dir> <catId> <agentId> | import-transcripts <dir>"
	if len(args) == 0 || isHelpFlag(args[0]) || args[0] == "help" {
		fmt.Fprintln(out, usage)
		return nil
	}
	if args[0] == "import-transcripts" {
		return runImportTranscriptsCLI(args[1:], db, out, usage)
	}
	if args[0] == "import-avatar" {
		return runImportAvatarCLI(args[1:], db, out, usage)
	}
	switch args[0] {
	case "detect", "start", "import-providers":
	default:
		return fmt.Errorf("usage: %s", usage)
	}
	dir := ""
	includeProfiles := false
	rest := args[1:]
	for i := 0; i < len(rest); i++ {
		if rest[i] == "--" {
			after := rest[i+1:]
			if len(after) > 1 || (len(after) == 1 && dir != "") {
				return fmt.Errorf("usage: %s", usage)
			}
			if len(after) == 1 {
				dir = after[0]
			}
			break
		}
		if isHelpFlag(rest[i]) {
			fmt.Fprintln(out, usage)
			return nil
		}
		switch rest[i] {
		case "--json":
			continue
		case "--include-profiles":
			includeProfiles = true
		case "--path", "--source":
			if i+1 >= len(rest) || dir != "" {
				return fmt.Errorf("usage: %s", usage)
			}
			i++
			dir = rest[i]
		default:
			if dir != "" {
				return fmt.Errorf("usage: %s", usage)
			}
			dir = rest[i]
		}
	}
	if dir != "" {
		var err error
		dir, err = filepath.Abs(dir)
		if err != nil {
			return err
		}
	}
	body := map[string]string{"sourceDir": dir}
	switch args[0] {
	case "detect":
		return encodeIndentedJSON(out, migration.DetectWithOptions(dir, migration.DetectOptions{IncludeProfiles: includeProfiles}))
	case "start":
		return writeAPIResult(db, "", out, "POST", "migration/start", body)
	case "import-providers":
		if dir == "" {
			return fmt.Errorf("missing source directory")
		}
		payload, _ := json.Marshal(body)
		return runApproveProposeCLI([]string{"--action", "migration.import_providers", "--payload", string(payload)}, db, out)
	}
	return fmt.Errorf("usage: %s", usage)
}

func runImportAvatarCLI(args []string, db string, out io.Writer, usage string) error {
	var pos []string
	var apiFlag string
	for i := 0; i < len(args); i++ {
		if args[i] == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if isHelpFlag(args[i]) {
			fmt.Fprintln(out, usage)
			return nil
		}
		switch args[i] {
		case "--json":
			continue
		case "--api", "-api":
			if i+1 >= len(args) {
				return fmt.Errorf("missing value for %s", args[i])
			}
			i++
			apiFlag = args[i]
		default:
			pos = append(pos, args[i])
		}
	}
	if len(pos) != 3 {
		return fmt.Errorf("usage: %s", usage)
	}
	dir, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	catID := strings.TrimSpace(pos[1])
	agentID := strings.TrimSpace(pos[2])
	prep, err := migration.PrepareCatAvatar(dir, catID)
	if err != nil {
		return err
	}
	resp := map[string]any{
		"agentId": agentID,
		"status":  prep.Status,
		"bytes":   prep.Bytes,
	}
	if prep.Width > 0 {
		resp["width"] = prep.Width
	}
	if prep.Height > 0 {
		resp["height"] = prep.Height
	}
	if prep.Hint != "" {
		resp["hint"] = prep.Hint
	}
	if prep.DataURL != "" {
		base := resolvePeerAPIURL(apiFlag, db)
		if base == "" {
			return fmt.Errorf("missing CLOWDER_API_URL")
		}
		if err := patchAgentFields(base, agentID, map[string]any{"avatar": prep.DataURL}, nil); err != nil {
			return err
		}
	}
	return encodeIndentedJSON(out, resp)
}

func runImportTranscriptsCLI(args []string, db string, out io.Writer, usage string) error {
	fs := flag.NewFlagSet("import-transcripts", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	from := fs.String("from", "", "")
	fs.Bool("json", false, "")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprintln(out, usage)
			return nil
		}
		return fmt.Errorf("usage: %s", usage)
	}
	dir := *from
	if pos := fs.Args(); len(pos) > 1 || (dir != "" && len(pos) > 0) {
		return fmt.Errorf("usage: %s", usage)
	} else if len(pos) == 1 {
		dir = pos[0]
	}
	if dir == "" {
		return fmt.Errorf("usage: %s", usage)
	}
	if db == "" {
		return errors.New("missing database path")
	}
	if db != ":memory:" {
		if info, err := os.Stat(db); err != nil || info.IsDir() {
			return fmt.Errorf("database not found: %s (start the instance once, or pass the db path)", db)
		}
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	st, err := store.Open(db)
	if err != nil {
		return err
	}
	defer st.Close()
	res, err := migration.ImportTranscripts(context.Background(), st, abs)
	if err != nil {
		return err
	}
	if err := encodeIndentedJSON(out, res); err != nil {
		return err
	}
	if res.Sessions == 0 {
		return fmt.Errorf("no v1 session directories found under %s", abs)
	}
	if len(res.SessionErrors) > 0 {
		return fmt.Errorf("import reported %d session error(s); see sessionErrors in the output above", len(res.SessionErrors))
	}
	return nil
}

func writeAPIResult(db, apiFlag string, out io.Writer, method, path string, body any) error {
	base := resolvePeerAPIURL(apiFlag, db)
	if base == "" {
		return fmt.Errorf("missing CLOWDER_API_URL")
	}
	var result json.RawMessage
	if err := pluginHTTPJSON(method, base+"/api/v1/"+path, body, &result); err != nil {
		return err
	}
	return encodeIndentedJSON(out, result)
}
