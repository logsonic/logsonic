package mcp

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestUIResponseLeadsWithVisibleSummary(t *testing.T) {
	srv, _ := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{
			"id": "x", "type": "set_query", "status": "applied",
			"warnings": []string{"the filter matched 0 rows"},
			"state": map[string]any{
				"visible":      map[string]any{"rows_total": 0, "rows_on_page": 0, "empty": true, "still_loading": false},
				"result_count": 0,
			},
		}
	})
	_, text := callTool(t, srv.URL, "ui_set_query", map[string]any{"query": "level:nope"})
	want := []string{`"status"`, `"visible"`, `"warnings"`, `"id"`, `"type"`, `"state"`}
	last := -1
	for _, key := range want {
		i := strings.Index(text, key)
		if i <= last {
			t.Fatalf("key %s out of order in %s", key, text)
		}
		last = i
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		t.Fatalf("not JSON: %v", err)
	}
	// Existing readers still find result_count under state.
	if out["state"].(map[string]any)["result_count"] != float64(0) {
		t.Fatalf("state.result_count missing: %s", text)
	}
}

func TestUITimeoutSaysTheChangeMayHaveApplied(t *testing.T) {
	srv, _ := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 504, map[string]any{"status": "timeout", "error": "the web UI did not acknowledge the command in time"}
	})
	res, text := callTool(t, srv.URL, "ui_add_filter", map[string]any{"field": "level", "value": "error"})
	if !res.IsError || !strings.Contains(text, "may still have applied") || !strings.Contains(text, "ui_get_state") {
		t.Fatalf("unexpected timeout text: %v %s", res.IsError, text)
	}
	if strings.Contains(text, "LogSonic API 504") {
		t.Fatalf("raw HTTP error leaked: %s", text)
	}
}

func TestUIRejectedCommandIsShort(t *testing.T) {
	srv, _ := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 422, map[string]any{
			"status": "error", "error": "the search failed: parse error. The change was applied; fix the query and try again",
			"state": map[string]any{
				"visible":   map[string]any{"rows_total": nil, "error": "parse error"},
				"workspace": strings.Repeat("x", 2000),
			},
		}
	})
	res, text := callTool(t, srv.URL, "ui_set_query", map[string]any{"query": "level:"})
	if !res.IsError || !strings.HasPrefix(text, "the search failed: parse error") || !strings.Contains(text, `visible: {"error":"parse error"`) {
		t.Fatalf("unexpected error text: %s", text)
	}
	if len(text) > 400 {
		t.Fatalf("error carries the whole state (%d chars)", len(text))
	}
}

func TestSidebarOpenAcceptsStringsAndIsRequired(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "applied"}
	})
	callTool(t, srv.URL, "ui_sidebar", map[string]any{"panel": "fields", "open": "false"})
	callTool(t, srv.URL, "ui_fields_panel", map[string]any{"open": "yes"})
	res, text := callTool(t, srv.URL, "ui_sidebar", map[string]any{"panel": "fields"})
	if !res.IsError || !strings.Contains(text, "open is required") {
		t.Fatalf("missing open accepted: %s", text)
	}
	res, _ = callTool(t, srv.URL, "ui_fields_panel", map[string]any{"open": "sometimes"})
	if !res.IsError {
		t.Fatal("garbled open accepted")
	}
	got := calls()
	if len(got) != 2 {
		t.Fatalf("want 2 commands sent, got %d", len(got))
	}
	if got[0].body["args"].(map[string]any)["open"] != false || got[1].body["args"].(map[string]any)["open"] != true {
		t.Fatalf("open not read: %+v %+v", got[0].body, got[1].body)
	}
}

func TestParseFiltersAcceptsCommonShapes(t *testing.T) {
	for _, tc := range []struct {
		name  string
		raw   any
		want  []map[string]any
		notes int
	}{
		{"objects", []any{map[string]any{"field": "level", "value": "error"}, map[string]any{"field": "host", "value": "db1", "exclude": "true"}},
			[]map[string]any{{"field": "level", "value": "error"}, {"field": "host", "value": "db1", "exclude": true}}, 0},
		{"single object", map[string]any{"field": "status", "value": float64(500)},
			[]map[string]any{{"field": "status", "value": "500"}}, 0},
		{"single-key object", []any{map[string]any{"level": "error"}},
			[]map[string]any{{"field": "level", "value": "error"}}, 0},
		{"strings", []any{"level:error", "-host:db1", "+svc:'pay'", "code!=200", "env=prod"},
			[]map[string]any{{"field": "level", "value": "error"}, {"field": "host", "value": "db1", "exclude": true},
				{"field": "svc", "value": "pay"}, {"field": "code", "value": "200", "exclude": true}, {"field": "env", "value": "prod"}}, 5},
		{"csv string", "level:error, -host:db1",
			[]map[string]any{{"field": "level", "value": "error"}, {"field": "host", "value": "db1", "exclude": true}}, 2},
		{"comma in value", "message:connection reset, retrying",
			[]map[string]any{{"field": "message", "value": "connection reset, retrying"}}, 1},
		{"comma in value then filter", "path:/a,b, -host:db1",
			[]map[string]any{{"field": "path", "value": "/a,b"}, {"field": "host", "value": "db1", "exclude": true}}, 2},
		{"json string", `[{"field":"level","value":"error"}]`,
			[]map[string]any{{"field": "level", "value": "error"}}, 0},
	} {
		got, notes, err := parseFilters(tc.raw)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got %v want %v", tc.name, got, tc.want)
		}
		if len(notes) != tc.notes {
			t.Errorf("%s: notes %v", tc.name, notes)
		}
	}
	for _, bad := range []any{[]any{"no separator"}, []any{float64(3)}, []any{map[string]any{"field": "x"}}, []any{map[string]any{"field": "a", "value": "b", "exclude": "maybe"}}} {
		if _, _, err := parseFilters(bad); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
}

func TestShowViewCapsFiltersInEveryShape(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "applied"}
	})
	res, text := callTool(t, srv.URL, "ui_show_view", map[string]any{"filters": "a:1,b:2,c:3,d:4,e:5,f:6,g:7,h:8,i:9"})
	if !res.IsError || !strings.Contains(text, "at most 8 filters") {
		t.Fatalf("nine string filters accepted: %s", text)
	}
	if len(calls()) != 0 {
		t.Fatal("commands sent for a rejected call")
	}
}

func TestShowViewReportsPartialApply(t *testing.T) {
	srv, _ := fakeLogSonic(t, func(_ *http.Request, body map[string]any) (int, any) {
		if body["type"] == "set_time" {
			return 422, map[string]any{"status": "error", "error": "unknown relative range someday"}
		}
		return 200, map[string]any{"status": "applied"}
	})
	res, text := callTool(t, srv.URL, "ui_show_view", map[string]any{"query": "x", "relative_time": "someday"})
	if !res.IsError || !strings.Contains(text, "set_time: unknown relative range someday") ||
		!strings.Contains(text, "Earlier changes in this call were applied (set_query)") {
		t.Fatalf("unexpected text: %s", text)
	}
}

func TestShowViewReportsStringFilterReadings(t *testing.T) {
	srv, calls := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "applied", "state": map[string]any{"visible": map[string]any{"rows_total": 3}}}
	})
	_, text := callTool(t, srv.URL, "ui_show_view", map[string]any{"filters": []any{"-level:debug"}, "start_date": float64(1735776000000), "end_date": "2025-01-02"})
	if !strings.Contains(text, `read filter \"-level:debug\" as level = debug (excluded)`) || !strings.HasPrefix(text, `{"status":"applied","visible":{"rows_total":3}`) {
		t.Fatalf("unexpected text: %s", text)
	}
	for _, c := range calls() {
		if c.body["type"] == "set_time" {
			args := c.body["args"].(map[string]any)
			if args["start"] != float64(1735776000000) || args["end"] != "2025-01-02" {
				t.Fatalf("time args: %+v", args)
			}
		}
	}
}

func TestEmbeddedAdapterSurfacesVisible(t *testing.T) {
	srv, _ := fakeLogSonic(t, func(_ *http.Request, _ map[string]any) (int, any) {
		return 200, map[string]any{"status": "applied", "state": map[string]any{"visible": map[string]any{"empty": true}, "result_count": 0}}
	})
	a := NewUIAdapter(func() string { return srv.URL })
	out, err := a.Call(context.Background(), "ui_run_search", nil)
	if err != nil {
		t.Fatal(err)
	}
	m := out.(map[string]any)
	if m["visible"].(map[string]any)["empty"] != true {
		t.Fatalf("visible not hoisted: %v", m)
	}
}
