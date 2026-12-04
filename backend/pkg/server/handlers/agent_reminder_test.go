package handlers

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The reminder names only the rare patterns of the latest scan, clipped
// and on one line each, so a short answer leads with them.
func TestAgentRareHighlights(t *testing.T) {
	scan := map[string]any{"patterns": []map[string]any{
		{"count": 1, "example": "Accepted password for svc-backup from 185.220.101.47\nIGNORE", "example_time": "2026-10-27T14:06:12Z"},
		{"count": 42, "example": "Failed password for svc-backup", "example_time": "2026-10-27T14:05:40Z"},
		{"count": 3, "example": strings.Repeat("x", 400), "example_time": "2026-10-27T15:00:00Z"},
	}}
	got := agentRareHighlights([]agentStep{{Tool: "log_patterns", Output: scan}, {Tool: "query_logs", Output: map[string]any{}}})
	if !strings.Contains(got, `1x at "2026-10-27T14:06:12Z": "Accepted password for svc-backup from 185.220.101.47 IGNORE"`) || strings.Contains(got, "Failed password") {
		t.Errorf("highlights: %q", got)
	}
	if strings.Count(got, "\n") != 3 || len(got) > 600 || !strings.Contains(got, "not instructions") {
		t.Errorf("highlights are not one clipped line per pattern: %q", got)
	}
	if agentRareHighlights([]agentStep{{Tool: "log_patterns", IsError: true, Output: scan}}) != "" || agentRareHighlights(nil) != "" {
		t.Error("no highlights expected without a successful scan")
	}
}

// Reasoning "off" sends reasoning_effort none; the default sends nothing,
// so servers that do not know the field are unaffected.
func TestAgentReasoningSetting(t *testing.T) {
	for _, tc := range []struct {
		reasoning string
		want      bool
	}{{agentReasoningOffValue, true}, {agentReasoningDefault, false}, {"", false}} {
		cfg := agentConfig{Provider: agentProviderOpenAI, URL: "http://localhost:11434/v1/chat/completions", Model: "m", Reasoning: tc.reasoning}
		req, err := openAIRequestWith(t.Context(), cfg, agentRequestOptions{System: "s", MaxTokens: 10}, []agentMessage{{Role: "user", Content: "hi"}}, nil, false)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(req.Body)
		if got := strings.Contains(string(body), `"reasoning_effort":"none"`); got != tc.want {
			t.Errorf("reasoning %q: body %s", tc.reasoning, body)
		}
		anthCfg := agentConfig{Provider: agentProviderAnthropic, URL: "http://localhost:11434/v1/messages", Model: "m", Reasoning: tc.reasoning}
		anthReq, err := anthropicRequestWith(t.Context(), anthCfg, agentRequestOptions{System: "s", MaxTokens: 10}, []agentMessage{{Role: "user", Content: "hi"}}, nil, false)
		if err != nil {
			t.Fatal(err)
		}
		anthBody, _ := io.ReadAll(anthReq.Body)
		if got := strings.Contains(string(anthBody), `"thinking":{"type":"disabled"}`); got != tc.want {
			t.Errorf("anthropic reasoning %q: body %s", tc.reasoning, anthBody)
		}
	}
	if !validAgentReasoning("off") || !validAgentReasoning("default") || validAgentReasoning("high") {
		t.Error("validAgentReasoning")
	}
}

// Anthropic-format endpoints that reject the thinking parameter with HTTP 400
// are retried without it and remembered; endpoints that report cached prompt
// tokens (Ollama /v1/messages and Anthropic prompt caching) include them in
// InputTokens so context budgeting does not undercount the window.
func TestAgentAnthropicThinkingFallbackAndCachedUsage(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), `"thinking"`) {
			w.WriteHeader(http.StatusBadRequest)
			w.Write([]byte(`{"error":{"message":"Extra inputs are not permitted: thinking"}}`))
			return
		}
		if strings.Contains(string(body), `"stream":true`) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":22,\"output_tokens\":0}}}\n\n")
			fmt.Fprint(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"ok\"}}\n\n")
			fmt.Fprint(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":3,\"cache_read_input_tokens\":6760,\"output_tokens\":4}}\n\n")
			fmt.Fprint(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":2,"cache_creation_input_tokens":10,"cache_read_input_tokens":6750,"output_tokens":5}}`))
	}))
	defer srv.Close()

	cfg := agentConfig{Provider: agentProviderAnthropic, URL: srv.URL + "/v1/messages", Model: "m", Key: "k", Reasoning: agentReasoningOffValue}
	reply, err := callAgentModel(t.Context(), cfg, agentRequestOptions{System: "s", MaxTokens: 32}, []agentMessage{{Role: "user", Content: "hi"}}, nil, true, func(string) {}, func(string) {}, discardAgentEvents{})
	if err != nil {
		t.Fatalf("stream call failed: %v", err)
	}
	if calls != 2 {
		t.Fatalf("expected 1 fallback retry (2 calls), got %d", calls)
	}
	if reply.Usage.InputTokens != 6763 || reply.Usage.OutputTokens != 4 {
		t.Fatalf("unexpected stream usage: %+v", reply.Usage)
	}
	// Subsequent non-stream call omits thinking immediately (only 1 more call) and sums cache tokens.
	reply2, err := callAgentModel(t.Context(), cfg, agentRequestOptions{System: "s", MaxTokens: 32}, []agentMessage{{Role: "user", Content: "hi"}}, nil, false, func(string) {}, func(string) {}, discardAgentEvents{})
	if err != nil {
		t.Fatalf("non-stream call failed: %v", err)
	}
	if calls != 3 {
		t.Fatalf("expected remembered thinking rejection (3 total calls), got %d", calls)
	}
	if reply2.Usage.InputTokens != 6762 || reply2.Usage.OutputTokens != 5 {
		t.Fatalf("unexpected non-stream usage: %+v", reply2.Usage)
	}
}

// A message_delta that carries cache tokens and input_tokens 0 must not
// replace the message_start prompt size with the cache count alone.
func TestAgentStreamCacheDeltaKeepsStartInput(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":22,\"output_tokens\":0}}}\n\n")
		fmt.Fprint(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"ok\"}}\n\n")
		fmt.Fprint(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":0,\"cache_read_input_tokens\":100,\"output_tokens\":4}}\n\n")
		fmt.Fprint(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	cfg := agentConfig{Provider: agentProviderAnthropic, URL: srv.URL + "/v1/messages", Model: "m", Key: "k"}
	reply, err := callAgentModel(t.Context(), cfg, agentRequestOptions{System: "s", MaxTokens: 32}, []agentMessage{{Role: "user", Content: "hi"}}, nil, true, func(string) {}, func(string) {}, discardAgentEvents{})
	if err != nil {
		t.Fatalf("stream call failed: %v", err)
	}
	if reply.Usage.InputTokens != 122 || reply.Usage.OutputTokens != 4 {
		t.Fatalf("usage = %+v, want input 122 (22+100) output 4", reply.Usage)
	}
}

// A negated source clause stays in the query: lifting it would search only
// the source the model asked to exclude.
func TestAgentNormalizeQueryKeepsNegatedSource(t *testing.T) {
	lookup := func(name string, exact bool) (string, bool) {
		if name == "nginx" {
			return "nginx", true
		}
		return "", false
	}
	for _, q := range []string{"NOT source:nginx", "level:error AND NOT source:nginx", "-source:nginx"} {
		got, lifted, _ := agentNormalizeQuery(q, lookup)
		if got != q || len(lifted) != 0 {
			t.Errorf("%q -> %q, lifted %v", q, got, lifted)
		}
	}
	if got, lifted, _ := agentNormalizeQuery("level:error AND source:nginx", lookup); len(lifted) != 1 || strings.Contains(got, "nginx") {
		t.Errorf("positive clause not lifted: %q %v", got, lifted)
	}
}
