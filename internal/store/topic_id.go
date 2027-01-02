package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	// ShortTopicIDLen is the length (in lowercase hex characters, 40 bits of entropy)
	// of newly generated topic IDs. Existing 36-char UUIDs remain valid indefinitely.
	ShortTopicIDLen = 10
	// MinTopicIDPrefixLen is the minimum prefix length accepted by ResolveTopicID.
	MinTopicIDPrefixLen = 6

	maxTopicIDGenAttempts       = 5
	maxAmbiguousTopicCandidates = 5
)

// TopicIDMatch describes a single candidate topic returned in AmbiguousTopicIDError.
type TopicIDMatch struct {
	ID    string
	Title string
}

// AmbiguousTopicIDError reports that a short topic ID prefix matched multiple topics.
type AmbiguousTopicIDError struct {
	Prefix    string
	Matches   []TopicIDMatch
	Truncated bool
}

func (e *AmbiguousTopicIDError) Error() string {
	parts := make([]string, 0, len(e.Matches))
	for _, m := range e.Matches {
		title := strings.TrimSpace(m.Title)
		if title != "" {
			parts = append(parts, fmt.Sprintf("%s (%s)", m.ID, title))
		} else {
			parts = append(parts, m.ID)
		}
	}
	suffix := ""
	if e.Truncated {
		suffix = ", ..."
	}
	return fmt.Sprintf("ambiguous topic ID prefix %q: matches %s%s", e.Prefix, strings.Join(parts, ", "), suffix)
}

func (e *AmbiguousTopicIDError) Unwrap() error { return ErrAmbiguousTopicID }

// NewTopicID generates a new 10-character lowercase hex topic ID (40 bits of entropy).
func NewTopicID() string {
	var b [ShortTopicIDLen / 2]byte
	if _, err := rand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	return strings.ReplaceAll(uuid.NewString(), "-", "")[:ShortTopicIDLen]
}

// IsGeneratedTopicID reports whether id matches either the current 10-char lowercase hex
// topic ID format or a legacy canonical 36-char lowercase UUID.
func IsGeneratedTopicID(id string) bool {
	if len(id) == ShortTopicIDLen {
		for i := 0; i < len(id); i++ {
			c := id[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	u, err := uuid.Parse(id)
	return err == nil && u.String() == id
}

func isTopicIDPKConflict(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "UNIQUE constraint failed: topics.id") ||
		strings.Contains(msg, "PRIMARY KEY constraint failed")
}

// insertTopicWithAutoIDTx inserts t into topics, generating a fresh short ID and
// retrying on primary-key collision when autoID is true.
func insertTopicWithAutoIDTx(ctx context.Context, tx *sql.Tx, t *Topic, archivedAtRaw string, now time.Time, autoID bool) error {
	attempts := 1
	if autoID {
		attempts = maxTopicIDGenAttempts
	}
	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		if autoID {
			t.ID = NewTopicID()
		}
		err := insertTopicRowTx(ctx, tx, *t, archivedAtRaw, now)
		if err == nil {
			return nil
		}
		if autoID && isTopicIDPKConflict(err) {
			lastErr = err
			continue
		}
		return err
	}
	return lastErr
}

func isSafeTopicIDPrefix(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_' || c == '.') {
			return false
		}
	}
	return len(s) > 0
}

func nextASCIIPrefix(lower string) string {
	b := []byte(lower)
	b[len(b)-1]++
	return string(b)
}

// ResolveTopicID resolves either an exact topic ID or a unique topic ID prefix
// (at least MinTopicIDPrefixLen characters). Exact matches always win in O(1).
// Prefix matches use a PRIMARY KEY B-tree range scan and return ErrAmbiguousTopicID
// (wrapped in *AmbiguousTopicIDError) when more than one topic matches.
func (s *Store) ResolveTopicID(ctx context.Context, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", ErrNotFound
	}
	var exact string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM topics WHERE id = ? LIMIT 1`, ref).Scan(&exact)
	if err == nil {
		return exact, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if len(ref) < MinTopicIDPrefixLen || !isSafeTopicIDPrefix(ref) {
		return "", ErrNotFound
	}
	lower := strings.ToLower(ref)
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT id, title FROM topics WHERE id >= ? AND id < ? ORDER BY id ASC LIMIT ?`,
		lower, nextASCIIPrefix(lower), maxAmbiguousTopicCandidates+1,
	)
	if err != nil {
		return "", err
	}
	defer rows.Close()

	var matches []TopicIDMatch
	for rows.Next() {
		var m TopicIDMatch
		if err := rows.Scan(&m.ID, &m.Title); err != nil {
			return "", err
		}
		matches = append(matches, m)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	switch len(matches) {
	case 0:
		return "", ErrNotFound
	case 1:
		return matches[0].ID, nil
	default:
		truncated := len(matches) > maxAmbiguousTopicCandidates
		if truncated {
			matches = matches[:maxAmbiguousTopicCandidates]
		}
		return "", &AmbiguousTopicIDError{
			Prefix:    ref,
			Matches:   matches,
			Truncated: truncated,
		}
	}
}
