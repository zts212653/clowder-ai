package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicGroupHTTP(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "topic"}, []string{p.ID})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path string, body any, want int) store.GroupResult {
		t.Helper()
		var result store.GroupResult
		var dst any
		if want == http.StatusOK {
			dst = &result
		}
		doJSON(t, h, method, "/api/v1/projects/"+p.ID+"/topic-groups"+path, body, want, dst)
		return result
	}

	base := "/api/v1/projects/" + store.NoProjectGroupID + "/topic-groups"
	postJSON(t, h, base, `{"name":"Notes"}`, http.StatusCreated, nil)
	var list struct {
		Projects              []store.Project
		UnassignedTopicGroups []string
	}
	getJSON(t, h, "/api/v1/projects", &list)
	if len(list.Projects) != 1 || list.Projects[0].ID != p.ID || !slices.Equal(list.UnassignedTopicGroups, []string{"Notes"}) {
		t.Fatal(list)
	}
	doJSON(t, h, http.MethodGet, base+"/auto", nil, http.StatusNotFound, nil)
	doJSON(t, h, http.MethodPost, base+"/apply", store.GroupChanges{Assignments: []store.Assignment{{TopicID: topic.ID, GroupName: "Notes"}}}, http.StatusConflict, nil)
	doJSON(t, h, http.MethodPost, "/api/v1/projects/missing/topic-groups", map[string]string{"name": "A"}, http.StatusNotFound, nil)
	call(http.MethodPost, "", map[string]string{"name": " "}, http.StatusBadRequest)
	call(http.MethodPost, "", map[string]string{"name": "A"}, http.StatusCreated)
	call(http.MethodPost, "", map[string]string{"name": " A "}, http.StatusConflict)
	call(http.MethodPatch, "", map[string]string{"fromName": "A", "toName": " "}, http.StatusBadRequest)
	moved := call(http.MethodPost, "/apply", store.GroupChanges{Add: []string{"B"}, Assignments: []store.Assignment{{TopicID: topic.ID, GroupName: "B"}}}, http.StatusOK)
	same := call(http.MethodPatch, "", map[string]string{"fromName": "B", "toName": " B "}, http.StatusOK)
	if len(same.Updated) != 0 || len(same.Previous.Add)+len(same.Previous.Remove)+len(same.Previous.Assignments) != 0 {
		t.Fatal(same)
	}
	call(http.MethodPatch, "", map[string]string{"fromName": "B", "toName": "C"}, http.StatusOK)
	call(http.MethodPost, "/apply", moved.Previous, http.StatusConflict)
	removed := call(http.MethodDelete, "", map[string]string{"name": "C"}, http.StatusOK)
	restored := call(http.MethodPost, "/apply", removed.Previous, http.StatusOK)
	if len(restored.Updated) != 1 || restored.Updated[0].GroupName != "C" {
		t.Fatal(restored)
	}
	st.Close()
	call(http.MethodPost, "", map[string]string{"name": "D"}, http.StatusInternalServerError)
}

func TestAutoGroupLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, st, _, mock, _ := newMockTestServer(t,
		store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true},
		store.Agent{ID: "heavy", Name: "heavy", DisplayName: "Heavy", Adapter: "mock", Model: "only", Available: true, ReasoningEffort: "high"},
	)
	h := s.Handler()
	p, err := st.EnsureProject(ctx, "Auto", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s.suggestState.mu.Lock()
	s.suggestState.auto.delay = 20 * time.Millisecond
	s.suggestState.mu.Unlock()
	s.harnessState.mu.Lock()
	s.harnessState.cache = []runtime.DetectedHarness{{ID: "mock", ModelOptions: []runtime.ModelOption{{ID: "only", EffortLevels: []string{"high"}}}}}
	s.harnessState.mu.Unlock()

	base := "/api/v1/projects/" + p.ID + "/topic-groups"
	doJSON(t, h, http.MethodPut, base+"/auto", `{"enabled":true,"agentId":"heavy"}`, http.StatusBadRequest, nil)
	if rec := getJSON(t, h, base+"/auto", nil); !strings.Contains(rec.Body.String(), `"enabled":false`) {
		t.Fatalf("expected enabled=false, got %s", rec.Body.String())
	}
	postJSON(t, h, base, `{"name":"Dev"}`, http.StatusCreated, nil)
	putJSON(t, h, base+"/auto", `{"enabled":true,"agentId":"tester"}`, nil)
	if rec := getJSON(t, h, base+"/auto", nil); !strings.Contains(rec.Body.String(), `"agentId":"tester"`) {
		t.Fatal("missing binding")
	}

	create := func(title string) store.Topic {
		t.Helper()
		var topic store.Topic
		postJSON(t, h, "/api/v1/topics", map[string]any{"projectIds": []string{p.ID}, "title": title}, http.StatusCreated, &topic)
		return topic
	}
	disabled := create("Disabled")
	putJSON(t, h, base+"/auto", `{"enabled":false}`, nil)
	putJSON(t, h, base+"/auto", `{"enabled":true,"agentId":"tester"}`, nil)
	archived, moved, deleted := create("Archived"), create("Moved"), create("Deleted")
	patchJSON(t, h, "/api/v1/topics/"+archived.ID, `{"archived":true}`, nil)
	patchJSON(t, h, "/api/v1/topics/"+archived.ID, `{"archived":false}`, nil)
	putJSON(t, h, "/api/v1/topics/"+moved.ID+"/projects", `{"projectIds":[]}`, nil)
	putJSON(t, h, "/api/v1/topics/"+moved.ID+"/projects", map[string]any{"projectIds": []string{p.ID}}, nil)
	delReq(t, h, "/api/v1/topics/"+deleted.ID, http.StatusNoContent)
	for _, topic := range []store.Topic{disabled, archived, moved, deleted} {
		s.publicCompleted(topic.ID)
	}

	first, second, attachment := create("Build"), create("Tests"), create("")
	attachment.Title = "Image · screen.png"
	attachment.TitleSource = store.TitleSourceAuto
	if _, err := st.UpdateTopic(ctx, attachment); err != nil {
		t.Fatal(err)
	}
	for _, other := range []store.Topic{{ExternalKey: "bot"}, {ScheduleID: "task"}, {GroupName: "Dev"}} {
		other.ID = "excluded"
		other.Projects = []store.Project{p}
		s.registerAuto(ctx, other)
		if s.suggestState.auto.pending[other.ID] != nil {
			t.Fatal("unexpected registration", other)
		}
	}

	// An attachment-only batch must preserve the last actionable failure.
	s.suggestState.mu.Lock()
	s.suggestState.auto.record(p.ID, "auth_or_quota", "quota")
	s.suggestState.auto.pending[attachment.ID].due = time.Now()
	s.suggestState.mu.Unlock()
	s.startAuto()
	s.lifecycle.bgWG.Wait()
	if rec := getJSON(t, h, base+"/auto", nil); !strings.Contains(rec.Body.String(), `"lastErrorCode":"auth_or_quota"`) {
		t.Fatal("deferred batch cleared previous failure")
	}

	started := make(chan string, 2)
	release := make(chan struct{})
	stopped := make(chan struct{}, 2)
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		started <- req.Prompt
		select {
		case <-ctx.Done():
			stopped <- struct{}{}
		case <-release:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Dev","ids":[1,2]}]}`})
		}
	}
	waitPrompt := func() string {
		select {
		case prompt := <-started:
			return prompt
		case <-time.After(30 * time.Second):
			t.Fatal("classification did not start")
			return ""
		}
	}

	for _, id := range []string{first.ID, second.ID, attachment.ID} {
		s.publicCompleted(id)
	}
	prompt := waitPrompt()
	for _, excluded := range []string{"Disabled", "Archived", "Moved", "Deleted", "screen.png"} {
		if strings.Contains(prompt, excluded) {
			t.Fatalf("unexpected excluded title %q in prompt: %s", excluded, prompt)
		}
	}
	if !strings.Contains(prompt, "Build") || !strings.Contains(prompt, "Tests") {
		t.Fatal(prompt)
	}

	for _, name := range []string{"Dev", ""} {
		postJSON(t, h, base+"/apply", map[string]any{"assignments": []map[string]any{{"topicId": first.ID, "groupName": name}}}, http.StatusOK, nil)
	}
	release <- struct{}{}
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		next, err := st.GetTopic(ctx, second.ID)
		if err != nil {
			t.Fatal(err)
		}
		if next.GroupName == "Dev" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("valid sibling lost", getJSON(t, h, base+"/auto", nil).Body.String())
		}
	}
	if got, err := st.GetTopic(ctx, first.ID); err != nil || got.GroupName != "" {
		t.Fatal("manual move lost", got, err)
	}

	attachment.Title = "Review"
	if _, err := st.UpdateTopic(ctx, attachment); err != nil {
		t.Fatal(err)
	}
	s.publicCompleted(attachment.ID)
	if prompt := waitPrompt(); !strings.Contains(prompt, "Review") {
		t.Fatal(prompt)
	}

	// Manual suggestions preempt the in-flight automatic classification.
	postJSON(t, h, base+"/suggest/start", `{"agentId":"tester"}`, http.StatusAccepted, nil)
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("manual suggestion did not preempt")
	}
	waitPrompt()
	release <- struct{}{}
	for until := time.Now().Add(10 * time.Second); !strings.Contains(getJSON(t, h, base+"/suggest/status", nil).Body.String(), `"status":"done"`); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(until) {
			t.Fatal("manual suggestion did not finish")
		}
	}

	postJSON(t, h, base+"/apply", `{"addGroups":["Extra"]}`, http.StatusOK, nil)
	final := create("Shutdown")
	s.publicCompleted(final.ID)
	waitPrompt()
	s.SetDraining()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("draining did not cancel")
	}
}

func TestAutoGroupEffort(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := &Server{}
	for _, spec := range runtime.BuiltinSpecs() {
		for _, e := range []string{"", "low", "minimal", "off", "none"} {
			got, err := s.autoGroupEffort(ctx, store.Agent{Adapter: spec.ID, ReasoningEffort: e})
			if got != e || err != nil {
				t.Fatalf("%s %q: %q %v", spec.ID, e, got, err)
			}
		}
	}
	a := store.Agent{Adapter: "codex", Model: "test", ReasoningEffort: "high"}
	if got, err := s.autoGroupEffort(ctx, a); got != "low" || err != nil {
		t.Fatalf("cold cache: %q %v", got, err)
	}
	for _, tc := range []struct {
		levels []string
		want   string
	}{
		{nil, "minimal"}, {[]string{"high"}, ""}, {[]string{"off", "medium"}, "off"}, {[]string{"none"}, "none"},
	} {
		s.harnessState.cache = []runtime.DetectedHarness{{ID: a.Adapter, DefaultEffortLevels: []string{"minimal"}, ModelOptions: []runtime.ModelOption{{ID: a.Model, EffortLevels: tc.levels}}}}
		got, err := s.autoGroupEffort(ctx, a)
		if got != tc.want || errors.Is(err, errAutoEffort) != (tc.want == "") {
			t.Fatalf("%v: %q %v", tc, got, err)
		}
	}
	coldSrv := &Server{harnessState: serverHarnessState{detectFn: func(context.Context) []runtime.DetectedHarness {
		return []runtime.DetectedHarness{{ID: "deepseek", ModelOptions: []runtime.ModelOption{{ID: "probe", EffortLevels: []string{"low", "high"}}}}}
	}}}
	if got, err := coldSrv.autoGroupEffort(ctx, store.Agent{Adapter: "deepseek", Model: "probe", ReasoningEffort: "high"}); got != "low" || err != nil {
		t.Fatalf("cold probe: %q %v", got, err)
	}
}

func TestTopicGroupPreviewRules(t *testing.T) {
	t.Parallel()
	items := []groupCandidate{{ID: "a"}, {ID: "b"}, {ID: "c"}, {ID: "d", Current: "Keep"}}
	raw := `{"assignments":[{"topicId":"x","groupName":"Noise"},{"topicId":"a","groupName":"A"},{"topicId":"a","groupName":"Bad"},{"topicId":"b","groupName":"B"}]}`
	for _, only := range []bool{true, false} {
		out, err := groupPreview(raw, items, []string{"A"}, 3, only, "其他")
		if err != nil || out[0].GroupName != "A" || (only && len(out) != 1) || (!only && (len(out) != 3 || out[1].GroupName != "B" || out[2].GroupName != "其他")) {
			t.Fatal(out, err)
		}
	}
	if out, err := groupPreview(raw, items, nil, 2, false, "其他"); err != nil || len(out) != 3 || out[1].GroupName != "其他" || out[2].GroupName != "其他" {
		t.Fatal(out, err)
	}

	names := []string{"A", "B", "C", "D", "E", "F"}
	var many []groupCandidate
	var assigns []store.Assignment
	for i := range 10 {
		id := fmt.Sprint(i)
		many = append(many, groupCandidate{ID: id})
		if i < 6 {
			assigns = append(assigns, store.Assignment{TopicID: id, GroupName: names[i]})
		}
	}
	fenced, _ := json.Marshal(map[string]any{"assignments": assigns})
	for _, only := range []bool{true, false} {
		out, err := groupPreview("Result:\n```json\n"+string(fenced)+"\n```", many, names, 4, only, "Other")
		if err != nil || len(out) < 6 || out[5].GroupName != "F" || (only && len(out) != 6) || (!only && (len(out) != 10 || out[9].GroupName != "Other")) {
			t.Fatal(out, err)
		}
	}
	if out, err := groupPreview(`{"assignments":[]}`, many, names, 4, true, "Other"); err != nil || out == nil || len(out) != 0 {
		t.Fatal(out, err)
	}
	for _, bad := range []string{"bad", "{}", `{"assignments":[{"topicId":"ghost","groupName":"A"}]}`} {
		if _, err := groupPreview(bad, many, names, 4, true, "Other"); err == nil {
			t.Fatal(bad)
		}
	}
	if otherGroup(nil, "en") != "Other" || otherGroup([]string{"其他"}, "en") != "其他" || otherGroup([]string{"Other"}, "zh") != "Other" {
		t.Fatal("fallback")
	}
}

func TestTopicGroupSuggestReadOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, mock, _ := newMockTestServer(t,
		store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true},
	)
	h := srv.Handler()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	q, err := st.EnsureProject(ctx, "other", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	create := func(v store.Topic, ids ...string) store.Topic {
		tp, err := st.CreateTopic(ctx, v, ids)
		if err != nil {
			t.Fatal(err)
		}
		return tp
	}
	topic := create(store.Topic{Title: "Release"}, p.ID)
	create(store.Topic{Title: "Background", SourceTopicID: topic.ID}, p.ID)
	create(store.Topic{Title: "Archived", Archived: true}, p.ID)
	create(store.Topic{Title: "Daily", ExternalKey: store.CompanionTopicExternalKey}, p.ID)
	create(store.Topic{Title: "Reference"}, q.ID, p.ID)

	suggestBase := "/api/v1/projects/" + p.ID + "/topic-groups/suggest/"
	run := func(body, wantStatus string) suggestResult {
		t.Helper()
		postJSON(t, h, suggestBase+"start", body, http.StatusAccepted, nil)
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			var v suggestResult
			getJSON(t, h, suggestBase+"status", &v)
			if v.Status != "running" {
				if v.Status != wantStatus {
					t.Fatalf("status=%q want=%q (%+v)", v.Status, wantStatus, v)
				}
				return v
			}
		}
		t.Fatal("suggestion task did not settle")
		return suggestResult{}
	}

	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if !req.IsScratch {
			t.Errorf("isolated completion must mark temp workdir as scratch")
		}
		for _, key := range []string{"CLOWDER_TOPIC_ID", "CLOWDER_MESSAGE_ID", "CLOWDER_AGENT_ID", "CLOWDER_VISUAL_DIR", "CLOWDER_SCRATCH_DIR", "CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_BIN"} {
			if !slices.Contains(req.StripEnv, key) {
				t.Errorf("not stripped: %s", key)
			}
		}
		var in struct {
			Topics []struct {
				I int
				T string
			}
		}
		if json.Unmarshal([]byte(req.Prompt), &in) != nil || len(in.Topics) != 1 || in.Topics[0].I != 1 || in.Topics[0].T != topic.Title {
			t.Error(req.Prompt)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"assignments":[{"topicId":"` + topic.ID + `","groupName":"Release"}]}`})
	}
	run(`{"agentId":"tester"}`, "done")

	srv.engine.SetBeforeRunHook(func(context.Context, engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
		return engine.TurnAccountBinding{}, errors.New("account unavailable")
	})
	mock.Handler = func(context.Context, runtime.RunRequest, func(runtime.Event)) {
		t.Error("started runner after account failure")
	}
	run(`{"agentId":"tester"}`, "error")
	srv.engine.SetBeforeRunHook(nil)
	if v, err := st.GetTopic(ctx, topic.ID); err != nil || v.GroupName != "" || len(v.Projects[0].TopicGroups) > 0 {
		t.Fatal(v, err)
	}

	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "bad"})
	}
	run(`{"agentId":"tester"}`, "error")

	if _, err := st.ChangeGroups(ctx, p.ID, store.GroupOperation{GroupChanges: store.GroupChanges{Add: []string{"A"}}}); err != nil {
		t.Fatal(err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"assignments":[]}`})
	}
	if empty := run(`{"mode":"existing_only"}`, "done"); empty.Rows == nil || len(empty.Rows) != 0 {
		t.Fatal(empty)
	}

	started := make(chan struct{}, 1)
	done := make(chan struct{})
	mock.Handler = func(ctx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) {
		started <- struct{}{}
		<-ctx.Done()
		close(done)
	}
	postJSON(t, h, suggestBase+"start", `{"agentId":"tester"}`, http.StatusAccepted, nil)
	<-started
	postJSON(t, h, suggestBase+"cancel", "", http.StatusOK, nil)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("runner not canceled")
	}
}

func TestSuggestBatches(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, mock, _ := newMockTestServer(t,
		store.Agent{ID: "heavy", Name: "heavy", DisplayName: "heavy", Adapter: "mock", Model: "test", Available: true, ReasoningEffort: "high"},
		store.Agent{ID: "plain", Name: "plain", DisplayName: "plain", Adapter: "mock", Model: "test", Available: true},
	)
	h := srv.Handler()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for i := range 75 {
		if _, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprint("Title ", i)}, []string{p.ID}); err != nil {
			t.Fatal(err)
		}
	}
	srv.harnessState.cache = []runtime.DetectedHarness{{ID: "mock", ModelOptions: []runtime.ModelOption{{ID: "test", EffortLevels: []string{"minimal", "high"}}}}}

	started, stopped := make(chan struct{}, 3), make(chan struct{}, 3)
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		var in struct {
			Topics    []struct{ I int }
			Groups    []string
			MaxGroups int
		}
		if err := json.Unmarshal([]byte(req.Prompt), &in); err != nil {
			t.Error(err)
			return
		}
		if (req.AgentID == "heavy" && req.ReasoningEffort != "minimal") || (req.AgentID == "plain" && req.ReasoningEffort != "") {
			t.Errorf("unexpected effort %q", req.ReasoningEffort)
		}
		if len(in.Topics) == 38 && req.AgentID == "plain" {
			started <- struct{}{}
			<-ctx.Done()
			stopped <- struct{}{}
			return
		}
		if len(in.Topics) == 37 {
			if !slices.Contains(in.Groups, "Release") || in.MaxGroups >= 8 {
				t.Error(req.Prompt)
			}
			if req.AgentID == "heavy" {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "bad"})
				return
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Release","ids":[1,1,99]}]}`})
	}

	suggestBase := "/api/v1/projects/" + p.ID + "/topic-groups/suggest/"
	wait := func() suggestResult {
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			var v suggestResult
			getJSON(t, h, suggestBase+"status", &v)
			if v.Status != "running" {
				return v
			}
		}
		t.Fatal("task did not settle")
		return suggestResult{}
	}

	var first, next, canceled suggestResult
	postJSON(t, h, suggestBase+"start", `{"agentId":"heavy"}`, http.StatusAccepted, &first)
	if first.RunID == "" || first.ETA != nil || first.Status != "running" {
		t.Fatal(first)
	}
	if v := wait(); v.Status != "partial_error" || v.Processed != 38 || len(v.Rows) != 38 || v.ETA != nil || v.Code != "parse_failed" {
		t.Fatal(v)
	}
	postJSON(t, h, suggestBase+"start", `{"agentId":"plain","resume":true}`, http.StatusAccepted, &next)
	if next.RunID == first.RunID {
		t.Fatal("resume reused run ID")
	}
	if v := wait(); v.Status != "done" || len(v.Rows) != 75 || v.Processed != 75 {
		t.Fatal(v)
	}

	postJSON(t, h, "/api/v1/projects/"+p.ID+"/topic-groups/apply", `{"addGroups":["Release"]}`, http.StatusOK, nil)
	var afterApply suggestResult
	getJSON(t, h, suggestBase+"status", &afterApply)
	if afterApply.Status != "idle" {
		t.Fatal(afterApply)
	}

	srv.engine.SetBeforeRunHook(func(context.Context, engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
		return engine.TurnAccountBinding{}, errors.New("binding failed token=secret123")
	})
	postJSON(t, h, suggestBase+"start", `{"agentId":"heavy"}`, http.StatusAccepted, nil)
	if v := wait(); v.Code != "auth_or_quota" || !strings.Contains(v.Detail, "binding failed") || strings.Contains(v.Detail, "secret123") {
		t.Fatal(v.Code, v.Detail)
	}
	srv.engine.SetBeforeRunHook(nil)
	if code, _, _ := suggestionError(errors.New("context_length_exceeded")); code != "context_overflow" {
		t.Fatalf("expected context_overflow, got %q", code)
	}

	receive := func(ch chan struct{}) {
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatal("runner signal missing")
		}
	}
	start := func() {
		postJSON(t, h, suggestBase+"start", `{"agentId":"plain"}`, http.StatusAccepted, nil)
		receive(started)
	}
	start()
	start()
	receive(stopped)
	postJSON(t, h, suggestBase+"cancel", "", http.StatusOK, &canceled)
	if canceled.Status != "canceled" {
		t.Fatal(canceled)
	}
	receive(stopped)
	start()
	srv.Close()
	receive(stopped)
}

func TestAutoGroupSpawn(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, _ := newMockTestServer(t,
		store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true},
	)
	h := srv.Handler()
	a, err := st.EnsureProject(ctx, "A", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	b, err := st.EnsureProject(ctx, "B", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	prompts := make(chan string, 10)
	mock.Handler = func(_ context.Context, r runtime.RunRequest, emit func(runtime.Event)) {
		text := "ok"
		if strings.Contains(r.Prompt, "existing_only") {
			prompts <- r.Prompt
			group := "Build"
			if strings.Contains(r.Prompt, "Design") {
				group = "Design"
			}
			text = fmt.Sprintf(`{"groups":[{"name":%q,"ids":[1]}]}`, group)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: text})
	}
	srv.suggestState.mu.Lock()
	srv.suggestState.auto.delay = 20 * time.Millisecond
	srv.suggestState.mu.Unlock()

	for id, name := range map[string]string{a.ID: "Build", b.ID: "Design"} {
		base := "/api/v1/projects/" + id + "/topic-groups"
		postJSON(t, h, base, map[string]string{"name": name}, http.StatusCreated, nil)
		putJSON(t, h, base+"/auto", store.AutoGroupConfig{Enabled: true, AgentID: "tester"}, nil)
	}
	if _, err := st.ChangeGroups(ctx, a.ID, store.GroupOperation{GroupChanges: store.GroupChanges{Add: []string{"Parent"}}}); err != nil {
		t.Fatal(err)
	}
	parent, err := st.CreateTopic(ctx, store.Topic{Title: "Root"}, []string{a.ID})
	if err != nil {
		t.Fatal(err)
	}
	postJSON(t, h, "/api/v1/projects/"+a.ID+"/topic-groups/apply", store.GroupChanges{Assignments: []store.Assignment{{TopicID: parent.ID, GroupName: "Parent"}}}, http.StatusOK, nil)

	for _, tc := range []struct {
		title                   string
		standalone, auto, cross bool
	}{
		{"Compile", false, false, false}, {"Layout", true, false, true}, {"Icons", false, false, true}, {"新子话题", false, true, false}, {"New subtopic", false, true, false},
	} {
		req := engine.SpawnSubtopicRequest{Title: tc.title, Standalone: tc.standalone, AutoTitle: tc.auto, Targets: []string{"tester"}, Prompt: "Start"}
		project, group, title := a.ID, "Build", tc.title
		if tc.cross {
			project, group = b.ID, "Design"
			req.ProjectIDs = []string{b.ID}
		}
		if tc.auto {
			req.Prompt = ""
			req.PreferredAgentIDs = req.Targets
		}
		var res engine.SpawnSubtopicResult
		postJSON(t, h, "/api/v1/topics/"+parent.ID+"/spawn", req, http.StatusCreated, &res)
		if tc.auto {
			if !engine.AwaitTopicTitle(res.Topic) {
				t.Fatal(res.Topic)
			}
			title = "Compile sources"
			postJSON(t, h, "/api/v1/topics/"+res.Topic.ID+"/messages", map[string]any{"content": title, "targets": req.Targets}, http.StatusCreated, nil)
		}
		eng.Wait()
		if !tc.standalone {
			child, err := st.GetTopic(ctx, res.Topic.ID)
			if err != nil || !child.IsSubtopic || child.GroupName != "" || child.Projects[0].ID != project || child.Title != title {
				t.Fatal(tc.title, child, err)
			}
			continue
		}
		select {
		case prompt := <-prompts:
			if !strings.Contains(prompt, title) {
				t.Fatal(tc.title, prompt)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("missing classification", tc.title)
		}
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			child, err := st.GetTopic(ctx, res.Topic.ID)
			if err != nil {
				t.Fatal(err)
			}
			if child.GroupName == group && child.Projects[0].ID == project && child.Title == title {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal(tc.title, child)
			}
		}
	}
	if got, err := st.GetTopic(ctx, parent.ID); err != nil || got.GroupName != "Parent" {
		t.Fatal(got, err)
	}
}

func TestSuggestAndAutoTimeoutsAndStages(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, mock, _ := newMockTestServer(t, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true})
	h := srv.Handler()
	p, err := st.EnsureProject(ctx, "Timeouts", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/projects/" + p.ID + "/topic-groups"
	postJSON(t, h, base, `{"name":"Dev"}`, http.StatusCreated, nil)
	postJSON(t, h, "/api/v1/topics", map[string]any{"projectIds": []string{p.ID}, "title": "Slow model"}, http.StatusCreated, nil)
	gotCtx, release, canceled := make(chan context.Context, 4), make(chan struct{}), make(chan struct{}, 2)
	mock.Handler = func(rctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "thinking"})
		gotCtx <- rctx
		select {
		case <-rctx.Done():
			canceled <- struct{}{}
		case <-release:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Dev","ids":[1]}]}`})
		}
	}
	awaitCtx := func() context.Context {
		select {
		case c := <-gotCtx:
			return c
		case <-time.After(5 * time.Second):
			t.Fatal("runner did not start")
			return nil
		}
	}
	postJSON(t, h, base+"/suggest/start", `{"agentId":"tester"}`, http.StatusAccepted, nil)
	if dl, ok := awaitCtx().Deadline(); ok {
		t.Fatalf("manual suggest should have no deadline, got %v", dl)
	}
	var stRes suggestResult
	for deadline := time.Now().Add(5 * time.Second); stRes.Stage != "generating"; time.Sleep(10 * time.Millisecond) {
		getJSON(t, h, base+"/suggest/status", &stRes)
		if time.Now().After(deadline) {
			t.Fatalf("expected generating stage before text delta, got %q", stRes.Stage)
		}
	}
	postJSON(t, h, base+"/suggest/cancel", "", http.StatusOK, nil)
	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("manual suggest did not honor cancel")
	}
	putJSON(t, h, base+"/auto", `{"enabled":true,"agentId":"tester"}`, nil)
	srv.suggestState.mu.Lock()
	srv.suggestState.auto.delay = 20 * time.Millisecond
	srv.suggestState.mu.Unlock()
	var autoTopic store.Topic
	postJSON(t, h, "/api/v1/topics", map[string]any{"projectIds": []string{p.ID}, "title": "Auto slow"}, http.StatusCreated, &autoTopic)
	srv.publicCompleted(autoTopic.ID)
	if dl, ok := awaitCtx().Deadline(); !ok || time.Until(dl) <= autoGroupSafetyTimeout-time.Minute {
		t.Fatalf("expected auto-group deadline near %v, got ok=%v remaining=%v", autoGroupSafetyTimeout, ok, time.Until(dl))
	}
	close(release)
	srv.lifecycle.bgWG.Wait()
}
