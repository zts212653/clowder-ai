package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runWorkCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printWorkUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "publish", "pub":
		return runWorkPublishCLI(rest, defaultDB, out)
	case "open", "show":
		return runWorkOpenCLI(rest, defaultDB, out)
	case "share", "send":
		return runWorkShareCLI(rest, defaultDB, out)
	case "list", "ls":
		return runWorkListCLI(rest, defaultDB, out)
	case "rm", "remove", "delete", "del":
		return runWorkRemoveCLI(rest, defaultDB, out)
	default:
		printWorkUsage(out)
		return fmt.Errorf("unknown work subcommand %q (expected: publish | open | share | list | rm)", sub)
	}
}

func printWorkUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder work publish <file> [--slug <id>] [--title \"...\"] [--note \"...\"] [--topic <id>] [--agent <id>] [--open] [--silent] [--json]")
	fmt.Fprintln(w, "  clowder work publish --gallery <dir|files...> [--slug <id>] [--title \"...\"] [--note \"...\"] [--topic <id>] [--agent <id>] [--open] [--silent] [--json]")
	fmt.Fprintln(w, "  clowder work open <id|slug> [--version <n>] [--topic <id>] [--api <url>] [--json]")
	fmt.Fprintln(w, "  clowder work share <id|slug> (--friend <nameOrId> [--cat <catName>] | --group <groupNameOrId>) [--version <n>] [--note \"...\"] [--json]")
	fmt.Fprintln(w, "  clowder work list [--topic <id> | --current] [--kind html|image|doc|media] [--q <query>] [--limit 30] [--json]")
	fmt.Fprintln(w, "  clowder work rm <id|slug>... [--api <url>] [--json]")
	fmt.Fprintln(w, "  --gallery accepts a directory (direct regular png/jpg/jpeg/gif/webp, natural sort)")
	fmt.Fprintln(w, "  or 2-100 explicit image paths in argument order; single-file downloads also accept ?item=1.")
}

// galleryImageExts mirrors server-side gallery bitmap types (SVG stays excluded).
var galleryImageExts = map[string]bool{".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true}

// isGalleryImageName reports whether a base name carries a gallery bitmap extension.
func isGalleryImageName(name string) bool {
	return galleryImageExts[strings.ToLower(filepath.Ext(name))]
}

// naturalLess compares two file names so that digit runs order numerically ("2.png" < "10.png").
func naturalLess(a, b string) bool {
	la, lb := strings.ToLower(a), strings.ToLower(b)
	i, j := 0, 0
	for i < len(la) && j < len(lb) {
		ca, cb := la[i], lb[j]
		if ca >= '0' && ca <= '9' && cb >= '0' && cb <= '9' {
			si, sj := i, j
			for i < len(la) && la[i] >= '0' && la[i] <= '9' {
				i++
			}
			for j < len(lb) && lb[j] >= '0' && lb[j] <= '9' {
				j++
			}
			na := strings.TrimLeft(la[si:i], "0")
			nb := strings.TrimLeft(lb[sj:j], "0")
			if len(na) != len(nb) {
				return len(na) < len(nb)
			}
			if na != nb {
				return na < nb
			}
			continue
		}
		if ca != cb {
			return ca < cb
		}
		i++
		j++
	}
	if len(la)-i != len(lb)-j {
		return len(la)-i < len(lb)-j
	}
	return a < b
}

// resolveWorkGalleryPaths turns the --gallery arguments into the ordered image path list:
// one directory lists its direct regular bitmap files in natural order; otherwise the
// arguments are explicit image paths kept in argument order.
func resolveWorkGalleryPaths(args []string) ([]string, error) {
	if len(args) == 0 {
		return nil, fmt.Errorf("gallery requires a directory or image files")
	}
	if len(args) == 1 {
		info, err := os.Stat(args[0])
		if err != nil {
			return nil, fmt.Errorf("stat %s: %w", args[0], err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("gallery requires a directory or at least 2 image files (got 1 file %q)", args[0])
		}
		entries, err := os.ReadDir(args[0])
		if err != nil {
			return nil, fmt.Errorf("read gallery directory %s: %w", args[0], err)
		}
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if !entry.Type().IsRegular() || !isGalleryImageName(entry.Name()) {
				continue
			}
			names = append(names, entry.Name())
		}
		slices.SortStableFunc(names, func(a, b string) int {
			switch {
			case naturalLess(a, b):
				return -1
			case naturalLess(b, a):
				return 1
			default:
				return 0
			}
		})
		paths := make([]string, 0, len(names))
		for _, name := range names {
			paths = append(paths, filepath.Join(args[0], name))
		}
		if len(paths) < 2 {
			return nil, fmt.Errorf("gallery directory %s has %d supported image(s); need at least 2", args[0], len(paths))
		}
		if len(paths) > 100 {
			return nil, fmt.Errorf("gallery supports at most 100 images (got %d)", len(paths))
		}
		return paths, nil
	}
	if len(args) > 100 {
		return nil, fmt.Errorf("gallery supports at most 100 images (got %d)", len(args))
	}
	for _, p := range args {
		if !isGalleryImageName(p) {
			return nil, fmt.Errorf("gallery member %q is not a supported image type (png, jpg, jpeg, gif, webp)", p)
		}
		// Lstat: a symlink is rejected as a gallery member rather than followed, so an
		// explicit path can never pull in a target outside the caller's chosen files.
		info, err := os.Lstat(p)
		if err != nil {
			return nil, fmt.Errorf("stat %s: %w", p, err)
		}
		if info.IsDir() {
			return nil, fmt.Errorf("gallery member %q is a directory", p)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("gallery member %q is not a regular file", p)
		}
	}
	return args, nil
}

func runWorkPublishCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work publish", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	slug := fs.String("slug", "", "Stable work slug (reusing a slug appends v2/v3)")
	title := fs.String("title", "", "Display title for the work")
	note := fs.String("note", "", "Version note describing what changed")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Originating topic ID")
	agentID := fs.String("agent", os.Getenv("CLOWDER_AGENT_ID"), "Publishing agent ID")
	openInApp := fs.Bool("open", false, "Open the published work directly inside Clowder")
	silent := fs.Bool("silent", false, "Do not post an inline work card into the topic")
	asJSON := fs.Bool("json", false, "Output JSON")
	gallery := fs.Bool("gallery", false, "Publish an image gallery from a directory or 2-100 image paths")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-slug": true, "--slug": true,
		"-title": true, "--title": true, "-note": true, "--note": true,
		"-topic": true, "--topic": true, "-agent": true, "--agent": true,
	}, map[string]bool{
		"-open": true, "--open": true,
		"-silent": true, "--silent": true, "-json": true, "--json": true,
		"-gallery": true, "--gallery": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	fields := map[string]string{
		"slug": *slug, "title": *title, "note": *note,
		"topicId": *topicID, "agentId": *agentID,
	}
	if *openInApp {
		fields["open"] = "1"
	}
	if *gallery {
		paths, err := resolveWorkGalleryPaths(fs.Args())
		if err != nil {
			return err
		}
		body, err := uploadWorkGalleryMultipart(apiURL, paths, fields, *silent)
		if err != nil {
			return err
		}
		return writeWorkPublishResult(body, *asJSON, out)
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder work publish <file> [--slug <id>] [--title \"...\"] [--note \"...\"] [--open]")
	}
	absPath, err := filepath.Abs(strings.TrimSpace(fs.Arg(0)))
	if err != nil {
		return fmt.Errorf("resolve file path: %w", err)
	}
	if isLoopbackAPIURL(apiURL) {
		body, status, err := publishWorkFromLocal(apiURL, absPath, fields, *silent)
		if err == nil {
			return writeWorkPublishResult(body, *asJSON, out)
		}
		// Only fall back to multipart when an older daemon does not expose /from-local (plain 404).
		// Business errors (including code=not_found for a missing source file) must never fall back.
		if !isMissingRoute404(status, body) {
			return err
		}
	}
	absPath, f, err := openPublishWorkFile(absPath)
	if err != nil {
		return err
	}
	defer f.Close()
	fields["sourcePath"] = absPath
	body, err := uploadWorkMultipart(apiURL, absPath, f, fields, *silent)
	if err != nil {
		return err
	}
	return writeWorkPublishResult(body, *asJSON, out)
}

// uploadWorkGalleryMultipart streams the gallery members one by one into repeated "file"
// multipart fields on POST /api/v1/works?gallery=1, opening at most one member file at a
// time so large galleries never hold more than one file descriptor.
func uploadWorkGalleryMultipart(apiURL string, paths []string, fields map[string]string, silent bool) ([]byte, error) {
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works?gallery=1", pr)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	go func() {
		var wErr error
		defer func() {
			_ = mw.Close()
			if wErr != nil {
				_ = pw.CloseWithError(wErr)
			} else {
				_ = pw.Close()
			}
		}()
		for k, v := range fields {
			if strings.TrimSpace(v) == "" {
				continue
			}
			if err := mw.WriteField(k, strings.TrimSpace(v)); err != nil {
				wErr = err
				return
			}
		}
		if silent {
			if err := mw.WriteField("silent", "1"); err != nil {
				wErr = err
				return
			}
		}
		for _, p := range paths {
			if err := writeGalleryMultipartFile(mw, p); err != nil {
				wErr = err
				return
			}
		}
	}()

	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, fmt.Errorf("publish work gallery: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, parsePeerHTTPError("work publish", resp.StatusCode, body)
	}
	return body, nil
}

// writeGalleryMultipartFile opens one gallery member, streams it into its own "file" part
// and closes it before the next member is opened.
func writeGalleryMultipartFile(mw *multipart.Writer, path string) error {
	// Lstat before opening: symlinks, directories and special files are rejected without
	// ever opening the target.
	linkInfo, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("stat %s: %w", path, err)
	}
	if linkInfo.IsDir() {
		return fmt.Errorf("gallery member %q is a directory", path)
	}
	if !linkInfo.Mode().IsRegular() {
		return fmt.Errorf("gallery member %q is not a regular file", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open %s: %w", path, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat %s: %w", path, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("gallery member %q is not a regular file", path)
	}
	part, err := mw.CreateFormFile("file", filepath.Base(path))
	if err != nil {
		return err
	}
	if _, err := io.Copy(part, f); err != nil {
		return fmt.Errorf("read %s: %w", path, err)
	}
	return nil
}

func openPublishWorkFile(rawPath string) (string, *os.File, error) {
	absPath, err := filepath.Abs(rawPath)
	if err != nil {
		return "", nil, fmt.Errorf("resolve file path: %w", err)
	}
	f, err := os.Open(absPath)
	if err != nil {
		return "", nil, fmt.Errorf("open %s: %w", rawPath, err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return "", nil, fmt.Errorf("stat %s: %w", rawPath, err)
	}
	if info.IsDir() {
		_ = f.Close()
		return "", nil, fmt.Errorf("%s is a directory; pass a single file to publish", rawPath)
	}
	return absPath, f, nil
}

func isLoopbackAPIURL(apiURL string) bool {
	u, err := url.Parse(strings.TrimSpace(apiURL))
	if err != nil || u.Host == "" {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isMissingRoute404(status int, body []byte) bool {
	if status != http.StatusNotFound {
		return false
	}
	var payload struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(body, &payload); err == nil && payload.Code != "" {
		return false
	}
	return true
}

func publishWorkFromLocal(apiURL, absPath string, fields map[string]string, silent bool) ([]byte, int, error) {
	reqBody := map[string]any{
		"topicId": strings.TrimSpace(fields["topicId"]),
		"path":    absPath,
		"slug":    strings.TrimSpace(fields["slug"]),
		"title":   strings.TrimSpace(fields["title"]),
		"note":    strings.TrimSpace(fields["note"]),
		"agentId": strings.TrimSpace(fields["agentId"]),
		"silent":  silent,
		"open":    fields["open"] == "1",
	}
	data, err := json.Marshal(reqBody)
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works/from-local", bytes.NewReader(data))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, 0, fmt.Errorf("publish work: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return body, resp.StatusCode, parsePeerHTTPError("work publish", resp.StatusCode, body)
	}
	return body, resp.StatusCode, nil
}

func uploadWorkMultipart(apiURL, absPath string, f *os.File, fields map[string]string, silent bool) ([]byte, error) {
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works", pr)
	if err != nil {
		_ = pr.Close()
		_ = pw.Close()
		return nil, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	go func() {
		var wErr error
		defer func() {
			_ = mw.Close()
			if wErr != nil {
				_ = pw.CloseWithError(wErr)
			} else {
				_ = pw.Close()
			}
		}()
		for k, v := range fields {
			if strings.TrimSpace(v) == "" {
				continue
			}
			if err := mw.WriteField(k, strings.TrimSpace(v)); err != nil {
				wErr = err
				return
			}
		}
		if silent {
			if err := mw.WriteField("silent", "1"); err != nil {
				wErr = err
				return
			}
		}
		part, err := mw.CreateFormFile("file", filepath.Base(absPath))
		if err != nil {
			wErr = err
			return
		}
		if _, err := io.Copy(part, f); err != nil {
			wErr = err
		}
	}()

	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		_ = pr.Close()
		return nil, fmt.Errorf("publish work: %w", err)
	}
	defer resp.Body.Close()
	_ = pr.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, parsePeerHTTPError("work publish", resp.StatusCode, body)
	}
	return body, nil
}

func writeWorkPublishResult(body []byte, asJSON bool, out io.Writer) error {
	var payload struct {
		Work      store.Work        `json:"work"`
		Version   store.WorkVersion `json:"version"`
		MessageID string            `json:"messageId,omitempty"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return fmt.Errorf("decode publish response: %w", err)
	}
	if asJSON {
		var pretty bytes.Buffer
		_ = json.Indent(&pretty, body, "", "  ")
		_, _ = out.Write(pretty.Bytes())
		fmt.Fprintln(out)
		return nil
	}
	fmt.Fprintf(out, "已发布作品：%s（slug=%s, v%d, kind=%s, id=%s%s）\n",
		payload.Work.Title, payload.Work.Slug, payload.Version.Version, payload.Work.Kind, payload.Work.ID,
		galleryCountSuffix(payload.Version.ItemCount, payload.Work.Latest))
	return nil
}

// lockGalleryCount renders the trailing gallery member count suffix for text output.
func galleryCountSuffix(itemCount int, latest *store.WorkVersion) string {
	if n := max(itemCount, latestWorkItemCount(latest)); n > 0 {
		return fmt.Sprintf(", 图集 %d 张", n)
	}
	return ""
}

func latestWorkItemCount(latest *store.WorkVersion) int {
	if latest == nil {
		return 0
	}
	if latest.ItemCount > 0 {
		return latest.ItemCount
	}
	return len(latest.Items)
}

func runWorkOpenCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work open", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	version := fs.Int("version", 0, "Work version number (default: latest)")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Target topic ID in Clowder UI")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-version": true, "--version": true,
		"-topic": true, "--topic": true,
	}, map[string]bool{
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder work open <id|slug> [--version <n>] [--topic <id>] [--api <url>] [--json]")
	}
	target := strings.TrimSpace(fs.Arg(0))
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	reqBody := map[string]any{}
	if *version > 0 {
		reqBody["version"] = *version
	}
	if tid := strings.TrimSpace(*topicID); tid != "" {
		reqBody["topicId"] = tid
	}
	var res struct {
		Work    store.Work `json:"work"`
		Version int        `json:"version"`
		TopicID string     `json:"topicId,omitempty"`
	}
	if err := companionDoJSON(http.MethodPost, apiURL+"/api/v1/works/"+url.PathEscape(target)+"/open", reqBody, nil, &res); err != nil {
		return fmt.Errorf("open work %q failed: %w", target, err)
	}
	if *asJSON {
		return encodeIndentedJSON(out, res)
	}
	fmt.Fprintf(out, cliT("已在猫咖内打开作品：%s（slug=%s, v%d, id=%s）\n", "Opened work in Clowder: %s (slug=%s, v%d, id=%s)\n"),
		res.Work.Title, res.Work.Slug, res.Version, res.Work.ID)
	return nil
}

func runWorkShareCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work share", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	friendTarget := fs.String("friend", "", "Target friend name or device ID")
	groupTarget := fs.String("group", "", "Target cat group name or ID")
	catName := fs.String("cat", "", "Target friend cat name (optional)")
	version := fs.Int("version", 0, "Work version number (default: latest)")
	note := fs.String("note", "", "Optional message note to accompany the work")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Originating topic ID")
	agentID := fs.String("agent", os.Getenv("CLOWDER_AGENT_ID"), "Sending agent ID")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-friend": true, "--friend": true,
		"-group": true, "--group": true,
		"-cat": true, "--cat": true,
		"-version": true, "--version": true,
		"-note": true, "--note": true,
		"-topic": true, "--topic": true,
		"-agent": true, "--agent": true,
	}, map[string]bool{
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder work share <id|slug> (--friend <nameOrId> [--cat <catName>] | --group <groupNameOrId>) [--version <n>] [--note \"...\"] [--json]")
	}
	fTarget := strings.TrimSpace(*friendTarget)
	gTarget := strings.TrimSpace(*groupTarget)
	if (fTarget == "" && gTarget == "") || (fTarget != "" && gTarget != "") {
		return fmt.Errorf("请指定 --friend 或 --group 之一作为分享目标")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	targetKind := "friend"
	targetID := fTarget
	if gTarget != "" {
		targetKind = "group"
		targetID = gTarget
	}
	aid := strings.TrimSpace(*agentID)
	payload := map[string]any{
		"targetKind":  targetKind,
		"targetId":    targetID,
		"version":     *version,
		"text":        strings.TrimSpace(*note),
		"cat":         strings.TrimSpace(*catName),
		"topicId":     strings.TrimSpace(*topicID),
		"agentId":     aid,
		"directHuman": aid == "" && strings.TrimSpace(*catName) == "",
	}
	bodyBytes, _ := json.Marshal(payload)
	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works/"+url.PathEscape(strings.TrimSpace(fs.Arg(0)))+"/share", bytes.NewReader(bodyBytes))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 4 * time.Minute}).Do(req)
	if err != nil {
		return fmt.Errorf("share work failed: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))

	if *asJSON {
		_, _ = out.Write(raw)
		if len(raw) == 0 || raw[len(raw)-1] != '\n' {
			_, _ = fmt.Fprintln(out)
		}
		if resp.StatusCode >= 300 {
			return fmt.Errorf("work share failed (%d)", resp.StatusCode)
		}
		return nil
	}
	if resp.StatusCode == http.StatusAccepted {
		_, err := fmt.Fprintln(out, "已提交给主人确认，作品尚未发送，请等待审批结果，勿重复发送。")
		return err
	}
	if resp.StatusCode >= 300 {
		return parsePeerHTTPError("work share", resp.StatusCode, raw)
	}
	var res struct {
		TargetKind string `json:"targetKind"`
		TargetName string `json:"targetName"`
		Version    int    `json:"version"`
		Files      int    `json:"files"`
	}
	_ = json.Unmarshal(raw, &res)
	kindLabel := "好友"
	if res.TargetKind == "group" {
		kindLabel = "猫猫群"
	}
	fmt.Fprintf(out, "已分享作品 v%d 给%s「%s」（附件=%d）\n", res.Version, kindLabel, res.TargetName, res.Files)
	return nil
}

func runWorkListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", "", "Filter by topic ID")
	currentTopic := fs.Bool("current", false, "Only list works from the current topic ($CLOWDER_TOPIC_ID)")
	kind := fs.String("kind", "", "Filter by kind (html|image|doc|media)")
	query := fs.String("q", "", "Search query")
	limit := fs.Int("limit", 30, "Maximum number of works to list")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-kind": true, "--kind": true,
		"-q": true, "--q": true,
		"-limit": true, "--limit": true,
	}, map[string]bool{
		"-current": true, "--current": true,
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

	q := url.Values{}
	tid := strings.TrimSpace(*topicFlag)
	if tid == "" && *currentTopic {
		tid = strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	}
	if tid != "" {
		q.Set("topicId", tid)
	}
	if strings.TrimSpace(*kind) != "" {
		q.Set("kind", strings.TrimSpace(*kind))
	}
	if strings.TrimSpace(*query) != "" {
		q.Set("q", strings.TrimSpace(*query))
	}
	if *limit > 0 {
		q.Set("limit", strconv.Itoa(*limit))
	}

	endpoint := apiURL + "/api/v1/works"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return fmt.Errorf("list works: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parsePeerHTTPError("work list", resp.StatusCode, body)
	}

	var payload struct {
		Works []store.Work `json:"works"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return fmt.Errorf("decode works list: %w", err)
	}

	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(payload)
	}

	if len(payload.Works) == 0 {
		fmt.Fprintln(out, "作品库暂无匹配作品。")
		return nil
	}

	fmt.Fprintf(out, "作品列表（共 %d 件）：\n", len(payload.Works))
	for _, w := range payload.Works {
		origin := w.TopicTitle
		if origin == "" {
			origin = "全局"
		}
		fmt.Fprintf(out, "- [%s] %s  (slug=%s, v%d, 来源=%s%s)\n", w.Kind, w.Title, w.Slug, w.LatestVersion, origin,
			galleryCountSuffix(0, w.Latest))
	}
	return nil
}

func runWorkRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	targets := fs.Args()
	if len(targets) == 0 {
		return fmt.Errorf("usage: clowder work rm <id|slug>... [--api <url>] [--json]")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	resolved, err := resolveWorkTargets(apiURL, targets)
	if err != nil {
		return err
	}
	removed := make([]store.Work, 0, len(resolved))
	for _, w := range resolved {
		if err := companionDoJSON(http.MethodDelete, apiURL+"/api/v1/works/"+url.PathEscape(w.ID), nil, nil, nil); err != nil {
			return fmt.Errorf("remove work %q (%s) failed: %w", w.Title, w.ID, err)
		}
		removed = append(removed, w)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, w := range removed {
		fmt.Fprintf(out, cliT("已删除作品：%s (slug=%s, id=%s)\n", "Deleted work: %s (slug=%s, id=%s)\n"), w.Title, w.Slug, w.ID)
	}
	return nil
}

func resolveWorkTargets(apiURL string, queries []string) ([]store.Work, error) {
	seen := make(map[string]bool, len(queries))
	out := make([]store.Work, 0, len(queries))
	for _, raw := range queries {
		q := strings.TrimSpace(raw)
		if q == "" {
			return nil, fmt.Errorf("work selector is required")
		}
		var w store.Work
		if err := companionDoJSON(http.MethodGet, apiURL+"/api/v1/works/"+url.PathEscape(q), nil, nil, &w); err != nil {
			return nil, fmt.Errorf("work %q not found: %w", q, err)
		}
		if seen[w.ID] {
			continue
		}
		seen[w.ID] = true
		out = append(out, w)
	}
	return out, nil
}
