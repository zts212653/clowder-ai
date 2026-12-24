package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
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
	st, err := store.Open(filepath.Join(t.TempDir(), "groups.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "topic"}, []string{p.ID})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path string, body any, status int) store.GroupResult {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, "/api/v1/projects/"+p.ID+"/topic-groups"+path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s: %d %s", method, w.Code, w.Body.String())
		}
		var result store.GroupResult
		if status == 200 {
			if err = json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	id := p.ID
	p.ID = "missing"
	call("POST", "", map[string]string{"name": "A"}, 404)
	p.ID = id
	call("POST", "", map[string]string{"name": " "}, 400)
	call("POST", "", map[string]string{"name": "A"}, 201)
	call("POST", "", map[string]string{"name": " A "}, 409)
	call("PATCH", "", map[string]string{"fromName": "A", "toName": " "}, 400)
	moved := call("POST", "/apply", store.GroupChanges{Add: []string{"B"}, Assignments: []store.Assignment{{TopicID: topic.ID, GroupName: "B"}}}, 200)
	same := call("PATCH", "", map[string]string{"fromName": "B", "toName": " B "}, 200)
	if len(same.Updated) != 0 || len(same.Previous.Add)+len(same.Previous.Remove)+len(same.Previous.Assignments) != 0 {
		t.Fatal(same)
	}
	call("PATCH", "", map[string]string{"fromName": "B", "toName": "C"}, 200)
	call("POST", "/apply", moved.Previous, 409)
	removed := call("DELETE", "", map[string]string{"name": "C"}, 200)
	restored := call("POST", "/apply", removed.Previous, 200)
	if len(restored.Updated) != 1 || restored.Updated[0].GroupName != "C" {
		t.Fatal(restored)
	}
	st.Close()
	call("POST", "", map[string]string{"name": "D"}, 500)
}

func TestAutoGroupLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "auto.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "Auto", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	s := New(st, engine.New(st, reg), reg)
	defer s.Close()
	s.suggestState.mu.Lock()
	s.suggestState.auto.delay = 20 * time.Millisecond
	s.suggestState.mu.Unlock()
	request := func(method, path, body string) string {
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, httptest.NewRequest(method, "/api/v1/"+path, strings.NewReader(body)))
		if w.Code >= 300 {
			t.Fatal(path, w.Code, w.Body)
		}
		return w.Body.String()
	}
	base := "projects/" + p.ID + "/topic-groups"
	_, err = st.CreateAgent(ctx, store.Agent{ID: "heavy", Name: "heavy", DisplayName: "Heavy", Adapter: "mock", Model: "only", Available: true, ReasoningEffort: "high"})
	if err != nil {
		t.Fatal(err)
	}
	s.harnessState.mu.Lock()
	s.harnessState.cache = []runtime.DetectedHarness{{ID: "mock", ModelOptions: []runtime.ModelOption{{ID: "only", EffortLevels: []string{"high"}}}}}
	s.harnessState.mu.Unlock()
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest("PUT", "/api/v1/"+base+"/auto", strings.NewReader(`{"enabled":true,"agentId":"heavy"}`)))
	if w.Code != 400 || !strings.Contains(request("GET", base+"/auto", ""), `"enabled":false`) {
		t.Fatal(w.Code, w.Body)
	}
	request("POST", base, `{"name":"Dev"}`)
	request("PUT", base+"/auto", `{"enabled":true,"agentId":"tester"}`)
	if !strings.Contains(request("GET", base+"/auto", ""), `"agentId":"tester"`) {
		t.Fatal("missing binding")
	}
	create := func(title string) store.Topic {
		var topic store.Topic
		if err := json.Unmarshal([]byte(request("POST", "topics", fmt.Sprintf(`{"projectIds":[%q],"title":%q}`, p.ID, title))), &topic); err != nil {
			t.Fatal(err)
		}
		return topic
	}
	disabled := create("Disabled")
	request("PUT", base+"/auto", `{"enabled":false}`)
	request("PUT", base+"/auto", `{"enabled":true,"agentId":"tester"}`)
	archived, moved, deleted := create("Archived"), create("Moved"), create("Deleted")
	request("PATCH", "topics/"+archived.ID, `{"archived":true}`)
	request("PATCH", "topics/"+archived.ID, `{"archived":false}`)
	request("PUT", "topics/"+moved.ID+"/projects", `{"projectIds":[]}`)
	request("PUT", "topics/"+moved.ID+"/projects", fmt.Sprintf(`{"projectIds":[%q]}`, p.ID))
	request("DELETE", "topics/"+deleted.ID, "")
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
	if !strings.Contains(request("GET", base+"/auto", ""), `"lastErrorCode":"auth_or_quota"`) {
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
	wait := func() string {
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
	prompt := wait()
	for _, title := range []string{"Disabled", "Archived", "Moved", "Deleted"} {
		if strings.Contains(prompt, title) {
			t.Fatal(prompt)
		}
	}
	if strings.Contains(prompt, "screen.png") || !strings.Contains(prompt, "Build") || !strings.Contains(prompt, "Tests") {
		t.Fatal(prompt)
	}
	for _, name := range []string{"Dev", ""} {
		request("POST", base+"/apply", fmt.Sprintf(`{"assignments":[{"topicId":%q,"groupName":%q}]}`, first.ID, name))
	}
	release <- struct{}{}
	deadline := time.Now().Add(10 * time.Second)
	for {
		next, err := st.GetTopic(ctx, second.ID)
		if err != nil {
			t.Fatal(err)
		}
		if next.GroupName == "Dev" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("valid sibling lost", request("GET", base+"/auto", ""))
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got, err := st.GetTopic(ctx, first.ID); err != nil || got.GroupName != "" {
		t.Fatal("manual move lost", got, err)
	}
	attachment.Title = "Review"
	if _, err := st.UpdateTopic(ctx, attachment); err != nil {
		t.Fatal(err)
	}
	s.publicCompleted(attachment.ID)
	if prompt := wait(); !strings.Contains(prompt, "Review") {
		t.Fatal(prompt)
	}
	// Manual suggestions preempt the in-flight automatic classification.
	request("POST", base+"/suggest/start", `{"agentId":"tester"}`)
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("manual suggestion did not preempt")
	}
	wait()
	release <- struct{}{}
	until := time.Now().Add(10 * time.Second)
	for !strings.Contains(request("GET", base+"/suggest/status", ""), `"status":"done"`) {
		if time.Now().After(until) {
			t.Fatal("manual suggestion did not finish")
		}
		time.Sleep(20 * time.Millisecond)
	}
	request("POST", base+"/apply", `{"addGroups":["Extra"]}`)
	final := create("Shutdown")
	s.publicCompleted(final.ID)
	wait()
	s.SetDraining()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("draining did not cancel")
	}
}

func TestAutoGroupEffort(t *testing.T) {
	t.Parallel()
	s := &Server{}
	for _, spec := range runtime.BuiltinSpecs() {
		for _, e := range []string{"", "low", "minimal", "off", "none"} {
			got, err := s.autoGroupEffort(context.Background(), store.Agent{Adapter: spec.ID, ReasoningEffort: e})
			if got != e || err != nil {
				t.Fatalf("%s %q: %q %v", spec.ID, e, got, err)
			}
		}
	}
	a := store.Agent{Adapter: "codex", Model: "test", ReasoningEffort: "high"}
	if got, err := s.autoGroupEffort(context.Background(), a); got != "low" || err != nil {
		t.Fatalf("cold cache: %q %v", got, err)
	}
	for _, tc := range []struct {
		levels []string
		want   string
	}{
		{nil, "minimal"}, {[]string{"high"}, ""}, {[]string{"off", "medium"}, "off"}, {[]string{"none"}, "none"},
	} {
		s.harnessState.cache = []runtime.DetectedHarness{{ID: a.Adapter, DefaultEffortLevels: []string{"minimal"}, ModelOptions: []runtime.ModelOption{{ID: a.Model, EffortLevels: tc.levels}}}}
		got, err := s.autoGroupEffort(context.Background(), a)
		if got != tc.want || errors.Is(err, errAutoEffort) != (tc.want == "") {
			t.Fatalf("%v: %q %v", tc, got, err)
		}
	}
}

func TestAutoGroupColdProbe(t *testing.T) {
	t.Parallel()
	s := &Server{harnessState: serverHarnessState{detectFn: func(context.Context) []runtime.DetectedHarness {
		return []runtime.DetectedHarness{{ID: "deepseek", ModelOptions: []runtime.ModelOption{{ID: "probe", EffortLevels: []string{"low", "high"}}}}}
	}}}
	got, err := s.autoGroupEffort(context.Background(), store.Agent{Adapter: "deepseek", Model: "probe", ReasoningEffort: "high"})
	if got != "low" || err != nil {
		t.Fatal(got, err)
	}
}

func TestAutoGroupModel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true, ReasoningEffort: "high"})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	s := New(st, engine.New(st, reg), reg)
	defer s.Close()
	s.harnessState.mu.Lock()
	s.harnessState.cache = []runtime.DetectedHarness{{ID: "mock", DefaultEffortLevels: []string{"low", "high"}}}
	s.harnessState.mu.Unlock()
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.ReasoningEffort != "low" {
			t.Errorf("effort %q", req.ReasoningEffort)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Existing","ids":[1]},{"name":"New","ids":[2]}]}`})
	}
	got, err := s.classifyAuto(ctx, "tester", []string{"Existing"}, map[string]string{"a": "A", "b": "B"})
	if err != nil || len(got) != 1 || (got["a"] != "Existing" && got["b"] != "Existing") {
		t.Fatal(got, err)
	}
}

func TestTopicGroupSuggestions(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		n      int
		grain  string
		lo, hi int
	}{{2, "auto", 1, 2}, {6, "auto", 2, 4}, {15, "auto", 3, 5}, {30, "auto", 4, 6}, {54, "auto", 5, 8}, {54, "compact", 3, 4}, {54, "detailed", 6, 8}, {12, "detailed", 4, 4}} {
		if lo, hi := groupRange(c.n, c.grain); lo != c.lo || hi != c.hi {
			t.Fatal(c, lo, hi)
		}
	}
	items := []groupCandidate{{ID: "a"}, {ID: "b"}, {ID: "c"}, {ID: "d", Current: "Keep"}}
	raw := `{"assignments":[{"topicId":"x","groupName":"Noise"},{"topicId":"a","groupName":"A"},{"topicId":"a","groupName":"Bad"},{"topicId":"b","groupName":"B"}]}`
	for _, only := range []bool{true, false} {
		out, err := groupPreview(raw, items, []string{"A"}, 3, only, "其他")
		if err != nil || out[0].GroupName != "A" || only && len(out) != 1 || !only && (len(out) != 3 || out[1].GroupName != "B" || out[2].GroupName != "其他") {
			t.Fatal(out, err)
		}
	}
	out, err := groupPreview(raw, items, nil, 2, false, "其他")
	if err != nil || len(out) != 3 || out[2].GroupName != "其他" || out[1].GroupName != "其他" {
		t.Fatal(out, err)
	}
}
func TestTopicGroupSuggestReadOnly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	q, err := st.EnsureProject(ctx, "other", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	create := func(v store.Topic, ids ...string) store.Topic {
		topic, err := st.CreateTopic(ctx, v, ids)
		if err != nil {
			t.Fatal(err)
		}
		return topic
	}
	topic := create(store.Topic{Title: "Release"}, p.ID)
	create(store.Topic{Title: "Archived", Archived: true}, p.ID)
	create(store.Topic{Title: "Daily", ExternalKey: store.CompanionTopicExternalKey}, p.ID)
	create(store.Topic{Title: "Reference"}, q.ID, p.ID)
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
	callSuggest := func(method, path, body string) (int, suggestResult) {
		t.Helper()
		r := httptest.NewRequest(method, "/api/v1/projects/"+p.ID+"/topic-groups/suggest/"+path, strings.NewReader(body))
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		var v suggestResult
		if w.Code < 300 && json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return w.Code, v
	}
	run := func(body, wantStatus string) suggestResult {
		t.Helper()
		code, _ := callSuggest("POST", "start", body)
		if code != 202 {
			t.Fatalf("start status=%d", code)
		}
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			_, v := callSuggest("GET", "status", "")
			if v.Status != "running" {
				if v.Status != wantStatus {
					t.Fatalf("status=%q want=%q (%+v)", v.Status, wantStatus, v)
				}
				return v
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("suggestion task did not settle")
		return suggestResult{}
	}
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		for _, key := range []string{"CLOWDER_TOPIC_ID", "CLOWDER_MESSAGE_ID", "CLOWDER_AGENT_ID", "CLOWDER_VISUAL_DIR", "ORCA_CHAT_SCRATCH_DIR", "CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_BIN"} {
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
	bindingErr := errors.New("account unavailable")
	srv.engine.SetBeforeRunHook(func(context.Context, store.Agent) (engine.TurnAccountBinding, error) {
		return engine.TurnAccountBinding{}, bindingErr
	})
	mock.Handler = func(context.Context, runtime.RunRequest, func(runtime.Event)) {
		t.Error("started runner after account failure")
	}
	run(`{"agentId":"tester"}`, "error")
	srv.engine.SetBeforeRunHook(nil)
	v, err := st.GetTopic(ctx, topic.ID)
	if err != nil || v.GroupName != "" || len(v.Projects[0].TopicGroups) > 0 {
		t.Fatal(v, err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "bad"})
	}
	run(`{"agentId":"tester"}`, "error")
	_, err = st.ChangeGroups(ctx, p.ID, store.GroupOperation{GroupChanges: store.GroupChanges{Add: []string{"A"}}})
	if err != nil {
		t.Fatal(err)
	}
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"assignments":[]}`})
	}
	empty := run(`{"mode":"existing_only"}`, "done")
	if empty.Rows == nil || len(empty.Rows) != 0 {
		t.Fatal(empty)
	}
	started := make(chan struct{}, 1)
	done := make(chan struct{})
	mock.Handler = func(ctx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) {
		started <- struct{}{}
		<-ctx.Done()
		close(done)
	}
	if code, _ := callSuggest("POST", "start", `{"agentId":"tester"}`); code != 202 {
		t.Fatalf("cancel start status=%d", code)
	}
	<-started
	if code, _ := callSuggest("POST", "cancel", ""); code != 200 {
		t.Fatalf("cancel status=%d", code)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("runner not canceled")
	}
}

func TestTopicGroupExistingAndEmpty(t *testing.T) {
	t.Parallel()
	names := []string{"A", "B", "C", "D", "E", "F"}
	var items []groupCandidate
	var assignments []store.Assignment
	for i := range 10 {
		id := fmt.Sprint(i)
		items = append(items, groupCandidate{ID: id})
		if i < 6 {
			assignments = append(assignments, store.Assignment{TopicID: id, GroupName: names[i]})
		}
	}
	raw, _ := json.Marshal(map[string]any{"assignments": assignments})
	for _, only := range []bool{true, false} {
		out, err := groupPreview("Result:\n```json\n"+string(raw)+"\n```", items, names, 4, only, "Other")
		if err != nil || len(out) < 6 || out[5].GroupName != "F" || only && len(out) != 6 || !only && (len(out) != 10 || out[9].GroupName != "Other") {
			t.Fatal(out, err)
		}
	}
	out, err := groupPreview(`{"assignments":[]}`, items, names, 4, true, "Other")
	if err != nil || out == nil || len(out) != 0 {
		t.Fatal(out, err)
	}
	for _, bad := range []string{"bad", "{}", `{"assignments":[{"topicId":"ghost","groupName":"A"}]}`} {
		if _, err := groupPreview(bad, items, names, 4, true, "Other"); err == nil {
			t.Fatal(bad)
		}
	}
	if otherGroup(nil, "en") != "Other" || otherGroup([]string{"其他"}, "en") != "其他" || otherGroup([]string{"Other"}, "zh") != "Other" {
		t.Fatal("fallback")
	}
}

func TestSuggestBatches(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "groups.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for i := range 75 {
		if _, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprint("Title ", i)}, []string{p.ID}); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"heavy", "plain"} {
		effort := ""
		if id == "heavy" {
			effort = "high"
		}
		if _, err := st.CreateAgent(ctx, store.Agent{ID: id, Name: id, DisplayName: id, Adapter: "mock", Model: "test", Available: true, ReasoningEffort: effort}); err != nil {
			t.Fatal(err)
		}
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	srv := New(st, engine.New(st, reg), reg)
	defer srv.Close()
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
		if req.AgentID == "heavy" && req.ReasoningEffort != "minimal" || req.AgentID == "plain" && req.ReasoningEffort != "" {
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
	call := func(path, body string) suggestResult {
		method := "POST"
		if path == "status" {
			method = "GET"
		}
		r := httptest.NewRequest(method, "/api/v1/projects/"+p.ID+"/topic-groups/suggest/"+path, strings.NewReader(body))
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		var v suggestResult
		if w.Code >= 300 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatal(w.Code, w.Body)
		}
		return v
	}
	wait := func() suggestResult {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			v := call("status", "")
			if v.Status != "running" {
				return v
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("task did not settle")
		return suggestResult{}
	}
	first := call("start", `{"agentId":"heavy"}`)
	if v := first; v.RunID == "" || v.ETA != nil || v.Status != "running" {
		t.Fatal(v)
	}
	if v := wait(); v.Status != "partial_error" || v.Processed != 38 || len(v.Rows) != 38 || v.ETA != nil || v.Code != "parse_failed" {
		t.Fatal(v)
	}
	if next := call("start", `{"agentId":"plain","resume":true}`); next.RunID == first.RunID {
		t.Fatal("resume reused run ID")
	}
	if v := wait(); v.Status != "done" || len(v.Rows) != 75 || v.Processed != 75 {
		t.Fatal(v)
	}
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/topic-groups/apply", strings.NewReader(`{"addGroups":["Release"]}`)))
	if w.Code != 200 || call("status", "").Status != "idle" {
		t.Fatal(w.Code, w.Body)
	}
	srv.engine.SetBeforeRunHook(func(context.Context, store.Agent) (engine.TurnAccountBinding, error) {
		return engine.TurnAccountBinding{}, errors.New("binding failed token=secret123")
	})
	call("start", `{"agentId":"heavy"}`)
	if v := wait(); v.Code != "auth_or_quota" || !strings.Contains(v.Detail, "binding failed") || strings.Contains(v.Detail, "secret123") {
		t.Fatal(v.Code, v.Detail)
	}
	srv.engine.SetBeforeRunHook(nil)
	receive := func(ch chan struct{}) {
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatal("runner signal missing")
		}
	}
	start := func() { call("start", `{"agentId":"plain"}`); receive(started) }
	start()
	start()
	receive(stopped)
	if v := call("cancel", ""); v.Status != "canceled" {
		t.Fatal(v)
	}
	receive(stopped)
	start()
	srv.Close()
	receive(stopped)
}

func TestAutoGroupSpawn(t *testing.T) {
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "spawn.db"))
	must(err)
	defer st.Close()
	a, err := st.EnsureProject(ctx, "A", t.TempDir())
	must(err)
	b, err := st.EnsureProject(ctx, "B", t.TempDir())
	must(err)
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true})
	must(err)
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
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
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.suggestState.mu.Lock()
	srv.suggestState.auto.delay = 20 * time.Millisecond
	srv.suggestState.mu.Unlock()
	request := func(method, path string, body any, out any) {
		t.Helper()
		data, err := json.Marshal(body)
		must(err)
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, httptest.NewRequest(method, "/api/v1/"+path, bytes.NewReader(data)))
		if w.Code >= 300 {
			t.Fatal(path, w.Code, w.Body)
		}
		if out != nil {
			must(json.Unmarshal(w.Body.Bytes(), out))
		}
	}
	for id, name := range map[string]string{a.ID: "Build", b.ID: "Design"} {
		base := "projects/" + id + "/topic-groups"
		request("POST", base, map[string]string{"name": name}, nil)
		request("PUT", base+"/auto", store.AutoGroupConfig{Enabled: true, AgentID: "tester"}, nil)
	}
	_, err = st.ChangeGroups(ctx, a.ID, store.GroupOperation{GroupChanges: store.GroupChanges{Add: []string{"Parent"}}})
	must(err)
	parent, err := st.CreateTopic(ctx, store.Topic{Title: "Root"}, []string{a.ID})
	must(err)
	request("POST", "projects/"+a.ID+"/topic-groups/apply", store.GroupChanges{Assignments: []store.Assignment{{TopicID: parent.ID, GroupName: "Parent"}}}, nil)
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
		request("POST", "topics/"+parent.ID+"/spawn", req, &res)
		if tc.auto {
			if !engine.AwaitTopicTitle(res.Topic) {
				t.Fatal(res.Topic)
			}
			title = "Compile sources"
			request("POST", "topics/"+res.Topic.ID+"/messages", map[string]any{"content": title, "targets": req.Targets}, nil)
		}
		eng.Wait()
		select {
		case prompt := <-prompts:
			if !strings.Contains(prompt, title) {
				t.Fatal(tc.title, prompt)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("missing classification", tc.title)
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			child, err := st.GetTopic(ctx, res.Topic.ID)
			must(err)
			if child.GroupName == group && child.Projects[0].ID == project && child.Title == title {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal(tc.title, child)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	got, err := st.GetTopic(ctx, parent.ID)
	must(err)
	if got.GroupName != "Parent" {
		t.Fatal(got)
	}
}
