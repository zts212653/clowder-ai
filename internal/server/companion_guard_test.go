package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestCompanionEndpointsFailClosedWithoutDataPath guards the lazy companion
// manager: when the server has no data path the companion endpoints must
// fail with 500 instead of falling back to the default data directory (the
// real HOME), and nothing may be written under the home directory.
func TestCompanionEndpointsFailClosedWithoutDataPath(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg) // deliberately no data path
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/v1/companion")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 without a data path, got %d", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(home, ".clowder-l")); !os.IsNotExist(err) {
		t.Fatalf(".clowder-l was created under the home directory")
	}
}
