package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) registerArtifactsRoutes() {
	for _, method := range []string{"POST", "PUT"} {
		s.mux.HandleFunc(method+" /api/v1/artifacts/mcp", s.handleArtifactsMCP)
	}
}

const (
	artifactInstructions       = "Publish only finished deliverables requested by the user. Exclude ordinary source code, temporary files and verification screenshots. Use publish_artifact OR clowder work publish once, never both. Reuse the slug for revisions."
	maxInlineArtifactHTMLBytes = 2 * 1024 * 1024 // 2 MiB cap for inline JSON-RPC html arguments
)

func artifactTools() []map[string]any {
	tool := func(name, desc string, props map[string]any, required ...string) map[string]any {
		fields := map[string]any{}
		for key, schema := range props {
			fields[key] = schema
		}
		schema := map[string]any{"type": "object", "properties": fields, "additionalProperties": false}
		if len(required) > 0 {
			schema["required"] = required
		}
		return map[string]any{"name": name, "description": desc, "inputSchema": schema}
	}
	str := func() map[string]any { return map[string]any{"type": "string"} }
	version := map[string]any{"id": str(), "version": map[string]any{"type": "integer"}}
	filePathsSchema := map[string]any{
		"type":     "array",
		"items":    map[string]any{"type": "string"},
		"minItems": 2,
		"maxItems": maxWorkGalleryItems,
	}
	return []map[string]any{
		tool("publish_artifact", artifactInstructions+" Supply exactly one of file_path (single file), file_paths (2-100 ordered images for a gallery) or inline html (up to 2 MiB, optional name).", map[string]any{
			"file_path": str(), "file_paths": filePathsSchema, "html": str(), "name": str(), "slug": str(), "title": str(), "note": str(),
		}),
		tool("list_artifacts", "Find works by query, kind (html, image, doc, media) or current topic. Default 20, maximum 50. Gallery artifacts include itemCount.", map[string]any{
			"q": str(), "kind": str(), "current_topic": map[string]any{"type": "boolean"}, "limit": map[string]any{"type": "integer"},
		}),
		tool("read_artifact", "Read by ID or slug, default latest version. Text up to 200 KiB, metadata only for binary files. Gallery versions return itemCount and items.", version, "id"),
		tool("open_artifact", "Open by ID or slug in the default browser only when the user explicitly asks to view it.", version, "id"),
		tool("delete_artifact", "Delete all versions by ID or slug only when the user explicitly requests deletion.", map[string]any{"id": str()}, "id"),
	}
}

type artifactArgs struct {
	FilePath                             string   `json:"file_path"`
	FilePaths                            []string `json:"file_paths"`
	HTML                                 *string
	Name, Slug, Title, Note, Q, Kind, ID string
	CurrentTopic                         bool `json:"current_topic"`
	Version                              *int
	Limit                                int
}

func (s *Server) handleArtifactsMCP(w http.ResponseWriter, r *http.Request) {
	if relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r) || (r.Method == "POST" && r.Header.Get("Origin") != "") {
		writeErr(w, 403, errors.New("local MCP only"))
		return
	}
	if r.Method == "PUT" {
		var in struct{ Enabled *bool }
		if err := decodeJSON(r, &in); err != nil || in.Enabled == nil {
			writeDecodeErr(w, err, "enabled is required")
			return
		}
		out, err := s.toggleContextMCP("artifacts", *in.Enabled)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, out)
		return
	}
	var req struct {
		JSONRPC, Method string
		ID, Params      json.RawMessage
	}
	resp := map[string]any{"jsonrpc": "2.0", "id": nil}
	fail := func(code int, msg string) {
		resp["error"] = map[string]any{"code": code, "message": msg}
		writeJSON(w, 200, resp)
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, mcpstdio.MaxRequestBytes))
	if err != nil {
		fail(-32600, err.Error())
		return
	}
	if json.Unmarshal(body, &req) != nil {
		fail(-32700, "parse error")
		return
	}
	resp["id"] = req.ID
	if req.JSONRPC != "2.0" || req.Method == "" {
		fail(-32600, "invalid request")
		return
	}
	if strings.HasPrefix(req.Method, "notifications/") {
		w.WriteHeader(202)
		return
	}
	if len(req.ID) == 0 {
		fail(-32600, "request id required")
		return
	}
	switch req.Method {
	case "initialize":
		var p struct{ ProtocolVersion string }
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &p) != nil {
			fail(-32602, "invalid params")
			return
		}
		switch p.ProtocolVersion {
		case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
		default:
			p.ProtocolVersion = "2025-06-18"
		}
		resp["result"] = map[string]any{"protocolVersion": p.ProtocolVersion, "capabilities": map[string]any{"tools": struct{}{}}, "serverInfo": map[string]string{"name": "clowder-artifacts", "version": "1.0.0"}, "instructions": artifactInstructions}
	case "ping":
		resp["result"] = struct{}{}
	case "tools/list":
		resp["result"] = map[string]any{"tools": artifactTools()}
	case "tools/call":
		var call struct {
			Name      string
			Arguments artifactArgs
		}
		if json.Unmarshal(req.Params, &call) != nil || call.Name == "" {
			fail(-32602, "invalid tool arguments")
			return
		}
		out, err := s.callArtifact(r, call.Name, call.Arguments)
		data, _ := json.Marshal(out)
		text := string(data)
		if err != nil {
			text = err.Error()
		}
		resp["result"] = map[string]any{"isError": err != nil, "content": []map[string]string{{"type": "text", "text": text}}}
	default:
		fail(-32601, "method not found")
		return
	}
	writeJSON(w, 200, resp)
}

func (s *Server) artifactMetadata(work store.Work, version int) map[string]any {
	path := fmt.Sprintf("/api/v1/works/%s/versions/%d/raw", url.PathEscape(work.ID), version)
	out := map[string]any{"id": work.ID, "slug": work.Slug, "title": work.Title, "kind": work.Kind, "version": version, "latestVersion": work.LatestVersion, "url": path, "localUrl": s.browserServerURL() + path}
	if work.TopicID != "" {
		out["topicId"] = work.TopicID
	}
	if work.Latest != nil && work.Latest.Version == version {
		if n := workVersionItemCount(*work.Latest); n > 0 {
			out["itemCount"] = n
		}
		if len(work.Latest.Items) > 0 {
			out["items"] = work.Latest.Items
		}
	}
	return out
}

func (s *Server) callArtifact(r *http.Request, name string, a artifactArgs) (any, error) {
	ctx := r.Context()
	topic := strings.TrimSpace(r.Header.Get(memory.HeaderTopicID))
	switch name {
	case "publish_artifact":
		return s.publishArtifact(r, a, topic)
	case "list_artifacts":
		if a.Limit <= 0 {
			a.Limit = 20
		}
		filter := store.ListWorksFilter{Query: a.Q, Kind: store.WorkKind(a.Kind), Limit: min(a.Limit, 50)}
		if a.CurrentTopic {
			if topic == "" {
				return nil, errors.New("no current topic")
			}
			filter.TopicID = topic
		}
		works, err := s.store.ListWorks(ctx, filter)
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(works))
		for _, work := range works {
			items = append(items, s.artifactMetadata(work, work.LatestVersion))
		}
		return map[string]any{"artifacts": items}, nil
	case "delete_artifact", "open_artifact", "read_artifact":
		if strings.TrimSpace(a.ID) == "" {
			return nil, errors.New("id is required")
		}
	default:
		return nil, errors.New("unknown artifact tool")
	}
	if name == "delete_artifact" {
		deleted, err := s.deleteWork(ctx, strings.TrimSpace(a.ID))
		if err != nil {
			return nil, err
		}
		return map[string]any{"deleted": true, "id": deleted.ID}, nil
	}
	root, err := s.engineWorksRoot()
	if err != nil {
		return nil, err
	}
	work, err := s.store.GetWork(ctx, strings.TrimSpace(a.ID))
	if err != nil {
		return nil, err
	}
	version := work.LatestVersion
	if a.Version != nil {
		version = *a.Version
	}
	r.SetPathValue("id", work.ID)
	r.SetPathValue("ver", strconv.Itoa(version))
	_, ver, path, _, err := s.resolveWorkVersionSnapshot(r, root)
	if err != nil {
		return nil, err
	}
	out := s.artifactMetadata(work, version)
	if name == "open_artifact" {
		target := out["localUrl"].(string)
		u, err := url.Parse(target)
		if err != nil || !netproxy.IsLoopbackTarget(u) {
			return nil, errors.New("expected local preview URL")
		}
		return out, s.osHooks.openURL(target)
	}
	decorateWorkURLs(&work)
	out["versions"] = work.Versions
	out["fileName"] = ver.FileName
	out["mimeType"] = ver.MimeType
	// Gallery versions expose the ordered member manifest in metadata; single-file versions
	// (and older gallery versions without items) omit these keys.
	if n := workVersionItemCount(ver); n > 0 && len(ver.Items) == n {
		out["itemCount"] = n
		out["items"] = ver.Items
	}
	if strings.HasPrefix(ver.MimeType, "text/") || workMediaType(ver.MimeType) == "application/json" {
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		const limit = 200 << 10
		b, err := io.ReadAll(io.LimitReader(f, limit+1))
		if err != nil {
			return nil, err
		}
		out["text"] = strings.ToValidUTF8(string(b[:min(len(b), limit)]), "")
		out["truncated"] = len(b) > limit
	}
	return out, nil
}

func (s *Server) publishArtifact(r *http.Request, a artifactArgs, topic string) (any, error) {
	single := strings.TrimSpace(a.FilePath) != ""
	gallery := len(a.FilePaths) > 0
	sources := 0
	if single {
		sources++
	}
	if gallery {
		sources++
	}
	if a.HTML != nil {
		sources++
	}
	if sources != 1 {
		return nil, errors.New("supply exactly one of file_path, file_paths or html")
	}
	root, err := s.engineWorksRoot()
	if err != nil {
		return nil, err
	}
	in := workPublishInput{Root: root, Slug: a.Slug, Title: a.Title, Note: a.Note, TopicID: topic, AgentID: r.Header.Get(memory.HeaderAgentID)}
	in.AllowMissingTopic = true
	if gallery {
		// Member count is validated before any path is touched; each path then gets the
		// same UNC/device, absolute, EvalPath and regular-file checks as single-file publishing.
		if len(a.FilePaths) < 2 {
			return nil, errors.New("file_paths requires at least 2 image files")
		}
		if len(a.FilePaths) > maxWorkGalleryItems {
			return nil, fmt.Errorf("file_paths supports at most %d images", maxWorkGalleryItems)
		}
		files, err := resolveGalleryArtifactFiles(a.FilePaths)
		if err != nil {
			return nil, err
		}
		defer closeGalleryArtifactFiles(files)
		if strings.TrimSpace(a.Slug) == "" {
			a.Slug = generatedArtifactSlug(a.Title)
		}
		in.Slug = a.Slug
		in.Files = files
		result, _, err := s.publishWorkGallery(r.Context(), in)
		if err != nil {
			return nil, err
		}
		out := s.artifactMetadata(result.Work, result.Version.Version)
		if result.MessageID != "" {
			out["messageId"] = result.MessageID
		}
		return out, nil
	}
	if a.HTML != nil {
		if len(*a.HTML) > maxInlineArtifactHTMLBytes {
			return nil, errors.New("html exceeds 2 MiB")
		}
		name := strings.TrimSpace(a.Name)
		if name == "" {
			name = "artifact"
		}
		in.FileName = strings.TrimSuffix(name, filepath.Ext(name)) + ".html"
		in.File = strings.NewReader(*a.HTML)
	} else {
		if procutil.IsUNCOrDevicePath(a.FilePath) {
			return nil, procutil.ErrPathUNCOrDevice
		}
		if !filepath.IsAbs(a.FilePath) {
			return nil, errors.New("file_path must be absolute")
		}
		path, err := procutil.EvalPath(a.FilePath)
		if err != nil {
			return nil, err
		}
		if procutil.IsUNCOrDevicePath(path) {
			return nil, procutil.ErrPathUNCOrDevice
		}
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("file_path must point to a regular file")
		}
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		in.File, in.FileName, in.SourcePath = f, filepath.Base(path), path
	}
	if strings.TrimSpace(a.Slug) == "" {
		in.Slug = generatedArtifactSlug(a.Title)
	}
	result, _, err := s.publishWork(r.Context(), in)
	if err != nil {
		return nil, err
	}
	out := s.artifactMetadata(result.Work, result.Version.Version)
	if result.MessageID != "" {
		out["messageId"] = result.MessageID
	}
	return out, nil
}

// generatedArtifactSlug derives a random-suffixed slug from the title when the caller omits one.
func generatedArtifactSlug(title string) string {
	seed := store.NormalizeWorkSlug(title, "artifact")
	if len(seed) > 60 {
		seed = strings.ToValidUTF8(seed[:60], "")
	}
	return seed + "-" + uuid.NewString()[:8]
}

// closeGalleryArtifactFiles releases every opened gallery member file.
func closeGalleryArtifactFiles(files []workUploadFile) {
	for i := range files {
		if c, ok := files[i].File.(io.Closer); ok {
			_ = c.Close()
		}
	}
}

// resolveGalleryArtifactFiles opens every gallery member for streaming. On any failure all
// already-opened files are closed before returning.
func resolveGalleryArtifactFiles(paths []string) ([]workUploadFile, error) {
	files := make([]workUploadFile, 0, len(paths))
	for i, raw := range paths {
		if procutil.IsUNCOrDevicePath(raw) {
			closeGalleryArtifactFiles(files)
			return nil, procutil.ErrPathUNCOrDevice
		}
		if !filepath.IsAbs(raw) {
			closeGalleryArtifactFiles(files)
			return nil, fmt.Errorf("file_paths[%d] must be absolute", i)
		}
		path, err := procutil.EvalPath(raw)
		if err != nil {
			closeGalleryArtifactFiles(files)
			return nil, fmt.Errorf("file_paths[%d]: %w", i, err)
		}
		if procutil.IsUNCOrDevicePath(path) {
			closeGalleryArtifactFiles(files)
			return nil, procutil.ErrPathUNCOrDevice
		}
		info, err := os.Stat(path)
		if err != nil {
			closeGalleryArtifactFiles(files)
			return nil, fmt.Errorf("file_paths[%d]: %w", i, err)
		}
		if !info.Mode().IsRegular() {
			closeGalleryArtifactFiles(files)
			return nil, fmt.Errorf("file_paths[%d] must point to a regular file", i)
		}
		f, err := os.Open(path)
		if err != nil {
			closeGalleryArtifactFiles(files)
			return nil, fmt.Errorf("file_paths[%d]: %w", i, err)
		}
		files = append(files, workUploadFile{FileName: filepath.Base(path), File: f})
	}
	return files, nil
}
