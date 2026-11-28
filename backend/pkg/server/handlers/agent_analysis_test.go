package handlers

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"logsonic/pkg/storage"
)

// agentIncidentStore indexes a baseline of INFO rows from two services and a
// burst of payments ERROR rows at 10:18.
func agentIncidentStore(t *testing.T) (*Services, time.Time) {
	t.Helper()
	store, err := storage.NewStorage(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	base := time.Now().UTC().Truncate(time.Hour).Add(-2 * time.Hour)
	seq := int64(0)
	add := func(at time.Time, source, level, msg string) {
		seq++
		row := map[string]interface{}{"timestamp": at, "_raw": level + " " + msg, "_src": source, "level": level, "message": msg, "_seq": seq}
		if err := store.Store([]map[string]interface{}{row}, source); err != nil {
			t.Fatal(err)
		}
	}
	for m := 0; m < 10; m++ {
		add(base.Add(time.Duration(m)*time.Minute), "checkout.log", "INFO", "order ok")
		add(base.Add(time.Duration(m)*time.Minute+time.Second), "payments.log", "INFO", "charge ok")
	}
	incident := base.Add(18 * time.Minute)
	for i := 0; i < 6; i++ {
		add(incident.Add(time.Duration(i)*time.Second), "payments.log", "ERROR", "pool exhausted "+strings.Repeat("x", 3000*(i%2)))
	}
	return &Services{storage: store}, incident
}

func asJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// toolMap decodes a tool result the way the model and the page read it.
func toolMap(t *testing.T, v any) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(asJSON(t, v)), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestAgentFacetLogsTopValues(t *testing.T) {
	h, _ := agentIncidentStore(t)
	out, err := h.runAgentTool(context.Background(), "facet_logs", map[string]any{"query": "level:ERROR", "fields": []any{"level", "_src"}, "top": float64(3)})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	if got["total_count"] != float64(6) || got["sampled"] != false {
		t.Fatalf("facets: %s", asJSON(t, out))
	}
	fields := got["fields"].([]any)
	if len(fields) != 2 {
		t.Fatalf("field filter: %s", asJSON(t, fields))
	}
	for _, f := range fields {
		top := f.(map[string]any)["top"].([]any)
		if len(top) != 1 || top[0].(map[string]any)["count"] != float64(6) {
			t.Errorf("field %v", f)
		}
	}
}

func TestAgentHistogramFindsPeak(t *testing.T) {
	h, incident := agentIncidentStore(t)
	out, err := h.runAgentTool(context.Background(), "log_histogram", map[string]any{"source": "checkout.log, payments.log", "start_time": incident.Add(-30 * time.Minute).Format(time.RFC3339), "end_time": incident.Add(10 * time.Minute).Format(time.RFC3339)})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	if got["total_count"] != float64(26) {
		t.Fatalf("histogram: %s", asJSON(t, out))
	}
	peak := got["peak"].(map[string]any)
	if peak["count"].(float64) < 6 || peak["by_source"].(map[string]any)["payments.log"].(float64) < 6 {
		t.Fatalf("peak: %+v", peak)
	}
	buckets := got["buckets"].([]any)
	count := func(b any) float64 { return b.(map[string]any)["count"].(float64) }
	if len(buckets) == 0 || len(buckets) > agentHistogramBuckets || count(buckets[0]) == 0 || count(buckets[len(buckets)-1]) == 0 {
		t.Fatalf("empty edge buckets not trimmed: %s", asJSON(t, buckets))
	}
	if got["first_active"] == nil || got["last_active"] == nil {
		t.Fatalf("no active span: %s", asJSON(t, out))
	}
}

func TestAgentLogContextIsAscendingAndTrimmed(t *testing.T) {
	h, incident := agentIncidentStore(t)
	out, err := h.runAgentTool(context.Background(), "log_context", map[string]any{"timestamp": incident.Format(time.RFC3339), "source": "payments.log", "before_seconds": float64(5), "after_seconds": float64(10)})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	logs := got["logs"].([]any)
	if got["total_count"] != float64(6) || len(logs) != 6 {
		t.Fatalf("context: %s", asJSON(t, out))
	}
	var prev time.Time
	for _, item := range logs {
		row := item.(map[string]any)
		ts, _ := time.Parse(time.RFC3339Nano, row["timestamp"].(string))
		if ts.Before(prev) {
			t.Fatalf("not ascending: %v before %v", ts, prev)
		}
		prev = ts
		if msg := row["message"].(string); len(msg) > agentRowValueChars+40 || (len(msg) > 100 && !strings.Contains(msg, "more bytes]")) {
			t.Fatalf("long field not clipped with a marker: %d bytes", len(msg))
		}
	}
	if logs[0].(map[string]any)["_anchor"] != true {
		t.Fatalf("anchor not marked on the row at the timestamp: %s", asJSON(t, logs[0]))
	}
	if _, err := h.runAgentTool(context.Background(), "log_context", map[string]any{"timestamp": "yesterday"}); err == nil {
		t.Fatal("accepted a non-RFC3339 timestamp")
	}
}

func TestAgentCompareWindowsReportsDeltas(t *testing.T) {
	h, incident := agentIncidentStore(t)
	base := incident.Add(-18 * time.Minute)
	out, err := h.runAgentTool(context.Background(), "compare_windows", map[string]any{
		"baseline_start": base.Format(time.RFC3339), "baseline_end": base.Add(10 * time.Minute).Format(time.RFC3339),
		"incident_start": incident.Add(-time.Minute).Format(time.RFC3339), "incident_end": incident.Add(time.Minute).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	baseline, inc := got["baseline"].(map[string]any), got["incident"].(map[string]any)
	if baseline["total_count"] != float64(20) || inc["total_count"] != float64(6) || inc["by_level"].(map[string]any)["ERROR"] != float64(6) || baseline["by_source"].(map[string]any)["checkout.log"] != float64(10) {
		t.Fatalf("windows: %s", asJSON(t, out))
	}
	levels := got["level_changes"].([]any)
	if first := levels[0].(map[string]any); len(levels) != 2 || first["key"] != "INFO" || first["change"] != float64(-20) {
		t.Fatalf("level deltas: %v", levels)
	}
	if got["baseline_defaulted"] != nil {
		t.Fatalf("explicit baseline reported as defaulted: %s", asJSON(t, out))
	}
	if _, err := h.runAgentTool(context.Background(), "compare_windows", map[string]any{"baseline_start": base.Format(time.RFC3339)}); err == nil {
		t.Fatal("accepted missing window bounds")
	}
}

func TestAgentToolSchemasAreWellFormed(t *testing.T) {
	seen := map[string]bool{}
	for _, schema := range agentToolSchemas {
		name := schema["name"].(string)
		if seen[name] {
			t.Errorf("duplicate tool %s", name)
		}
		seen[name] = true
		input := schema["input_schema"].(map[string]any)
		if input["type"] != "object" || input["properties"] == nil {
			t.Errorf("tool %s schema: %v", name, input)
		}
	}
	for _, want := range []string{"facet_logs", "log_histogram", "log_context", "compare_windows"} {
		if !seen[want] {
			t.Errorf("missing tool %s", want)
		}
	}
}

func TestAgentCompareWindowsDoesNotCountSharedBoundaryTwice(t *testing.T) {
	h, incident := agentIncidentStore(t)
	start, split, end := incident.Add(-3*time.Minute), incident, incident.Add(2*time.Minute)
	out, err := h.runAgentTool(context.Background(), "compare_windows", map[string]any{
		"baseline_start": start.Format(time.RFC3339), "baseline_end": split.Format(time.RFC3339),
		"incident_start": split.Format(time.RFC3339), "incident_end": end.Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	got := toolMap(t, out)
	baseline, inc := int(got["baseline"].(map[string]any)["total_count"].(float64)), int(got["incident"].(map[string]any)["total_count"].(float64))
	whole, err := h.agentTotal(context.Background(), "", nil, start, end.Add(-time.Nanosecond))
	if err != nil {
		t.Fatal(err)
	}
	if baseline+inc != whole || inc == 0 {
		t.Fatalf("baseline %d + incident %d != whole %d", baseline, inc, whole)
	}
	if end := got["baseline"].(map[string]any)["end"]; end != split.UTC().Format(time.RFC3339) {
		t.Fatalf("baseline end shown as %s", end)
	}
}
