package handlers

import (
	"io"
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
	}
	if !validAgentReasoning("off") || !validAgentReasoning("default") || validAgentReasoning("high") {
		t.Error("validAgentReasoning")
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
