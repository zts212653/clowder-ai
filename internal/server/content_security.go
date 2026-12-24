package server

import (
	"mime"
	"strings"
)

const (
	attachmentSandboxCSP      = "sandbox; default-src 'none';"
	attachmentImageSandboxCSP = "sandbox; default-src 'none'; style-src 'unsafe-inline';"
)

var activeDocumentExts = map[string]bool{
	".html":   true,
	".htm":    true,
	".xhtml":  true,
	".xht":    true,
	".shtml":  true,
	".shtm":   true,
	".mhtml":  true,
	".mht":    true,
	".xml":    true,
	".xsl":    true,
	".xslt":   true,
	".rdf":    true,
	".rss":    true,
	".atom":   true,
	".mathml": true,
	".mml":    true,
	".xul":    true,
	".swf":    true,
	".htc":    true,
	".svgz":   true,
}

var activeDocumentMIMEs = map[string]bool{
	"text/html":                     true,
	"application/xhtml+xml":         true,
	"text/xml":                      true,
	"application/xml":               true,
	"text/xsl":                      true,
	"application/xslt+xml":          true,
	"application/rdf+xml":           true,
	"application/rss+xml":           true,
	"application/atom+xml":          true,
	"application/mathml+xml":        true,
	"text/mathml":                   true,
	"text/webviewhtml":              true,
	"text/cache-manifest":           true,
	"multipart/related":             true,
	"message/rfc822":                true,
	"multipart/x-mixed-replace":     true,
	"application/x-shockwave-flash": true,
}

func parseBaseMediaType(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if mediaType, _, err := mime.ParseMediaType(raw); err == nil && mediaType != "" {
		return strings.ToLower(strings.TrimSpace(mediaType))
	}
	if idx := strings.IndexByte(raw, ';'); idx >= 0 {
		raw = raw[:idx]
	}
	return strings.ToLower(strings.TrimSpace(raw))
}

// isActiveDocumentType reports whether a file extension or MIME type can execute scripts
// or render active markup when opened directly in a browser (excluding SVG images, which
// are handled separately under a strict sandboxed image CSP).
func isActiveDocumentType(ext, mimeType string) bool {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if activeDocumentExts[ext] {
		return true
	}
	media := parseBaseMediaType(mimeType)
	if activeDocumentMIMEs[media] {
		return true
	}
	if strings.HasSuffix(media, "+xml") && media != "image/svg+xml" {
		return true
	}
	return false
}

// isNonHTMLActiveDocument reports whether ext or mimeType identifies an active markup/document
// format other than plain HTML (.html/.htm / text/html), such as XHTML, XML, XSL, SHTML, MHTML,
// or compressed SVGZ.
func isNonHTMLActiveDocument(ext, mimeType string) bool {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext != "" && ext != ".html" && ext != ".htm" && activeDocumentExts[ext] {
		return true
	}
	media := parseBaseMediaType(mimeType)
	if media == "" || media == "text/html" {
		return false
	}
	return isActiveDocumentType("", media)
}
