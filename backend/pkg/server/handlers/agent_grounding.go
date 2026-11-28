package handlers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The grounding check is advisory. After the final answer it lists the
// figures and identifiers in it that appear in no tool input or output of
// the turn, in no user message and not in the context block, so the UI can
// flag a number the model may have invented. It never changes the answer.

type agentGrounding struct {
	Checked    int      `json:"checked"`
	Unverified []string `json:"unverified"`
}

const agentGroundingMax = 8

var (
	agentGTimestamp = regexp.MustCompile(`\b(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?`)
	agentGDate      = regexp.MustCompile(`\b\d{4}-\d{2}-\d{2}\b`)
	agentGIPv4      = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)
	agentGClock     = regexp.MustCompile(`\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b`)
	agentGQuoted    = regexp.MustCompile("`([^`\\n]{2,80})`|\"([^\"\\n]{2,80})\"")
	agentGNumber    = regexp.MustCompile(`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`)
)

// agentGroundHaystack is the evidence of one turn in a searchable form.
type agentGroundHaystack struct {
	text     string // lower case
	numbers  map[string]bool
	decimals []float64
	clocks   map[string]bool // HH:MM
	minutes  map[string]bool // YYYY-MM-DDTHH:MM
}

func newAgentGroundHaystack(parts []string) *agentGroundHaystack {
	text := strings.Join(parts, "\n")
	h := &agentGroundHaystack{text: strings.ToLower(text), numbers: map[string]bool{}, clocks: map[string]bool{}, minutes: map[string]bool{}}
	for _, m := range agentGTimestamp.FindAllStringSubmatch(text, -1) {
		h.minutes[m[1]+"T"+m[2]+":"+m[3]] = true
		h.clocks[m[2]+":"+m[3]] = true
	}
	for _, m := range agentGClock.FindAllStringSubmatch(text, -1) {
		h.clocks[agentPad2(m[1])+":"+m[2]] = true
	}
	for _, loc := range agentGNumber.FindAllStringIndex(text, -1) {
		n := agentNormNumber(text[loc[0]:loc[1]])
		h.numbers[n] = true
		if strings.Contains(n, ".") {
			if f, err := strconv.ParseFloat(n, 64); err == nil {
				h.decimals = append(h.decimals, f)
			}
		}
	}
	return h
}

func agentPad2(s string) string {
	if len(s) == 1 {
		return "0" + s
	}
	return s
}

// agentNormNumber drops thousands separators and leading zeros.
func agentNormNumber(s string) string {
	s = strings.ReplaceAll(s, ",", "")
	if i := strings.IndexByte(s, '.'); i >= 0 {
		intPart := strings.TrimLeft(s[:i], "0")
		if intPart == "" {
			intPart = "0"
		}
		return intPart + s[i:]
	}
	if t := strings.TrimLeft(s, "0"); t != "" {
		return t
	}
	return "0"
}

// agentGround checks answer against the haystack. now gives the current
// date, whose parts are not checked: the model is told today's date.
func agentGround(answer string, h *agentGroundHaystack, now time.Time) agentGrounding {
	out := agentGrounding{Unverified: []string{}}
	today := now.UTC().Format("2006-01-02")
	todayParts := map[string]bool{agentNormNumber(today[:4]): true, agentNormNumber(today[5:7]): true, agentNormNumber(today[8:]): true}
	seen := map[string]bool{}
	check := func(display string, ok bool) {
		if seen[display] {
			return
		}
		seen[display] = true
		out.Checked++
		if !ok && len(out.Unverified) < agentGroundingMax {
			out.Unverified = append(out.Unverified, display)
		}
	}
	text := answer
	blank := func(loc []int) {
		text = text[:loc[0]] + strings.Repeat(" ", loc[1]-loc[0]) + text[loc[1]:]
	}
	// Quoted identifiers first, so their digits are not checked again as
	// numbers. Only tokens with a digit or hyphen are identifiers worth
	// checking; a Bleve query in backticks is checked by its value.
	for _, loc := range agentGQuoted.FindAllStringSubmatchIndex(text, -1) {
		token := ""
		if loc[2] >= 0 {
			token = text[loc[2]:loc[3]]
		} else {
			token = text[loc[4]:loc[5]]
		}
		if strings.ContainsAny(token, " \t") || !strings.ContainsAny(token, "0123456789-") {
			continue
		}
		value := token
		if i := strings.LastIndexAny(value, ":="); i >= 0 && i < len(value)-1 {
			value = value[i+1:]
		}
		value = strings.Trim(value, `"'()[]{}*,.;`)
		if value == "" || agentGTimestamp.MatchString(value) || agentGClock.MatchString(value) || agentGIPv4.MatchString(value) {
			continue
		}
		if !strings.ContainsAny(value, "0123456789-") {
			blank(loc[:2])
			continue
		}
		check(token, strings.Contains(h.text, strings.ToLower(value)))
		blank(loc[:2])
	}
	for _, m := range agentGTimestamp.FindAllStringSubmatchIndex(text, -1) {
		date, hh, mm := text[m[2]:m[3]], text[m[4]:m[5]], text[m[6]:m[7]]
		check(strings.TrimSpace(text[m[0]:m[1]]), h.minutes[date+"T"+hh+":"+mm])
		blank(m[:2])
	}
	for _, loc := range agentGIPv4.FindAllStringIndex(text, -1) {
		ip := text[loc[0]:loc[1]]
		check(ip, strings.Contains(h.text, ip))
		blank(loc)
	}
	for _, loc := range agentGDate.FindAllStringIndex(text, -1) {
		date := text[loc[0]:loc[1]]
		if date != today {
			check(date, strings.Contains(h.text, date))
		}
		blank(loc)
	}
	for _, m := range agentGClock.FindAllStringSubmatchIndex(text, -1) {
		clock := agentPad2(text[m[2]:m[3]]) + ":" + text[m[4]:m[5]]
		check(strings.TrimSpace(text[m[0]:m[1]]), h.clocks[clock])
		blank(m[:2])
	}
	for _, loc := range agentGNumber.FindAllStringIndex(text, -1) {
		if loc[0] > 0 {
			// Part of a word or version such as v2, x86 or 1.2.3.
			if c := text[loc[0]-1]; agentIdentByte(c) || c == '.' {
				continue
			}
		}
		raw := strings.TrimRight(text[loc[0]:loc[1]], ",")
		n := agentNormNumber(raw)
		isDecimal := strings.Contains(n, ".")
		if !isDecimal {
			digits := strings.ReplaceAll(raw, ",", "")
			if len(digits) < 2 || todayParts[n] {
				continue
			}
			if v, err := strconv.Atoi(n); err == nil && len(n) == 4 && v >= 1970 && v <= 2100 {
				continue
			}
		}
		check(raw, h.numbers[n] || (isDecimal && h.nearDecimal(n)))
	}
	return out
}

// nearDecimal accepts a decimal that rounds a figure from the evidence to
// the answer's precision, such as 12.3 for 12.34.
func (h *agentGroundHaystack) nearDecimal(n string) bool {
	v, err := strconv.ParseFloat(n, 64)
	if err != nil {
		return false
	}
	places := len(n) - strings.IndexByte(n, '.') - 1
	tol := 0.5 * math.Pow(10, -float64(places))
	for _, d := range h.decimals {
		if math.Abs(d-v) <= tol+1e-9 {
			return true
		}
	}
	return false
}

// agentEvidenceText flattens a tool input or output to text: every key,
// string and number, without JSON escaping, so a quoted query matches.
func agentEvidenceText(v any) string {
	encoded, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	var generic any
	dec := json.NewDecoder(bytes.NewReader(encoded))
	dec.UseNumber()
	if dec.Decode(&generic) != nil {
		return string(encoded)
	}
	var b strings.Builder
	var walk func(any)
	walk = func(x any) {
		switch t := x.(type) {
		case map[string]any:
			for k, child := range t {
				b.WriteString(k)
				b.WriteByte(' ')
				walk(child)
			}
		case []any:
			for _, child := range t {
				walk(child)
			}
		case string:
			b.WriteString(t)
			b.WriteByte('\n')
		case json.Number:
			b.WriteString(t.String())
			b.WriteByte('\n')
		case bool:
			b.WriteString(strconv.FormatBool(t))
			b.WriteByte('\n')
		}
	}
	walk(generic)
	return b.String()
}
