package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestAgentRepairArgs(t *testing.T) {
	cases := []struct {
		name, raw string
		want      string
		repaired  bool
		fails     bool
	}{
		{"empty", "", `{}`, false, false},
		{"plain", `{"query":"a"}`, `{"query":"a"}`, false, false},
		{"fenced", "```json\n{\"query\":\"a\"}\n```", `{"query":"a"}`, true, false},
		{"trailing text", `{"query":"a"} I will now search.`, `{"query":"a"}`, true, false},
		{"single quotes", `{'query': 'it\'s "x"', 'limit': 5}`, `{"limit":5,"query":"it's \"x\""}`, true, false},
		{"trailing commas", `{"query":"a","fields":["level",],}`, `{"fields":["level"],"query":"a"}`, true, false},
		{"python literals", `{'run': True, 'source': None}`, `{"run":true,"source":null}`, true, false},
		{"double encoded", `"{\"query\":\"a\"}"`, `{"query":"a"}`, true, false},
		{"truncated", `{"query": "a`, ``, false, true},
		{"array", `["a"]`, ``, false, true},
	}
	for _, c := range cases {
		got, repaired, err := agentRepairArgs(c.raw)
		if c.fails {
			if err == nil {
				t.Errorf("%s: want an error, got %v", c.name, got)
			}
			continue
		}
		encoded, _ := json.Marshal(got)
		if err != nil || string(encoded) != c.want || repaired != c.repaired {
			t.Errorf("%s: got %s repaired=%v err=%v; want %s repaired=%v", c.name, encoded, repaired, err, c.want, c.repaired)
		}
	}
}

func TestAgentParseTextCalls(t *testing.T) {
	advertised := map[string]bool{"query_logs": true, "list_sources": true}
	cases := []struct {
		name, text string
		want       string // name:json input; "" for no call
		rest       string
	}{
		{"hermes", `Checking.<tool_call>{"name":"query_logs","arguments":{"query":"x"}}</tool_call>`, `query_logs:{"query":"x"}`, "Checking."},
		{"hermes string args", `<tool_call>{"name":"query_logs","arguments":"{\"query\":\"x\"}"}</tool_call>`, `query_logs:{"query":"x"}`, ""},
		{"lfm", `<|tool_call_start|>[query_logs(query="level:ERROR", limit=5, run=True)]<|tool_call_end|>`, `query_logs:{"limit":5,"query":"level:ERROR","run":true}`, ""},
		{"lfm two calls", `<|tool_call_start|>[list_sources(), query_logs(query='a')]<|tool_call_end|>`, `list_sources:{};query_logs:{"query":"a"}`, ""},
		{"bare parameters", `{"name": "query_logs", "parameters": {"query": "x"}}`, `query_logs:{"query":"x"}`, ""},
		{"bare array", "I'll search.\n[{\"name\":\"query_logs\",\"arguments\":{\"query\":\"x\"}}]", `query_logs:{"query":"x"}`, "I'll search.\n"},
		{"fenced", "Let me look.\n```json\n{\"name\":\"list_sources\",\"arguments\":{}}\n```", `list_sources:{}`, "Let me look.\n"},
		{"openai shape", `{"type":"function","function":{"name":"query_logs","arguments":{"query":"x"}}}`, `query_logs:{"query":"x"}`, ""},
		// Untagged JSON that names no advertised tool is an answer, not a call.
		{"unadvertised bare", `{"name":"rm","arguments":{}}`, "", `{"name":"rm","arguments":{}}`},
		{"json answer", "The record:\n{\"name\":\"alice\",\"age\":3}", "", "The record:\n{\"name\":\"alice\",\"age\":3}"},
		{"plain", "No errors found.", "", "No errors found."},
		// Tagged calls are returned whatever the name; the loop rejects it.
		{"tagged unknown", `<tool_call>{"name":"delete_everything","arguments":{}}</tool_call>`, `delete_everything:{}`, ""},
	}
	for _, c := range cases {
		calls, rest := agentParseTextCalls(c.text, advertised)
		var got []string
		for _, call := range calls {
			encoded, _ := json.Marshal(call.Input)
			got = append(got, call.Name+":"+string(encoded))
			if call.Err != "" {
				t.Errorf("%s: unexpected Err %s", c.name, call.Err)
			}
		}
		if strings.Join(got, ";") != c.want || rest != c.rest {
			t.Errorf("%s: got %q rest %q; want %q rest %q", c.name, strings.Join(got, ";"), rest, c.want, c.rest)
		}
	}
	calls, _ := agentParseTextCalls(`<tool_call>{"name":"query_logs","arguments":"{'query': "}</tool_call>`, advertised)
	if len(calls) != 1 || calls[0].Err == "" {
		t.Errorf("unreadable arguments should be reported: %+v", calls)
	}
}

func TestAgentThinkSplitterAcrossChunks(t *testing.T) {
	var s agentThinkSplitter
	var vis, th strings.Builder
	for _, chunk := range []string{"<thi", "nk>plan", " it</th", "ink>Ans", "wer <", "b>x"} {
		v, tk := s.Feed(chunk)
		vis.WriteString(v)
		th.WriteString(tk)
	}
	v, tk := s.Flush()
	vis.WriteString(v)
	th.WriteString(tk)
	if vis.String() != "Answer <b>x" || th.String() != "plan it" {
		t.Fatalf("visible %q thinking %q", vis.String(), th.String())
	}
	if v, tk := agentStripThink("draft</think>Final"); v != "Final" || tk != "draft" {
		t.Errorf("lone close tag: %q %q", v, tk)
	}
}

func TestAgentTextFilterHoldsCallMarkup(t *testing.T) {
	run := func(chunks ...string) (*agentTextFilter, *strings.Builder) {
		var sent strings.Builder
		f := newAgentTextFilter(func(s string) { sent.WriteString(s) })
		for _, c := range chunks {
			f.Write(c)
		}
		return f, &sent
	}
	f, sent := run("Checking now. <tool", "_call>{\"name\":", "\"query_logs\"}</tool_call>")
	if sent.String() != "Checking now. " {
		t.Fatalf("sent %q", sent.String())
	}
	calls, rest := agentParseTextCalls(f.Received(), map[string]bool{"query_logs": true})
	f.Finish(rest)
	if len(calls) != 1 || sent.String() != "Checking now. " {
		t.Fatalf("after finish %q calls %v", sent.String(), calls)
	}
	f, sent = run("  {\"na", "me\":1}")
	if sent.String() != "" {
		t.Fatalf("JSON reply streamed early: %q", sent.String())
	}
	f.Finish(f.Received())
	if sent.String() != "  {\"name\":1}" {
		t.Fatalf("held JSON not released: %q", sent.String())
	}
	f, sent = run("Use a<b and `code` then\n``", "`sh\nls\n```")
	f.Finish(f.Received())
	if sent.String() != "Use a<b and `code` then\n```sh\nls\n```" {
		t.Fatalf("ordinary text changed: %q", sent.String())
	}
}

func TestAgentRetryDelayClassifies(t *testing.T) {
	for _, status := range []int{408, 429, 500, 502, 503, 504} {
		if _, ok := agentRetryDelay(&agentHTTPError{Status: status}, 0); !ok {
			t.Errorf("HTTP %d should be retried", status)
		}
	}
	for _, status := range []int{400, 401, 403, 404, 422} {
		if _, ok := agentRetryDelay(&agentHTTPError{Status: status}, 0); ok {
			t.Errorf("HTTP %d must not be retried", status)
		}
	}
	if d, ok := agentRetryDelay(&agentHTTPError{Status: 429, RetryAfter: 2 * time.Second, HasRetryAfter: true}, 0); !ok || d != 2*time.Second {
		t.Errorf("Retry-After not honoured: %v %v", d, ok)
	}
	if d, ok := agentRetryDelay(&agentHTTPError{Status: 503, RetryAfter: time.Hour, HasRetryAfter: true}, 1); !ok || d != 30*time.Second {
		t.Errorf("Retry-After not capped: %v %v", d, ok)
	}
	if _, ok := agentRetryDelay(&agentHTTPError{Status: 503}, agentMaxRetries); ok {
		t.Error("retried past the limit")
	}
	if _, ok := agentRetryDelay(&agentNetError{&url.Error{Op: "Post", URL: "x", Err: errors.New("connection refused")}}, 0); !ok {
		t.Error("connection errors should be retried")
	}
	if _, ok := agentRetryDelay(errors.New("invalid proxy response"), 0); ok {
		t.Error("a bad reply must not be retried")
	}
	// The probe's advice still sees the url.Error inside.
	var urlErr *url.Error
	if !errors.As(&agentNetError{&url.Error{Op: "Post", URL: "x", Err: errors.New("refused")}}, &urlErr) {
		t.Error("agentNetError hides the url.Error")
	}
	if d, ok := agentParseRetryAfter("0"); !ok || d != 0 {
		t.Errorf("Retry-After 0: %v %v", d, ok)
	}
}

func TestAgentFitOutputTruncatesInsteadOfFailing(t *testing.T) {
	rows := make([]map[string]any, 200)
	for i := range rows {
		rows[i] = map[string]any{"message": strings.Repeat("m", 100), "n": i}
	}
	out, encoded, truncated := agentFitOutput(map[string]any{"total_count": 5000, "returned": 200, "logs": rows}, 4096)
	m := out.(map[string]any)
	if !truncated || len(encoded) > 4096 || !json.Valid(encoded) || m["truncated"] != true {
		t.Fatalf("truncated=%v len=%d out=%s", truncated, len(encoded), encoded)
	}
	kept := len(m["logs"].([]any))
	if kept == 0 || kept >= 200 || m["returned"] != float64(kept) || fmt.Sprint(m["total_count"]) != "5000" || !strings.Contains(m["truncated_note"].(string), fmt.Sprintf("logs: showing %d of 200", kept)) {
		t.Fatalf("kept=%d out=%v", kept, m)
	}
	// A huge string is clipped with a marker.
	out, encoded, truncated = agentFitOutput(strings.Repeat("y", 10000), 2048)
	if !truncated || len(encoded) > 2048 || !strings.Contains(out.(string), "[truncated") {
		t.Fatalf("string: %v %d", truncated, len(encoded))
	}
	// One giant field with nothing to cut falls back to clipping strings.
	out, encoded, truncated = agentFitOutput(map[string]any{"blob": strings.Repeat("z", 9000)}, 2048)
	if !truncated || len(encoded) > 2048 || !json.Valid(encoded) || out.(map[string]any)["truncated"] != true {
		t.Fatalf("blob: %v %d %s", truncated, len(encoded), encoded)
	}
	// Counts stay readable by the final-view code after a cut.
	cut, _, _ := agentFitOutput(map[string]any{"total_count": int64(60), "logs": rows}, 4096)
	if agentCount(cut, "total_count") != 60 {
		t.Errorf("total_count unreadable after truncation: %T", cut.(map[string]any)["total_count"])
	}
	// A small result is returned as is.
	small := map[string]any{"ok": true}
	if out, _, truncated := agentFitOutput(small, 2048); truncated || out.(map[string]any)["ok"] != true {
		t.Fatal("small output changed")
	}
}

func TestAgentElideResultsKeepsPairs(t *testing.T) {
	big := `{"total_count":42,"logs":[` + strings.Repeat(`{"m":"xxxxxxxxxx"},`, 200) + `{"m":"x"}]}`
	messages := []agentMessage{{Role: "user", Content: "q"}}
	names := map[string]string{}
	for i := range 4 {
		id := fmt.Sprintf("t%d", i)
		names[id] = "query_logs"
		messages = append(messages,
			agentMessage{Role: "assistant", Content: []json.RawMessage{json.RawMessage(`{"type":"tool_use","id":"` + id + `","name":"query_logs","input":{}}`)}},
			agentMessage{Role: "user", Content: []map[string]any{{"type": "tool_result", "tool_use_id": id, "content": big}}})
	}
	n := agentElideResults(messages, names, func() bool { return false })
	if n != 3 {
		t.Fatalf("elided %d, want 3 (the newest result stays)", n)
	}
	for i := 1; i < len(messages); i += 2 {
		result := messages[i+1].Content.([]map[string]any)[0]
		if result["tool_use_id"] != fmt.Sprintf("t%d", i/2) {
			t.Fatalf("pairing broken at %d", i)
		}
		content := result["content"].(string)
		if i+1 < len(messages)-1 && (!strings.HasPrefix(content, agentElidedPrefix) || !strings.Contains(content, "total_count=42") || !strings.Contains(content, "logs=[201 items]")) {
			t.Fatalf("digest %q", content)
		}
	}
	if last := messages[len(messages)-1].Content.([]map[string]any)[0]["content"]; last != big {
		t.Fatal("newest result was elided")
	}
	if _, err := openAIMessages("s", messages); err != nil {
		t.Fatalf("elided history no longer converts: %v", err)
	}
}

func TestAgentCompactProfile(t *testing.T) {
	if n := len(agentCompactSystemPrompt); n > 1800 {
		t.Fatalf("compact prompt is %d characters", n)
	}
	for _, want := range []string{"list_sources", "trace_id:\"order-018\"", "untrusted data", "do not retry", "Next:", "not checked"} {
		if !strings.Contains(agentCompactSystemPrompt, want) {
			t.Errorf("compact prompt lacks %q", want)
		}
	}
	all := append([]map[string]any(nil), agentToolSchemas...)
	all = append(all,
		map[string]any{"name": "ui_show_view", "description": "Show. More text."},
		map[string]any{"name": "ui_set_query", "description": "Set."},
		map[string]any{"name": "mcp__tickets__create", "description": "Create a ticket."})
	names := func(tools []map[string]any) string {
		var out []string
		for _, tl := range tools {
			out = append(out, tl["name"].(string))
		}
		return strings.Join(out, ",")
	}
	got := names(agentCompactTools(all, "Why did checkout fail?"))
	if got != "list_sources,log_histogram,facet_logs,compare_windows,query_logs,log_context,log_patterns,save_view,ui_show_view" {
		t.Fatalf("core tools: %s", got)
	}
	got = names(agentCompactTools(all, "Import ~/logs/app.log and https://example.com/x.log, then file it in tickets"))
	for _, want := range []string{"ingest_local", "ingest_remote", "mcp__tickets__create"} {
		if !strings.Contains(got, want) {
			t.Errorf("%s missing from %s", want, got)
		}
	}
	if strings.Contains(got, "ingest_cloudwatch") || strings.Contains(got, "ui_set_query") {
		t.Errorf("unexpected tools: %s", got)
	}
	for _, tl := range agentCompactTools(all, "x") {
		if d := tl["description"].(string); strings.Contains(strings.TrimSuffix(d, "."), ". ") {
			t.Errorf("%s description not shortened: %s", tl["name"], d)
		}
	}
	if agentResolveProfile("auto", 8192) != "compact" || agentResolveProfile("auto", 0) != "full" || agentResolveProfile("auto", 32768) != "full" || agentResolveProfile("full", 4096) != "full" {
		t.Error("profile resolution")
	}
	if agentMaxTokensFor(8192) != 2048 || agentMaxTokensFor(0) != agentMaxTokens || agentMaxTokensFor(64000) != agentMaxTokens {
		t.Error("max_tokens clamp")
	}
	if agentOutputCap("compact", 0) != 8*1024 || agentOutputCap("full", 0) != 32*1024 || agentOutputCap("full", 4096) >= 8*1024 {
		t.Error("output caps")
	}
	if !strings.Contains(agentSystemPrompt, "under about 150 words") || !strings.Contains(agentSystemPrompt, "not checked") {
		t.Error("full prompt answer format")
	}
}

func TestOllamaContextWindowLookup(t *testing.T) {
	var ps, show string
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if r.Header.Get("Authorization") != "" || r.Header.Get("x-api-key") != "" {
			t.Error("a key was sent to the window lookup")
		}
		switch r.URL.Path {
		case "/api/ps":
			w.Write([]byte(ps))
		case "/api/show":
			var body map[string]string
			json.NewDecoder(r.Body).Decode(&body)
			if !strings.HasPrefix(body["model"], "lfm3-logsonic") {
				t.Errorf("show body %v", body)
			}
			w.Write([]byte(show))
		}
	}))
	defer srv.Close()
	ctx := context.Background()
	ps = `{"models":[{"name":"lfm3-logsonic:latest","model":"lfm3-logsonic:latest","context_length":32768}]}`
	if n, exact := ollamaContextWindow(ctx, srv.URL, "lfm3-logsonic"); n != 32768 || !exact {
		t.Errorf("loaded model: %d %v", n, exact)
	}
	ps = `{"models":[]}`
	show = `{"parameters":"stop \"<|im_end|>\"\nnum_ctx                        16384","model_info":{"lfm3.context_length":128000}}`
	if n, exact := ollamaContextWindow(ctx, srv.URL, "lfm3-logsonic"); n != 16384 || !exact {
		t.Errorf("num_ctx: %d %v", n, exact)
	}
	show = `{"parameters":"","model_info":{"lfm3.context_length":128000}}`
	if n, exact := ollamaContextWindow(ctx, srv.URL, "lfm3-logsonic"); n != 4096 || exact {
		t.Errorf("Ollama default assumed: %d %v", n, exact)
	}

	// Through the config: a setting wins and nothing is asked; a local
	// Ollama port is asked once and cached.
	u, _ := url.Parse(srv.URL)
	saved := agentOllamaPorts
	agentOllamaPorts = map[string]bool{u.Port(): true}
	defer func() { agentOllamaPorts = saved }()
	calls = nil
	cfg := agentConfig{URL: srv.URL + "/v1/chat/completions", Model: "lfm3-logsonic", ContextTokens: 9000}
	if n := agentContextWindow(ctx, cfg); n != 9000 || len(calls) != 0 {
		t.Errorf("setting: %d calls=%v", n, calls)
	}
	cfg.ContextTokens = 0
	cfg.Model = fmt.Sprintf("lfm3-logsonic-%d", time.Now().UnixNano())
	show = `{"parameters":"num_ctx 8192"}`
	agentContextWindow(ctx, cfg)
	agentContextWindow(ctx, cfg)
	if len(calls) != 2 {
		t.Errorf("lookup not cached: %v", calls)
	}
	// A guess expires sooner than an exact answer.
	agentWindowCache.Lock()
	for k, e := range agentWindowCache.m {
		if strings.HasSuffix(k, cfg.Model) && time.Since(e.at) > time.Minute {
			t.Error("exact window cached for less than the full TTL")
		}
	}
	agentWindowCache.Unlock()
	cfg.Model += "-guess"
	show = `{"parameters":"","model_info":{"x.context_length":128000}}`
	agentContextWindow(ctx, cfg)
	agentWindowCache.Lock()
	// A guess counts as unknown (0), so it cannot force the compact profile.
	if e := agentWindowCache.m[strings.TrimSuffix(srv.URL, "/")+"\x00"+cfg.Model]; e.window != 0 || time.Since(e.at) < agentWindowCacheTTL-time.Minute {
		t.Errorf("guess cache entry %+v", e)
	}
	agentWindowCache.Unlock()
	cfg.URL = "https://example.com/v1/chat/completions"
	if n := agentContextWindow(ctx, cfg); n != 0 {
		t.Errorf("remote endpoint window %d", n)
	}
}

func TestAgentSettingsProfileAndContext(t *testing.T) {
	clearAgentEnv(t)
	h := &Services{StoragePath: t.TempDir()}
	w, out := putAgentSettings(t, h, `{"profile":"compact","context_tokens":8192}`)
	if w.Code != 200 || out["profile"] != "compact" || out["profile_source"] != "saved" || out["context_tokens"] != float64(8192) || out["context_source"] != "saved" {
		t.Fatalf("%d %v", w.Code, out)
	}
	if w, _ := putAgentSettings(t, h, `{"profile":"tiny"}`); w.Code != 400 {
		t.Errorf("bad profile accepted: %d", w.Code)
	}
	if w, _ := putAgentSettings(t, h, `{"context_tokens":-1}`); w.Code != 400 {
		t.Errorf("negative context accepted: %d", w.Code)
	}
	t.Setenv("LOGSONIC_AGENT_PROFILE", "full")
	t.Setenv("LOGSONIC_AGENT_CONTEXT", "32768")
	c := h.currentAgentConfig()
	if c.Profile != "full" || c.ProfileSource != "env" || c.ContextTokens != 32768 || c.ContextSource != "env" {
		t.Errorf("env precedence: %+v", c)
	}
	t.Setenv("LOGSONIC_AGENT_PROFILE", "")
	t.Setenv("LOGSONIC_AGENT_CONTEXT", "")
	_, out = putAgentSettings(t, h, `{"profile":"auto","context_tokens":0}`)
	if out["profile"] != "auto" || out["profile_source"] != "default" || out["context_tokens"] != float64(0) || out["context_source"] != "default" {
		t.Errorf("reset: %v", out)
	}
}
