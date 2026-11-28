package handlers

import (
	"context"
	"strconv"
	"strings"
	"time"

	"logsonic/pkg/types"
)

// Tools that search a window of rows. When the model passes no window,
// they default to the span of the data instead of the last year, because
// imported logs are often years old.
var agentWindowTools = map[string]bool{
	"query_logs": true, "analyze_logs": true, "facet_logs": true,
	"log_histogram": true, "log_patterns": true,
}

// agentDataSpan is the first and last timestamp of the named sources (all
// sources when none are named), from the catalog. Names are resolved like
// the tools resolve them ("payments" -> "payments.jsonl"); a name that
// matches nothing gives no span. The end is one second past the last row,
// so a window ending there includes it.
func (h *Services) agentDataSpan(sources []string) (time.Time, time.Time, bool) {
	if h.Catalog == nil {
		return time.Time{}, time.Time{}, false
	}
	list := h.Catalog.List()
	want := map[string]bool{}
	for _, s := range sources {
		name, _, err := agentResolveSource(s, list)
		if err != nil {
			return time.Time{}, time.Time{}, false
		}
		if name == "" {
			// "all"
			want = map[string]bool{}
			break
		}
		want[name] = true
	}
	var first, last time.Time
	for _, e := range list {
		if len(want) > 0 && !want[e.Name] {
			continue
		}
		if e.FirstTS != nil && (first.IsZero() || e.FirstTS.Before(first)) {
			first = *e.FirstTS
		}
		if e.LastTS != nil && e.LastTS.After(last) {
			last = *e.LastTS
		}
	}
	if first.IsZero() || last.IsZero() {
		return time.Time{}, time.Time{}, false
	}
	return first.UTC(), last.UTC().Add(time.Second), true
}

// Read tools whose source and time arguments agentFillWindow normalises.
// Imports, UI and external tools are never rewritten: the approval gate reads
// their input as the model sent it.
var agentNormalizedTools = map[string]bool{
	"query_logs": true, "analyze_logs": true, "facet_logs": true, "log_histogram": true,
	"log_patterns": true, "compare_windows": true, "log_context": true, "save_view": true,
}

var agentTimeKeys = []string{"start_time", "end_time", "baseline_start", "baseline_end", "incident_start", "incident_end", "timestamp"}

// agentFillWindow returns the input a read tool runs with, which is also
// what its step records and what the final view and the page re-read: the
// source resolved to catalog names and times in RFC3339 UTC, and, for the
// window tools given no window, start_time and end_time set to the data's
// span. notes say what was reinterpreted, for the tool's result. A value
// that cannot be read is left as sent, so the tool reports the error. The
// input is copied: the original is what the model sent and is replayed to it
// unchanged.
//
// queryNote describes a rewrite of the query argument (agentNormalizeQuery),
// for the tool's result. ui_show_view and ui_set_query get only that query
// rewrite. Every tool rewritten here runs without approval
// (agentToolNeedsApproval), and the one returned input is both what the gate
// sees and what runs.
func (h *Services) agentFillWindow(name string, in map[string]any) (map[string]any, []string, string) {
	switch name {
	case "ui_show_view":
		out, queryNote := h.agentNormalizeQueryInput(in, "sources")
		return out, nil, queryNote
	case "ui_set_query":
		out, queryNote := h.agentNormalizeQueryInput(in, "")
		return out, nil, queryNote
	}
	if !agentNormalizedTools[name] {
		return in, nil, ""
	}
	in, queryNote := h.agentNormalizeQueryInput(in, "source")
	out := make(map[string]any, len(in)+2)
	for k, v := range in {
		out[k] = v
	}
	var notes []string
	note := func(n string) {
		if n != "" && !agentContains(notes, n) {
			notes = append(notes, n)
		}
	}
	sources := agentSourceNames(in)
	if resolved, sourceNotes, err := h.agentSourceArg(in); err == nil {
		sources = resolved
		delete(out, "sources")
		if len(resolved) == 0 {
			delete(out, "source")
		} else {
			out["source"] = strings.Join(resolved, ", ")
		}
		for _, n := range sourceNotes {
			note(n)
		}
	}
	for _, key := range agentTimeKeys {
		if _, ok := in[key]; !ok {
			continue
		}
		t, set, n, err := h.agentTimeArg(in, key, sources, strings.HasSuffix(key, "_end") || key == "end_time")
		if err != nil || !set {
			continue
		}
		out[key] = agentFormatTime(t)
		note(n)
	}
	if agentWindowTools[name] && toolString(in, "start_time") == "" && toolString(in, "end_time") == "" {
		if start, end, ok := h.agentDataSpan(sources); ok {
			out["start_time"] = start.Format(time.RFC3339)
			out["end_time"] = end.Format(time.RFC3339)
		}
	}
	return out, notes, queryNote
}

// agentAutoViewID prefixes the step id of the view applied after a turn. The
// suffix keeps it unique across turns, since the dock marks one step id as
// the one shown in the table.
const agentAutoViewID = "view-auto-"

// agentFinalView decides what the log view should show after a turn, so the
// user sees the evidence the answer is about whether or not the model
// called ui_show_view. It returns the ui_show_view arguments to apply, or
// nil when the model's own view already covers it or no data was read.
//
// Sources come from imports and the source arguments of data tools; the
// time window is the union of the windows those tools searched. A field the
// model set itself with a view tool is kept, except a time range that left
// the table empty while there is evidence to show.
func (h *Services) agentFinalView(steps []agentStep) map[string]any {
	var sources []string
	seen := map[string]bool{}
	addSource := func(s string) {
		if s = strings.TrimSpace(s); s != "" && !seen[s] {
			seen[s] = true
			sources = append(sources, s)
		}
	}
	allSources := false
	var start, end time.Time
	addWindow := func(s, e time.Time) {
		if start.IsZero() || s.Before(start) {
			start = s
		}
		if e.After(end) {
			end = e
		}
	}
	dataRead := false
	modelSetSources, modelSetTime, modelSetQuery := false, false, false
	emptyView := false
	lastQuery, haveQuery := "", false
	// The sources and window of the query step the view presents.
	var querySources []string
	var queryStart, queryEnd time.Time

	for _, step := range steps {
		if step.IsError {
			continue
		}
		switch {
		case strings.HasPrefix(step.Tool, "ingest_"):
			dataRead = true
			if out, ok := step.Output.(map[string]any); ok {
				if imports, ok := out["imports"].([]any); ok {
					for _, item := range imports {
						if m, ok := item.(map[string]any); ok {
							addSource(toolString(m, "source"))
						}
					}
				}
				addSource(toolString(out, "source"))
			}
		case agentWindowTools[step.Tool] || step.Tool == "compare_windows" || step.Tool == "log_context":
			dataRead = true
			names := agentSources(step.Input)
			if len(names) == 0 {
				allSources = true
			}
			for _, s := range names {
				addSource(s)
			}
			for _, keys := range [][2]string{{"start_time", "end_time"}, {"baseline_start", "baseline_end"}, {"incident_start", "incident_end"}} {
				if toolString(step.Input, keys[0]) == "" || toolString(step.Input, keys[1]) == "" {
					continue
				}
				if s, e, _, err := h.agentWindowArg(step.Input, keys[0], keys[1], names); err == nil {
					addWindow(s, e)
				}
			}
			if step.Tool == "log_context" {
				if t, set, _, err := h.agentTimeArg(step.Input, "timestamp", names, false); err == nil && set {
					addWindow(t.Add(-15*time.Minute), t.Add(15*time.Minute))
				}
			}
			// Only a query that found rows is worth showing: a last probe
			// that matched nothing would leave the table empty again.
			// The step input holds what ran: the normalised query, the
			// resolved sources and the window (agentFillWindow).
			if step.Tool == "query_logs" && agentCount(step.Output, "total_count") > 0 {
				lastQuery, haveQuery = toolString(step.Input, "query"), true
				querySources, queryStart, queryEnd = names, time.Time{}, time.Time{}
				if s, e, _, err := h.agentWindowArg(step.Input, "start_time", "end_time", names); err == nil && toolString(step.Input, "start_time") != "" && toolString(step.Input, "end_time") != "" {
					queryStart, queryEnd = s, e
				}
			}
		case step.Tool == "ui_show_view":
			if _, ok := step.Input["sources"]; ok {
				modelSetSources = true
			}
			if toolString(step.Input, "relative_time") != "" || toolString(step.Input, "start_date") != "" {
				modelSetTime = true
			}
			if _, ok := step.Input["query"]; ok {
				modelSetQuery = true
			}
			emptyView = agentViewEmpty(step.Output)
		case step.Tool == "ui_set_sources":
			modelSetSources = true
			emptyView = agentViewEmpty(step.Output)
		case step.Tool == "ui_set_time":
			modelSetTime = true
			emptyView = agentViewEmpty(step.Output)
		case step.Tool == "ui_set_query" || step.Tool == "ui_add_filter" || step.Tool == "ui_clear_filters" || step.Tool == "ui_remove_filter":
			modelSetQuery = true
			emptyView = agentViewEmpty(step.Output)
		}
	}
	if !dataRead {
		return nil
	}
	// A view with a query shows that query's own sources and window, so the
	// table holds the rows the tool counted, not the query over every source
	// and window the turn touched.
	if haveQuery && !modelSetQuery {
		sources, allSources = querySources, len(querySources) == 0
		if !queryStart.IsZero() {
			start, end = queryStart, queryEnd
		}
	}
	// Tools given no source searched everything, so the view does too.
	if allSources {
		sources = nil
	}
	if start.IsZero() {
		var ok bool
		if start, end, ok = h.agentDataSpan(sources); !ok {
			start, end = time.Time{}, time.Time{}
		}
	}
	args := map[string]any{}
	if !modelSetSources {
		if sources == nil {
			args["sources"] = []any{}
		} else {
			list := make([]any, 0, len(sources))
			for _, s := range h.agentResolveSources(sources) {
				list = append(list, s)
			}
			args["sources"] = list
		}
	}
	if !start.IsZero() && (!modelSetTime || emptyView) {
		args["start_date"] = start.UTC().Format(time.RFC3339)
		args["end_date"] = end.UTC().Format(time.RFC3339)
	}
	if !modelSetQuery && haveQuery {
		args["query"] = lastQuery
	}
	if len(args) == 0 {
		return nil
	}
	return args
}

// agentResolveSources maps names to catalog names like the tools do; a
// name that resolves to nothing or several sources is kept as given.
func (h *Services) agentResolveSources(names []string) []string {
	if h.Catalog == nil {
		return names
	}
	list := h.Catalog.List()
	out := make([]string, 0, len(names))
	for _, n := range names {
		if resolved, _, err := agentResolveSource(n, list); err == nil && resolved != "" {
			n = resolved
		}
		if !agentContains(out, n) {
			out = append(out, n)
		}
	}
	return out
}

// agentViewEmpty reports whether a UI tool result says the table shows no
// rows after its search. UI commands answer {id, status, state: {...}}.
func agentViewEmpty(output any) bool {
	m, ok := output.(map[string]any)
	if !ok {
		return false
	}
	if state, ok := m["state"].(map[string]any); ok {
		m = state
	}
	return agentCount(m, "result_count") == 0
}

// agentCount reads a numeric field of a tool output; -1 when absent.
func agentCount(output any, key string) int64 {
	var v any
	switch m := output.(type) {
	case map[string]any:
		v = m[key]
	case agentObj:
		v, _ = m.Get(key)
	default:
		return -1
	}
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int:
		return int64(n)
	case int64:
		return n
	case uint64:
		return int64(n)
	}
	return -1
}

// applyAgentFinalView shows the turn's evidence in the log view (see
// agentFinalView) and records it as a step. A missing UI or a failed command
// never fails the turn.
func (h *Services) applyAgentFinalView(ctx context.Context, steps []agentStep, events agentEvents) []agentStep {
	// No LogSonic window is open (an API caller): nothing to show.
	if h.AgentUITools == nil || h.Live == nil || h.Live.countSubscribers(types.UIBridgeSourceFilter) == 0 {
		return steps
	}
	args := h.agentFinalView(steps)
	if args == nil {
		return steps
	}
	output, err := h.AgentUITools.Call(ctx, "ui_show_view", args)
	if err != nil && strings.Contains(err.Error(), "no_ui_connected") {
		// An API caller with no LogSonic window open: nothing to show.
		return steps
	}
	step := agentStep{ID: agentAutoViewID + strconv.FormatInt(time.Now().UnixNano(), 36), Tool: "ui_show_view", Input: args, Output: output}
	if err != nil {
		step.Output, step.IsError = map[string]any{"error": err.Error()}, true
	}
	events.StepStart(step.ID, step.Tool, step.Input)
	events.Step(step)
	return append(steps, step)
}
