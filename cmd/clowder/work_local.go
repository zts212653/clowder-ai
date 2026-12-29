package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func isLoopbackAPIURL(apiURL string) bool {
	u, err := url.Parse(strings.TrimSpace(apiURL))
	if err != nil || u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
		return false
	}
	return netproxy.IsLoopbackTarget(u)
}

func isMissingFromLocalRoute(status int, contentType string, body []byte) bool {
	mediaType, _, _ := mime.ParseMediaType(contentType)
	trimmed := strings.TrimSpace(string(body))
	if status == http.StatusMethodNotAllowed {
		return mediaType == "text/plain"
	}
	if status != http.StatusNotFound {
		return false
	}
	if mediaType == "text/plain" && trimmed == "404 page not found" {
		return true
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return false
	}
	if _, hasCode := payload["code"]; hasCode {
		return false
	}
	errMsg, ok := payload["error"].(string)
	return ok && errMsg == "api route not found" && len(payload) == 1
}

func publishWorkFromLocal(apiURL, absPath string, fields map[string]string, silent bool) ([]byte, int, string, error) {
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
		return nil, 0, "", err
	}
	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works/from-local", bytes.NewReader(data))
	if err != nil {
		return nil, 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, 0, "", fmt.Errorf("publish work: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	contentType := resp.Header.Get("Content-Type")
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return body, resp.StatusCode, contentType, parsePeerHTTPError("work publish", resp.StatusCode, body)
	}
	return body, resp.StatusCode, contentType, nil
}

func resolveWorkProjectFilter(apiURL, selector string) (store.Project, error) {
	projects, _, err := fetchProjectsFromAPI(apiURL)
	if err != nil {
		return store.Project{}, err
	}
	if p, err := resolveProjectTarget(projects, selector); err == nil {
		return p, nil
	} else {
		expanded := expandProjectHomePath(strings.TrimSpace(selector))
		if !looksLikePathSelector(expanded) {
			return store.Project{}, err
		}
		abs, absErr := filepath.Abs(expanded)
		if absErr != nil {
			return store.Project{}, err
		}
		var best store.Project
		bestLen := -1
		for _, p := range projects {
			if procutil.HasPathPrefix(abs, p.Path) && len(p.Path) > bestLen {
				best, bestLen = p, len(p.Path)
			}
		}
		if bestLen >= 0 {
			return best, nil
		}
		return store.Project{}, err
	}
}

func formatWorkSourceLine(srcPath, status string) string {
	srcPath = strings.TrimSpace(srcPath)
	if srcPath == "" {
		return ""
	}
	switch status {
	case "present":
		return fmt.Sprintf("%s [%s]", srcPath, cliT("存在", "present"))
	case "missing":
		return fmt.Sprintf("%s [%s]", srcPath, cliT("已移走", "missing"))
	default:
		return srcPath
	}
}

func printWorkListText(out io.Writer, works []store.Work, includeVersions bool) {
	if len(works) == 0 {
		fmt.Fprintln(out, "作品库暂无匹配作品。")
		return
	}
	fmt.Fprintf(out, "作品列表（共 %d 件）：\n", len(works))
	for _, w := range works {
		origin := w.TopicTitle
		if origin == "" {
			origin = "全局"
		}
		projPart := ""
		if w.ProjectName != "" {
			projPart = fmt.Sprintf(", 项目=%s", w.ProjectName)
		}
		fmt.Fprintf(out, "- [%s] %s  (slug=%s, v%d%s, 来源=%s%s)\n", w.Kind, w.Title, w.Slug, w.LatestVersion, projPart, origin,
			galleryCountSuffix(0, w.Latest))
		if includeVersions && len(w.Versions) > 0 {
			for _, v := range w.Versions {
				if src := formatWorkSourceLine(v.SourcePath, v.SourceStatus); src != "" {
					fmt.Fprintf(out, "  v%d %s  源文件：%s\n", v.Version, v.FileName, src)
				} else {
					fmt.Fprintf(out, "  v%d %s\n", v.Version, v.FileName)
				}
			}
		} else if w.Latest != nil {
			if src := formatWorkSourceLine(w.Latest.SourcePath, w.Latest.SourceStatus); src != "" {
				fmt.Fprintf(out, "  源文件：%s\n", src)
			}
		}
	}
}
