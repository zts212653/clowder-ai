// Package sqliteutil centralizes SQLite connection policy. The host registers
// the driver so the thin desktop shell can still link runtime without SQLite.
package sqliteutil

import (
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"unicode"
)

// LowerFunc returns "unicode_lower" when s has non-ASCII cased runes, else "lower".
func LowerFunc(s string) string {
	for _, r := range s {
		if r > unicode.MaxASCII && (unicode.SimpleFold(r) != r || unicode.ToUpper(r) != r || unicode.ToLower(r) != r) {
			return "unicode_lower"
		}
	}
	return "lower"
}

// WALDSN builds the canonical WAL SQLite DSN with shared busy_timeout and journal size limit.
func WALDSN(uri, options string) string {
	const wal = "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=journal_size_limit(8388608)"
	return uri + wal + "&" + options
}

// OpenWAL applies the limit on every physical connection. SQLite trims stale
// space on WAL reuse, retaining 8 MiB (about twice the default 1000 × 4 KiB
// checkpoint interval). Active transactions can still grow beyond the limit.
func OpenWAL(uri, options string) (*sql.DB, error) {
	return sql.Open("sqlite", WALDSN(uri, options))
}

func OpenReadOnly(uri string, busyMS int) (*sql.DB, error) {
	return sql.Open("sqlite", fmt.Sprintf("%s?mode=ro&_pragma=busy_timeout(%d)&_pragma=query_only(ON)", uri, busyMS))
}

var memDBSeq atomic.Uint64

// MemoryDSN builds a unique shared-cache in-memory SQLite DSN.
func MemoryDSN() string {
	return fmt.Sprintf("file:clowder_mem_%d?mode=memory&cache=shared&_pragma=foreign_keys(ON)", memDBSeq.Add(1))
}

func OpenMemory() (*sql.DB, error) {
	return sql.Open("sqlite", MemoryDSN())
}

// FileURI escapes an absolute path, including Windows drive letters and UNC paths.
func FileURI(p string) string {
	slashed := filepath.ToSlash(p)
	// Normalize Windows drive-letter and UNC backslashes even when exercised on Unix tests.
	if strings.HasPrefix(slashed, `\\`) || (len(slashed) >= 3 && ((slashed[0] >= 'A' && slashed[0] <= 'Z') || (slashed[0] >= 'a' && slashed[0] <= 'z')) && slashed[1] == ':' && slashed[2] == '\\') {
		slashed = strings.ReplaceAll(slashed, `\`, "/")
	}
	if strings.HasPrefix(slashed, "//") {
		rest := strings.TrimPrefix(slashed, "//")
		host, restPath, _ := strings.Cut(rest, "/")
		u := url.URL{Scheme: "file", Host: host, Path: "/" + restPath}
		return u.String()
	}
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := url.URL{Scheme: "file", Path: slashed}
	return u.String()
}
