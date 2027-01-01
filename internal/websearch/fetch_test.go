package websearch

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func buildLargeLinkHTML(prefixBytes, linkCount int) []byte {
	var sb strings.Builder
	sb.Grow(prefixBytes + linkCount*48 + 128)
	sb.WriteString("<html><head><title>Large Index</title></head><body><p>")
	if prefixBytes > 0 {
		chunk := strings.Repeat("word ", 200) // 1000 bytes
		for written := 0; written < prefixBytes; written += len(chunk) {
			rem := prefixBytes - written
			if rem < len(chunk) {
				sb.WriteString(chunk[:rem])
			} else {
				sb.WriteString(chunk)
			}
		}
	}
	sb.WriteString("</p><ul>")
	for i := 0; i < linkCount; i++ {
		fmt.Fprintf(&sb, `<li><a href="/item/%d">Item %d</a></li>`, i, i)
	}
	sb.WriteString("</ul></body></html>")
	return []byte(sb.String())
}

func TestHTMLToMarkdownLinkEdgeCases(t *testing.T) {
	t.Parallel()
	baseURL, err := url.Parse("https://example.com/guide/intro.html")
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		html string
		want string
	}{
		{
			name: "relative_link_and_surrounding_spaces",
			html: `<p>Visit <a href="/docs">the docs</a> for details.</p>`,
			want: `Visit [the docs](https://example.com/docs) for details.`,
		},
		{
			name: "relative_subpath_and_query",
			html: `<p>Read <a href="api.html?v=2">API</a> next.</p>`,
			want: `Read [API](https://example.com/guide/api.html?v=2) next.`,
		},
		{
			name: "hash_and_javascript_preserved",
			html: `<p><a href="#section-1">Jump</a> and <a href="javascript:void(0)">Action</a></p>`,
			want: `[Jump](#section-1) and [Action](javascript:void(0))`,
		},
		{
			name: "adjacent_links_separated_by_space",
			html: `<p><a href="/a">One</a><a href="/b">Two</a></p>`,
			want: `[One](https://example.com/a) [Two](https://example.com/b)`,
		},
		{
			name: "link_in_list_item_no_double_space",
			html: `<ul><li><a href="/item/1">Item 1</a></li><li><a href="/item/2">Item 2</a></li></ul>`,
			want: "- [Item 1](https://example.com/item/1)\n- [Item 2](https://example.com/item/2)",
		},
		{
			name: "missing_or_empty_href_renders_children_inline",
			html: `<p>See <a name="anchor">Plain Anchor</a> and <a href="   ">Blank Href</a> end.</p>`,
			want: `See Plain Anchor and Blank Href end.`,
		},
		{
			name: "empty_or_whitespace_label_omitted",
			html: `<p>Before <a href="/empty"></a><a href="/spaces">   </a><a href="/img"><img src="x.png"/></a> After</p>`,
			want: `Before After`,
		},
		{
			name: "label_equals_href_preserves_space",
			html: `<p>See <a href="https://example.com/x">https://example.com/x</a> and (<a href="https://example.com/y">https://example.com/y</a>).</p>`,
			want: `See https://example.com/x and (https://example.com/y ).`,
		},
		{
			name: "resolved_relative_href_equals_label",
			html: `<p>URL <a href="/same">https://example.com/same</a> ok</p>`,
			want: `URL https://example.com/same ok`,
		},
		{
			name: "nested_inline_elements_inside_link",
			html: `<p>Open <a href="/nested"><span><b>Bold</b> <i>Italic</i></span></a> now</p>`,
			want: `Open [Bold Italic](https://example.com/nested) now`,
		},
		{
			name: "nested_code_inside_link",
			html: `<p>Call <a href="/fn"><code>doWork()</code></a> here</p>`,
			want: "Call [` doWork()`](https://example.com/fn) here",
		},
		{
			name: "link_with_br_only_keeps_newline_without_link_syntax",
			html: `<p>Top<a href="/br"><br></a>Bottom</p>`,
			want: "Top\nBottom",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := htmlToMarkdown(context.Background(), []byte(tc.html), baseURL)
			if err != nil {
				t.Fatalf("htmlToMarkdown: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestHTMLToMarkdownLargeLinksLinear(t *testing.T) {
	t.Parallel()
	baseURL, err := url.Parse("https://example.com/index")
	if err != nil {
		t.Fatal(err)
	}

	// Verify 10k-20k links (including with a 4 MiB body prefix) stay linear with no O(N^2) copies.
	cases := []struct {
		name        string
		prefixBytes int
		links       int
		wantOutLen  int
	}{
		{"10k_links_only", 0, 10000, 447794},
		{"20k_links_4mb_prefix", 4 << 20, 20000, 5112100},
	}

	for _, tc := range cases {
		raw := buildLargeLinkHTML(tc.prefixBytes, tc.links)
		var memBefore, memAfter runtime.MemStats
		runtime.ReadMemStats(&memBefore)
		start := time.Now()
		out, err := htmlToMarkdown(context.Background(), raw, baseURL)
		dur := time.Since(start)
		runtime.ReadMemStats(&memAfter)
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
		allocBytes := memAfter.TotalAlloc - memBefore.TotalAlloc
		t.Logf("%-22s size=%.2f MiB links=%d dur=%v alloc=%.1f MiB outLen=%d",
			tc.name, float64(len(raw))/(1<<20), tc.links, dur, float64(allocBytes)/(1<<20), len(out))
		if len(out) != tc.wantOutLen {
			t.Fatalf("%s: outLen = %d, want %d", tc.name, len(out), tc.wantOutLen)
		}
		if !strings.Contains(out, "- [Item 0](https://example.com/item/0)") {
			t.Fatalf("%s: missing first link", tc.name)
		}
		lastWant := fmt.Sprintf("- [Item %d](https://example.com/item/%d)", tc.links-1, tc.links-1)
		if !strings.Contains(out, lastWant) {
			t.Fatalf("%s: missing last link %q", tc.name, lastWant)
		}
		// Before the fix, 20k links with 4 MiB prefix copied ~90 GiB and took ~8-20s (much longer under -race).
		// Linear conversion allocates well under 256 MiB and finishes in tens of milliseconds (~0.7s under -race).
		if allocBytes > 256<<20 {
			t.Fatalf("%s allocated %.1f MiB (> 256 MiB), suspected O(N^2) regression", tc.name, float64(allocBytes)/(1<<20))
		}
		if dur > 5*time.Second {
			t.Fatalf("%s took %v, expected linear conversion well under 5s", tc.name, dur)
		}
	}
}

// cancelAfterChecksContext returns errToReturn once Err() has been polled more than allowChecks times.
// It lets tests deterministically cancel mid-parse, mid-walk, or mid-postprocess without sleeps.
type cancelAfterChecksContext struct {
	context.Context
	allowChecks int64
	errToReturn error
	checks      atomic.Int64
}

func (c *cancelAfterChecksContext) Err() error {
	if c.checks.Add(1) > c.allowChecks {
		return c.errToReturn
	}
	return nil
}

func TestHTMLToMarkdownAndFetchRespectContext(t *testing.T) {
	t.Parallel()
	baseURL, _ := url.Parse("https://example.com/")
	largeHTML := buildLargeLinkHTML(64<<10, 5000)

	t.Run("already_canceled_htmlToMarkdown", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := htmlToMarkdown(ctx, largeHTML, baseURL); !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	})

	t.Run("already_expired_htmlToMarkdown", func(t *testing.T) {
		ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()
		if _, err := htmlToMarkdown(ctx, largeHTML, baseURL); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err = %v, want context.DeadlineExceeded", err)
		}
	})

	t.Run("mid_parse_cancel_htmlToMarkdown", func(t *testing.T) {
		// 1 check at entry + 2 reads in ctxReader, then cancel during html.Parse.
		ctx := &cancelAfterChecksContext{
			Context:     context.Background(),
			allowChecks: 3,
			errToReturn: context.Canceled,
		}
		if _, err := htmlToMarkdown(ctx, largeHTML, baseURL); !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	})

	t.Run("mid_walk_deadline_exceeded_htmlToMarkdown", func(t *testing.T) {
		// Allow entry + html.Parse reads (~10-15 checks) to finish, then trip during DOM walk.
		ctx := &cancelAfterChecksContext{
			Context:     context.Background(),
			allowChecks: 30,
			errToReturn: context.DeadlineExceeded,
		}
		if _, err := htmlToMarkdown(ctx, largeHTML, baseURL); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err = %v, want context.DeadlineExceeded (checks=%d)", err, ctx.checks.Load())
		}
	})

	t.Run("mid_collapse_cancel", func(t *testing.T) {
		manyLines := strings.Repeat("line\n", 10000)
		ctx := &cancelAfterChecksContext{
			Context:     context.Background(),
			allowChecks: 1,
			errToReturn: context.Canceled,
		}
		if _, err := collapseMarkdownBlanks(ctx, manyLines); !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled (checks=%d)", err, ctx.checks.Load())
		}
	})

	t.Run("fetch_respects_canceled_and_expired_ctx", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(largeHTML)
		}))
		defer srv.Close()

		svc := NewService()
		svc.allowPrivateFetch = true

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := svc.Fetch(canceledCtx, FetchRequest{URL: srv.URL}); !errors.Is(err, context.Canceled) {
			t.Fatalf("Fetch(canceled) err = %v, want context.Canceled", err)
		}

		expiredCtx, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancelExpired()
		if _, err := svc.Fetch(expiredCtx, FetchRequest{URL: srv.URL}); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Fetch(expired) err = %v, want context.DeadlineExceeded", err)
		}
	})

	t.Run("fetch_cancels_after_body_during_markdown_conversion", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(largeHTML)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			// Cancel context right as response finishes so conversion sees canceled ctx.
			cancel()
		}))
		defer srv.Close()

		svc := NewService()
		svc.allowPrivateFetch = true
		if _, err := svc.Fetch(ctx, FetchRequest{URL: srv.URL}); !errors.Is(err, context.Canceled) {
			t.Fatalf("Fetch(cancel during conversion) err = %v, want context.Canceled", err)
		}
	})
}

func TestFetchUTF8TruncationAtBodyLimit(t *testing.T) {
	t.Parallel()
	const n = maxFetchBodyBytes
	cjk := strings.Repeat("中", n/3+1)
	cases := []struct {
		name, mime, body string
		wantTotal        int
		wantLast         string
	}{
		{"cjk_markdown_cut", "text/markdown; charset=utf-8", cjk, n / 3, "中"},
		{"emoji_json_cut", "application/json", `"` + strings.Repeat("😀", n/4) + `"`, n / 4, "😀"},
		{"complete_rune_at_limit", "text/plain", "aa" + cjk[3:] + "!", 2 + n/3, "中"},
		{"exact_eof_incomplete", "text/plain", cjk[:n], 0, ""},
		{"cross_limit_corrupt", "text/plain", cjk[:n] + "!", 0, ""},
		{"invalid_prefix", "text/plain", "\xff" + cjk, 0, ""},
		{"surrogate_at_limit", "application/xml", cjk[:n-2] + "\xed\xa0\x80", 0, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.mime)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			svc := &Service{allowPrivateFetch: true}
			got, err := svc.Fetch(context.Background(), FetchRequest{URL: srv.URL, Offset: max(0, tc.wantTotal-1), MaxChars: 1})
			if tc.wantLast == "" {
				if err == nil || !strings.Contains(err.Error(), "binary or non-UTF-8 response") {
					t.Fatalf("err = %v, want binary or non-UTF-8 response", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Fetch: %v", err)
			}
			if got.TotalChars != tc.wantTotal || got.Text != tc.wantLast {
				t.Fatalf("got TotalChars=%d last=%q, want %d %q", got.TotalChars, got.Text, tc.wantTotal, tc.wantLast)
			}
		})
	}
}
