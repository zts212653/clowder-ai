package runtime

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
)

const (
	maxToolImageExtractDepth = 6
	maxToolImagesPerResult   = 16
)

type toolResultObject struct {
	Type        string          `json:"type"`
	Text        string          `json:"text"`
	Data        string          `json:"data"`
	MimeType    string          `json:"mimeType"`
	MimeTypeSnk string          `json:"mime_type"`
	MediaType   string          `json:"media_type"`
	URL         string          `json:"url"`
	Name        string          `json:"name"`
	Filename    string          `json:"filename"`
	Content     json.RawMessage `json:"content"`
	Result      json.RawMessage `json:"result"`
	Output      json.RawMessage `json:"output"`
	Attachments json.RawMessage `json:"attachments"`
	Source      *struct {
		Type      string `json:"type"`
		MediaType string `json:"media_type"`
		MimeType  string `json:"mimeType"`
		Data      string `json:"data"`
		URL       string `json:"url"`
	} `json:"source"`
	ImageURL json.RawMessage `json:"image_url"`
	Resource *struct {
		URI         string `json:"uri"`
		MimeType    string `json:"mimeType"`
		MimeTypeSnk string `json:"mime_type"`
		Blob        string `json:"blob"`
		Text        string `json:"text"`
	} `json:"resource"`
}

// parseDataURIImage extracts MIME type and base64 payload from a "data:image/...;base64,..." string.
func parseDataURIImage(raw string) (ToolImage, bool) {
	s := strings.TrimSpace(raw)
	if !strings.HasPrefix(strings.ToLower(s), "data:image/") {
		return ToolImage{}, false
	}
	comma := strings.IndexByte(s, ',')
	if comma <= 5 || comma >= len(s)-1 {
		return ToolImage{}, false
	}
	header := s[5:comma]
	payload := strings.TrimSpace(s[comma+1:])
	if payload == "" {
		return ToolImage{}, false
	}
	parts := strings.Split(header, ";")
	mimeType := strings.ToLower(strings.TrimSpace(parts[0]))
	if !strings.HasPrefix(mimeType, "image/") {
		return ToolImage{}, false
	}
	isBase64 := false
	for _, p := range parts[1:] {
		if strings.EqualFold(strings.TrimSpace(p), "base64") {
			isBase64 = true
			break
		}
	}
	if !isBase64 {
		return ToolImage{}, false
	}
	return ToolImage{
		MimeType: mimeType,
		Data:     payload,
	}, true
}

func normalizeToolImageMIME(raw string) string {
	m := strings.ToLower(strings.TrimSpace(raw))
	if idx := strings.IndexByte(m, ';'); idx >= 0 {
		m = strings.TrimSpace(m[:idx])
	}
	if strings.HasPrefix(m, "image/") {
		return m
	}
	return ""
}

// extractToolResultTextAndImages walks a tool result payload (string, array, or structured
// MCP / Anthropic / ACP / OpenAI / Pi / Codex JSON) and splits human-readable text from
// any embedded inline images so megabytes of base64 never leak into text outputs.
func extractToolResultTextAndImages(raw json.RawMessage) (string, []ToolImage) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", nil
	}
	var texts []string
	var images []ToolImage
	walkToolResultValue(trimmed, 0, &texts, &images)
	return strings.Join(texts, "\n"), images
}

func walkToolResultValue(raw json.RawMessage, depth int, texts *[]string, images *[]ToolImage) {
	if depth > maxToolImageExtractDepth {
		return
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return
	}

	switch trimmed[0] {
	case '"':
		var s string
		if json.Unmarshal(trimmed, &s) != nil || s == "" {
			return
		}
		if img, ok := parseDataURIImage(s); ok {
			appendExtractedToolImage(images, img)
			return
		}
		*texts = append(*texts, s)

	case '[':
		var arr []json.RawMessage
		if json.Unmarshal(trimmed, &arr) != nil {
			return
		}
		for _, item := range arr {
			walkToolResultValue(item, depth+1, texts, images)
		}

	case '{':
		var obj toolResultObject
		if json.Unmarshal(trimmed, &obj) != nil {
			return
		}
		walkToolResultObject(&obj, depth, texts, images)
	}
}

func walkToolResultObject(obj *toolResultObject, depth int, texts *[]string, images *[]ToolImage) {
	blockType := strings.ToLower(strings.TrimSpace(obj.Type))
	imgName := firstNonEmptyStr(obj.Name, obj.Filename)

	switch blockType {
	case "image":
		extractToolImageBlock(obj, imgName, images)
		return
	case "image_url":
		extractToolImageURLBlock(obj, imgName, images)
		return
	case "resource":
		extractToolResourceBlock(obj, imgName, texts, images)
		return
	case "text":
		if obj.Text != "" {
			*texts = append(*texts, obj.Text)
		}
		return
	case "file":
		if extractToolFileBlock(obj, imgName, images) {
			return
		}
	}

	// Generic wrapper objects (ACP ToolCallContent {"type":"content","content":{...}},
	// MCP CallToolResult {"content":[...]}, Pi {"content":[...]}, OpenCode attachments, etc.).
	if obj.Text != "" {
		*texts = append(*texts, obj.Text)
	}
	if len(obj.Content) > 0 {
		walkToolResultValue(obj.Content, depth+1, texts, images)
	}
	if len(obj.Result) > 0 {
		walkToolResultValue(obj.Result, depth+1, texts, images)
	}
	if len(obj.Output) > 0 {
		walkToolResultValue(obj.Output, depth+1, texts, images)
	}
	if len(obj.Attachments) > 0 {
		walkToolResultValue(obj.Attachments, depth+1, texts, images)
	}
}

func extractToolImageBlock(obj *toolResultObject, imgName string, images *[]ToolImage) {
	// 1. Standard MCP / ACP / Pi: {"type":"image","data":"...","mimeType":"image/png"}
	if data := strings.TrimSpace(obj.Data); data != "" {
		if parsed, ok := parseDataURIImage(data); ok {
			if imgName != "" {
				parsed.Name = imgName
			}
			appendExtractedToolImage(images, parsed)
			return
		}
		mimeType := normalizeToolImageMIME(firstNonEmptyStr(obj.MimeType, obj.MimeTypeSnk, obj.MediaType))
		appendExtractedToolImage(images, ToolImage{
			MimeType: mimeType,
			Data:     data,
			Name:     imgName,
		})
		return
	}
	// 2. Anthropic / Claude: {"type":"image","source":{"type":"base64","media_type":"image/png","data":"..."}}
	if obj.Source != nil {
		if data := strings.TrimSpace(obj.Source.Data); data != "" {
			mimeType := normalizeToolImageMIME(firstNonEmptyStr(obj.Source.MediaType, obj.Source.MimeType))
			appendExtractedToolImage(images, ToolImage{
				MimeType: mimeType,
				Data:     data,
				Name:     imgName,
			})
			return
		}
		if parsed, ok := parseDataURIImage(obj.Source.URL); ok {
			if imgName != "" {
				parsed.Name = imgName
			}
			appendExtractedToolImage(images, parsed)
			return
		}
	}
	// 3. Data URI on url field
	if parsed, ok := parseDataURIImage(obj.URL); ok {
		if imgName != "" {
			parsed.Name = imgName
		}
		appendExtractedToolImage(images, parsed)
	}
}

func extractToolImageURLBlock(obj *toolResultObject, imgName string, images *[]ToolImage) {
	var urlStr string
	if len(obj.ImageURL) > 0 {
		if json.Unmarshal(obj.ImageURL, &urlStr) != nil {
			var nested struct {
				URL string `json:"url"`
			}
			if json.Unmarshal(obj.ImageURL, &nested) == nil {
				urlStr = nested.URL
			}
		}
	}
	if urlStr == "" {
		urlStr = obj.URL
	}
	if parsed, ok := parseDataURIImage(urlStr); ok {
		if imgName != "" {
			parsed.Name = imgName
		}
		appendExtractedToolImage(images, parsed)
	}
}

func extractToolResourceBlock(obj *toolResultObject, imgName string, texts *[]string, images *[]ToolImage) {
	if obj.Resource == nil {
		return
	}
	mimeType := normalizeToolImageMIME(firstNonEmptyStr(obj.Resource.MimeType, obj.Resource.MimeTypeSnk))
	if blob := strings.TrimSpace(obj.Resource.Blob); blob != "" && mimeType != "" {
		name := imgName
		if name == "" && obj.Resource.URI != "" {
			name = filepath.Base(obj.Resource.URI)
		}
		appendExtractedToolImage(images, ToolImage{
			MimeType: mimeType,
			Data:     blob,
			Name:     name,
		})
		return
	}
	if obj.Resource.Text != "" {
		*texts = append(*texts, obj.Resource.Text)
	}
}

func extractToolFileBlock(obj *toolResultObject, imgName string, images *[]ToolImage) bool {
	// OpenCode / generic file attachment part with data URI or mime+url.
	if parsed, ok := parseDataURIImage(obj.URL); ok {
		if imgName != "" {
			parsed.Name = imgName
		}
		appendExtractedToolImage(images, parsed)
		return true
	}
	if data := strings.TrimSpace(obj.Data); data != "" {
		if mimeType := normalizeToolImageMIME(firstNonEmptyStr(obj.MimeType, obj.MimeTypeSnk, obj.MediaType)); mimeType != "" {
			appendExtractedToolImage(images, ToolImage{
				MimeType: mimeType,
				Data:     data,
				Name:     imgName,
			})
			return true
		}
	}
	return false
}

func appendExtractedToolImage(images *[]ToolImage, img ToolImage) {
	if len(*images) >= maxToolImagesPerResult {
		return
	}
	if strings.TrimSpace(img.Data) == "" && strings.TrimSpace(img.Path) == "" {
		return
	}
	*images = append(*images, img)
}

var runtimeImageExts = map[string]bool{
	".png":  true,
	".jpg":  true,
	".jpeg": true,
	".gif":  true,
	".webp": true,
	".svg":  true,
	".bmp":  true,
	".avif": true,
	".ico":  true,
}

func isImageFilePath(p string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(p)))
	return runtimeImageExts[ext]
}

// extractImagePathFromRawInput checks common file-path keys in a tool's raw JSON input
// (e.g. ACP read_file rawInput {"Path":"/abs/shot.png"}) and returns the first image path.
func extractImagePathFromRawInput(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		if isImageFilePath(s) {
			return strings.TrimSpace(s)
		}
		return ""
	}
	var obj map[string]any
	if json.Unmarshal(trimmed, &obj) == nil {
		for _, k := range []string{
			"Path", "path", "file_path", "filePath", "filepath", "file",
			"target_file", "TargetFile", "AbsolutePath", "absolute_path",
			"image_path", "output_path", "save_path", "screenshot_path",
		} {
			if v, ok := obj[k].(string); ok && isImageFilePath(v) {
				return strings.TrimSpace(v)
			}
		}
	}
	return ""
}
