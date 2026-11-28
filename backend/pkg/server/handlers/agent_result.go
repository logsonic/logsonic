package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

// ---------------------------------------------------------------------------
// Ordered results.

// agentKV is one field of an agentObj.
type agentKV struct {
	Key   string
	Value any
}

// agentObj is a JSON object that keeps its keys in the order they were set.
// encoding/json sorts map keys, which put total_count after the rows; a small
// model reads the head of a result, so the tools put counts, the window and
// hints first and rows last.
type agentObj []agentKV

// Set replaces key in place or appends it.
func (o *agentObj) Set(key string, value any) {
	for i := range *o {
		if (*o)[i].Key == key {
			(*o)[i].Value = value
			return
		}
	}
	*o = append(*o, agentKV{key, value})
}

// SetBefore replaces key in place, or inserts it before the first of
// before that is present (appending when none is), so a flag added late
// still reads ahead of the rows.
func (o *agentObj) SetBefore(key string, value any, before ...string) {
	if _, ok := o.Get(key); ok {
		o.Set(key, value)
		return
	}
	at := len(*o)
	for i, kv := range *o {
		if agentContains(before, kv.Key) {
			at = i
			break
		}
	}
	*o = append(*o, agentKV{})
	copy((*o)[at+1:], (*o)[at:])
	(*o)[at] = agentKV{key, value}
}

// SetAfter replaces key in place, or inserts it just after the key after
// (appending when that is absent).
func (o *agentObj) SetAfter(key string, value any, after string) {
	if _, ok := o.Get(key); ok {
		o.Set(key, value)
		return
	}
	for i, kv := range *o {
		if kv.Key == after {
			*o = append(*o, agentKV{})
			copy((*o)[i+2:], (*o)[i+1:])
			(*o)[i+1] = agentKV{key, value}
			return
		}
	}
	o.Set(key, value)
}

func (o agentObj) Get(key string) (any, bool) {
	for _, kv := range o {
		if kv.Key == key {
			return kv.Value, true
		}
	}
	return nil, false
}

func (o agentObj) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, kv := range o {
		if i > 0 {
			b.WriteByte(',')
		}
		key, _ := json.Marshal(kv.Key)
		b.Write(key)
		b.WriteByte(':')
		value, err := json.Marshal(kv.Value)
		if err != nil {
			return nil, err
		}
		b.Write(value)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// agentStepValue is the step output other code reads (the final view, the
// step summary, the stream): an ordered result decoded to plain maps. The
// model still gets the ordered encoding.
func agentStepValue(output any, encoded []byte) any {
	switch output.(type) {
	case agentObj, *agentObj:
		var plain any
		if json.Unmarshal(encoded, &plain) == nil {
			return plain
		}
	}
	return output
}

// ---------------------------------------------------------------------------
// Per-call context: the output budget and argument notes.

type agentBudgetKey struct{}
type agentNotesKey struct{}

// agentToolContext carries the turn's tool output limit, so a tool can drop
// rows itself (keeping its order and saying how many it kept) instead of
// being cut afterwards, and the notes from normalising the arguments.
func agentToolContext(ctx context.Context, budget int, notes []string) context.Context {
	ctx = context.WithValue(ctx, agentBudgetKey{}, budget)
	if len(notes) > 0 {
		ctx = context.WithValue(ctx, agentNotesKey{}, notes)
	}
	return ctx
}

func agentOutputBudget(ctx context.Context) int {
	if n, ok := ctx.Value(agentBudgetKey{}).(int); ok && n > 0 {
		return n
	}
	return agentToolOutputKB * 1024
}

func agentContextNotes(ctx context.Context) []string {
	notes, _ := ctx.Value(agentNotesKey{}).([]string)
	return notes
}

// agentSetNotes adds the argument notes (from the call's normalisation and
// the tool's own parsing) without repeating one.
func agentSetNotes(ctx context.Context, o *agentObj, more ...string) {
	var notes []string
	seen := map[string]bool{}
	for _, n := range append(append([]string(nil), agentContextNotes(ctx)...), more...) {
		if n != "" && !seen[n] {
			seen[n] = true
			notes = append(notes, n)
		}
	}
	// A rewritten query is shown with the summary, so the model and the
	// user see what actually ran.
	if query, note := agentQueryNote(ctx); note != "" {
		o.Set("query", query)
		o.Set("query_note", note)
	}
	if len(notes) > 0 {
		o.Set("notes", notes)
	}
}

func agentEncodedLen(v any) int {
	b, err := json.Marshal(v)
	if err != nil {
		return 0
	}
	return len(b)
}

// agentFit drops the last items of the lists under keys, largest list
// first, until o encodes within budget. It returns how many items each cut
// list kept and sets truncated (callers place truncated:false in their
// summary, so it stays there) and truncated_note just after it; the caller's
// own counts (returned) are updated by the caller. Lists may be any slice
// type.
func agentFit(o *agentObj, budget int, keys ...string) map[string]int {
	kept := map[string]int{}
	if agentEncodedLen(*o) <= budget {
		return kept
	}
	totals := map[string]int{}
	var notes []string
	for range keys {
		best, bestSize := "", 0
		for _, k := range keys {
			v, ok := o.Get(k)
			if !ok || v == nil {
				continue
			}
			rv := reflect.ValueOf(v)
			if rv.Kind() != reflect.Slice || rv.Len() == 0 {
				continue
			}
			if size := agentEncodedLen(v); size > bestSize {
				best, bestSize = k, size
			}
		}
		if best == "" {
			break
		}
		v, _ := o.Get(best)
		full := reflect.ValueOf(v)
		if _, ok := totals[best]; !ok {
			totals[best] = full.Len()
		}
		// Leave room for the note added below.
		fits := func(n int) bool {
			o.Set(best, full.Slice(0, n).Interface())
			return agentEncodedLen(*o)+200 <= budget
		}
		lo, hi := 0, full.Len()-1
		for lo < hi {
			mid := (lo + hi + 1) / 2
			if fits(mid) {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		o.Set(best, full.Slice(0, lo).Interface())
		kept[best] = lo
		if lo > 0 || agentEncodedLen(*o)+200 <= budget {
			break
		}
	}
	for _, k := range keys {
		if n, ok := kept[k]; ok {
			notes = append(notes, fmt.Sprintf("%s: showing %d of %d", k, n, totals[k]))
		}
	}
	if len(notes) > 0 {
		o.SetBefore("truncated", true, keys...)
		o.SetAfter("truncated_note", strings.Join(notes, "; ")+fmt.Sprintf(" to fit the %d KiB tool output limit; narrow the query or window for the rest.", max(1, budget/1024)), "truncated")
		// The flags added above can push it over again.
		for agentEncodedLen(*o) > budget {
			cut := false
			for _, k := range keys {
				if v, ok := o.Get(k); ok {
					if rv := reflect.ValueOf(v); rv.Kind() == reflect.Slice && rv.Len() > 0 && kept[k] > 0 {
						kept[k]--
						o.Set(k, rv.Slice(0, kept[k]).Interface())
						cut = true
						break
					}
				}
			}
			if !cut {
				break
			}
		}
	}
	return kept
}

// ---------------------------------------------------------------------------
// Compact rows.

// agentRowValueChars clips long values (stack traces, payloads) so a few
// rows cannot fill a small model's context; the marker says how much is cut.
const agentRowValueChars = 300

var (
	agentRowLevelKeys   = []string{"level", "severity", "loglevel", "log_level", "lvl"}
	agentRowMessageKeys = []string{"message", "msg", "log", "event", "text"}
	// Index bookkeeping the model has no use for.
	agentRowDropKeys = map[string]bool{"_id": true, "_seq": true, "_all": true, "_parse_status": true, "_parse_pattern": true}
)

func agentClipValue(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + fmt.Sprintf("… [%d more bytes]", len(s)-cut)
}

func agentRowValue(v any) any {
	switch x := v.(type) {
	case string:
		return agentClipValue(x, agentRowValueChars)
	case time.Time:
		return x.UTC().Format(time.RFC3339Nano)
	case nil, bool, float64, float32, int, int64, int32, uint64, json.Number:
		return v
	}
	b, err := json.Marshal(v)
	if err != nil {
		return agentClipValue(fmt.Sprint(v), agentRowValueChars)
	}
	if len(b) > agentRowValueChars {
		return agentClipValue(string(b), agentRowValueChars)
	}
	return v
}

// agentCompactRow orders a row as timestamp, source, level, message, then
// the other fields by name. _raw is dropped when the row has parsed fields
// (it repeats them); an unparsed line keeps it as its only text.
func agentCompactRow(row map[string]interface{}) agentObj {
	out := make(agentObj, 0, len(row))
	used := map[string]bool{}
	add := func(k string) {
		if v, ok := row[k]; ok && !used[k] {
			used[k] = true
			out = append(out, agentKV{k, agentRowValue(v)})
		}
	}
	// A folded multi-line event (a stack trace) keeps _raw: its parsed
	// message may hold only the first line.
	raw, _ := row["_raw"].(string)
	parsed := !strings.Contains(raw, "\n")
	if parsed {
		parsed = false
		for k := range row {
			if k != "timestamp" && !strings.HasPrefix(k, "_") {
				parsed = true
				break
			}
		}
	}
	add("timestamp")
	add("_src")
	for _, k := range agentRowLevelKeys {
		add(k)
	}
	for _, k := range agentRowMessageKeys {
		add(k)
	}
	rest := make([]string, 0, len(row))
	for k := range row {
		if used[k] || agentRowDropKeys[k] || (k == "_raw" && parsed) {
			continue
		}
		rest = append(rest, k)
	}
	sort.Strings(rest)
	for _, k := range rest {
		add(k)
	}
	return out
}

func agentCompactRows(rows []map[string]interface{}) []agentObj {
	out := make([]agentObj, 0, len(rows))
	for _, row := range rows {
		out = append(out, agentCompactRow(row))
	}
	return out
}

// ---------------------------------------------------------------------------
// Actionable feedback.

const agentQueryExamples = `level:ERROR, +level:ERROR -service:api, message:"connection timeout", trace_id:"order-018"`

// agentQueryError explains a query Bleve rejected, with examples a model
// can copy. Other errors pass through.
func agentQueryError(err error) error {
	if err == nil || !strings.Contains(err.Error(), "invalid query") {
		return err
	}
	return fmt.Errorf("%v. The query uses Bleve syntax: field:value terms, + for must and - for must not, double quotes around phrases and hyphenated IDs, no AND/OR operators or = signs. Examples: %s; an empty query matches all rows", err, agentQueryExamples)
}

// agentUnquotedHyphen finds a hyphenated value outside quotes, which Bleve
// splits into words that each match broadly.
var agentUnquotedHyphen = regexp.MustCompile(`(?:^|[\s(+-])(?:([A-Za-z0-9_.@]+):)?([A-Za-z0-9_.]+-[A-Za-z0-9_.-]*[A-Za-z0-9_.])`)

func agentHyphenHint(query string) string {
	// Drop quoted phrases first; their hyphens are fine.
	stripped := regexp.MustCompile(`"(?:[^"\\]|\\.)*"`).ReplaceAllString(query, `""`)
	m := agentUnquotedHyphen.FindStringSubmatch(stripped)
	if m == nil {
		return ""
	}
	field := m[1]
	if field == "" {
		field = "message"
	}
	return fmt.Sprintf(` Quote hyphenated values: %s:"%s".`, field, m[2])
}

// agentZeroHint explains an empty result in one or two sentences: the
// window and sources searched against the data's span, whether the same
// window without the query has rows, and the quoting rule.
func (h *Services) agentZeroHint(ctx context.Context, query string, sources []string, start, end time.Time) string {
	var b strings.Builder
	fmt.Fprintf(&b, "No rows matched between %s and %s", start.UTC().Format(time.RFC3339), end.UTC().Format(time.RFC3339))
	if len(sources) > 0 {
		fmt.Fprintf(&b, " in source %s", strings.Join(sources, ", "))
	}
	b.WriteString(".")
	if first, last, ok := h.agentDataSpan(sources); ok {
		last = last.Add(-time.Second)
		if end.Before(first) || start.After(last) {
			fmt.Fprintf(&b, " That window misses the data, which spans %s to %s; search inside it.", first.Format(time.RFC3339), last.Format(time.RFC3339))
		} else {
			fmt.Fprintf(&b, " The data spans %s to %s.", first.Format(time.RFC3339), last.Format(time.RFC3339))
		}
	}
	if query != "" {
		if n, err := h.agentTotal(ctx, "", sources, start, end); err == nil && n > 0 {
			fmt.Fprintf(&b, " Without the query the same window has %d rows, so the query is too narrow or misspelled.", n)
		}
		b.WriteString(agentHyphenHint(query))
	}
	return b.String()
}
