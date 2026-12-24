package engine

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestExtractReferencedTopicIDs(t *testing.T) {
	t.Parallel()
	content := strings.Join([]string{
		"请对比 clowder://topic/6e9fb25a-763a-4927-a095-8da4a7f2d72d 和 [内置长期记忆 MCP](clowder://topic/topic-mem-1).",
		"> [斑斑 #12](clowder://topic/topic-quoted-9#msg-12)",
		"> [斑斑 #3](clowder://topic/self-topic#msg-3)",
		"忽略当前话题 clowder://topic/self-topic 和重复 clowder://topic/topic-mem-1。",
		"行内代码 `clowder://topic/ignored-inline` 不提取。",
		"```",
		"clowder://topic/ignored-fenced",
		"```",
	}, "\n")

	ids := extractReferencedTopicIDs(content, "self-topic")
	want := []string{"6e9fb25a-763a-4927-a095-8da4a7f2d72d", "topic-mem-1", "topic-quoted-9"}
	if len(ids) != len(want) || ids[0] != want[0] || ids[1] != want[1] || ids[2] != want[2] {
		t.Fatalf("unexpected extracted topic IDs: got %v, want %v", ids, want)
	}
}

func TestRunTurnInjectsReferencedTopicContext(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var recorded []runtime.RunRequest

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		recorded = append(recorded, req)
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已收到引用"})
	})

	ctx := context.Background()
	projDir := t.TempDir()
	proj, err := st.EnsureProject(ctx, "clowder", projDir)
	if err != nil {
		t.Fatal(err)
	}

	refTopic, err := st.CreateTopic(ctx, store.Topic{Title: "内置长期记忆 MCP"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	curTopic, err := st.CreateTopic(ctx, store.Topic{Title: "当前协作话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: curTopic.ID,
		Content: "@claude 请先看下 clowder://topic/" + refTopic.ID + " 里的设计结论",
	}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(recorded) != 1 {
		t.Fatalf("expected 1 run request, got %d", len(recorded))
	}
	prompt := recorded[0].Prompt
	for _, needle := range []string{
		"[本条消息引用的其他话题]",
		"「内置长期记忆 MCP」",
		refTopic.ID,
		proj.Path,
		`session read "clowder:` + refTopic.ID + `"`,
		`peer peek ` + refTopic.ID,
	} {
		if !strings.Contains(prompt, needle) {
			t.Fatalf("expected prompt to contain %q, got:\n%s", needle, prompt)
		}
	}
}

func TestBuildSteerArgsIncludesReferencedTopics(t *testing.T) {
	t.Parallel()
	payload, _, _ := buildSteerArgsForLocale("用户", "补充参考 clowder://topic/t-99", nil, i18n.LocaleZhCN, ReferencedTopicHint{
		TopicID:      "t-99",
		Title:        "历史调研",
		Status:       store.TopicIdle,
		Archived:     true,
		ProjectPaths: []string{"/workspace/demo"},
	})
	for _, needle := range []string{
		"[本条消息引用的其他话题]",
		"「历史调研」",
		"状态: 已归档",
		`session read "clowder:t-99"`,
	} {
		if !strings.Contains(payload, needle) {
			t.Fatalf("expected steer payload to contain %q, got:\n%s", needle, payload)
		}
	}
}
