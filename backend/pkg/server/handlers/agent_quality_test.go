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

	"logsonic/pkg/catalog"
	"logsonic/pkg/storage"
)

// agentCatalogStore indexes rows for several sources on one day and records
// them in a catalog, so source resolution, data-span hints and HH:MM times
// can be checked. day is 2026-10-28; payments.jsonl has an ERROR burst at
// 10:18 with long messages.
func agentCatalogStore(t *testing.T) (*Services, time.Time) {
	t.Helper()
	dir := t.TempDir()
	store, err := storage.NewStorage(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	cat, err := catalog.Open(dir, store)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 10, 28, 10, 0, 0, 0, time.UTC)
	seq := int64(0)
	spans := map[string][2]time.Time{}
	counts := map[string]int64{}
	batches := map[string][]map[string]interface{}{}
	add := func(at time.Time, source string, row map[string]interface{}) {
		seq++
		row["timestamp"], row["_src"], row["_seq"], row["_id"] = at, source, seq, fmt.Sprint(seq)
		row["_parse_status"], row["_parse_pattern"] = "parsed", "json"
		batches[source] = append(batches[source], row)
		s := spans[source]
		if s[0].IsZero() || at.Before(s[0]) {
			s[0] = at
		}
		if at.After(s[1]) {
			s[1] = at
		}
		spans[source] = s
		counts[source]++
	}
	for m := 0; m < 30; m++ {
		at := base.Add(time.Duration(m) * time.Minute)
		add(at, "checkout.log", map[string]interface{}{"_raw": "INFO order ok", "level": "INFO", "message": "order ok", "service": "checkout"})
		add(at.Add(time.Second), "checkout-v2.log", map[string]interface{}{"_raw": "INFO order ok", "level": "INFO", "message": "order ok v2", "service": "checkout"})
		add(at.Add(2*time.Second), "payments.jsonl", map[string]interface{}{"_raw": "INFO charge ok", "level": "INFO", "message": "charge ok", "service": "payments", "trace_id": fmt.Sprintf("order-%03d", m)})
	}
	incident := base.Add(18 * time.Minute)
	for i := 0; i < 25; i++ {
		add(incident.Add(time.Duration(i)*time.Second+500*time.Millisecond), "payments.jsonl", map[string]interface{}{"_raw": "ERROR pool exhausted", "level": "ERROR", "message": "pool exhausted " + strings.Repeat("x", 2000), "service": "payments"})
	}
	// An unparsed line keeps _raw as its only text, and so does a folded
	// multi-line event whose message holds only its first line.
	add(base.Add(5*time.Minute), "raw.txt", map[string]interface{}{"_raw": "free text line"})
	add(base.Add(6*time.Minute), "trace.log", map[string]interface{}{"_raw": "ERROR boom\n  at a.b(c.java:1)", "level": "ERROR", "message": "boom"})
	for source, rows := range batches {
		if err := store.Store(rows, source); err != nil {
			t.Fatal(err)
		}
	}
	for name, span := range spans {
		cat.Record(catalog.Batch{Source: name, Rows: counts[name], FirstTS: span[0], LastTS: span[1], DayRows: map[string]int64{"2026-10-28": counts[name]}})
	}
	return &Services{storage: store, Catalog: cat}, incident
}

func TestAgentParseTimeLenient(t *testing.T) {
	want := time.Date(2026, 10, 28, 10, 15, 0, 0, time.UTC)
	for _, in := range []any{
		"2026-10-28T10:15:00Z", "2026-10-28T12:15:00+02:00", "2026-10-28T10:15:00", "2026-10-28 10:15:00",
		"2026-10-28 10:15", "2026-10-28t10:15z", "2026-10-28 10:15:00 UTC", float64(want.Unix()), float64(want.UnixMilli()),
		fmt.Sprint(want.Unix()), fmt.Sprint(want.UnixMilli()), json.Number(fmt.Sprint(want.Unix())),
	} {
		got, _, err := agentParseTime(in)
		if err != nil || !got.Equal(want) {
			t.Errorf("agentParseTime(%v) = %v, %v", in, got, err)
		}
	}
	if got, zoneless, err := agentParseTime("2026-10-28"); err != nil || !zoneless || !got.Equal(time.Date(2026, 10, 28, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("date only: %v %v", got, err)
	}
	var clock agentClockError
	if _, _, err := agentParseTime("10:15"); !errors.As(err, &clock) || clock.h != 10 || clock.m != 15 {
		t.Errorf("clock: %v", err)
	}
	h := &Services{}
	for _, bad := range []string{"yesterday", "25:99", "last hour"} {
		_, _, _, err := h.agentTimeArg(map[string]any{"start_time": bad}, "start_time", nil, false)
		if err == nil || !strings.Contains(err.Error(), agentTimeExample) {
			t.Errorf("%q: error without example: %v", bad, err)
		}
	}
	// A date alone as the end means the end of that day.
	start, end, notes, err := h.agentWindowArg(map[string]any{"start_time": "2026-10-28", "end_time": "2026-10-28"}, "start_time", "end_time", nil)
	if err != nil || !start.Equal(time.Date(2026, 10, 28, 0, 0, 0, 0, time.UTC)) || !end.Equal(time.Date(2026, 10, 29, 0, 0, 0, 0, time.UTC)) || len(notes) == 0 {
		t.Errorf("whole day: %v %v %v %v", start, end, notes, err)
	}
}

func TestAgentClockTimeUsesTheDataDay(t *testing.T) {
	h, _ := agentCatalogStore(t)
	at, set, note, err := h.agentTimeArg(map[string]any{"timestamp": "10:18"}, "timestamp", nil, false)
	if err != nil || !set || !at.Equal(time.Date(2026, 10, 28, 10, 18, 0, 0, time.UTC)) || !strings.Contains(note, "all indexed data is on 2026-10-28") {
		t.Fatalf("clock on one-day data: %v %v %q %v", at, set, note, err)
	}
	// Data over two days: the time is ambiguous, so ask with an example.
	next := time.Date(2026, 10, 29, 9, 0, 0, 0, time.UTC)
	h.Catalog.Record(catalog.Batch{Source: "late.log", Rows: 1, FirstTS: next, LastTS: next, DayRows: map[string]int64{"2026-10-29": 1}})
	_, _, _, err = h.agentTimeArg(map[string]any{"start_time": "10:18"}, "start_time", nil, false)
	if err == nil || !strings.Contains(err.Error(), "2026-10-28 to 2026-10-29") || !strings.Contains(err.Error(), "2026-10-29T10:18:00Z") {
		t.Fatalf("clock on multi-day data: %v", err)
	}
	// Restricted to one source, its data is on one day again.
	if _, _, _, err := h.agentTimeArg(map[string]any{"start_time": "10:18"}, "start_time", []string{"payments.jsonl"}, false); err != nil {
		t.Fatalf("clock for one source: %v", err)
	}
}

func TestAgentArgumentsAcceptStrings(t *testing.T) {
	for _, tc := range []struct {
		in       any
		want     int
		hasNote  bool
		describe string
	}{
		{"50", 50, false, "numeric string"}, {" 7 ", 7, false, "padded"}, {float64(12), 12, false, "number"},
		{"lots", 20, true, "not a number"}, {"1000", 100, true, "over the cap"}, {float64(0), 1, true, "under the minimum"},
	} {
		got, note := agentIntArg(map[string]any{"limit": tc.in}, "limit", 20, 1, 100)
		if got != tc.want || (note != "") != tc.hasNote {
			t.Errorf("%s: %v -> %d %q", tc.describe, tc.in, got, note)
		}
	}
	in := map[string]any{"query": float64(404), "flag": "yes", "off": "false"}
	if toolString(in, "query") != "404" || !agentBoolArg(in, "flag", false) || agentBoolArg(in, "off", true) {
		t.Fatalf("string coercion: %q", toolString(in, "query"))
	}

	h, _ := agentCatalogStore(t)
	out, err := h.runAgentTool(context.Background(), "query_logs", map[string]any{"query": "level:ERROR", "limit": "3", "source": "payments"})
	if err != nil {
		t.Fatal(err)
	}
	if got := toolMap(t, out); got["returned"] != float64(3) || got["total_count"] != float64(25) {
		t.Fatalf("string limit: %s", asJSON(t, out))
	}
}

func TestAgentSourceResolution(t *testing.T) {
	h, _ := agentCatalogStore(t)
	for _, tc := range []struct {
		source any
		want   []string
		note   bool
	}{
		{"payments.jsonl", []string{"payments.jsonl"}, false},
		{"payments", []string{"payments.jsonl"}, true},
		{"PAYMENTS.JSONL", []string{"payments.jsonl"}, true},
		{"pay", []string{"payments.jsonl"}, true},
		{"checkout", []string{"checkout.log"}, true},
		{"payments, raw", []string{"payments.jsonl", "raw.txt"}, true},
		{[]any{"payments", "checkout-v2.log"}, []string{"payments.jsonl", "checkout-v2.log"}, true},
		{"all", []string{}, true},
	} {
		got, notes, err := h.agentSourceArg(map[string]any{"source": tc.source})
		if err != nil || strings.Join(got, "|") != strings.Join(tc.want, "|") || (len(notes) > 0) != tc.note {
			t.Errorf("source %v: %v %v %v", tc.source, got, notes, err)
		}
	}
	if _, _, err := h.agentSourceArg(map[string]any{"source": "check"}); err == nil || !strings.Contains(err.Error(), "checkout-v2.log, checkout.log") {
		t.Errorf("ambiguous prefix: %v", err)
	}
	_, _, err := h.agentSourceArg(map[string]any{"source": "billing"})
	if err == nil || !strings.Contains(err.Error(), `unknown source "billing"`) || !strings.Contains(err.Error(), "payments.jsonl") {
		t.Errorf("unknown source: %v", err)
	}
	// The tools return that error instead of zero rows.
	if _, err := h.runAgentTool(context.Background(), "query_logs", map[string]any{"source": "billing"}); err == nil || !strings.Contains(err.Error(), "available sources") {
		t.Errorf("query_logs with an unknown source: %v", err)
	}
}

// The model reads the head of a result: counts and the window must come
// before the rows, also after the result is fitted to a small model's
// output limit, and rows must be compact.
func TestAgentQueryResultOrderAndCompactRows(t *testing.T) {
	h, _ := agentCatalogStore(t)
	const budget = 8 * 1024
	ctx := agentToolContext(context.Background(), budget, []string{`source "pay" read as "payments.jsonl"`})
	out, err := h.runAgentTool(ctx, "query_logs", map[string]any{"query": "level:ERROR", "source": "payments.jsonl", "limit": float64(100)})
	if err != nil {
		t.Fatal(err)
	}
	fitted, encoded, cut := agentFitOutput(out, budget)
	if cut || len(encoded) > budget {
		t.Fatalf("the tool did not fit itself: cut=%v %d bytes", cut, len(encoded))
	}
	text := string(encoded)
	order := []string{`"total_count"`, `"returned"`, `"truncated"`, `"window"`, `"notes"`, `"logs"`}
	for i := 1; i < len(order); i++ {
		if a, b := strings.Index(text, order[i-1]), strings.Index(text, order[i]); a < 0 || b < 0 || a > b {
			t.Fatalf("%s should precede %s: %.300s", order[i-1], order[i], text)
		}
	}
	got := toolMap(t, fitted)
	logs := got["logs"].([]any)
	if got["total_count"] != float64(25) || got["truncated"] != true || got["returned"] != float64(len(logs)) || len(logs) == 0 || len(logs) >= 25 {
		t.Fatalf("truncation summary: %.400s", text)
	}
	row := logs[0].(map[string]any)
	for _, k := range []string{"_raw", "_id", "_seq", "_parse_status", "_parse_pattern"} {
		if _, ok := row[k]; ok {
			t.Errorf("row keeps %s: %v", k, row)
		}
	}
	if msg := row["message"].(string); len(msg) > agentRowValueChars+30 || !strings.Contains(msg, "more bytes]") {
		t.Errorf("long message not clipped with a marker: %d bytes", len(msg))
	}
	if !strings.Contains(text, `"logs":[{"timestamp":`) || !strings.Contains(text, `"_src":"payments.jsonl","level":"ERROR","message":`) {
		t.Errorf("row order: %.600s", text)
	}
	// An unparsed line keeps its _raw text.
	raw, err := h.runAgentTool(context.Background(), "query_logs", map[string]any{"source": "raw.txt"})
	if err != nil || !strings.Contains(asJSON(t, raw), `"_raw":"free text line"`) {
		t.Fatalf("unparsed row: %s %v", asJSON(t, raw), err)
	}
	folded, err := h.runAgentTool(context.Background(), "query_logs", map[string]any{"source": "trace.log"})
	if err != nil || !strings.Contains(asJSON(t, folded), `c.java:1`) {
		t.Fatalf("multi-line row lost its continuation: %s %v", asJSON(t, folded), err)
	}
	// The final view reads the count from the step value the loop records.
	step := agentStep{Tool: "query_logs", Input: map[string]any{"query": "level:ERROR", "start_time": "2026-10-28T10:00:00Z", "end_time": "2026-10-28T11:00:00Z"}, Output: agentStepValue(fitted, encoded)}
	if view := h.agentFinalView([]agentStep{step}); view["query"] != "level:ERROR" {
		t.Fatalf("final view lost the query: %v", view)
	}
	if agentCount(out, "total_count") != 25 {
		t.Fatal("agentCount cannot read an ordered result")
	}
}

func TestAgentZeroRowHints(t *testing.T) {
	h, _ := agentCatalogStore(t)
	out, err := h.runAgentTool(context.Background(), "query_logs", map[string]any{"query": "level:ERROR", "start_time": "2025-01-01T00:00:00Z", "end_time": "2025-01-02T00:00:00Z"})
	if err != nil {
		t.Fatal(err)
	}
	hint, _ := toolMap(t, out)["hint"].(string)
	if !strings.Contains(hint, "misses the data") || !strings.Contains(hint, "2026-10-28T10:00:00Z") {
		t.Errorf("window hint: %q", hint)
	}
	out, err = h.runAgentTool(context.Background(), "query_logs", map[string]any{"query": "+level:FATAL trace_id:order-999", "source": "payments", "start_time": "2026-10-28T10:00:00Z", "end_time": "2026-10-28T11:00:00Z"})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	hint, _ = got["hint"].(string)
	if got["total_count"] != float64(0) || !strings.Contains(hint, `trace_id:"order-999"`) || !strings.Contains(hint, "payments.jsonl") || !strings.Contains(hint, "Without the query") {
		t.Errorf("query hint: %s", asJSON(t, out))
	}
	// Unquoted, the hyphenated ID matches broadly instead: say so too.
	out, err = h.runAgentTool(context.Background(), "query_logs", map[string]any{"query": "trace_id:order-999", "source": "payments"})
	if err != nil {
		t.Fatal(err)
	}
	if got := toolMap(t, out); got["total_count"].(float64) == 0 || !strings.Contains(fmt.Sprint(got["hint"]), `trace_id:"order-999"`) {
		t.Errorf("broad hyphen match without a hint: %.300s", asJSON(t, out))
	}
	for _, tool := range []string{"facet_logs", "log_histogram", "log_patterns"} {
		out, err := h.runAgentTool(context.Background(), tool, map[string]any{"query": "level:FATAL"})
		if err != nil {
			t.Fatal(err)
		}
		if hint, _ := toolMap(t, out)["hint"].(string); !strings.Contains(hint, "No rows matched") {
			t.Errorf("%s without a hint: %s", tool, asJSON(t, out))
		}
	}
}

func TestAgentInvalidQueryExplainsSyntax(t *testing.T) {
	h, _ := agentCatalogStore(t)
	for _, q := range []string{"level = ERROR", `message:"unterminated`} {
		_, err := h.runAgentTool(context.Background(), "query_logs", map[string]any{"query": q})
		if err == nil || !strings.Contains(err.Error(), "Bleve syntax") || !strings.Contains(err.Error(), `trace_id:"order-018"`) {
			t.Errorf("%q: %v", q, err)
		}
	}
}

func TestAgentCompareWindowsDefaultsTheBaseline(t *testing.T) {
	h, incident := agentCatalogStore(t)
	out, err := h.runAgentTool(context.Background(), "compare_windows", map[string]any{
		"source": "payments", "incident_start": incident.Format(time.RFC3339), "incident_end": incident.Add(time.Minute).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	baseline := got["baseline"].(map[string]any)
	if got["baseline_defaulted"] != true || baseline["start"] != incident.Add(-time.Minute).Format(time.RFC3339) || baseline["end"] != incident.Format(time.RFC3339) {
		t.Fatalf("default baseline: %s", asJSON(t, out))
	}
	if !strings.Contains(asJSON(t, got["notes"]), "baseline defaulted") || got["incident"].(map[string]any)["total_count"] != float64(26) {
		t.Fatalf("notes or counts: %s", asJSON(t, out))
	}
	if enc := asJSON(t, out); strings.Index(enc, `"rate_ratio"`) > strings.Index(enc, `"level_changes"`) {
		t.Fatalf("summary after the breakdowns: %s", enc)
	}
	if _, err := h.runAgentTool(context.Background(), "compare_windows", map[string]any{"baseline_start": incident.Format(time.RFC3339), "incident_start": incident.Format(time.RFC3339), "incident_end": incident.Add(time.Minute).Format(time.RFC3339)}); err == nil {
		t.Fatal("accepted half a baseline")
	}
}

func TestAgentFacetUnknownFieldsListAvailable(t *testing.T) {
	h, _ := agentCatalogStore(t)
	_, err := h.runAgentTool(context.Background(), "facet_logs", map[string]any{"fields": []any{"severity_name"}})
	if err == nil || !strings.Contains(err.Error(), "unknown field severity_name") || !strings.Contains(err.Error(), "service") {
		t.Fatalf("all unknown: %v", err)
	}
	out, err := h.runAgentTool(context.Background(), "facet_logs", map[string]any{"fields": "Level, hostname", "top": "2"})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	if fields := got["fields"].([]any); len(fields) != 1 || fields[0].(map[string]any)["field"] != "level" {
		t.Fatalf("case-insensitive field: %s", asJSON(t, out))
	}
	if asJSON(t, got["unknown_fields"]) != `["hostname"]` || !strings.Contains(fmt.Sprint(got["available_fields"]), "service") {
		t.Fatalf("unknown fields: %s", asJSON(t, out))
	}
}

func TestAgentLogContextKeepsRowsNearestTheEvent(t *testing.T) {
	h, incident := agentCatalogStore(t)
	// 10:18:12 sits inside the burst of one row a second; the model's
	// timestamp is less precise than the rows' (x.500 s).
	at := incident.Add(12 * time.Second)
	out, err := h.runAgentTool(context.Background(), "log_context", map[string]any{"timestamp": "2026-10-28 10:18:12", "source": "payments", "before_seconds": "300", "after_seconds": 300, "limit": 6})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	logs := got["logs"].([]any)
	if len(logs) != 6 || got["truncated"] != true || got["before_total"].(float64) < 10 || got["after_total"].(float64) < 10 {
		t.Fatalf("context: %.500s", asJSON(t, out))
	}
	var anchor map[string]any
	for _, item := range logs {
		row := item.(map[string]any)
		ts, _ := time.Parse(time.RFC3339Nano, row["timestamp"].(string))
		if d := ts.Sub(at); d > 4*time.Second || d < -4*time.Second {
			t.Errorf("row %s is not near %s", ts, at)
		}
		if row["_anchor"] == true {
			anchor = row
		}
	}
	if anchor == nil {
		t.Fatal("no anchor")
	}
	if ts, _ := time.Parse(time.RFC3339Nano, anchor["timestamp"].(string)); ts.Sub(at) > time.Second || at.Sub(ts) > time.Second {
		t.Fatalf("anchor %v is not the row nearest %v", ts, at)
	}
}

func TestAgentHistogramIsBoundedAndSummarised(t *testing.T) {
	h, incident := agentCatalogStore(t)
	// The loop fills the data's span when the model gives no window.
	in, _, _ := h.agentFillWindow("log_histogram", map[string]any{})
	out, err := h.runAgentTool(agentToolContext(context.Background(), 2048, nil), "log_histogram", in)
	if err != nil {
		t.Fatal(err)
	}
	enc := asJSON(t, out)
	if len(enc) > 2048 {
		t.Fatalf("histogram over the budget: %d bytes", len(enc))
	}
	got := toolMap(t, out)
	buckets := got["buckets"].([]any)
	sum := 0.0
	for _, b := range buckets {
		sum += b.(map[string]any)["count"].(float64)
	}
	if len(buckets) > agentHistogramBuckets || sum != got["total_count"].(float64) {
		t.Fatalf("buckets %d sum %v total %v", len(buckets), sum, got["total_count"])
	}
	peak := got["peak"].(map[string]any)
	peakStart, _ := time.Parse(time.RFC3339, peak["start"].(string))
	if d := incident.Sub(peakStart); d < 0 || d > 2*time.Minute {
		t.Fatalf("peak at %v, burst at %v", peakStart, incident)
	}
	if strings.Index(enc, `"peak"`) > strings.Index(enc, `"buckets"`) || got["first_active"] == nil {
		t.Fatalf("summary order: %s", enc)
	}
}

func TestAgentFillWindowNormalisesReadToolInputs(t *testing.T) {
	h, _ := agentCatalogStore(t)
	in := map[string]any{"source": "payments", "start_time": "2026-10-28 10:15", "end_time": "10:20", "query": "level:ERROR"}
	out, notes, _ := h.agentFillWindow("query_logs", in)
	if out["source"] != "payments.jsonl" || out["start_time"] != "2026-10-28T10:15:00Z" || out["end_time"] != "2026-10-28T10:20:00Z" {
		t.Fatalf("normalised input: %v", out)
	}
	if in["source"] != "payments" || len(notes) < 2 {
		t.Fatalf("original changed or notes missing: %v %v", in, notes)
	}
	// No window: the data's span of the resolved source.
	out, _, _ = h.agentFillWindow("log_histogram", map[string]any{"source": "raw"})
	if out["source"] != "raw.txt" || out["start_time"] != "2026-10-28T10:05:00Z" || out["end_time"] != "2026-10-28T10:05:01Z" {
		t.Fatalf("span of a resolved source: %v", out)
	}
	// Unreadable values stay for the tool to report; other tools are untouched.
	out, _, _ = h.agentFillWindow("query_logs", map[string]any{"source": "billing", "start_time": "soon"})
	if out["source"] != "billing" || out["start_time"] != "soon" {
		t.Fatalf("unreadable values rewritten: %v", out)
	}
	for _, tool := range []string{"ingest_local", "ui_show_view", "mcp__x__y"} {
		in := map[string]any{"source": "payments", "start_time": "2026-10-28 10:15"}
		if out, notes, _ := h.agentFillWindow(tool, in); out["source"] != "payments" || out["start_time"] != "2026-10-28 10:15" || notes != nil {
			t.Fatalf("%s input rewritten: %v", tool, out)
		}
	}
}

func TestAgentToolDescriptionsAreShort(t *testing.T) {
	for _, schema := range agentToolSchemas {
		name, desc := schema["name"].(string), schema["description"].(string)
		if n := strings.Count(strings.TrimSuffix(desc, "."), ". "); n > 1 {
			t.Errorf("%s: %d sentences: %s", name, n+1, desc)
		}
		if first := agentFirstSentence(desc, 1000); len(first) > 160 || strings.HasSuffix(first, "…") {
			t.Errorf("%s: first sentence is %d bytes: %s", name, len(first), first)
		}
	}
}

// fakeOllama answers /api/tags, /api/ps and /api/show like Ollama does.
func fakeOllama(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("x-api-key") != "" {
			t.Errorf("key sent to %s", r.URL.Path)
		}
		switch r.URL.Path {
		case "/api/tags":
			w.Write([]byte(`{"models":[{"name":"lfm3-logsonic:latest"},{"name":"nomic-embed-text:latest"},{"name":"qwen3:4b"}]}`))
		case "/api/ps":
			w.Write([]byte(`{"models":[{"name":"qwen3:4b","model":"qwen3:4b","context_length":8192}]}`))
		case "/api/show":
			var body struct{ Model string }
			json.NewDecoder(r.Body).Decode(&body)
			switch body.Model {
			case "lfm3-logsonic:latest":
				w.Write([]byte(`{"capabilities":["completion","tools"],"parameters":"num_ctx                        32768\ntemperature 0.3","model_info":{"lfm3.context_length":128000}}`))
			case "nomic-embed-text:latest":
				w.Write([]byte(`{"capabilities":["embedding"],"model_info":{"nomic-bert.context_length":2048}}`))
			default:
				w.Write([]byte(`{"capabilities":["completion","tools","thinking"],"model_info":{"qwen3.context_length":40960}}`))
			}
		case "/v1/models":
			w.Write([]byte(`{"object":"list","data":[{"id":"lfm3-logsonic:latest","object":"model"},{"id":"qwen3:4b","object":"model"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func modelByID(models []agentModel, id string) agentModel {
	for _, m := range models {
		if m.ID == id {
			return m
		}
	}
	return agentModel{}
}

func TestAgentModelsReportToolsAndWindowForLocalOllama(t *testing.T) {
	clearAgentEnv(t)
	ollama := fakeOllama(t)
	port := mustURL(t, ollama.URL).Port()
	agentOllamaPorts[port] = true
	t.Cleanup(func() { delete(agentOllamaPorts, port) })
	h := &Services{StoragePath: t.TempDir()}
	body := fmt.Sprintf(`{"provider":"openai","proxy_url":%q,"model":"x"}`, ollama.URL+"/v1/chat/completions")
	w := httptest.NewRecorder()
	h.HandleAgentModels(w, httptest.NewRequest(http.MethodPost, "/api/v1/agent/models", strings.NewReader(body)))
	var out struct {
		Models []agentModel `json:"models"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	lfm, qwen := modelByID(out.Models, "lfm3-logsonic:latest"), modelByID(out.Models, "qwen3:4b")
	if lfm.Tools == nil || !*lfm.Tools || lfm.ContextWindow != 32768 || qwen.Tools == nil || !*qwen.Tools || qwen.ContextWindow != 8192 {
		t.Fatalf("models: %s", w.Body)
	}
	if !strings.Contains(w.Body.String(), `"tools":true,"context_window":32768`) {
		t.Fatalf("field names: %s", w.Body)
	}
}

func TestAgentDetectProbesOnlyFixedLocalEndpoints(t *testing.T) {
	ollama := fakeOllama(t)
	lmstudio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v0/models" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Write([]byte(`{"data":[{"id":"qwen2.5-7b-instruct","type":"llm","state":"loaded","max_context_length":32768,"loaded_context_length":4096,"capabilities":["tool_use"]},{"id":"gemma-3-1b","type":"llm","state":"not-loaded","max_context_length":32768},{"id":"text-embedding-nomic","type":"embeddings"}]}`))
	}))
	defer lmstudio.Close()
	// A closed port: nothing answers, so the endpoint is left out.
	closed := httptest.NewServer(http.NotFoundHandler())
	closedURL := closed.URL
	closed.Close()
	saved := agentDetectTargets
	t.Cleanup(func() { agentDetectTargets = saved })
	agentDetectTargets = []agentDetectTarget{
		{Name: "Ollama", Kind: "ollama", Origin: ollama.URL, URL: ollama.URL + "/v1/chat/completions"},
		{Name: "LM Studio", Kind: "lmstudio", Origin: lmstudio.URL, URL: lmstudio.URL + "/v1/chat/completions"},
		{Name: "Gone", Kind: "ollama", Origin: closedURL, URL: closedURL + "/v1/chat/completions"},
	}
	h := &Services{}
	w := httptest.NewRecorder()
	start := time.Now()
	h.HandleAgentDetect(w, httptest.NewRequest(http.MethodGet, "/api/v1/agent/detect", nil))
	if time.Since(start) > 5*time.Second {
		t.Fatalf("detect took %s", time.Since(start))
	}
	var out struct {
		Endpoints []agentDetectEndpoint `json:"endpoints"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Endpoints) != 2 || out.Endpoints[0].Name != "Ollama" || out.Endpoints[1].Name != "LM Studio" {
		t.Fatalf("endpoints: %s", w.Body)
	}
	o := out.Endpoints[0]
	if o.Provider != "openai" || o.URL != ollama.URL+"/v1/chat/completions" || len(o.Models) != 3 {
		t.Fatalf("ollama: %s", w.Body)
	}
	if m := modelByID(o.Models, "lfm3-logsonic:latest"); m.Tools == nil || !*m.Tools || m.ContextWindow != 32768 {
		t.Fatalf("lfm3: %+v", m)
	}
	// Only a trained window (not loaded, no num_ctx): a guess, so absent.
	if m := modelByID(o.Models, "nomic-embed-text:latest"); m.Tools == nil || *m.Tools || m.ContextWindow != 0 {
		t.Fatalf("embedding model: %+v", m)
	}
	l := out.Endpoints[1]
	if len(l.Models) != 2 {
		t.Fatalf("lm studio: %s", w.Body)
	}
	if m := modelByID(l.Models, "qwen2.5-7b-instruct"); m.Tools == nil || !*m.Tools || m.ContextWindow != 4096 {
		t.Fatalf("loaded LM Studio model: %+v", m)
	}
	if m := modelByID(l.Models, "gemma-3-1b"); m.Tools != nil || m.ContextWindow != 0 {
		t.Fatalf("unknown details must be absent: %+v", m)
	}
	// Production targets are fixed localhost addresses.
	for _, target := range saved {
		u, err := url.Parse(target.URL)
		if err != nil || u.Hostname() != "localhost" || !strings.HasPrefix(target.URL, target.Origin+"/") {
			t.Errorf("target %+v", target)
		}
	}
}

// Under a small output limit every tool keeps its summary, including the
// truncation flags, ahead of its lists, and its counts match what it kept.
func TestAgentSmallBudgetKeepsSummaryFirst(t *testing.T) {
	h, incident := agentCatalogStore(t)
	ctx := agentToolContext(context.Background(), 1500, nil)
	out, err := h.runAgentTool(ctx, "query_logs", map[string]any{"limit": 100})
	if err != nil {
		t.Fatal(err)
	}
	enc := asJSON(t, out)
	got := toolMap(t, out)
	returned := int(got["returned"].(float64))
	if len(enc) > 1500 || returned != len(got["logs"].([]any)) || returned >= 100 || !strings.Contains(fmt.Sprint(got["note"]), fmt.Sprintf("newest %d of %d", returned, int(got["total_count"].(float64)))) {
		t.Fatalf("note disagrees with returned rows (%d bytes): %s", len(enc), enc)
	}
	for _, tc := range []struct {
		tool   string
		in     map[string]any
		list   string
		budget int
	}{
		{"query_logs", map[string]any{"limit": 100}, "logs", 1200},
		{"analyze_logs", map[string]any{}, "by_level", 900},
		{"list_sources", map[string]any{}, "sources", 300},
		{"facet_logs", map[string]any{"top": 20}, "fields", 1000},
		{"compare_windows", map[string]any{"incident_start": incident.Format(time.RFC3339), "incident_end": incident.Add(10 * time.Minute).Format(time.RFC3339)}, "baseline", 1000},
		{"log_context", map[string]any{"timestamp": incident.Add(10 * time.Second).Format(time.RFC3339), "limit": 60}, "logs", 1200},
		{"log_histogram", map[string]any{"start_time": "2026-10-28T10:00:00Z", "end_time": "2026-10-28T10:30:00Z"}, "buckets", 700},
	} {
		out, err := h.runAgentTool(agentToolContext(context.Background(), tc.budget, nil), tc.tool, tc.in)
		if err != nil {
			t.Fatalf("%s: %v", tc.tool, err)
		}
		enc := asJSON(t, out)
		keys := topLevelKeys(t, enc)
		list := agentIndexOf(keys, tc.list)
		if list < 0 {
			t.Fatalf("%s: no %s: %s", tc.tool, tc.list, enc)
		}
		for _, key := range []string{"total_count", "count", "returned", "truncated", "truncated_note", "note", "notes", "sampled", "rate_ratio", "peak"} {
			if i := agentIndexOf(keys, key); i > list {
				t.Errorf("%s: %s after %s: %v", tc.tool, key, tc.list, keys)
			}
		}
		if tc.tool != "log_histogram" && (agentIndexOf(keys, "truncated") < 0 || !strings.Contains(enc, `"truncated":true`)) {
			t.Errorf("%s: not marked truncated at %d bytes: %s", tc.tool, tc.budget, enc)
		}
		if tc.tool == "log_histogram" && agentIndexOf(keys, "note") < 0 {
			t.Errorf("histogram merge not explained: %s", enc)
		}
	}
}

func topLevelKeys(t *testing.T, enc string) []string {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(enc))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		t.Fatalf("not an object: %s", enc)
	}
	var keys []string
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			t.Fatal(err)
		}
		keys = append(keys, tok.(string))
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			t.Fatal(err)
		}
	}
	return keys
}

func agentIndexOf(list []string, s string) int {
	for i, x := range list {
		if x == s {
			return i
		}
	}
	return -1
}

func TestAgentListSourcesAndAnalyzeShape(t *testing.T) {
	h, _ := agentCatalogStore(t)
	out, err := h.runAgentTool(context.Background(), "list_sources", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	enc := asJSON(t, out)
	if !strings.HasPrefix(enc, `{"count":5,"total_rows":117,"truncated":false,"sources":[{"name":"checkout-v2.log","rows":30,"first_ts":"2026-10-28T10:00:01Z"`) {
		t.Fatalf("list_sources: %s", enc)
	}
	out, err = h.runAgentTool(context.Background(), "analyze_logs", map[string]any{"source": "payments"})
	if err != nil {
		t.Fatal(err)
	}
	enc = asJSON(t, out)
	if !strings.HasPrefix(enc, `{"total_count":55,"sampled":55,"truncated":false,"note":"A sample:`) || strings.Index(enc, `"by_level"`) > strings.Index(enc, `"sample_logs"`) {
		t.Fatalf("analyze_logs: %.300s", enc)
	}
}
