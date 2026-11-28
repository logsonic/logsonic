package server

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// These tests drive the agent loop with a scripted Chat Completions server
// that makes the mistakes small local models make.

// fakeModel answers the n-th request (1-based) with reply and records every
// request body.
type fakeModel struct {
	srv      *httptest.Server
	mu       sync.Mutex
	requests []map[string]any
}

func startFakeModel(t *testing.T, reply func(n int, w http.ResponseWriter, body map[string]any)) *fakeModel {
	t.Helper()
	f := &fakeModel{}
	var count atomic.Int32
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			w.WriteHeader(200)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		f.mu.Lock()
		f.requests = append(f.requests, body)
		f.mu.Unlock()
		reply(int(count.Add(1)), w, body)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeModel) bodies() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]any(nil), f.requests...)
}

func openAIAgentServer(t *testing.T, f *fakeModel) *httptest.Server {
	t.Helper()
	clearAgentTestEnv(t)
	t.Setenv("LOGSONIC_AGENT_PROVIDER", "openai")
	t.Setenv("LOGSONIC_AGENT_PROXY_URL", f.srv.URL+"/v1/chat/completions")
	t.Setenv("LOGSONIC_AGENT_MODEL", "small-model")
	return newAgentTestServer(t)
}

// openAIAgentServerWithUI is openAIAgentServer with a LogSonic page
// connected through connectTestBridge.
func openAIAgentServerWithUI(t *testing.T, f *fakeModel) (*httptest.Server, func() []bridgeCommand) {
	t.Helper()
	clearAgentTestEnv(t)
	t.Setenv("LOGSONIC_AGENT_PROVIDER", "openai")
	t.Setenv("LOGSONIC_AGENT_PROXY_URL", f.srv.URL+"/v1/chat/completions")
	t.Setenv("LOGSONIC_AGENT_MODEL", "small-model")
	srv, err := NewServer(Config{Host: "localhost", Port: ":0", StoragePath: t.TempDir(), Timeout: 30 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.services.CloseStorage() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	srv.mcpBaseURL.Store(ts.URL)
	return ts, connectTestBridge(t, ts)
}

// chatBody builds a streaming chat request; json.Marshal keeps Windows
// paths valid.
func chatBody(user string) string {
	b, _ := json.Marshal(map[string]any{"stream": true, "messages": []any{map[string]any{"role": "user", "content": user}}})
	return string(b)
}

// writeBigLog writes n ERROR rows long enough that a query over them
// exceeds a small tool output limit.
func writeBigLog(t *testing.T, n int) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "big.log")
	var lines strings.Builder
	for i := range n {
		fmt.Fprintf(&lines, "2026-10-28T10:%02d:%02dZ ERROR payment failed for order-%03d %s\n", i/60, i%60, i, strings.Repeat("detail ", 20))
	}
	if err := os.WriteFile(path, []byte(lines.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// everyCallAnswered checks that each tool call in a request's history has a
// tool message, which every endpoint requires.
func everyCallAnswered(t *testing.T, body map[string]any) {
	t.Helper()
	answered := map[string]bool{}
	var ids []string
	for _, m := range body["messages"].([]any) {
		msg := m.(map[string]any)
		if id, ok := msg["tool_call_id"].(string); ok {
			answered[id] = true
		}
		calls, _ := msg["tool_calls"].([]any)
		for _, c := range calls {
			ids = append(ids, c.(map[string]any)["id"].(string))
		}
	}
	for _, id := range ids {
		if !answered[id] {
			t.Errorf("tool call %s has no tool result", id)
		}
	}
}

func oaiCall(id, name, args string) map[string]any {
	return map[string]any{"id": id, "type": "function", "function": map[string]any{"name": name, "arguments": args}}
}

// oaiReply answers in the request's mode: an SSE stream cut into small
// chunks (so markers split across chunks), or one JSON reply.
func oaiReply(w http.ResponseWriter, body map[string]any, content, finish string, calls ...map[string]any) {
	if finish == "" {
		finish = "stop"
		if len(calls) > 0 {
			finish = "tool_calls"
		}
	}
	if body["stream"] != true {
		msg := map[string]any{"role": "assistant", "content": content}
		if len(calls) > 0 {
			msg["tool_calls"] = calls
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": msg, "finish_reason": finish}}})
		return
	}
	var chunks []string
	for len(content) > 0 {
		n := min(7, len(content))
		c, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": content[:n]}}}})
		chunks = append(chunks, string(c))
		content = content[n:]
	}
	for i, call := range calls {
		call["index"] = i
		c, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"tool_calls": []any{call}}}}})
		chunks = append(chunks, string(c))
	}
	c, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{}, "finish_reason": finish}}})
	chunks = append(chunks, string(c))
	writeOpenAIStream(w, chunks...)
}

func postAgentSSE(t *testing.T, ts *httptest.Server, body string) []agentSSEEvent {
	t.Helper()
	resp, err := http.Post(ts.URL+"/api/v1/agent/chat", "application/json", bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("chat status %d", resp.StatusCode)
	}
	return readAgentSSE(t, resp)
}

func eventsNamed(events []agentSSEEvent, name string) []map[string]any {
	var out []map[string]any
	for _, ev := range events {
		if ev.Name == name {
			out = append(out, ev.Data)
		}
	}
	return out
}

func lastEvent(t *testing.T, events []agentSSEEvent, name string) map[string]any {
	t.Helper()
	got := eventsNamed(events, name)
	if len(got) == 0 {
		t.Fatalf("no %s event in %v", name, events)
	}
	return got[len(got)-1]
}

func streamedText(events []agentSSEEvent) string {
	var b strings.Builder
	for _, d := range eventsNamed(events, "text") {
		b.WriteString(d["delta"].(string))
	}
	return b.String()
}

func noticeKinds(events []agentSSEEvent) string {
	var kinds []string
	for _, d := range eventsNamed(events, "notice") {
		kinds = append(kinds, d["kind"].(string))
	}
	return strings.Join(kinds, ",")
}

func doneSteps(done map[string]any) []map[string]any {
	var out []map[string]any
	for _, s := range done["steps"].([]any) {
		out = append(out, s.(map[string]any))
	}
	return out
}

// lastToolContent is the content of the last "tool" message of a request.
func lastToolContent(body map[string]any) string {
	msgs := body["messages"].([]any)
	for i := len(msgs) - 1; i >= 0; i-- {
		if m := msgs[i].(map[string]any); m["role"] == "tool" {
			return fmt.Sprint(m["content"])
		}
	}
	return ""
}

func toolNames(body map[string]any) []string {
	var out []string
	tools, _ := body["tools"].([]any)
	for _, tl := range tools {
		out = append(out, tl.(map[string]any)["function"].(map[string]any)["name"].(string))
	}
	return out
}

const askChecks = `{"stream":true,"messages":[{"role":"user","content":"Any checkout errors?"}]}`

// Single-quoted arguments with a trailing comma are repaired, the tool
// runs, and a notice says so.
func TestAgentRepairsSingleQuotedArguments(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, "", "", oaiCall("c1", "query_logs", `{'query': 'checkout', 'limit': 5,}`))
			return
		}
		oaiReply(w, body, "No checkout errors.", "")
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	steps := doneSteps(done)
	if len(steps) != 1 || steps[0]["is_error"] == true || steps[0]["input"].(map[string]any)["query"] != "checkout" || done["answer"] != "No checkout errors." {
		t.Fatalf("done %v", done)
	}
	if noticeKinds(events) != "repaired" {
		t.Errorf("notices %q", noticeKinds(events))
	}
	// The repaired arguments are what the model sees replayed.
	replay := f.bodies()[1]["messages"].([]any)[2].(map[string]any)["tool_calls"].([]any)[0].(map[string]any)["function"].(map[string]any)["arguments"]
	if replay != `{"limit":5,"query":"checkout"}` {
		t.Errorf("replayed arguments %v", replay)
	}
}

// Unreadable arguments and an unknown tool become tool errors that tell the
// model what to send; it corrects itself and the turn ends with an answer.
func TestAgentInvalidCallsBecomeToolErrors(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		switch n {
		case 1:
			oaiReply(w, body, "", "", oaiCall("c1", "query_logs", `{"query": "checkout`), oaiCall("c2", "querylogs", `{}`))
		case 2:
			oaiReply(w, body, "", "", oaiCall("c3", "query_logs", `{"query":"checkout"}`))
		case 3:
			oaiReply(w, body, "", "", oaiCall("", "", `{}`), oaiCall("c5", "query_logs", `{"query":"payment"}`))
		default:
			oaiReply(w, body, "No checkout errors.", "")
		}
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	steps := doneSteps(done)
	if len(steps) != 5 || done["answer"] != "No checkout errors." || done["partial"] != false {
		t.Fatalf("done %v", done)
	}
	for i, want := range map[int]string{0: "Parameters: ", 1: "was not advertised; use one of: ", 3: "had no tool name"} {
		out := fmt.Sprint(steps[i]["output"])
		if steps[i]["is_error"] != true || !strings.Contains(out, want) || !strings.Contains(out, "query_logs") {
			t.Errorf("step %d: %v", i, steps[i])
		}
	}
	if steps[2]["is_error"] == true || steps[4]["is_error"] == true {
		t.Errorf("corrected calls failed: %v", steps)
	}
	// The model saw the errors as tool results paired with its calls.
	msgs := f.bodies()[1]["messages"].([]any)
	if len(msgs) != 6 || msgs[3].(map[string]any)["tool_call_id"] != "c1" || !strings.Contains(fmt.Sprint(msgs[3].(map[string]any)["content"]), "Parameters: ") {
		t.Errorf("round 2 messages %v", msgs)
	}
}

// Three unusable calls in a row end the turn with an answer from what was
// gathered, marked partial.
func TestAgentStopsAfterRepeatedInvalidCalls(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if _, ok := body["tools"]; !ok {
			oaiReply(w, body, "I could not run the search.", "")
			return
		}
		oaiReply(w, body, "", "", oaiCall(fmt.Sprintf("c%d", n), "query_logs", `not json`))
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	if done["answer"] != "I could not run the search." || done["partial"] != true || len(f.bodies()) != 4 || noticeKinds(events) != "limit" {
		t.Fatalf("done %v requests %d notices %s", done, len(f.bodies()), noticeKinds(events))
	}
}

// Tool calls written as text in each common format run like native calls,
// their markup never reaches the answer stream, and the call is replayed to
// the model as a native tool call.
func TestAgentRunsToolCallsWrittenAsText(t *testing.T) {
	formats := map[string]string{
		"hermes":  `Let me check. <tool_call>{"name": "query_logs", "arguments": {"query": "checkout"}}</tool_call>`,
		"bare":    `{"name": "query_logs", "parameters": {"query": "checkout"}}`,
		"array":   `[{"name": "query_logs", "arguments": {"query": "checkout"}}]`,
		"fenced":  "Let me check.\n```json\n{\"name\": \"query_logs\", \"arguments\": {\"query\": \"checkout\"}}\n```",
		"lfm":     `<|tool_call_start|>[query_logs(query="checkout")]<|tool_call_end|>`,
		"lfmJSON": `<|tool_call_start|>[{"name": "query_logs", "arguments": {"query": "checkout"}}]<|tool_call_end|>`,
	}
	for name, text := range formats {
		t.Run(name, func(t *testing.T) {
			f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
				if n == 1 {
					oaiReply(w, body, text, "stop")
					return
				}
				oaiReply(w, body, "No checkout errors.", "")
			})
			events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
			done := lastEvent(t, events, "done")
			steps := doneSteps(done)
			if len(steps) != 1 || steps[0]["tool"] != "query_logs" || steps[0]["input"].(map[string]any)["query"] != "checkout" || steps[0]["is_error"] == true {
				t.Fatalf("steps %v", steps)
			}
			if done["answer"] != "No checkout errors." {
				t.Errorf("answer %q", done["answer"])
			}
			shown := streamedText(events)
			for _, leak := range []string{"tool_call", `"name"`, "query_logs(", "```"} {
				if strings.Contains(shown, leak) {
					t.Errorf("call markup %q streamed as text: %q", leak, shown)
				}
			}
			if !strings.HasSuffix(shown, "No checkout errors.") {
				t.Errorf("streamed %q", shown)
			}
			if !strings.Contains(noticeKinds(events), "text_tool_call") {
				t.Errorf("notices %q", noticeKinds(events))
			}
			assistant := f.bodies()[1]["messages"].([]any)[2].(map[string]any)
			calls, _ := assistant["tool_calls"].([]any)
			if len(calls) != 1 || strings.Contains(fmt.Sprint(assistant["content"]), "tool_call") {
				t.Errorf("replayed assistant %v", assistant)
			}
		})
	}
}

// A call written as text goes through the same approval gate as a native
// one: an import of a path the user never named waits for approval, and a
// denial means it never runs.
func TestAgentTextToolCallStillNeedsApproval(t *testing.T) {
	dir := t.TempDir()
	secret := filepath.Join(dir, "unnamed.log")
	if err := os.WriteFile(secret, []byte("2026-10-28T10:00:00Z INFO hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, `<|tool_call_start|>[ingest_local(path=`+string(mustJSONString(secret))+`)]<|tool_call_end|>`, "stop")
			return
		}
		oaiReply(w, body, "Not imported.", "")
	})
	ts := openAIAgentServer(t, f)
	resp, err := http.Post(ts.URL+"/api/v1/agent/chat", "application/json", bytes.NewBufferString(`{"stream":true,"messages":[{"role":"user","content":"Import my logs please"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	event, approvals := "", 0
	var done map[string]any
	for scanner.Scan() {
		line := scanner.Text()
		if name, ok := strings.CutPrefix(line, "event: "); ok {
			event = name
			continue
		}
		data, ok := strings.CutPrefix(line, "data: ")
		if !ok {
			continue
		}
		switch event {
		case "approval_required":
			approvals++
			var a struct {
				ID   string         `json:"id"`
				Tool string         `json:"tool"`
				In   map[string]any `json:"input"`
			}
			json.Unmarshal([]byte(data), &a)
			if a.Tool != "ingest_local" || a.In["path"] != secret {
				t.Errorf("approval for %v", a)
			}
			r, err := http.Post(ts.URL+"/api/v1/agent/approve", "application/json", strings.NewReader(`{"id":"`+a.ID+`","approve":false}`))
			if err != nil {
				t.Fatal(err)
			}
			r.Body.Close()
		case "step_start":
			t.Error("the denied import started")
		case "done":
			json.Unmarshal([]byte(data), &done)
		}
	}
	if approvals != 1 || done == nil {
		t.Fatalf("approvals=%d done=%v", approvals, done)
	}
	steps := doneSteps(done)
	if len(steps) != 1 || steps[0]["is_error"] != true || !strings.Contains(fmt.Sprint(steps[0]["output"]), "denied") {
		t.Fatalf("steps %v", steps)
	}
}

func mustJSONString(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}

// An empty or thinking-only reply after a tool result gets one nudge with no
// tools; if that is still empty, LogSonic lists the checks it ran and marks
// the answer partial.
func TestAgentNudgesEmptyReply(t *testing.T) {
	for _, recovers := range []bool{true, false} {
		f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
			switch {
			case n == 1:
				oaiReply(w, body, "", "", oaiCall("c1", "query_logs", `{"query":"checkout"}`))
			case n == 2:
				// Thinking only: the visible reply is empty.
				oaiReply(w, body, "<think>the results show nothing</think>", "stop")
			case recovers:
				oaiReply(w, body, "No checkout errors.", "")
			default:
				oaiReply(w, body, "", "stop")
			}
		})
		events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
		done := lastEvent(t, events, "done")
		bodies := f.bodies()
		if len(bodies) != 3 {
			t.Fatalf("requests %d", len(bodies))
		}
		nudge := bodies[2]
		msgs := nudge["messages"].([]any)
		if _, hasTools := nudge["tools"]; hasTools || !strings.Contains(fmt.Sprint(msgs[len(msgs)-1]), "Your last reply was empty") {
			t.Errorf("nudge request %v", nudge)
		}
		if !strings.Contains(noticeKinds(events), "nudge") || len(eventsNamed(events, "thinking")) == 0 {
			t.Errorf("notices %q thinking %d", noticeKinds(events), len(eventsNamed(events, "thinking")))
		}
		answer := fmt.Sprint(done["answer"])
		if recovers {
			if answer != "No checkout errors." || done["partial"] != false {
				t.Errorf("recovered: %v", done)
			}
		} else if !strings.Contains(answer, "The model returned no summary") || !strings.Contains(answer, "`query_logs` (query checkout): total count 0") || done["partial"] != true {
			t.Errorf("synthesized: %v", done)
		}
		if strings.Contains(answer, "think") {
			t.Errorf("thinking leaked into the answer: %q", answer)
		}
	}
}

// A model that never stops calling tools hits the round limit; the work is
// kept and one text-only call produces the answer, marked partial.
func TestAgentRoundLimitGivesPartialAnswer(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if _, ok := body["tools"]; !ok {
			oaiReply(w, body, "Partial answer from the evidence.", "")
			return
		}
		oaiReply(w, body, "", "", oaiCall(fmt.Sprintf("c%d", n), "query_logs", fmt.Sprintf(`{"query":"q%d"}`, n)))
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	stats := done["stats"].(map[string]any)
	if done["answer"] != "Partial answer from the evidence." || done["partial"] != true || len(doneSteps(done)) != 24 || len(f.bodies()) != 25 || stats["rounds"] != float64(25) {
		t.Fatalf("done %v requests %d", done, len(f.bodies()))
	}
	limit := eventsNamed(events, "notice")
	if len(limit) != 1 || limit[0]["kind"] != "limit" || !strings.Contains(limit[0]["message"].(string), "24 model rounds") {
		t.Errorf("notices %v", limit)
	}
	final := f.bodies()[24]["messages"].([]any)
	if !strings.Contains(fmt.Sprint(final[len(final)-1]), "Stop calling tools") {
		t.Errorf("final request %v", final[len(final)-1])
	}
}

// Running out of output tokens in the middle of a tool call does not fail
// the turn: the cut-off call is dropped and the model answers.
func TestAgentOutputLimitDuringToolCall(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, "", "length", oaiCall("c1", "query_logs", `{"query":"chec`))
			return
		}
		oaiReply(w, body, "Nothing checked yet.", "")
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	notice := lastEvent(t, events, "notice")
	if done["answer"] != "Nothing checked yet." || done["partial"] != true || len(doneSteps(done)) != 0 || !strings.Contains(notice["message"].(string), "finish_reason=length") {
		t.Fatalf("done %v notice %v", done, notice)
	}
}

// A 503 with Retry-After is retried and the turn succeeds; a 400 is not.
func TestAgentRetriesTransientEndpointErrors(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusServiceUnavailable)
			w.Write([]byte(`{"error":{"message":"model is loading"}}`))
			return
		}
		oaiReply(w, body, "No checkout errors.", "")
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	if done["answer"] != "No checkout errors." || streamedText(events) != "No checkout errors." || len(f.bodies()) != 2 {
		t.Fatalf("done %v text %q", done, streamedText(events))
	}
	notice := lastEvent(t, events, "notice")
	if notice["kind"] != "retry" || !strings.Contains(notice["message"].(string), "HTTP 503") {
		t.Errorf("notice %v", notice)
	}

	bad := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		w.WriteHeader(http.StatusBadRequest)
		w.Write([]byte(`{"error":{"message":"bad model"}}`))
	})
	events = postAgentSSE(t, openAIAgentServer(t, bad), askChecks)
	if e := lastEvent(t, events, "error"); !strings.Contains(e["error"].(string), "HTTP 400") || len(bad.bodies()) != 1 || e["stats"] == nil {
		t.Fatalf("400: %v requests %d", e, len(bad.bodies()))
	}
}

// The stream carries context, round, thinking and usage events; reasoning
// from delta.reasoning_content and inline <think> never reaches the answer.
func TestAgentStreamReportsProgressEvents(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if opts, _ := body["stream_options"].(map[string]any); opts["include_usage"] != true {
			t.Errorf("request %d lacks stream_options.include_usage", n)
		}
		writeOpenAIStream(w,
			`{"choices":[{"delta":{"reasoning_content":"Plan: answer."}}]}`,
			`{"choices":[{"delta":{"content":"<thi"}}]}`,
			`{"choices":[{"delta":{"content":"nk>inline thought</th"}}]}`,
			`{"choices":[{"delta":{"content":"ink>No checkout "}}]}`,
			`{"choices":[{"delta":{"content":"errors."},"finish_reason":"stop"}]}`,
			`{"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":34}}`,
		)
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	if events[0].Name != "context" || events[1].Name != "round" {
		t.Fatalf("first events %v", events[:2])
	}
	ctx := events[0].Data
	if ctx["profile"] != "full" || ctx["ui_connected"] != false || ctx["context_window"] != float64(0) {
		t.Errorf("context %v", ctx)
	}
	var thinking strings.Builder
	for _, d := range eventsNamed(events, "thinking") {
		thinking.WriteString(d["delta"].(string))
	}
	if thinking.String() != "Plan: answer.inline thought" || streamedText(events) != "No checkout errors." {
		t.Errorf("thinking %q text %q", thinking.String(), streamedText(events))
	}
	usage := lastEvent(t, events, "usage")
	if usage["input_tokens"] != float64(1200) || usage["output_tokens"] != float64(34) || usage["round"] != float64(0) {
		t.Errorf("usage %v", usage)
	}
	done := lastEvent(t, events, "done")
	stats := done["stats"].(map[string]any)
	if done["answer"] != "No checkout errors." || stats["input_tokens"] != float64(1200) || stats["context_tokens"] != float64(1200) || stats["rounds"] != float64(1) || stats["profile"] != "full" {
		t.Errorf("done %v", done)
	}
	system := f.bodies()[0]["messages"].([]any)[1].(map[string]any)["content"].(string) // the context block rides on the user turn
	for _, want := range []string{"Current context (generated by LogSonic", "No LogSonic UI is connected", "No logs are indexed yet"} {
		if !strings.Contains(system, want) {
			t.Errorf("system prompt lacks %q", want)
		}
	}
}

// A server that rejects stream_options is asked again without it, and is
// remembered for later requests.
func TestAgentStreamOptionsFallback(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if _, ok := body["stream_options"]; ok {
			w.WriteHeader(http.StatusBadRequest)
			w.Write([]byte(`{"error":{"message":"unknown field stream_options"}}`))
			return
		}
		oaiReply(w, body, "No checkout errors.", "")
	})
	ts := openAIAgentServer(t, f)
	for range 2 {
		events := postAgentSSE(t, ts, askChecks)
		if done := lastEvent(t, events, "done"); done["answer"] != "No checkout errors." {
			t.Fatalf("done %v", done)
		}
	}
	if n := len(f.bodies()); n != 3 {
		t.Errorf("requests %d, want 3 (one rejected, then remembered)", n)
	}
}

// A tool result above the output limit is cut, with a marker, instead of
// replaced by an error. Here a 4096-token window selects the compact
// profile, whose prompt and tool block are smaller too.
func TestAgentTruncatesOversizedToolResult(t *testing.T) {
	path := writeBigLog(t, 60)
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		switch n {
		case 1:
			args, _ := json.Marshal(map[string]any{"path": path})
			oaiReply(w, body, "", "", oaiCall("c1", "ingest_local", string(args)))
		case 2:
			oaiReply(w, body, "", "", oaiCall("c2", "query_logs", `{"query":"payment","limit":50}`))
		default:
			oaiReply(w, body, "60 payment failures.", "")
		}
	})
	ts, commands := openAIAgentServerWithUI(t, f)
	t.Setenv("LOGSONIC_AGENT_CONTEXT", "4096")
	events := postAgentSSE(t, ts, chatBody("Import "+path+" and show the payment failures"))
	done := lastEvent(t, events, "done")
	steps := doneSteps(done)
	if len(steps) < 2 || steps[1]["is_error"] == true {
		t.Fatalf("steps %v", steps)
	}
	out := steps[1]["output"].(map[string]any)
	if out["truncated"] != true || out["total_count"] != float64(60) || out["returned"].(float64) >= 50 || !strings.Contains(fmt.Sprint(out["truncated_note"]), "tool output limit") {
		t.Fatalf("query output %v", out)
	}
	content := lastToolContent(f.bodies()[2])
	if !json.Valid([]byte(content)) || len(content) > 4096 {
		t.Errorf("model saw %d bytes, valid=%v", len(content), json.Valid([]byte(content)))
	}
	first := f.bodies()[0]
	names := strings.Join(toolNames(first), ",")
	if lastEvent(t, events, "context")["profile"] != "compact" || !strings.Contains(names, "ingest_local") || strings.Contains(names, "ingest_remote") || strings.Contains(names, "analyze_logs") {
		t.Errorf("compact tools %s", names)
	}
	if first["max_tokens"] != float64(1024) {
		t.Errorf("max_tokens %v, want window/4", first["max_tokens"])
	}
	if stats := done["stats"].(map[string]any); stats["profile"] != "compact" || stats["context_window"] != float64(4096) {
		t.Errorf("stats %v", stats)
	}
	// The cut result still counts as evidence for the final view.
	query := ""
	for _, c := range commands() {
		if c.Type == "set_query" {
			query = fmt.Sprint(c.Args["query"])
		}
	}
	if query != "payment" {
		t.Errorf("final view query %q, commands %v", query, commands())
	}
}

// A limit reached in the middle of a round still answers every call, so
// the final request is valid for the endpoint.
func TestAgentStopMidRoundAnswersEveryCall(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if _, ok := body["tools"]; !ok {
			oaiReply(w, body, "No checkout errors.", "")
			return
		}
		var calls []map[string]any
		for i := range 5 {
			calls = append(calls, oaiCall(fmt.Sprintf("c%d", i), "query_logs", `{"query":"checkout"}`))
		}
		oaiReply(w, body, "", "", calls...)
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	bodies := f.bodies()
	if len(bodies) != 2 || done["partial"] != true || len(doneSteps(done)) != 4 {
		t.Fatalf("requests %d done %v", len(bodies), done)
	}
	everyCallAnswered(t, bodies[1])
	if !strings.Contains(lastToolContent(bodies[1]), "not run: ") {
		t.Errorf("last call result %q", lastToolContent(bodies[1]))
	}
}

// Near a small context window, older tool results are shortened to a
// digest and every call keeps its result.
func TestAgentTrimsOldResultsNearContextWindow(t *testing.T) {
	path := writeBigLog(t, 120)
	queries := []string{"payment", "order", "ERROR", "detail", "failed"}
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		switch {
		case n == 1:
			args, _ := json.Marshal(map[string]any{"path": path})
			oaiReply(w, body, "", "", oaiCall("c0", "ingest_local", string(args)))
		case n-2 < len(queries):
			oaiReply(w, body, "", "", oaiCall(fmt.Sprintf("c%d", n), "query_logs", fmt.Sprintf(`{"query":%q,"limit":50}`, queries[n-2])))
		default:
			oaiReply(w, body, "120 payment failures.", "")
		}
	})
	ts := openAIAgentServer(t, f)
	t.Setenv("LOGSONIC_AGENT_CONTEXT", "6000")
	events := postAgentSSE(t, ts, chatBody("Import "+path+" and find the failures"))
	if done := lastEvent(t, events, "done"); done["answer"] != "120 payment failures." {
		t.Fatalf("done %v", done)
	}
	if !strings.Contains(noticeKinds(events), "trimmed") {
		t.Fatalf("notices %q", noticeKinds(events))
	}
	bodies := f.bodies()
	last := bodies[len(bodies)-1]
	everyCallAnswered(t, last)
	elided := 0
	for _, m := range last["messages"].([]any) {
		if msg := m.(map[string]any); msg["role"] == "tool" && strings.HasPrefix(fmt.Sprint(msg["content"]), "[earlier result shortened to save context") {
			elided++
		}
	}
	if elided == 0 {
		t.Error("no tool result was shortened")
	}
}

// An identical call repeated in a turn gets the earlier result back without
// running again; the third repeat ends the turn with an answer.
func TestAgentRepeatedCallsAreDetected(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if _, ok := body["tools"]; !ok {
			oaiReply(w, body, "No checkout errors.", "")
			return
		}
		oaiReply(w, body, "", "", oaiCall(fmt.Sprintf("c%d", n), "query_logs", `{"query":"checkout","limit":5}`))
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), askChecks)
	done := lastEvent(t, events, "done")
	steps := doneSteps(done)
	if len(f.bodies()) != 5 || len(steps) != 4 || done["partial"] != true || done["answer"] != "No checkout errors." {
		t.Fatalf("requests %d done %v", len(f.bodies()), done)
	}
	if steps[0]["output"].(map[string]any)["already_run"] != nil || steps[1]["output"].(map[string]any)["already_run"] != true {
		t.Errorf("steps %v", steps)
	}
	if !strings.Contains(lastToolContent(f.bodies()[2]), "already ran earlier") {
		t.Errorf("model was not told the call repeated")
	}
	if kinds := noticeKinds(events); kinds != "repeat,limit" {
		t.Errorf("notices %q", kinds)
	}
}

// The grounding check flags a figure the answer invented and passes the
// ones found in the user's message and the tool results.
func TestAgentGroundingFlagsInventedNumber(t *testing.T) {
	// The invented figure cannot be part of a clock time: the zero-row hint
	// quotes the searched window, which ends at the current minute and second.
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, "", "", oaiCall("c1", "query_logs", `{"query":"trace_id:\"order-018\""}`))
			return
		}
		oaiReply(w, body, "`order-018` failed 4219 times; 0 rows matched at 10:15.\n\nNext: widen the window.", "")
	})
	events := postAgentSSE(t, openAIAgentServer(t, f), `{"stream":true,"messages":[{"role":"user","content":"Why did order-018 fail around 10:15?"}]}`)
	done := lastEvent(t, events, "done")
	grounding := done["grounding"].(map[string]any)
	if fmt.Sprint(grounding["unverified"]) != "[4219]" || grounding["checked"] != float64(3) {
		t.Fatalf("grounding %v", grounding)
	}
	if !strings.Contains(done["answer"].(string), "4219 times") {
		t.Error("the answer was changed")
	}
}

// The compact profile advertises a core subset; a call to a tool outside it
// is rejected like any unadvertised tool.
func TestAgentCompactProfileRejectsUnadvertisedTool(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		if n == 1 {
			oaiReply(w, body, `<tool_call>{"name":"analyze_logs","arguments":{}}</tool_call>`, "stop")
			return
		}
		oaiReply(w, body, "Done.", "")
	})
	t.Setenv("LOGSONIC_AGENT_PROFILE", "compact")
	ts := openAIAgentServer(t, f)
	t.Setenv("LOGSONIC_AGENT_PROFILE", "compact")
	events := postAgentSSE(t, ts, askChecks)
	steps := doneSteps(lastEvent(t, events, "done"))
	if len(steps) != 1 || steps[0]["is_error"] != true || !strings.Contains(fmt.Sprint(steps[0]["output"]), "was not advertised") {
		t.Fatalf("steps %v", steps)
	}
	system := f.bodies()[0]["messages"].([]any)[0].(map[string]any)["content"].(string)
	if strings.Contains(system, "Viewer and workspace guidance") || len(system) > 1800 {
		t.Errorf("compact system prompt is %d characters", len(system))
	}
}

// The Anthropic format reports usage from message_start and message_delta.
func TestAgentAnthropicStreamReportsUsage(t *testing.T) {
	clearAgentTestEnv(t)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeAnthropicStream(w,
			`{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":512,"output_tokens":1}}}`,
			`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
			`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All clear."}}`,
			`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}`,
			`{"type":"message_stop"}`,
		)
	}))
	defer proxy.Close()
	t.Setenv("LOGSONIC_AGENT_PROXY_URL", proxy.URL+"/v1/messages")
	events := postAgentSSE(t, newAgentTestServer(t), askChecks)
	usage := lastEvent(t, events, "usage")
	if usage["input_tokens"] != float64(512) || usage["output_tokens"] != float64(9) {
		t.Fatalf("usage %v", usage)
	}
	if done := lastEvent(t, events, "done"); done["answer"] != "All clear." {
		t.Fatalf("done %v", done)
	}
}

// With a UI connected, the context event and block say so and include what
// the table shows.
func TestAgentContextReportsConnectedUI(t *testing.T) {
	f := startFakeModel(t, func(n int, w http.ResponseWriter, body map[string]any) {
		oaiReply(w, body, "All clear.", "")
	})
	ts, commands := openAIAgentServerWithUI(t, f)
	events := postAgentSSE(t, ts, askChecks)
	if ctx := lastEvent(t, events, "context"); ctx["ui_connected"] != true {
		t.Fatalf("context %v", ctx)
	}
	system := f.bodies()[0]["messages"].([]any)[1].(map[string]any)["content"].(string) // the context block rides on the user turn
	if !strings.Contains(system, "A LogSonic UI is connected") {
		t.Errorf("system prompt: %s", system)
	}
	// The block does not read the table's state: that costs a round trip
	// per turn and pulled a small model toward the table's empty window.
	if got := commands(); len(got) != 0 {
		t.Errorf("UI commands %v", got)
	}
}

// The status reports the resolved profile and context window.
func TestAgentStatusReportsProfile(t *testing.T) {
	f := startFakeModel(t, func(int, http.ResponseWriter, map[string]any) {})
	ts := openAIAgentServer(t, f)
	t.Setenv("LOGSONIC_AGENT_CONTEXT", "8192")
	resp, err := http.Get(ts.URL + "/api/v1/agent/status")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	json.NewDecoder(resp.Body).Decode(&out)
	if out["profile"] != "compact" || out["context_window"] != float64(8192) || out["available"] != true {
		t.Fatalf("status %v", out)
	}
}
