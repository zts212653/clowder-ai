package store

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func TestPublishGalleryWorkStoresItemsAndCount(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	items := []WorkImageItem{
		{Name: "001.png", Mime: "image/png", Size: 11},
		{Name: "002.gif", Mime: "image/gif", Size: 22},
		{Name: "003.webp", Mime: "image/webp", Size: 33},
	}
	_, v, err := st.PublishWork(ctx, PublishWorkParams{
		Slug: "gallery-a", Title: "图集", Kind: WorkKindImage,
		FileName: "001.png", MimeType: "image/png",
		ImageItems: items,
	}, func(workID string, version int) (string, int64, error) {
		return fmt.Sprintf("%s/v%d/001-001.png", workID, version), 66, nil
	})
	if err != nil {
		t.Fatalf("publish gallery: %v", err)
	}
	if v.ItemCount != len(items) || len(v.Items) != len(items) {
		t.Fatalf("gallery version items=%d count=%d want %d", len(v.Items), v.ItemCount, len(items))
	}
	if v.SizeBytes != 66 {
		t.Fatalf("version size=%d want whole-gallery 66", v.SizeBytes)
	}
	if len(v.Items) != 3 || v.Items[1].Name != "002.gif" || v.Items[2].Mime != "image/webp" {
		t.Fatalf("gallery items order mismatch: %+v", v.Items)
	}

	// ListWorks projects only itemCount (never the member list).
	listed, err := st.ListWorks(ctx, ListWorksFilter{})
	if err != nil || len(listed) != 1 {
		t.Fatalf("list works: len=%d err=%v", len(listed), err)
	}
	latest := listed[0].Latest
	if latest == nil || latest.ItemCount != len(items) {
		t.Fatalf("list projection itemCount=%v want %d", latest, len(items))
	}
	if len(latest.Items) != 0 {
		t.Fatalf("list projection must not carry gallery items, got %+v", latest.Items)
	}

	// GetWork returns the full ordered member list and count.
	got, err := st.GetWork(ctx, "gallery-a")
	if err != nil {
		t.Fatalf("get work: %v", err)
	}
	if got.Latest == nil || len(got.Latest.Items) != len(items) || got.Latest.ItemCount != len(items) {
		t.Fatalf("get work latest=%+v", got.Latest)
	}
	ver, err := st.GetWorkVersion(ctx, got.ID, 1)
	if err != nil || len(ver.Items) != len(items) {
		t.Fatalf("get work version: items=%d err=%v", len(ver.Items), err)
	}
	// NewWorkCardRef carries the gallery member count.
	ref := NewWorkCardRef(got, ver)
	if ref.ItemCount != len(items) {
		t.Fatalf("WorkCardRef.itemCount=%d want %d", ref.ItemCount, len(items))
	}
}

func TestGallerySingleConversionAcrossVersions(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	snapshot := func(name string) func(string, int) (string, int64, error) {
		return func(workID string, version int) (string, int64, error) {
			return fmt.Sprintf("%s/v%d/%s", workID, version, name), 10, nil
		}
	}

	// v1: single image version (no gallery items; image_items_json stays empty).
	_, v1, err := st.PublishWork(ctx, PublishWorkParams{
		Slug: "mixed", FileName: "one.png", MimeType: "image/png", Kind: WorkKindImage,
	}, snapshot("one.png"))
	if err != nil {
		t.Fatalf("publish v1: %v", err)
	}
	if v1.ItemCount != 0 || len(v1.Items) != 0 {
		t.Fatalf("single-file v1 must have empty gallery projection, got %+v", v1)
	}

	// v2: gallery version.
	items := []WorkImageItem{{Name: "a.png", Mime: "image/png", Size: 5}, {Name: "b.png", Mime: "image/png", Size: 5}}
	_, v2, err := st.PublishWork(ctx, PublishWorkParams{
		Slug: "mixed", FileName: "a.png", MimeType: "image/png", Kind: WorkKindImage, ImageItems: items,
	}, snapshot("a-001.png"))
	if err != nil {
		t.Fatalf("publish v2 gallery: %v", err)
	}
	if v2.ItemCount != 2 || len(v2.Items) != 2 {
		t.Fatalf("v2 gallery projection=%+v", v2)
	}

	// v3: back to a single file version; old gallery v2 stays intact.
	_, v3, err := st.PublishWork(ctx, PublishWorkParams{
		Slug: "mixed", FileName: "back.png", MimeType: "image/png", Kind: WorkKindImage,
	}, snapshot("back.png"))
	if err != nil {
		t.Fatalf("publish v3 single: %v", err)
	}
	if v3.ItemCount != 0 || len(v3.Items) != 0 {
		t.Fatalf("v3 single projection must be empty, got %+v", v3)
	}
	got, err := st.GetWork(ctx, "mixed")
	if err != nil {
		t.Fatalf("get work: %v", err)
	}
	if got.LatestVersion != 3 || len(got.Versions) != 3 {
		t.Fatalf("versions=%d latest=%d", len(got.Versions), got.LatestVersion)
	}
	byVer := map[int]WorkVersion{}
	for _, v := range got.Versions {
		byVer[v.Version] = v
	}
	if byVer[1].ItemCount != 0 || byVer[2].ItemCount != 2 || len(byVer[2].Items) != 2 || byVer[3].ItemCount != 0 {
		t.Fatalf("per-version gallery round-trip mismatch: %+v", byVer)
	}

	// ListWorks projects the latest (v3 single) count as 0.
	listed, err := st.ListWorks(ctx, ListWorksFilter{Kind: WorkKindImage})
	if err != nil || len(listed) != 1 || listed[0].Latest.ItemCount != 0 {
		t.Fatalf("list latest projection=%+v err=%v", listed, err)
	}
}

func TestGalleryEmptyAndInvalidItemsIgnored(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	_, v, err := st.PublishWork(ctx, PublishWorkParams{
		Slug: "bad-items", FileName: "one.png", MimeType: "image/png", Kind: WorkKindImage,
		ImageItems: []WorkImageItem{{Name: "ok.png", Mime: "image/png", Size: 1}, {Name: "  ", Size: 2}},
	}, func(workID string, version int) (string, int64, error) {
		return fmt.Sprintf("%s/v%d/one.png", workID, version), 1, nil
	})
	if err != nil {
		t.Fatalf("publish: %v", err)
	}
	if v.ItemCount != 0 || len(v.Items) != 0 {
		t.Fatalf("incomplete member list must not be stored, got %+v", v)
	}
	got, err := st.GetWork(ctx, "bad-items")
	if err != nil || got.Latest.ItemCount != 0 {
		t.Fatalf("expected single-file projection, got %+v err=%v", got.Latest, err)
	}
}

func TestGalleryVersionMissingStillNotFound(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	if _, err := st.GetWorkVersion(ctx, "missing", 2); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}
