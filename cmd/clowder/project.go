package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runProjectCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
		printProjectUsage(out)
		return nil
	}
	sub := "list"
	rest := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
		rest = args[1:]
	}
	switch sub {
	case "add":
		return runProjectAddCLI(rest, defaultDB, out)
	case "list", "ls":
		return runProjectListCLI(rest, defaultDB, out)
	case "rm", "remove", "delete", "del":
		return runProjectRemoveCLI(rest, defaultDB, out)
	default:
		printProjectUsage(out)
		return fmt.Errorf("unknown project subcommand %q (expected: add, list, rm)", sub)
	}
}

func printProjectUsage(w io.Writer) {
	fmt.Fprint(w, cliT(`用法:
  clowder project list [--api <url>] [--json]
  clowder project add <dir> [name] [--api <url>] [--json]
  clowder project rm <id|名称|路径>... [--api <url>] [--json]   仅移除项目登记并解绑关联，不删本地目录与历史话题
`, `Usage:
  clowder project list [--api <url>] [--json]
  clowder project add <dir> [name] [--api <url>] [--json]
  clowder project rm <id|name|dir>... [--api <url>] [--json]   Unregister project(s) without deleting local folders or topics
`))
}

func fetchProjectsFromAPI(apiURL string) ([]store.Project, []byte, error) {
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(apiURL + "/api/v1/projects")
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 300 {
		return nil, nil, fmt.Errorf("list projects failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var res struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return nil, nil, err
	}
	return res.Projects, body, nil
}

func runProjectAddCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("project add", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	pos := fs.Args()
	if len(pos) < 1 || len(pos) > 2 || strings.TrimSpace(pos[0]) == "" {
		return fmt.Errorf("usage: clowder project add <dir> [name] [--api <url>] [--json]")
	}
	dir, err := filepath.Abs(expandProjectHomePath(pos[0]))
	if err != nil {
		return err
	}
	name := filepath.Base(dir)
	if len(pos) == 2 && strings.TrimSpace(pos[1]) != "" {
		name = strings.TrimSpace(pos[1])
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	var created store.Project
	if err := pluginHTTPJSON(http.MethodPost, apiURL+"/api/v1/projects", map[string]string{"name": name, "path": dir}, &created); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, created)
	}
	fmt.Fprintf(out, "%s\t%s\t%s\n", created.Name, created.ID, created.Path)
	return nil
}

func runProjectListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("project list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	projects, rawBody, err := fetchProjectsFromAPI(apiURL)
	if err != nil {
		return err
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(rawBody)))
		return err
	}
	if len(projects) == 0 {
		fmt.Fprintln(out, cliT("暂无已注册项目。", "No registered projects."))
		return nil
	}
	for _, p := range projects {
		fmt.Fprintf(out, "%s\t%s\t%s\n", p.Name, p.ID, p.Path)
	}
	return nil
}

func runProjectRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("project rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	targets := fs.Args()
	if len(targets) == 0 {
		return fmt.Errorf("usage: clowder project rm <id|name|dir>... [--api <url>] [--json]")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	projects, _, err := fetchProjectsFromAPI(apiURL)
	if err != nil {
		return err
	}
	resolved, err := resolveProjectTargets(projects, targets)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 10 * time.Second}
	removed := make([]store.Project, 0, len(resolved))
	for _, p := range resolved {
		req, err := http.NewRequest(http.MethodDelete, apiURL+"/api/v1/projects/"+url.PathEscape(p.ID), nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		if resp.StatusCode >= 300 {
			return fmt.Errorf("remove project %q (%s) failed (%d): %s", p.Name, p.ID, resp.StatusCode, strings.TrimSpace(string(body)))
		}
		removed = append(removed, p)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, p := range removed {
		fmt.Fprintf(out, cliT(
			"已移除项目登记：%s (%s) — %s（本地目录与历史话题均已保留）\n",
			"Unregistered project: %s (%s) — %s (local folder and topic history preserved)\n",
		), p.Name, p.ID, p.Path)
	}
	return nil
}

func resolveProjectTargets(projects []store.Project, queries []string) ([]store.Project, error) {
	seen := make(map[string]bool, len(queries))
	out := make([]store.Project, 0, len(queries))
	for _, q := range queries {
		p, err := resolveProjectTarget(projects, q)
		if err != nil {
			return nil, err
		}
		if seen[p.ID] {
			continue
		}
		seen[p.ID] = true
		out = append(out, p)
	}
	return out, nil
}

func resolveProjectTarget(projects []store.Project, raw string) (store.Project, error) {
	q := strings.TrimSpace(raw)
	if q == "" {
		return store.Project{}, fmt.Errorf("project selector is required")
	}
	for _, p := range projects {
		if p.ID == q {
			return p, nil
		}
	}
	expanded := expandProjectHomePath(q)
	candidates := []string{expanded}
	if looksLikePathSelector(expanded) {
		if abs, err := filepath.Abs(expanded); err == nil && abs != expanded {
			candidates = append(candidates, abs)
		}
	}
	for _, p := range projects {
		for _, c := range candidates {
			if procutil.SamePath(p.Path, c) {
				return p, nil
			}
		}
	}
	var exactName, foldName []store.Project
	for _, p := range projects {
		if p.Name == q {
			exactName = append(exactName, p)
		} else if strings.EqualFold(p.Name, q) {
			foldName = append(foldName, p)
		}
	}
	if len(exactName) == 1 {
		return exactName[0], nil
	}
	if len(exactName) > 1 {
		return store.Project{}, ambiguousProjectError(q, exactName)
	}
	if len(foldName) == 1 {
		return foldName[0], nil
	}
	if len(foldName) > 1 {
		return store.Project{}, ambiguousProjectError(q, foldName)
	}
	return store.Project{}, fmt.Errorf("project %q not found", q)
}

func ambiguousProjectError(query string, matches []store.Project) error {
	parts := make([]string, 0, len(matches))
	for _, p := range matches {
		parts = append(parts, fmt.Sprintf("%s (%s)", p.ID, p.Path))
	}
	return fmt.Errorf("project name %q matches multiple projects: %s (specify project ID or full path)", query, strings.Join(parts, ", "))
}

func expandProjectHomePath(raw string) string {
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if raw == "~" {
				return home
			}
			return filepath.Join(home, raw[2:])
		}
	}
	return raw
}

func looksLikePathSelector(s string) bool {
	return filepath.IsAbs(s) || strings.ContainsAny(s, `/\`) || s == "." || s == ".."
}
