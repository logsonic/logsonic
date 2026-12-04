package mcp

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/mark3labs/mcp-go/mcp"
)

func TestQueryLogsNormalizesUnderscoreTimestampAndValidatesArgs(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(r *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{
			"status":      "success",
			"sort_by":     r.URL.Query().Get("sort_by"),
			"total_count": 0,
			"logs":        []any{},
		}
	})

	res, text := callTool(t, srv.URL, "query_logs", map[string]any{
		"query":      "error",
		"sort_by":    "_timestamp",
		"sort_order": "ASC",
		"limit":      float64(25),
		"offset":     float64(0),
		"start_date": "2026-10-05T00:00:00Z",
		"end_date":   "2026-10-06T00:00:00Z",
	})
	if res.IsError {
		t.Fatalf("valid query_logs failed: %s", text)
	}
	got := calls()
	if len(got) != 1 || !strings.Contains(got[0].query, "sort_by=timestamp") || !strings.Contains(got[0].query, "sort_order=asc") {
		t.Fatalf("expected sort_by=timestamp and sort_order=asc, got %+v", got)
	}

	beforeBad := len(calls())
	badCases := []map[string]any{
		{"limit": float64(-5)},
		{"limit": float64(0)},
		{"limit": float64(5000)},
		{"limit": "not-an-int"},
		{"offset": float64(-1)},
		{"sort_order": "sideways"},
		{"start_date": "not-a-valid-date"},
		{"end_date": "yesterday-ish"},
	}
	for i, args := range badCases {
		res, msg := callTool(t, srv.URL, "query_logs", args)
		if !res.IsError {
			t.Errorf("case %d (%v) succeeded unexpectedly: %s", i, args, msg)
		}
	}
	if len(calls()) != beforeBad {
		t.Fatalf("malformed query_logs made %d API calls, want 0", len(calls())-beforeBad)
	}
}

func TestDistributionAndFacetsRejectInvalidDates(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "success"}
	})
	for _, tool := range []string{"log_distribution", "log_facets"} {
		res, msg := callTool(t, srv.URL, tool, map[string]any{"start_date": "bogus-date"})
		if !res.IsError {
			t.Fatalf("%s accepted bogus start_date: %s", tool, msg)
		}
	}
	if len(calls()) != 0 {
		t.Fatalf("expected 0 API calls on invalid dates, got %d", len(calls()))
	}
}

func TestQueryLogsAcceptsUnixSecondsAndRejectsShortIntegers(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(r *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "success", "start": r.URL.Query().Get("start_date"), "logs": []any{}}
	})
	res, msg := callTool(t, srv.URL, "query_logs", map[string]any{"start_date": "12345"})
	if !res.IsError {
		t.Fatalf("short integer start_date accepted: %s", msg)
	}
	if len(calls()) != 0 {
		t.Fatalf("short integer reached the API: %+v", calls())
	}
	res, msg = callTool(t, srv.URL, "query_logs", map[string]any{"start_date": "1700000000"})
	if res.IsError {
		t.Fatalf("10-digit unix start_date rejected: %s", msg)
	}
	got := calls()
	if len(got) != 1 || !strings.Contains(got[0].query, "start_date=1700000000") {
		t.Fatalf("unix seconds were not forwarded: %+v", got)
	}
}

func TestTestGrokPatternAcceptsArrayAndValidatesCustomPatterns(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "success"}
	})

	// Array shape for logs + object shape for custom_patterns
	res, txt := callTool(t, srv.URL, "test_grok_pattern", map[string]any{
		"logs":            []any{"2026-10-05 INFO ok"},
		"grok_pattern":    "%{TIMESTAMP_ISO8601:timestamp} %{MYLVL:level} %{GREEDYDATA:message}",
		"custom_patterns": map[string]any{"MYLVL": "INFO|ERROR"},
	})
	if res.IsError {
		t.Fatalf("array logs failed: %s", txt)
	}
	got := calls()
	if len(got) != 1 || len(got[0].body["logs"].([]any)) != 1 {
		t.Fatalf("unexpected parse body: %+v", got)
	}

	// Malformed custom_patterns JSON string must fail instead of being silently dropped.
	res, _ = callTool(t, srv.URL, "test_grok_pattern", map[string]any{
		"logs":            `["line1"]`,
		"custom_patterns": "{not-json",
	})
	if !res.IsError {
		t.Fatal("malformed custom_patterns accepted")
	}
}

func TestToolsPropagateContextCancellation(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "success"}
	})
	s := build(srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, name := range []string{"query_logs", "log_facets"} {
		tool := s.GetTool(name)
		var req mcp.CallToolRequest
		req.Params.Name = name
		req.Params.Arguments = map[string]any{"query": "error"}
		res, err := tool.Handler(ctx, req)
		if err != nil {
			t.Fatalf("%s handler returned error instead of tool error: %v", name, err)
		}
		if !res.IsError {
			t.Fatalf("%s: expected tool error on cancelled context", name)
		}
	}
	if len(calls()) != 0 {
		t.Fatalf("cancelled request reached server (%d calls)", len(calls()))
	}
}
