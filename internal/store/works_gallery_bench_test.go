package store

import (
	"context"
	"fmt"
	"testing"
)

// BenchmarkListWorks200 measures ListWorks over 200 published works (half single-image,
// half 19-member image galleries) to prove the new gallery column stays a projection-only
// read path: square-bracket json_array_length in SQL, never loading member arrays.
func BenchmarkListWorks200(b *testing.B) {
	st, err := Open(":memory:")
	if err != nil {
		b.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	galleryItems := make([]WorkImageItem, 0, 19)
	for i := 0; i < 19; i++ {
		galleryItems = append(galleryItems, WorkImageItem{
			Name: fmt.Sprintf("%03d-sticker-%02d.gif", i+1, i+1),
			Mime: "image/gif",
			Size: 350000,
		})
	}
	for i := 0; i < 200; i++ {
		params := PublishWorkParams{
			Slug:        fmt.Sprintf("bench-work-%03d", i),
			Title:       fmt.Sprintf("基准作品 #%d", i),
			Kind:        WorkKindImage,
			TopicID:     fmt.Sprintf("topic-%d", i%10),
			TopicTitle:  "基准话题",
			ProjectName: "bench-project",
			AgentID:     "coder",
			AgentName:   "Coder",
			FileName:    fmt.Sprintf("cover-%03d.png", i),
			MimeType:    "image/png",
			Note:        "benchmark seed",
		}
		if i%2 == 1 {
			params.ImageItems = galleryItems
		}
		if _, _, err := st.PublishWork(ctx, params, func(workID string, version int) (string, int64, error) {
			return fmt.Sprintf("%s/v%d/%s", workID, version, params.FileName), 100, nil
		}); err != nil {
			b.Fatalf("seed work %d: %v", i, err)
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		works, err := st.ListWorks(ctx, ListWorksFilter{Limit: 200})
		if err != nil || len(works) != 200 {
			b.Fatalf("ListWorks: len=%d err=%v", len(works), err)
		}
	}
}
