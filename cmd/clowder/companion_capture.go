package main

import (
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/companion"
)

func companionCaptureCLIHeaders() map[string]string {
	headers := map[string]string{}
	if aid := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")); aid != "" {
		headers["X-Clowder-Agent-Id"] = aid
		headers["X-Clowder-Actor"] = "agent"
	}
	if tid := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")); tid != "" {
		headers["X-Clowder-Topic-Id"] = tid
	}
	return headers
}

func runCompanionCaptureCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) > 0 {
		switch args[0] {
		case "rm", "delete", "del":
			return runCompanionCaptureDeleteCLI(args[1:], defaultDB, out)
		case "list", "ls":
			return runCompanionCaptureListCLI(args[1:], defaultDB, out)
		}
	}
	fs := flag.NewFlagSet("companion capture", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	urlFlag := fs.String("url", "", "Page URL (http/https)")
	titleFlag := fs.String("title", "", "Optional title")
	selectionFlag := fs.String("selection", "", "Highlighted excerpt")
	excerptFlag := fs.String("excerpt", "", "Page excerpt text")
	noteFlag := fs.String("note", "", "Optional quick note expressing intent")
	fromStdin := fs.Bool("stdin", false, "Read excerpt/note text from stdin")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-url": true, "--url": true,
		"-title": true, "--title": true, "-selection": true, "--selection": true,
		"-excerpt": true, "--excerpt": true, "-note": true, "--note": true,
	}, map[string]bool{
		"-stdin": true, "--stdin": true, "-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	rawURL, note, excerpt := strings.TrimSpace(*urlFlag), strings.TrimSpace(*noteFlag), strings.TrimSpace(*excerptFlag)
	if pos := fs.Args(); len(pos) > 0 {
		first := strings.TrimSpace(pos[0])
		if rawURL == "" && (strings.HasPrefix(strings.ToLower(first), "http://") || strings.HasPrefix(strings.ToLower(first), "https://")) {
			rawURL = first
			if len(pos) > 1 && note == "" {
				note = strings.TrimSpace(strings.Join(pos[1:], " "))
			}
		} else if note == "" {
			note = strings.TrimSpace(strings.Join(pos, " "))
		}
	}
	if *fromStdin {
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, 256*1024))
		if err != nil {
			return err
		}
		if stdinText := strings.TrimSpace(string(raw)); stdinText != "" {
			if (rawURL != "" || note != "") && excerpt == "" {
				excerpt = stdinText
			} else if note == "" {
				note = stdinText
			}
		}
	}
	base := resolvePeerAPIURL(*apiFlag, defaultDB)
	var resp struct {
		Capture      companion.Capture `json:"capture"`
		Deduplicated bool              `json:"deduplicated"`
	}
	err := companionDoJSON(http.MethodPost, base+"/api/v1/companion/captures", companion.CreateCaptureInput{
		Source:    "cli",
		URL:       rawURL,
		Title:     strings.TrimSpace(*titleFlag),
		Selection: strings.TrimSpace(*selectionFlag),
		Excerpt:   excerpt,
		Note:      note,
	}, companionCaptureCLIHeaders(), &resp)
	if err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp)
	}
	if resp.Deduplicated {
		fmt.Fprintf(out, "刚才已投喂过同一条内容（%s），无需重复。\n", resp.Capture.ID)
		return nil
	}
	fmt.Fprintf(out, "已静默交给猫（%s），稍后在后台消化。\n", resp.Capture.ID)
	return nil
}

func runCompanionCaptureListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion captures", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	statusFlag := fs.String("status", "", "Filter by status: pending | digested")
	limitFlag := fs.Int("limit", 30, "Max items to return")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-status": true, "--status": true, "-limit": true, "--limit": true,
	}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	q := url.Values{}
	if st := strings.TrimSpace(*statusFlag); st != "" {
		q.Set("status", st)
	}
	if *limitFlag > 0 {
		q.Set("limit", fmt.Sprintf("%d", *limitFlag))
	}
	endpoint := resolvePeerAPIURL(*apiFlag, defaultDB) + "/api/v1/companion/captures"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}
	var resp struct {
		Captures []companion.Capture `json:"captures"`
	}
	if err := companionDoJSON(http.MethodGet, endpoint, nil, nil, &resp); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp)
	}
	if len(resp.Captures) == 0 {
		fmt.Fprintln(out, "（暂无外部投喂记录）")
		return nil
	}
	for _, c := range resp.Captures {
		label := firstNonEmpty(c.Title, c.URL, c.Note)
		fmt.Fprintf(out, "- %s [%s · %s · %s] %s\n", c.ID, c.Status, c.Kind, c.Source, label)
	}
	return nil
}

func runCompanionCaptureDeleteCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("companion capture rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{"-api": true, "--api": true}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return fmt.Errorf("usage: clowder companion capture rm <id>")
	}
	id := strings.TrimSpace(fs.Args()[0])
	var resp map[string]any
	if err := companionDoJSON(http.MethodDelete, resolvePeerAPIURL(*apiFlag, defaultDB)+"/api/v1/companion/captures/"+url.PathEscape(id), nil, companionCaptureCLIHeaders(), &resp); err != nil {
		return err
	}
	if *asJSON {
		return encodeIndentedJSON(out, resp)
	}
	fmt.Fprintf(out, "已删除投喂记录 %s\n", id)
	return nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
