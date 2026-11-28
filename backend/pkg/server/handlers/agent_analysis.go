package handlers

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"logsonic/pkg/storage"
	"logsonic/pkg/types"
)

func agentSchema(properties map[string]any, required ...string) map[string]any {
	schema := map[string]any{"type": "object", "properties": properties}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

var (
	agentStringProp = map[string]any{"type": "string"}
	agentIntProp    = map[string]any{"type": "integer"}
	agentTimeProp   = map[string]any{"type": "string", "description": "UTC time, for example 2026-10-28T10:15:00Z; 2026-10-28 10:15 or a date also work"}
	agentQueryProp  = map[string]any{"type": "string", "description": `Bleve query, for example level:ERROR or trace_id:"order-018"; empty matches all rows`}
	agentSourceProp = map[string]any{"type": "string", "description": "Source name from list_sources (a unique prefix works); comma-separate several; empty searches all"}
)

// Tool descriptions say when to use the tool in the first sentence, because
// the compact profile keeps only that sentence (agentFirstSentence).
var agentToolSchemas = []map[string]any{
	{"name": "ingest_local", "description": "Import a log file or folder the user names, for example ~/logs/app.log. Credential locations are refused; at most 16 files per folder and 64 MiB per file.", "input_schema": agentSchema(map[string]any{"path": agentStringProp}, "path")},
	{"name": "ingest_remote", "description": "Import a public HTTPS log file the user names (up to 16 MiB).", "input_schema": agentSchema(map[string]any{"url": agentStringProp}, "url")},
	{"name": "ingest_cloudwatch", "description": "Import up to 1000 CloudWatch events from a log group the user names. Needs the AWS CLI profile and region the user gave.", "input_schema": agentSchema(map[string]any{"profile": agentStringProp, "region": agentStringProp, "log_group": agentStringProp, "start_time_ms": agentIntProp, "end_time_ms": agentIntProp}, "profile", "region", "log_group")},
	{"name": "list_sources", "description": "List indexed sources with row counts and time spans; call it first for exact source names and dates.", "input_schema": agentSchema(map[string]any{})},
	{"name": "log_histogram", "description": "Count matching events over time to see when errors or activity spike, for example query level:ERROR. Returns the peak and busiest span first, then at most 48 buckets.", "input_schema": agentSchema(map[string]any{"query": agentQueryProp, "source": agentSourceProp, "start_time": agentTimeProp, "end_time": agentTimeProp})},
	{"name": "facet_logs", "description": `Show the top values of fields such as level, service, host or status for matching rows, to see what dominates a slice. Example: fields ["level","service"]; top sets values per field.`, "input_schema": agentSchema(map[string]any{"query": agentQueryProp, "source": agentSourceProp, "start_time": agentTimeProp, "end_time": agentTimeProp, "fields": map[string]any{"type": "array", "items": agentStringProp}, "top": agentIntProp})},
	{"name": "compare_windows", "description": "Compare an incident window with a baseline window to see what changed: totals, rates, levels and sources. Omit both baseline times to use the equal-length window just before the incident.", "input_schema": agentSchema(map[string]any{"query": agentQueryProp, "source": agentSourceProp, "baseline_start": agentTimeProp, "baseline_end": agentTimeProp, "incident_start": agentTimeProp, "incident_end": agentTimeProp}, "baseline_start", "baseline_end", "incident_start", "incident_end")},
	{"name": "query_logs", "description": `Fetch matching log rows, newest first, with the exact total_count; quote hyphenated IDs, for example trace_id:"order-018". Default 20 rows, max 100.`, "input_schema": agentSchema(map[string]any{"query": agentQueryProp, "source": agentSourceProp, "limit": agentIntProp, "start_time": agentTimeProp, "end_time": agentTimeProp})},
	{"name": "log_context", "description": "Show the rows just before and after one event's timestamp, oldest first, with the nearest row marked _anchor. Window 60 s each side by default.", "input_schema": agentSchema(map[string]any{"timestamp": agentTimeProp, "source": agentSourceProp, "query": agentQueryProp, "before_seconds": agentIntProp, "after_seconds": agentIntProp, "limit": agentIntProp}, "timestamp")},
	{"name": "log_patterns", "description": `Group every matching row into message templates to find rare or unusual events; use it first for open-ended "find problems" requests. sort=rare (default) finds needles, count shows the bulk, onset the newest.`, "input_schema": agentSchema(map[string]any{"query": agentQueryProp, "source": agentSourceProp, "start_time": agentTimeProp, "end_time": agentTimeProp, "sort": map[string]any{"type": "string", "enum": []string{"rare", "count", "onset"}}, "limit": agentIntProp, "max_rows": agentIntProp})},
	{"name": "save_view", "description": "Save a confirmed finding as a named view the operator can reopen, with the query, sources and fixed window that return its evidence rows. The result confirms how many rows it shows.", "input_schema": agentSchema(map[string]any{"name": agentStringProp, "description": agentStringProp, "query": agentQueryProp, "source": agentSourceProp, "start_time": agentTimeProp, "end_time": agentTimeProp, "columns": map[string]any{"type": "array", "items": agentStringProp}, "highlight_field": agentStringProp, "highlight_value": agentStringProp}, "name", "query", "start_time", "end_time")},
	{"name": "analyze_logs", "description": "Rough summary of only the newest 200 matching rows, a sample and not totals; use log_histogram or facet_logs instead whenever they can answer.", "input_schema": agentSchema(map[string]any{"query": agentQueryProp, "source": agentSourceProp, "start_time": agentTimeProp, "end_time": agentTimeProp})},
}

func agentQueryText(in map[string]any) (string, error) {
	query := toolString(in, "query")
	if len(query) > 512 {
		return "", errors.New("query too long (at most 512 characters); narrow it to a few field:value terms")
	}
	return query, nil
}

// agentSearchArgs reads the query, sources and window most read tools take.
func (h *Services) agentSearchArgs(in map[string]any) (query string, sources []string, start, end time.Time, notes []string, err error) {
	if query, err = agentQueryText(in); err != nil {
		return
	}
	var sourceNotes []string
	if sources, sourceNotes, err = h.agentSourceArg(in); err != nil {
		return
	}
	if start, end, notes, err = h.agentWindowArg(in, "start_time", "end_time", sources); err != nil {
		return
	}
	notes = append(sourceNotes, notes...)
	return
}

func agentWindowObj(start, end time.Time) agentObj {
	return agentObj{{"start", agentFormatTime(start)}, {"end", agentFormatTime(end)}}
}

func (h *Services) agentTotal(ctx context.Context, query string, sources []string, start, end time.Time) (int, error) {
	page, err := h.storage.SearchPage(ctx, storage.SearchOptions{Query: query, StartDate: start, EndDate: end, Sources: sources, Limit: 1, SortBy: "timestamp", SortOrder: "desc", SkipDistribution: true})
	if err != nil {
		return 0, agentQueryError(err)
	}
	return page.TotalCount, nil
}

type agentFacetValue struct {
	Value string `json:"value"`
	Count int    `json:"count"`
}

type agentFacetField struct {
	Field           string            `json:"field"`
	Distinct        int               `json:"distinct"`
	HighCardinality bool              `json:"high_cardinality,omitempty"`
	Top             []agentFacetValue `json:"top,omitempty"`
}

const agentFacetMaxFields = 30

// compactFacets keeps the requested fields (all when none) and top values
// per field. more is how many matching fields were left out.
func compactFacets(facets *types.FacetsResponse, only []string, top int) (out []agentFacetField, more int) {
	wanted := map[string]bool{}
	for _, f := range only {
		wanted[strings.ToLower(f)] = true
	}
	out = []agentFacetField{}
	for _, field := range facets.Fields {
		if len(wanted) > 0 && !wanted[strings.ToLower(field.Name)] {
			continue
		}
		if len(out) >= agentFacetMaxFields {
			more++
			continue
		}
		item := agentFacetField{Field: field.Name, Distinct: field.Distinct, HighCardinality: field.HighCardinality}
		for i, v := range field.Values {
			if i >= top {
				break
			}
			item.Top = append(item.Top, agentFacetValue{agentClipValue(v.Value, 120), v.Count})
		}
		out = append(out, item)
	}
	return out, more
}

func (h *Services) agentFacets(ctx context.Context, in map[string]any) (any, error) {
	ctx, in = h.agentPrepareQuery(ctx, in)
	query, sources, start, end, notes, err := h.agentSearchArgs(in)
	if err != nil {
		return nil, err
	}
	var fields []string
	switch raw := in["fields"].(type) {
	case []any:
		for _, f := range raw {
			if s, ok := f.(string); ok && strings.TrimSpace(s) != "" {
				fields = append(fields, strings.TrimSpace(s))
			}
		}
	case string:
		for _, s := range strings.Split(raw, ",") {
			if s = strings.TrimSpace(s); s != "" {
				fields = append(fields, s)
			}
		}
	}
	top, topNote := agentIntArg(in, "top", 8, 1, storage.MaxFacetValues)
	facets, err := h.storage.Facets(ctx, storage.SearchOptions{Query: query, StartDate: start, EndDate: end, Sources: sources, SortBy: "timestamp", SortOrder: "desc"})
	if err != nil {
		return nil, agentQueryError(err)
	}
	total, err := h.agentTotal(ctx, query, sources, start, end)
	if err != nil {
		return nil, err
	}
	// Field names the rows do not have: say which exist instead of
	// returning an empty list.
	var unknown, available []string
	if total > 0 && len(fields) > 0 {
		have := map[string]bool{}
		for _, f := range facets.Fields {
			have[strings.ToLower(f.Name)] = true
			available = append(available, f.Name)
		}
		for _, f := range fields {
			if !have[strings.ToLower(f)] {
				unknown = append(unknown, f)
			}
		}
		if len(unknown) == len(fields) {
			return nil, fmt.Errorf("unknown field %s; fields in these rows: %s", strings.Join(unknown, ", "), agentNameList(available))
		}
	}
	list, more := compactFacets(facets, fields, top)
	note := "Counts are exact over computed_over rows."
	if facets.Sampled {
		note = "Counts cover only the newest computed_over rows; total_count is exact."
	}
	out := agentObj{{"total_count", total}, {"computed_over", facets.ComputedOver}, {"sampled", facets.Sampled}, {"truncated", false}, {"window", agentWindowObj(start, end)}, {"note", note}}
	if topNote != "" {
		notes = append(notes, topNote)
	}
	agentSetNotes(ctx, &out, notes...)
	if len(unknown) > 0 {
		out.Set("unknown_fields", unknown)
		out.Set("available_fields", agentNameList(available))
	}
	if more > 0 {
		out.Set("fields_omitted", more)
	}
	if total == 0 {
		out.Set("hint", h.agentZeroHint(ctx, query, sources, start, end))
	}
	out.Set("fields", list)
	agentFit(&out, agentOutputBudget(ctx), "fields")
	return out, nil
}

type agentBucket struct {
	Start    string         `json:"start"`
	End      string         `json:"end"`
	Count    int            `json:"count"`
	BySource map[string]int `json:"by_source,omitempty"`
}

// agentHistogramBuckets bounds the bucket list. Adjacent buckets are merged,
// so counts stay exact; only the resolution drops.
const agentHistogramBuckets = 48

func agentMergeBuckets(buckets []agentBucket, k int) []agentBucket {
	if k <= 1 {
		return buckets
	}
	out := make([]agentBucket, 0, (len(buckets)+k-1)/k)
	for i := 0; i < len(buckets); i += k {
		group := buckets[i:min(i+k, len(buckets))]
		merged := agentBucket{Start: group[0].Start, End: group[len(group)-1].End}
		for _, b := range group {
			merged.Count += b.Count
			for s, n := range b.BySource {
				if merged.BySource == nil {
					merged.BySource = map[string]int{}
				}
				merged.BySource[s] += n
			}
		}
		out = append(out, merged)
	}
	return out
}

func (h *Services) agentHistogram(ctx context.Context, in map[string]any) (any, error) {
	ctx, in = h.agentPrepareQuery(ctx, in)
	query, sources, start, end, notes, err := h.agentSearchArgs(in)
	if err != nil {
		return nil, err
	}
	split := sources
	// Storage splits buckets by source only for an explicit source list, so
	// name every catalogued source when there are few enough to scan.
	if len(split) == 0 && h.Catalog != nil {
		if list := h.Catalog.List(); len(list) > 1 && len(list) <= 12 {
			for _, s := range list {
				split = append(split, s.Name)
			}
		}
	}
	page, err := h.storage.SearchPage(ctx, storage.SearchOptions{Query: query, StartDate: start, EndDate: end, Sources: split, Limit: 1, SortBy: "timestamp", SortOrder: "desc"})
	if err != nil {
		return nil, agentQueryError(err)
	}
	buckets := make([]agentBucket, 0, len(page.Distribution))
	for _, b := range page.Distribution {
		item := agentBucket{Start: b.StartTime.UTC().Format(time.RFC3339), End: b.EndTime.UTC().Format(time.RFC3339), Count: b.Count}
		if b.Count > 0 && len(b.SourceCounts) > 0 {
			item.BySource = b.SourceCounts
		}
		buckets = append(buckets, item)
		if len(buckets) >= 240 {
			break
		}
	}
	// Leading and trailing empty buckets carry no information; trim them so
	// a wide window does not bury the active span.
	for len(buckets) > 0 && buckets[0].Count == 0 {
		buckets = buckets[1:]
	}
	for len(buckets) > 0 && buckets[len(buckets)-1].Count == 0 {
		buckets = buckets[:len(buckets)-1]
	}
	out := agentObj{{"total_count", page.TotalCount}}
	if len(buckets) == 0 {
		out.Set("window", agentWindowObj(start, end))
		agentSetNotes(ctx, &out, notes...)
		out.Set("hint", h.agentZeroHint(ctx, query, sources, start, end))
		out.Set("buckets", buckets)
		return out, nil
	}
	// The peak comes from the finest buckets, before any merge.
	peak := buckets[0]
	active := 0
	for _, b := range buckets {
		if b.Count > peak.Count {
			peak = b
		}
		if b.Count > 0 {
			active++
		}
	}
	width := func(list []agentBucket) int {
		e, _ := time.Parse(time.RFC3339, list[0].End)
		s, _ := time.Parse(time.RFC3339, list[0].Start)
		return int(e.Sub(s).Seconds())
	}
	fine := width(buckets)
	merged := agentMergeBuckets(buckets, (len(buckets)+agentHistogramBuckets-1)/agentHistogramBuckets)
	out.Set("peak", peak)
	out.Set("first_active", buckets[0].Start)
	out.Set("last_active", buckets[len(buckets)-1].End)
	out.Set("active_buckets", fmt.Sprintf("%d of %d buckets of %d s have events", active, len(buckets), fine))
	out.Set("window", agentWindowObj(start, end))
	agentSetNotes(ctx, &out, notes...)
	out.Set("bucket_seconds", width(merged))
	out.Set("buckets", merged)
	// Too large for the output limit: drop the per-source split, then halve
	// the resolution, so the whole span stays visible with exact counts.
	budget := agentOutputBudget(ctx)
	for agentEncodedLen(out) > budget {
		stripped := false
		for i := range merged {
			if merged[i].BySource != nil {
				merged[i].BySource, stripped = nil, true
			}
		}
		if !stripped {
			if len(merged) <= 6 {
				break
			}
			merged = agentMergeBuckets(merged, 2)
		}
		out.Set("bucket_seconds", width(merged))
		out.Set("buckets", merged)
	}
	if len(merged) < len(buckets) {
		out.SetBefore("note", fmt.Sprintf("Buckets merged from %d of %d s to %d of %d s; peak is from the finer buckets. Narrow the window for more detail.", len(buckets), fine, len(merged), width(merged)), "window")
	}
	return out, nil
}

// agentContext returns the rows nearest a moment. It reads the rows before
// the timestamp newest first and the rows from it oldest first, so with a
// busy window it keeps the rows closest to the event, not the oldest ones.
func (h *Services) agentContext(ctx context.Context, in map[string]any) (any, error) {
	ctx, in = h.agentPrepareQuery(ctx, in)
	query, err := agentQueryText(in)
	if err != nil {
		return nil, err
	}
	sources, notes, err := h.agentSourceArg(in)
	if err != nil {
		return nil, err
	}
	at, set, note, err := h.agentTimeArg(in, "timestamp", sources, false)
	if err != nil {
		return nil, err
	}
	if !set {
		return nil, fmt.Errorf("timestamp is required, for example %s (take it from a query_logs row)", agentTimeExample)
	}
	if note != "" {
		notes = append(notes, note)
	}
	before := time.Duration(agentInt(in, "before_seconds", 60, 0, 900)) * time.Second
	after := time.Duration(agentInt(in, "after_seconds", 60, 0, 900)) * time.Second
	limit := agentInt(in, "limit", 30, 1, 60)
	start, end := at.Add(-before), at.Add(after)
	opts := storage.SearchOptions{Query: query, Sources: sources, Limit: limit, SortBy: "timestamp", SkipDistribution: true}
	var beforeRows []map[string]interface{}
	beforeTotal := 0
	if before > 0 {
		o := opts
		o.StartDate, o.EndDate, o.SortOrder = start, at.Add(-time.Nanosecond), "desc"
		page, err := h.storage.SearchPage(ctx, o)
		if err != nil {
			return nil, agentQueryError(err)
		}
		beforeRows, beforeTotal = page.Logs, page.TotalCount
	}
	o := opts
	o.StartDate, o.EndDate, o.SortOrder = at, end, "asc"
	page, err := h.storage.SearchPage(ctx, o)
	if err != nil {
		return nil, agentQueryError(err)
	}
	afterRows, afterTotal := page.Logs, page.TotalCount
	// Half the limit on each side; a side with fewer rows gives the rest to
	// the other.
	nb := min(len(beforeRows), max(limit/2, limit-len(afterRows)))
	na := min(len(afterRows), limit-nb)
	rows := make([]map[string]interface{}, 0, nb+na)
	for i := nb - 1; i >= 0; i-- {
		rows = append(rows, beforeRows[i])
	}
	rows = append(rows, afterRows[:na]...)
	compact := agentCompactRows(rows)
	// The anchor is the row nearest the timestamp: the model's timestamp is
	// often less precise than the rows'.
	anchor, best := -1, time.Duration(-1)
	for i, row := range rows {
		ts, ok := row["timestamp"].(time.Time)
		if !ok {
			continue
		}
		d := ts.Sub(at)
		if d < 0 {
			d = -d
		}
		if best < 0 || d < best {
			anchor, best = i, d
		}
	}
	if anchor >= 0 {
		compact[anchor] = append(agentObj{{"_anchor", true}}, compact[anchor]...)
	}
	total := beforeTotal + afterTotal
	out := agentObj{{"timestamp", agentFormatTime(at)}, {"total_count", total}, {"before_total", beforeTotal}, {"after_total", afterTotal}, {"returned", len(compact)}, {"truncated", len(compact) < total}, {"window", agentWindowObj(start, end)}}
	agentSetNotes(ctx, &out, notes...)
	if total == 0 {
		out.Set("hint", h.agentZeroHint(ctx, query, sources, start, end))
	} else if len(compact) < total && agentEncodedLen(append(out, agentKV{"logs", compact})) <= agentOutputBudget(ctx) {
		out.Set("note", fmt.Sprintf("Showing the %d rows nearest the timestamp of %d in the window; add a query or shrink before_seconds/after_seconds for others.", len(compact), total))
	}
	out.Set("logs", compact)
	// Over the output limit: drop the rows farthest from the anchor.
	budget := agentOutputBudget(ctx)
	if agentEncodedLen(out) > budget {
		lo, hi := 0, len(compact)
		for hi > lo && agentEncodedLen(out)+200 > budget {
			if anchor < 0 || anchor-lo > hi-1-anchor {
				lo++
			} else {
				hi--
			}
			out.Set("logs", compact[lo:hi])
		}
		out.Set("returned", hi-lo)
		out.Set("truncated", true)
		out.SetBefore("note", fmt.Sprintf("Showing the %d rows nearest the timestamp of %d in the window (cut to fit the %d KiB tool output limit); add a query or shrink before_seconds/after_seconds for others.", hi-lo, total, max(1, budget/1024)), "logs")
		for agentEncodedLen(out) > budget && hi-lo > 0 {
			if anchor < 0 || anchor-lo > hi-1-anchor {
				lo++
			} else {
				hi--
			}
			out.Set("logs", compact[lo:hi])
			out.Set("returned", hi-lo)
		}
	}
	return out, nil
}

type agentWindowSummary struct {
	Start         string         `json:"start"`
	End           string         `json:"end"`
	TotalCount    int            `json:"total_count"`
	PerMinute     float64        `json:"per_minute"`
	ComputedOver  int            `json:"computed_over"`
	Sampled       bool           `json:"sampled"`
	ByLevel       map[string]int `json:"by_level"`
	BySource      map[string]int `json:"by_source"`
	levelFieldSet bool
}

func (h *Services) agentWindow(ctx context.Context, query string, sources []string, start, end time.Time) (agentWindowSummary, error) {
	summary := agentWindowSummary{Start: start.UTC().Format(time.RFC3339), End: end.UTC().Format(time.RFC3339), ByLevel: map[string]int{}, BySource: map[string]int{}}
	total, err := h.agentTotal(ctx, query, sources, start, end)
	if err != nil {
		return summary, err
	}
	summary.TotalCount = total
	if minutes := end.Sub(start).Minutes(); minutes > 0 {
		summary.PerMinute = float64(int(float64(total)/minutes*100+0.5)) / 100
	}
	facets, err := h.storage.Facets(ctx, storage.SearchOptions{Query: query, StartDate: start, EndDate: end, Sources: sources, SortBy: "timestamp", SortOrder: "desc"})
	if err != nil {
		return summary, agentQueryError(err)
	}
	summary.ComputedOver, summary.Sampled = facets.ComputedOver, facets.Sampled
	for _, field := range facets.Fields {
		target := map[string]int(nil)
		switch strings.ToLower(field.Name) {
		case "level", "severity", "loglevel", "log_level":
			if summary.levelFieldSet {
				continue
			}
			summary.levelFieldSet = true
			target = summary.ByLevel
		case "_src":
			target = summary.BySource
		default:
			continue
		}
		for _, v := range field.Values {
			target[v.Value] = v.Count
		}
	}
	return summary, nil
}

// countDeltas lists every key of both windows, the largest change first.
func countDeltas(baseline, incident map[string]int) []agentObj {
	keys := make([]string, 0, len(baseline)+len(incident))
	for k := range baseline {
		keys = append(keys, k)
	}
	for k := range incident {
		if _, ok := baseline[k]; !ok {
			keys = append(keys, k)
		}
	}
	abs := func(n int) int {
		if n < 0 {
			return -n
		}
		return n
	}
	sort.Slice(keys, func(i, j int) bool {
		a, b := abs(incident[keys[i]]-baseline[keys[i]]), abs(incident[keys[j]]-baseline[keys[j]])
		if a != b {
			return a > b
		}
		return keys[i] < keys[j]
	})
	if len(keys) > 20 {
		keys = keys[:20]
	}
	out := make([]agentObj, 0, len(keys))
	for _, k := range keys {
		out = append(out, agentObj{{"key", k}, {"baseline", baseline[k]}, {"incident", incident[k]}, {"change", incident[k] - baseline[k]}})
	}
	return out
}

func (h *Services) agentCompareWindows(ctx context.Context, in map[string]any) (any, error) {
	ctx, in = h.agentPrepareQuery(ctx, in)
	query, err := agentQueryText(in)
	if err != nil {
		return nil, err
	}
	sources, notes, err := h.agentSourceArg(in)
	if err != nil {
		return nil, err
	}
	present := func(key string) bool { return toolString(in, key) != "" }
	if !present("incident_start") || !present("incident_end") {
		return nil, fmt.Errorf("incident_start and incident_end are required, for example incident_start %s and incident_end 2026-10-28T10:30:00Z; baseline_start/baseline_end may be omitted", agentTimeExample)
	}
	if present("baseline_start") != present("baseline_end") {
		return nil, errors.New("give both baseline_start and baseline_end, or neither to use the equal-length window just before the incident")
	}
	incStart, incEnd, incNotes, err := h.agentWindowArg(in, "incident_start", "incident_end", sources)
	if err != nil {
		return nil, err
	}
	notes = append(notes, incNotes...)
	if !incEnd.After(incStart) {
		return nil, errors.New("incident_end must be after incident_start")
	}
	baseStart, baseEnd, defaulted := incStart.Add(-incEnd.Sub(incStart)), incStart, true
	if present("baseline_start") {
		var baseNotes []string
		if baseStart, baseEnd, baseNotes, err = h.agentWindowArg(in, "baseline_start", "baseline_end", sources); err != nil {
			return nil, err
		}
		defaulted = false
		for _, n := range baseNotes {
			if !agentContains(notes, n) {
				notes = append(notes, n)
			}
		}
	}
	windows := [2]agentWindowSummary{}
	for i, w := range [][2]time.Time{{baseStart, baseEnd}, {incStart, incEnd}} {
		// Storage treats the end bound as inclusive. Windows are half-open so
		// a baseline ending where the incident starts does not count the
		// boundary events twice.
		queryEnd := w[1]
		if w[1].After(w[0]) {
			queryEnd = w[1].Add(-time.Nanosecond)
		}
		if windows[i], err = h.agentWindow(ctx, query, sources, w[0], queryEnd); err != nil {
			return nil, err
		}
		windows[i].End = w[1].UTC().Format(time.RFC3339)
	}
	baseline, incident := windows[0], windows[1]
	rateRatio := any(nil)
	if baseline.PerMinute > 0 {
		rateRatio = float64(int(incident.PerMinute/baseline.PerMinute*100+0.5)) / 100
	}
	note := "Totals and rates are exact; each window includes its start and excludes its end."
	if baseline.Sampled || incident.Sampled {
		note += " Level and source counts in a sampled window cover only its newest computed_over rows."
	}
	out := agentObj{{"total_change", incident.TotalCount - baseline.TotalCount}, {"rate_ratio", rateRatio}, {"truncated", false}}
	if defaulted {
		out.Set("baseline_defaulted", true)
		notes = append(notes, fmt.Sprintf("baseline defaulted to the %s just before the incident, %s to %s", incEnd.Sub(incStart), baseline.Start, baseline.End))
	}
	out.Set("note", note)
	agentSetNotes(ctx, &out, notes...)
	out.Set("baseline", baseline)
	out.Set("incident", incident)
	out.Set("level_changes", countDeltas(baseline.ByLevel, incident.ByLevel))
	out.Set("source_changes", countDeltas(baseline.BySource, incident.BySource))
	agentFit(&out, agentOutputBudget(ctx), "level_changes", "source_changes")
	return out, nil
}
