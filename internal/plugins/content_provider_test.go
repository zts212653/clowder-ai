package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestManifestContentProviderSaveCopyValidation(t *testing.T) {
	t.Parallel()
	t.Run("legacy manifest with .docx normalizes saveCopy to .docx only without broadening to other extensions", func(t *testing.T) {
		var m Manifest
		raw := `{"schemaVersion":2,"id":"genoffice","name":"GenOffice","kind":"extension","contentProviders":[{"extensions":[".docx",".pptx",".xlsx"],"entry":"dist/index.html","title":"GenOffice"}]}`
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if err := m.Validate(); err != nil {
			t.Fatalf("expected valid legacy manifest, got %v", err)
		}
		sc := m.ContentProviders[0].SaveCopy
		if sc == nil || !sc.Enabled || len(sc.Extensions) != 1 || sc.Extensions[0] != ".docx" {
			t.Fatalf("expected legacy .docx-only saveCopy normalization, got %+v", sc)
		}
		if got := sc.MimeTypes[".docx"]; got != "application/vnd.openxmlformats-officedocument.wordprocessingml.document" {
			t.Fatalf("unexpected legacy docx mimeType: %q", got)
		}
	})

	t.Run("legacy reader without .docx keeps saveCopy nil (fail-closed)", func(t *testing.T) {
		var m Manifest
		raw := `{"schemaVersion":2,"id":"txtviewer","name":"TxtViewer","kind":"extension","contentProviders":[{"extensions":[".txt",".log"],"entry":"dist/index.html","title":"TxtViewer"}]}`
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if err := m.Validate(); err != nil {
			t.Fatalf("expected valid legacy txt manifest, got %v", err)
		}
		if m.ContentProviders[0].SaveCopy != nil {
			t.Fatalf("expected nil saveCopy for legacy non-docx reader, got %+v", m.ContentProviders[0].SaveCopy)
		}
	})

	t.Run("explicit saveCopy enabled=false overrides legacy .docx compatibility", func(t *testing.T) {
		var m Manifest
		raw := `{"schemaVersion":2,"id":"readonlydoc","name":"ReadOnlyDoc","kind":"extension","contentProviders":[{"extensions":[".docx"],"entry":"dist/index.html","title":"ReadOnlyDoc","saveCopy":{"enabled":false}}]}`
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if err := m.Validate(); err != nil {
			t.Fatalf("expected valid manifest, got %v", err)
		}
		if m.ContentProviders[0].SaveCopy == nil || m.ContentProviders[0].SaveCopy.Enabled {
			t.Fatalf("expected explicit enabled=false to stay disabled, got %+v", m.ContentProviders[0].SaveCopy)
		}
	})

	t.Run("accepts declarative saveCopy subset and mimeTypes", func(t *testing.T) {
		var m Manifest
		raw := `{
			"schemaVersion": 2,
			"id": "docviewer",
			"name": "DocViewer",
			"kind": "extension",
			"contentProviders": [{
				"extensions": [".DOCX", ".xlsx"],
				"entry": "dist/index.html",
				"title": "DocViewer",
				"saveCopy": {
					"enabled": true,
					"extensions": [".DOCX", ".docx"],
					"mimeTypes": {
						".DOCX": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
					}
				}
			}]
		}`
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if err := m.Validate(); err != nil {
			t.Fatalf("expected valid declarative manifest, got %v", err)
		}
		sc := m.ContentProviders[0].SaveCopy
		if sc == nil || !sc.Enabled || len(sc.Extensions) != 1 || sc.Extensions[0] != ".docx" {
			t.Fatalf("unexpected normalized saveCopy: %+v", sc)
		}
		if got := sc.MimeTypes[".docx"]; got != "application/vnd.openxmlformats-officedocument.wordprocessingml.document" {
			t.Fatalf("unexpected normalized mimeType: %q", got)
		}
	})

	t.Run("rejects case-colliding duplicate mimeTypes keys deterministically", func(t *testing.T) {
		for i := 0; i < 20; i++ {
			var m Manifest
			raw := `{"schemaVersion":2,"id":"dupmime","name":"DupMime","kind":"extension","contentProviders":[{"extensions":[".txt"],"entry":"dist/index.html","title":"DupMime","saveCopy":{"enabled":true,"mimeTypes":{".TXT":"text/plain",".txt":"text/csv"}}}]}`
			if err := json.Unmarshal([]byte(raw), &m); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			err := m.Validate()
			if err == nil || !strings.Contains(err.Error(), "重复扩展名") {
				t.Fatalf("run %d: expected duplicate mimeTypes error, got %v", i, err)
			}
		}
	})

	t.Run("rejects saveCopy extension outside provider extensions", func(t *testing.T) {
		var m Manifest
		raw := `{"schemaVersion":2,"id":"badext","name":"BadExt","kind":"extension","contentProviders":[{"extensions":[".md"],"entry":"dist/index.html","title":"Bad","saveCopy":{"enabled":true,"extensions":[".html"]}}]}`
		_ = json.Unmarshal([]byte(raw), &m)
		err := m.Validate()
		if err == nil || !strings.Contains(err.Error(), "saveCopy.extensions") {
			t.Fatalf("expected saveCopy.extensions error, got %v", err)
		}
	})

	t.Run("rejects invalid saveCopy mimeType", func(t *testing.T) {
		var m Manifest
		raw := `{"schemaVersion":2,"id":"badmime","name":"BadMime","kind":"extension","contentProviders":[{"extensions":[".md"],"entry":"dist/index.html","title":"Bad","saveCopy":{"enabled":true,"mimeTypes":{".md":"text/plain; charset=utf-8\r\nX-Injected: 1"}}}]}`
		_ = json.Unmarshal([]byte(raw), &m)
		err := m.Validate()
		if err == nil || !strings.Contains(err.Error(), "mimeTypes") {
			t.Fatalf("expected mimeTypes error, got %v", err)
		}
	})

	t.Run("rejects mimeTypes key outside saveCopy subset", func(t *testing.T) {
		var m Manifest
		raw := `{"schemaVersion":2,"id":"badmimekey","name":"BadMimeKey","kind":"extension","contentProviders":[{"extensions":[".md",".txt"],"entry":"dist/index.html","title":"Bad","saveCopy":{"enabled":true,"extensions":[".md"],"mimeTypes":{".txt":"text/plain"}}}]}`
		_ = json.Unmarshal([]byte(raw), &m)
		err := m.Validate()
		if err == nil || !strings.Contains(err.Error(), "mimeTypes") {
			t.Fatalf("expected mimeTypes subset error, got %v", err)
		}
	})
}

func TestInvokeHookShortCircuitsCanceledContext(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := invokeHook(ctx, t.TempDir(), "test", &HookSpec{Command: []string{"nonexistent-binary-should-not-spawn"}}, HookRequest{Action: "ping"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}
