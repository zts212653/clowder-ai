package server

import (
	"errors"
	"testing"
)

func TestSuggestionContextOverflow(t *testing.T) {
	t.Parallel()
	code, _, _ := suggestionError(errors.New("context_length_exceeded"))
	if code != "context_overflow" {
		t.Fatal(code)
	}
}
