package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestThemeCLICreateInspectPackAndPublish(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	// 1. tokens --json
	var out bytes.Buffer
	if err := runThemeCLI([]string{"tokens", "--json"}, dbPath, &out); err != nil {
		t.Fatalf("theme tokens: %v", err)
	}
	var spec map[string]any
	if err := json.Unmarshal(out.Bytes(), &spec); err != nil || spec["zipSuffix"] != ".clowder-theme.zip" {
		t.Fatalf("unexpected tokens output: %s", out.String())
	}

	// 2. create --out + inspect
	zipOut := filepath.Join(dir, "pine.clowder-theme.zip")
	out.Reset()
	err := runThemeCLI([]string{
		"create",
		"--name", "松石纸面",
		"--id", "pine-paper",
		"--base", "minimal",
		"--light", `{"--paper":"#f4f7f5","blue":"#1f7a6e"}`,
		"--dark", `{"paper":"#161b19","blue":"#4db6a8"}`,
		"--font", "serif",
		"--radius", "small",
		"--out", zipOut,
		"--json",
	}, dbPath, &out)
	if err != nil {
		t.Fatalf("theme create: %v", err)
	}
	var created struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Path     string `json:"path"`
		Swatches struct {
			Light struct {
				Paper string `json:"paper"`
				Blue  string `json:"blue"`
			} `json:"light"`
		} `json:"swatches"`
	}
	if err := json.Unmarshal(out.Bytes(), &created); err != nil {
		t.Fatalf("decode create json: %v (%s)", err, out.String())
	}
	if created.ID != "pine-paper" || created.Swatches.Light.Paper != "#f4f7f5" || created.Swatches.Light.Blue != "#1f7a6e" {
		t.Fatalf("unexpected created output: %+v", created)
	}

	out.Reset()
	if err := runThemeCLI([]string{"inspect", zipOut}, dbPath, &out); err != nil {
		t.Fatalf("theme inspect: %v", err)
	}
	if !strings.Contains(out.String(), "松石纸面") || !strings.Contains(out.String(), "#f4f7f5") {
		t.Fatalf("unexpected inspect output: %s", out.String())
	}

	// 3. pack directory
	srcDir := filepath.Join(dir, "custom-dir")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(srcDir, "clowder-plugin.json"), []byte(`{"schemaVersion":2,"kind":"extension","id":"linen-dir","name":"Linen Dir","version":"1.0.0","theme":{"apiVersion":1}}`), 0o600)
	_ = os.WriteFile(filepath.Join(srcDir, "theme.css"), []byte(`:root[data-air-theme="linen-dir"]{--paper:#faf7f1;--blue:#8b5e3c;}`), 0o600)
	packedOut := filepath.Join(dir, "linen-dir.clowder-theme.zip")
	out.Reset()
	if err := runThemeCLI([]string{"pack", srcDir, "--out", packedOut}, dbPath, &out); err != nil {
		t.Fatalf("theme pack: %v", err)
	}
	if _, err := os.Stat(packedOut); err != nil {
		t.Fatalf("packed zip missing: %v", err)
	}

	// 4. create --publish derives deterministic theme ID from --slug and posts multipart to /api/v1/works
	var uploadedFileName, uploadedSlug, uploadedTitle string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/works" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseMultipartForm(16 << 20); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		uploadedSlug = r.FormValue("slug")
		uploadedTitle = r.FormValue("title")
		_, hdr, err := r.FormFile("file")
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		uploadedFileName = hdr.Filename
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"work":{"id":"wrk_1","slug":"retro-news","title":"复古报纸","latestVersion":1},"version":{"version":1}}`))
	}))
	defer srv.Close()

	out.Reset()
	err = runThemeCLI([]string{
		"create",
		"--name", "复古报纸",
		"--slug", "retro-news",
		"--light", `{"paper":"#faf6ee"}`,
		"--publish",
		"--api", srv.URL,
	}, dbPath, &out)
	if err != nil {
		t.Fatalf("theme create --publish: %v", err)
	}
	if uploadedSlug != "retro-news" || uploadedTitle != "复古报纸" || uploadedFileName != "theme-retro-news.clowder-theme.zip" {
		t.Fatalf("unexpected publish upload: slug=%q title=%q file=%q", uploadedSlug, uploadedTitle, uploadedFileName)
	}
}
