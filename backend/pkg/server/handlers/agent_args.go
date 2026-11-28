package handlers

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"logsonic/pkg/types"
)

// Lenient argument parsing. Small models send numbers as strings, times
// without a zone or as "2026-10-28 10:15", and source names without their
// extension. Each helper accepts those forms, and when it cannot, says
// what to send with an example, so the model can fix the call.

const agentTimeExample = "2026-10-28T10:15:00Z"

// agentNumber reads a JSON number, or a string holding one.
func agentNumber(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	}
	return 0, false
}

// agentIntArg reads an integer argument clamped to [lo, hi]; def when absent
// or unreadable. note says when the value was changed.
func agentIntArg(in map[string]any, key string, def, lo, hi int) (int, string) {
	raw, ok := in[key]
	if !ok || raw == nil || raw == "" {
		return def, ""
	}
	f, ok := agentNumber(raw)
	if !ok {
		return def, fmt.Sprintf("%s %q is not a number; used %d", key, fmt.Sprint(raw), def)
	}
	n := int(f)
	switch {
	case n < lo:
		return lo, fmt.Sprintf("%s raised to the minimum %d", key, lo)
	case n > hi:
		return hi, fmt.Sprintf("%s capped at %d", key, hi)
	}
	return n, ""
}

func agentInt(in map[string]any, key string, def, lo, hi int) int {
	n, _ := agentIntArg(in, key, def, lo, hi)
	return n
}

// agentBoolArg reads a boolean, also "true"/"false"/"yes"/"no"/1/0.
func agentBoolArg(in map[string]any, key string, def bool) bool {
	switch x := in[key].(type) {
	case bool:
		return x
	case string:
		switch strings.ToLower(strings.TrimSpace(x)) {
		case "true", "yes", "1", "on":
			return true
		case "false", "no", "0", "off":
			return false
		}
	case float64:
		return x != 0
	}
	return def
}

var (
	agentClockOnly = regexp.MustCompile(`^(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?$`)
	// A date alone, also YYYY/MM/DD and the compact YYYYMMDD.
	agentDateOnly = regexp.MustCompile(`^(?:\d{4}[-/]\d{2}[-/]\d{2}|\d{8})$`)
	agentDigits   = regexp.MustCompile(`^\d+(?:\.\d+)?$`)
	agentAllDigit = regexp.MustCompile(`^\d+$`)
	agentZoned    = []string{
		time.RFC3339Nano,
		"2006-01-02 15:04:05.999999999Z07:00",
		"2006-01-02T15:04Z07:00",
		"2006-01-02 15:04Z07:00",
		"2006-01-02T15:04:05.999999999Z0700",
		"2006-01-02 15:04:05.999999999Z0700",
	}
	// Read as UTC.
	agentZoneless = []string{
		"2006-01-02T15:04:05.999999999",
		"2006-01-02 15:04:05.999999999",
		"2006-01-02T15:04",
		"2006-01-02 15:04",
		"2006/01/02 15:04:05",
		"2006/01/02 15:04",
		"2006-01-02",
		"2006/01/02",
	}
)

// agentYearError is a year alone ("2026"), which is not a timestamp.
type agentYearError struct{}

func (agentYearError) Error() string { return "a year alone" }

// agentClockError is a time of day without a date ("10:15").
type agentClockError struct{ h, m, s, ns int }

func (agentClockError) Error() string { return "time of day without a date" }

// agentParseTime reads a timestamp: RFC3339 with or without a zone (UTC is
// assumed), a space instead of T, minutes without seconds, a date alone
// (also YYYYMMDD), or Unix seconds or milliseconds. A bare number counts as
// Unix time only from 1e8 (1973): a smaller one is far more likely a year
// or a typo than a moment in 1970. zoneless says UTC was assumed.
func agentParseTime(v any) (t time.Time, zoneless bool, err error) {
	if f, ok := v.(float64); ok {
		if f >= 1000 && f <= 9999 && f == math.Trunc(f) {
			return time.Time{}, false, agentYearError{}
		}
		if f < 1e7 || f >= 1e8 || f != math.Trunc(f) {
			return agentUnixTime(f)
		}
		// 20261028 sent as a number: a compact date, read below.
		v = strconv.FormatFloat(f, 'f', 0, 64)
	}
	if n, ok := v.(json.Number); ok {
		v = n.String()
	}
	s, ok := v.(string)
	if !ok {
		return time.Time{}, false, errors.New("not a string")
	}
	s = strings.Trim(strings.TrimSpace(s), `"'`)
	switch {
	case len(s) == 4 && agentAllDigit.MatchString(s):
		return time.Time{}, false, agentYearError{}
	case len(s) == 8 && agentAllDigit.MatchString(s):
		t, err := time.Parse("20060102", s)
		if err != nil {
			return time.Time{}, false, errors.New("not a date")
		}
		return t.UTC(), true, nil
	case agentDigits.MatchString(s):
		// Digits only: ParseFloat alone would also take NaN, Inf, 1e5 and hex.
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return time.Time{}, false, err
		}
		return agentUnixTime(f)
	}
	if m := agentClockOnly.FindStringSubmatch(s); m != nil {
		hh, _ := strconv.Atoi(m[1])
		mm, _ := strconv.Atoi(m[2])
		ss, _ := strconv.Atoi(m[3])
		ns := 0
		if m[4] != "" {
			frac, _ := strconv.ParseFloat("0"+m[4], 64)
			ns = int(frac * 1e9)
		}
		if hh > 23 || mm > 59 || ss > 59 {
			return time.Time{}, false, errors.New("not a time")
		}
		return time.Time{}, true, agentClockError{hh, mm, ss, ns}
	}
	upper := strings.ToUpper(s)
	if rest, ok := strings.CutSuffix(upper, " UTC"); ok {
		upper = rest + "Z"
	}
	for _, layout := range agentZoned {
		if t, err := time.Parse(layout, upper); err == nil {
			return t.UTC(), false, nil
		}
	}
	for _, layout := range agentZoneless {
		if t, err := time.Parse(layout, upper); err == nil {
			return t.UTC(), true, nil
		}
	}
	return time.Time{}, false, errors.New("not a time")
}

// agentUnixTime reads seconds, milliseconds, microseconds or nanoseconds
// since 1970 by magnitude.
func agentUnixTime(f float64) (time.Time, bool, error) {
	switch abs := math.Abs(f); {
	case math.IsNaN(f) || math.IsInf(f, 0) || f < 1e8:
		return time.Time{}, false, errors.New("not a Unix time")
	case abs < 1e11:
		return time.Unix(0, int64(f*1e9)).UTC(), false, nil
	case abs < 1e14:
		return time.UnixMilli(int64(f)).UTC(), false, nil
	case abs < 1e17:
		return time.UnixMicro(int64(f)).UTC(), false, nil
	default:
		return time.Unix(0, int64(f)).UTC(), false, nil
	}
}

// agentFormatTime is the canonical form written back into a step's input.
func agentFormatTime(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

// agentTimeArg reads the time argument key. A date alone as an end bound
// means the end of that day, so start=end=2026-10-28 covers the day. A time
// of day alone is placed on the data's date when every indexed row of the
// sources falls on one day; otherwise the error asks for a full timestamp.
func (h *Services) agentTimeArg(in map[string]any, key string, sources []string, isEnd bool) (t time.Time, set bool, note string, err error) {
	raw, ok := in[key]
	if !ok || raw == nil {
		return time.Time{}, false, "", nil
	}
	if s, isString := raw.(string); isString && strings.TrimSpace(s) == "" {
		return time.Time{}, false, "", nil
	}
	shown := strings.TrimSpace(fmt.Sprint(raw))
	t, zoneless, err := agentParseTime(raw)
	var clock agentClockError
	switch {
	case errors.As(err, &clock):
		first, last, ok := h.agentDataSpan(sources)
		if !ok {
			return time.Time{}, true, "", fmt.Errorf("%s %q has no date; send a full timestamp such as %s", key, shown, agentTimeExample)
		}
		last = last.Add(-time.Second)
		if first.Format("2006-01-02") != last.Format("2006-01-02") {
			return time.Time{}, true, "", fmt.Errorf("%s %q has no date and the data spans %s to %s; send a full timestamp such as %sT%02d:%02d:00Z", key, shown, first.Format("2006-01-02"), last.Format("2006-01-02"), last.Format("2006-01-02"), clock.h, clock.m)
		}
		y, mo, d := first.Date()
		t = time.Date(y, mo, d, clock.h, clock.m, clock.s, clock.ns, time.UTC)
		return t, true, fmt.Sprintf("%s %s read as %s: all indexed data is on %s (UTC)", key, shown, agentFormatTime(t), first.Format("2006-01-02")), nil
	case errors.As(err, new(agentYearError)):
		return time.Time{}, true, "", fmt.Errorf("%s %q is only a year; send a full timestamp such as %s (a date alone such as 2026-10-28 also works)", key, shown, agentTimeExample)
	case err != nil:
		return time.Time{}, true, "", fmt.Errorf("%s %q is not a time; use RFC3339 UTC such as %s (2026-10-28 10:15, a date alone or Unix seconds also work)", key, shown, agentTimeExample)
	}
	if s, ok := raw.(string); ok && isEnd && agentDateOnly.MatchString(strings.TrimSpace(s)) {
		t = t.Add(24 * time.Hour)
		return t, true, fmt.Sprintf("%s %s read as the end of that day, %s", key, shown, agentFormatTime(t)), nil
	}
	if zoneless {
		return t, true, "times without a zone are read as UTC", nil
	}
	return t, true, "", nil
}

// agentWindowArg reads an optional window. Missing bounds default to the
// last year through tomorrow; the agent loop fills the data's span first
// (agentFillWindow), so the default applies only to direct calls.
func (h *Services) agentWindowArg(in map[string]any, startKey, endKey string, sources []string) (time.Time, time.Time, []string, error) {
	start := time.Now().AddDate(-1, 0, 0).UTC()
	end := time.Now().Add(24 * time.Hour).UTC()
	var notes []string
	for _, p := range []struct {
		key   string
		dest  *time.Time
		isEnd bool
	}{{startKey, &start, false}, {endKey, &end, true}} {
		t, set, note, err := h.agentTimeArg(in, p.key, sources, p.isEnd)
		if err != nil {
			return start, end, nil, err
		}
		if set {
			*p.dest = t
		}
		if note != "" && !agentContains(notes, note) {
			notes = append(notes, note)
		}
	}
	if end.Before(start) {
		return start, end, nil, fmt.Errorf("%s %s is before %s %s; swap them or widen the window", endKey, agentFormatTime(end), startKey, agentFormatTime(start))
	}
	return start, end, notes, nil
}

func agentContains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// agentSourceNames reads the source argument: a comma list, an array, or
// "sources" when "source" is absent.
func agentSourceNames(in map[string]any) []string {
	raw, ok := in["source"]
	if !ok || raw == nil || raw == "" {
		raw = in["sources"]
	}
	var parts []string
	switch x := raw.(type) {
	case string:
		parts = strings.Split(x, ",")
	case []any:
		for _, item := range x {
			if s, ok := item.(string); ok {
				parts = append(parts, strings.Split(s, ",")...)
			}
		}
	case []string:
		for _, s := range x {
			parts = append(parts, strings.Split(s, ",")...)
		}
	}
	out := []string{}
	for _, s := range parts {
		if s = strings.TrimSpace(s); s != "" && !agentContains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

// agentSources is agentSourceNames without catalog resolution.
func agentSources(in map[string]any) []string { return agentSourceNames(in) }

// agentSourceStem is a source name without folders and extensions:
// /var/log/payments.jsonl -> payments.
func agentSourceStem(name string) string {
	base := strings.ToLower(path.Base(strings.ReplaceAll(name, "\\", "/")))
	if i := strings.Index(base, "."); i > 0 {
		base = base[:i]
	}
	return base
}

const agentSourceListMax = 20

// agentSourceArg resolves the source argument against the catalog: exact
// names, display names and aliases first, then without case, then by stem
// ("payments" -> "payments.jsonl") and then by unique prefix. A name that
// matches nothing or several sources is an error listing the choices, since
// searching a name that is not indexed silently returns zero rows. "all" and
// "*" mean every source. Without a catalog, names pass through.
func (h *Services) agentSourceArg(in map[string]any) ([]string, []string, error) {
	names := agentSourceNames(in)
	if len(names) == 0 || h.Catalog == nil {
		return names, nil, nil
	}
	list := h.Catalog.List()
	if len(list) == 0 {
		return names, nil, nil
	}
	var out, notes []string
	for _, name := range names {
		resolved, note, err := agentResolveSource(name, list)
		if err != nil {
			return nil, nil, err
		}
		if resolved == "" {
			// "all": every source, whatever else was named.
			return []string{}, []string{fmt.Sprintf("source %q means every source", name)}, nil
		}
		if !agentContains(out, resolved) {
			out = append(out, resolved)
		}
		if note != "" {
			notes = append(notes, note)
		}
	}
	return out, notes, nil
}

func agentResolveSource(name string, list []types.SourceEntry) (string, string, error) {
	lower := strings.ToLower(name)
	tiers := []func(e types.SourceEntry) bool{
		func(e types.SourceEntry) bool { return e.Name == name },
		func(e types.SourceEntry) bool { return e.DisplayName == name || agentContains(e.Aliases, name) },
		func(e types.SourceEntry) bool {
			if strings.EqualFold(e.Name, name) || strings.EqualFold(e.DisplayName, name) {
				return true
			}
			for _, a := range e.Aliases {
				if strings.EqualFold(a, name) {
					return true
				}
			}
			return false
		},
		func(e types.SourceEntry) bool {
			base := strings.ToLower(path.Base(strings.ReplaceAll(e.Name, "\\", "/")))
			return base == lower || agentSourceStem(e.Name) == lower || (e.DisplayName != "" && agentSourceStem(e.DisplayName) == lower)
		},
		func(e types.SourceEntry) bool {
			base := strings.ToLower(path.Base(strings.ReplaceAll(e.Name, "\\", "/")))
			return strings.HasPrefix(strings.ToLower(e.Name), lower) || strings.HasPrefix(base, lower) ||
				(e.DisplayName != "" && strings.HasPrefix(strings.ToLower(e.DisplayName), lower))
		},
	}
	for i, match := range tiers {
		// "all" names no source unless one is called that.
		if i == 3 && (lower == "all" || lower == "*" || lower == "any") {
			return "", "", nil
		}
		var found []string
		for _, e := range list {
			if match(e) {
				found = append(found, e.Name)
			}
		}
		switch {
		case len(found) == 1:
			if i == 0 {
				return found[0], "", nil
			}
			return found[0], fmt.Sprintf("source %q read as %q", name, found[0]), nil
		case len(found) > 1:
			if i == 0 {
				return name, "", nil
			}
			sort.Strings(found)
			return "", "", fmt.Errorf("source %q matches several sources: %s; name one exactly, or several separated by commas", name, agentNameList(found))
		}
	}
	all := make([]string, 0, len(list))
	for _, e := range list {
		all = append(all, e.Name)
	}
	return "", "", fmt.Errorf("unknown source %q; available sources: %s. Leave source empty to search all", name, agentNameList(all))
}

func agentNameList(names []string) string {
	if len(names) <= agentSourceListMax {
		return strings.Join(names, ", ")
	}
	return strings.Join(names[:agentSourceListMax], ", ") + fmt.Sprintf(" and %d more (list_sources shows all)", len(names)-agentSourceListMax)
}
