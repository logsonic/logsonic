package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Small local models make recoverable mistakes: malformed tool arguments,
// tool calls written as text, empty replies. This file turns each of them
// into something the loop can feed back to the model instead of failing the
// whole turn. Nothing here decides whether a call may run: every call it
// recovers still goes through the loop's advertised-name check, approval
// gate and input validation.

// agentRepairArgs decodes a model's tool arguments. It accepts what small
// models commonly send instead of one JSON object: a code fence, text after
// the object, single quotes, Python literals, trailing commas or an object
// encoded as a JSON string. repaired reports that a fix was needed; err
// describes the problem when none worked.
func agentRepairArgs(raw string) (map[string]any, bool, error) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "null" || s == "{}" {
		return map[string]any{}, false, nil
	}
	m, firstErr := agentDecodeObject(s)
	if firstErr == nil {
		return m, false, nil
	}
	var inner string
	if json.Unmarshal([]byte(s), &inner) == nil && strings.TrimSpace(inner) != s {
		if m, _, err := agentRepairArgs(inner); err == nil {
			return m, true, nil
		}
	}
	c := agentStripFence(s)
	if obj, ok := agentFirstBalanced(c, '{', '}'); ok {
		c = obj
	}
	for _, fix := range []func(string) string{func(s string) string { return s }, agentPythonJSON, agentDropTrailingCommas} {
		c = fix(c)
		if m, err := agentDecodeObject(c); err == nil {
			return m, true, nil
		}
	}
	return nil, false, firstErr
}

func agentDecodeObject(s string) (map[string]any, error) {
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		return nil, err
	}
	switch m := v.(type) {
	case map[string]any:
		return m, nil
	case nil:
		return map[string]any{}, nil
	}
	return nil, fmt.Errorf("arguments must be a JSON object, got %s", agentJSONKind(v))
}

func agentJSONKind(v any) string {
	switch v.(type) {
	case []any:
		return "an array"
	case string:
		return "a string"
	case float64:
		return "a number"
	case bool:
		return "a boolean"
	}
	return "another type"
}

// agentStripFence removes a Markdown code fence around s, if any.
func agentStripFence(s string) string {
	t := strings.TrimSpace(s)
	if !strings.HasPrefix(t, "```") {
		return s
	}
	if nl := strings.IndexByte(t, '\n'); nl >= 0 {
		t = t[nl+1:]
	} else {
		t = strings.TrimLeft(t, "`")
	}
	if end := strings.LastIndex(t, "```"); end >= 0 {
		t = t[:end]
	}
	return strings.TrimSpace(t)
}

// agentFirstBalanced returns the first balanced open...close span of s,
// skipping brackets inside single- or double-quoted strings.
func agentFirstBalanced(s string, open, close byte) (string, bool) {
	start := strings.IndexByte(s, open)
	if start < 0 {
		return "", false
	}
	end := agentBalancedEnd(s, start)
	if end < 0 {
		return "", false
	}
	return s[start:end], true
}

// agentBalancedEnd returns the index just past the bracket that closes the
// one at s[start], or -1 when it is never closed.
func agentBalancedEnd(s string, start int) int {
	depth := 0
	var quote byte
	for i := start; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == '\\' {
				i++
			} else if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '"', '\'':
			quote = c
		case '{', '[', '(':
			depth++
		case '}', ']', ')':
			depth--
			if depth == 0 {
				return i + 1
			}
		}
	}
	return -1
}

// agentPythonJSON rewrites Python-style literals to JSON: single-quoted
// strings become double-quoted, True/False/None become true/false/null.
func agentPythonJSON(s string) string {
	var b strings.Builder
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch quote {
		case '"':
			b.WriteByte(c)
			if c == '\\' && i+1 < len(s) {
				i++
				b.WriteByte(s[i])
			} else if c == '"' {
				quote = 0
			}
			continue
		case '\'':
			switch {
			case c == '\\' && i+1 < len(s) && s[i+1] == '\'':
				i++
				b.WriteByte('\'')
			case c == '\\' && i+1 < len(s):
				i++
				b.WriteByte('\\')
				b.WriteByte(s[i])
			case c == '"':
				b.WriteString(`\"`)
			case c == '\'':
				b.WriteByte('"')
				quote = 0
			default:
				b.WriteByte(c)
			}
			continue
		}
		switch c {
		case '"':
			quote = '"'
			b.WriteByte(c)
			continue
		case '\'':
			quote = '\''
			b.WriteByte('"')
			continue
		}
		if i == 0 || !agentIdentByte(s[i-1]) {
			replaced := false
			for word, lit := range map[string]string{"True": "true", "False": "false", "None": "null"} {
				if strings.HasPrefix(s[i:], word) && (i+len(word) == len(s) || !agentIdentByte(s[i+len(word)])) {
					b.WriteString(lit)
					i += len(word) - 1
					replaced = true
					break
				}
			}
			if replaced {
				continue
			}
		}
		b.WriteByte(c)
	}
	return b.String()
}

func agentIdentByte(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// agentDropTrailingCommas removes a comma before a closing bracket outside
// strings.
func agentDropTrailingCommas(s string) string {
	var b strings.Builder
	inString := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if inString {
			b.WriteByte(c)
			if c == '\\' && i+1 < len(s) {
				i++
				b.WriteByte(s[i])
			} else if c == '"' {
				inString = false
			}
			continue
		}
		if c == '"' {
			inString = true
		}
		if c == ',' {
			j := i + 1
			for j < len(s) && unicode.IsSpace(rune(s[j])) {
				j++
			}
			if j < len(s) && (s[j] == '}' || s[j] == ']') {
				continue
			}
		}
		b.WriteByte(c)
	}
	return b.String()
}

// agentSchemaHint describes a tool's parameters for an error the model reads
// after sending arguments it could not use.
func agentSchemaHint(tools []map[string]any, name string) string {
	for _, t := range tools {
		if t["name"] != name {
			continue
		}
		schema, _ := t["input_schema"].(map[string]any)
		var params []string
		if props, ok := schema["properties"].(map[string]any); ok {
			for p := range props {
				params = append(params, p)
			}
		}
		if len(params) == 0 {
			return "This tool takes no parameters; send {}."
		}
		sort.Strings(params)
		hint := "Parameters: " + strings.Join(params, ", ") + "."
		switch req := schema["required"].(type) {
		case []string:
			if len(req) > 0 {
				hint = "Required: " + strings.Join(req, ", ") + ". " + hint
			}
		case []any:
			var names []string
			for _, r := range req {
				names = append(names, fmt.Sprint(r))
			}
			if len(names) > 0 {
				hint = "Required: " + strings.Join(names, ", ") + ". " + hint
			}
		}
		return hint
	}
	return ""
}

// ---------------------------------------------------------------------------
// Tool calls written as text.

// agentTextCall is a tool call recovered from a reply's text.
type agentTextCall struct {
	Name  string
	Input map[string]any
	// Err is set when the call's arguments could not be read; the loop then
	// answers the call with an error instead of running it.
	Err string
	// Start and End delimit the text the call was read from, Raw; calls
	// read from one span (an array) share it.
	Start, End int
	Raw        string
}

const (
	agentTagCallOpen  = "<tool_call>"
	agentTagCallClose = "</tool_call>"
	agentLFMCallOpen  = "<|tool_call_start|>"
	agentLFMCallClose = "<|tool_call_end|>"
)

// agentParseTextCalls finds tool calls a model wrote into its text when the
// endpoint did not turn them into native calls: <tool_call>{json}</tool_call>
// (Hermes, Qwen), <|tool_call_start|>[fn(a=1)]<|tool_call_end|> (LFM), a
// fenced or bare JSON object or array with "name" and "arguments" or
// "parameters". The tagged forms are unambiguous, so any name in them is
// returned and the loop rejects an unadvertised one with the list of valid
// tools. Untagged JSON counts only when it names an advertised tool, so an
// answer that merely shows JSON is left alone. rest is text with the calls
// removed (not trimmed).
func agentParseTextCalls(text string, advertised map[string]bool) ([]agentTextCall, string) {
	var calls []agentTextCall
	// add records calls read from text[start:end].
	add := func(found []agentTextCall, start, end int) {
		for i := range found {
			found[i].Start, found[i].End, found[i].Raw = start, end, text[start:end]
		}
		calls = append(calls, found...)
	}
	for _, tag := range [][2]string{{agentTagCallOpen, agentTagCallClose}, {agentLFMCallOpen, agentLFMCallClose}} {
		for from := 0; from < len(text); {
			i := strings.Index(text[from:], tag[0])
			if i < 0 {
				break
			}
			start := from + i
			bodyStart := start + len(tag[0])
			end, bodyEnd := len(text), len(text)
			if j := strings.Index(text[bodyStart:], tag[1]); j >= 0 {
				bodyEnd = bodyStart + j
				end = bodyEnd + len(tag[1])
			}
			body := strings.TrimSpace(text[bodyStart:bodyEnd])
			found := agentCallsFromJSONText(body, nil)
			if len(found) == 0 {
				if py, err := agentParsePythonCalls(body); err == nil {
					found = py
				} else if body != "" {
					found = []agentTextCall{{Name: agentLeadingIdent(body), Input: map[string]any{}, Err: "could not read the tool call: " + err.Error()}}
				}
			}
			add(found, start, end)
			from = end
		}
	}
	if len(calls) == 0 {
		// Fenced JSON anywhere, or a JSON object or array that starts a line.
		for from := 0; from < len(text); {
			i := strings.Index(text[from:], "```")
			if i < 0 {
				break
			}
			start := from + i
			j := strings.Index(text[start+3:], "```")
			if j < 0 {
				break
			}
			end := start + 3 + j + 3
			if found := agentCallsFromJSONText(agentStripFence(text[start:end]), advertised); len(found) > 0 {
				add(found, start, end)
			}
			from = end
		}
	}
	if len(calls) == 0 {
		for i := 0; i < len(text); i++ {
			if (text[i] != '{' && text[i] != '[') || !agentAtLineStart(text, i) {
				continue
			}
			end := agentBalancedEnd(text, i)
			if end < 0 {
				continue
			}
			if found := agentCallsFromJSONText(text[i:end], advertised); len(found) > 0 {
				add(found, i, end)
				i = end - 1
			}
		}
	}
	if len(calls) == 0 {
		return nil, text
	}
	return calls, agentRemoveCallSpans(text, calls)
}

// agentRemoveCallSpans returns text without the spans the calls were read
// from.
func agentRemoveCallSpans(text string, calls []agentTextCall) string {
	type span struct{ start, end int }
	spans := make([]span, 0, len(calls))
	for _, c := range calls {
		spans = append(spans, span{c.Start, c.End})
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })
	var b strings.Builder
	last := 0
	for _, s := range spans {
		if s.start < last {
			continue
		}
		b.WriteString(text[last:s.start])
		last = s.end
	}
	b.WriteString(text[last:])
	return b.String()
}

func agentAtLineStart(text string, i int) bool {
	for j := i - 1; j >= 0; j-- {
		switch text[j] {
		case '\n':
			return true
		case ' ', '\t', '\r':
			continue
		}
		return false
	}
	return true
}

func agentLeadingIdent(s string) string {
	s = strings.TrimLeft(s, "[ \t\n")
	end := 0
	for end < len(s) && agentIdentByte(s[end]) {
		end++
	}
	return s[:end]
}

// agentCallsFromJSONText reads one call object or an array of them. With a
// non-nil advertised set, a name outside it means the JSON is not a call.
func agentCallsFromJSONText(body string, advertised map[string]bool) []agentTextCall {
	body = strings.TrimSpace(body)
	if body == "" || (body[0] != '{' && body[0] != '[') {
		return nil
	}
	var v any
	if err := json.Unmarshal([]byte(body), &v); err != nil {
		repaired := agentDropTrailingCommas(agentPythonJSON(body))
		if json.Unmarshal([]byte(repaired), &v) != nil {
			return nil
		}
	}
	items, ok := v.([]any)
	if !ok {
		items = []any{v}
	}
	var out []agentTextCall
	for _, item := range items {
		call, ok := agentCallFromJSON(item, advertised != nil)
		if !ok || (advertised != nil && !advertised[call.Name]) {
			return nil
		}
		out = append(out, call)
	}
	return out
}

// agentCallFromJSON reads {"name", "arguments"|"parameters"} or the OpenAI
// shape {"function": {...}}. strict requires an arguments key unless the
// object holds only a name, so ordinary JSON with a "name" field is not
// taken for a call.
func agentCallFromJSON(v any, strict bool) (agentTextCall, bool) {
	m, ok := v.(map[string]any)
	if !ok {
		return agentTextCall{}, false
	}
	if fn, ok := m["function"].(map[string]any); ok {
		m = fn
	}
	name, _ := m["name"].(string)
	name = strings.TrimSpace(name)
	if name == "" {
		return agentTextCall{}, false
	}
	args, hasArgs := m["arguments"]
	if !hasArgs {
		args, hasArgs = m["parameters"]
	}
	if strict && !hasArgs && len(m) > 1 {
		return agentTextCall{}, false
	}
	call := agentTextCall{Name: name, Input: map[string]any{}}
	switch a := args.(type) {
	case nil:
	case map[string]any:
		call.Input = a
	case string:
		input, _, err := agentRepairArgs(a)
		if err != nil {
			call.Err = "arguments were not valid JSON: " + err.Error()
		} else {
			call.Input = input
		}
	default:
		call.Err = "arguments must be a JSON object, got " + agentJSONKind(a)
	}
	return call, true
}

// agentParsePythonCalls reads the LFM bracket form: [fn(a=1, b="x"), g()].
func agentParsePythonCalls(s string) ([]agentTextCall, error) {
	p := &agentPyParser{s: strings.TrimSpace(s)}
	bracket := p.eat('[')
	var calls []agentTextCall
	for {
		p.space()
		if p.done() || (bracket && p.peek() == ']') {
			break
		}
		call, err := p.call()
		if err != nil {
			return nil, err
		}
		calls = append(calls, call)
		p.space()
		if !p.eat(',') {
			break
		}
	}
	if bracket {
		p.space()
		p.eat(']')
	}
	p.space()
	if !p.done() {
		return nil, fmt.Errorf("unexpected text at offset %d", p.i)
	}
	if len(calls) == 0 {
		return nil, errors.New("no call found")
	}
	return calls, nil
}

type agentPyParser struct {
	s string
	i int
}

func (p *agentPyParser) done() bool { return p.i >= len(p.s) }
func (p *agentPyParser) peek() byte {
	if p.done() {
		return 0
	}
	return p.s[p.i]
}
func (p *agentPyParser) space() {
	for !p.done() && unicode.IsSpace(rune(p.s[p.i])) {
		p.i++
	}
}
func (p *agentPyParser) eat(c byte) bool {
	p.space()
	if p.peek() == c {
		p.i++
		return true
	}
	return false
}
func (p *agentPyParser) ident() string {
	p.space()
	start := p.i
	for !p.done() && (agentIdentByte(p.s[p.i]) || p.s[p.i] == '.' || p.s[p.i] == '-') {
		p.i++
	}
	return p.s[start:p.i]
}

func (p *agentPyParser) call() (agentTextCall, error) {
	name := p.ident()
	if name == "" {
		return agentTextCall{}, fmt.Errorf("expected a tool name at offset %d", p.i)
	}
	if !p.eat('(') {
		return agentTextCall{}, fmt.Errorf("expected ( after %s", name)
	}
	call := agentTextCall{Name: name, Input: map[string]any{}}
	for {
		if p.eat(')') {
			return call, nil
		}
		key := p.ident()
		if key == "" || !p.eat('=') {
			return agentTextCall{}, fmt.Errorf("arguments of %s must be name=value pairs", name)
		}
		v, err := p.value()
		if err != nil {
			return agentTextCall{}, err
		}
		call.Input[key] = v
		p.space()
		if p.eat(',') {
			continue
		}
		if !p.eat(')') {
			return agentTextCall{}, fmt.Errorf("expected , or ) in the arguments of %s", name)
		}
		return call, nil
	}
}

func (p *agentPyParser) value() (any, error) {
	p.space()
	switch c := p.peek(); {
	case c == '"' || c == '\'':
		end := agentBalancedEndString(p.s, p.i)
		if end < 0 {
			return nil, errors.New("unterminated string")
		}
		raw := p.s[p.i:end]
		p.i = end
		var out string
		if err := json.Unmarshal([]byte(agentPythonJSON(raw)), &out); err != nil {
			return nil, err
		}
		return out, nil
	case c == '[' || c == '{':
		end := agentBalancedEnd(p.s, p.i)
		if end < 0 {
			return nil, errors.New("unclosed bracket")
		}
		raw := agentDropTrailingCommas(agentPythonJSON(p.s[p.i:end]))
		p.i = end
		var out any
		if err := json.Unmarshal([]byte(raw), &out); err != nil {
			return nil, err
		}
		return out, nil
	}
	word := p.ident()
	switch word {
	case "True", "true":
		return true, nil
	case "False", "false":
		return false, nil
	case "None", "null":
		return nil, nil
	case "":
		return nil, fmt.Errorf("expected a value at offset %d", p.i)
	}
	if n, err := strconv.ParseFloat(word, 64); err == nil {
		return n, nil
	}
	// A bare word: models sometimes drop the quotes around a string.
	return word, nil
}

// agentBalancedEndString returns the index past the closing quote of the
// string starting at s[start].
func agentBalancedEndString(s string, start int) int {
	quote := s[start]
	for i := start + 1; i < len(s); i++ {
		if s[i] == '\\' {
			i++
		} else if s[i] == quote {
			return i + 1
		}
	}
	return -1
}

// ---------------------------------------------------------------------------
// Streaming filters.

// agentThinkSplitter separates inline <think>...</think> reasoning from the
// visible content of an OpenAI-format stream. Tags may arrive split across
// chunks, so a tail that could start the next tag is held back.
type agentThinkSplitter struct {
	in      bool
	pending string
}

const (
	agentThinkOpen  = "<think>"
	agentThinkClose = "</think>"
)

func (s *agentThinkSplitter) Feed(chunk string) (visible, thinking string) {
	s.pending += chunk
	var vis, th strings.Builder
	for {
		tag := agentThinkOpen
		out := &vis
		if s.in {
			tag, out = agentThinkClose, &th
		}
		if i := strings.Index(s.pending, tag); i >= 0 {
			out.WriteString(s.pending[:i])
			s.pending = s.pending[i+len(tag):]
			s.in = !s.in
			continue
		}
		keep := agentPartialSuffix(s.pending, tag)
		out.WriteString(s.pending[:len(s.pending)-keep])
		s.pending = s.pending[len(s.pending)-keep:]
		return vis.String(), th.String()
	}
}

// Flush returns what is still held at the end of the stream.
func (s *agentThinkSplitter) Flush() (visible, thinking string) {
	rest := s.pending
	s.pending = ""
	if s.in {
		return "", rest
	}
	return rest, ""
}

// agentStripThink removes reasoning from a complete reply text, including a
// lone closing tag some templates leave when they open the block themselves.
func agentStripThink(text string) (visible, thinking string) {
	var s agentThinkSplitter
	v, t := s.Feed(text)
	fv, ft := s.Flush()
	visible, lone := agentLoneThinkClose(v + fv)
	return visible, t + ft + lone
}

// agentLoneThinkClose handles visible text that still holds a closing
// </think> tag: the template opened the reasoning block in the prompt, so
// everything before the tag is reasoning.
func agentLoneThinkClose(visible string) (string, string) {
	if i := strings.Index(visible, agentThinkClose); i >= 0 {
		return visible[i+len(agentThinkClose):], visible[:i]
	}
	return visible, ""
}

// agentPartialSuffix is the length of the longest proper prefix of tag that
// s ends with.
func agentPartialSuffix(s, tag string) int {
	for k := min(len(tag)-1, len(s)); k > 0; k-- {
		if strings.HasSuffix(s, tag[:k]) {
			return k
		}
	}
	return 0
}

// agentTextFilter forwards a round's text deltas to the browser but holds
// back anything that may be a tool call written as text, so raw call syntax
// never flashes up as answer text. It holds from a <tool_call> or LFM
// marker, a code fence at the start of a line, or a reply whose first
// character opens JSON. Finish releases whatever the round's final text
// still has beyond what was sent.
type agentTextFilter struct {
	emit    func(string)
	all     strings.Builder
	pending string
	sent    int
	hold    bool
}

var agentHoldMarkers = []string{agentTagCallOpen, agentLFMCallOpen, "```"}

func newAgentTextFilter(emit func(string)) *agentTextFilter {
	return &agentTextFilter{emit: emit}
}

func (f *agentTextFilter) Write(s string) {
	f.all.WriteString(s)
	if f.hold {
		return
	}
	f.pending += s
	p := f.pending
	if f.sent == 0 {
		t := strings.TrimLeft(p, " \t\r\n")
		if t == "" {
			return
		}
		if t[0] == '{' || t[0] == '[' {
			f.hold = true
			return
		}
	}
	cut := len(p)
	full := f.all.String()
scan:
	for i := 0; i < len(p); i++ {
		if (p[i] == '{' || p[i] == '[') && agentAtLineStart(full, f.sent+i) {
			// JSON at the start of a line may be a call written as text;
			// Finish releases it when it is not.
			cut, f.hold = i, true
			break
		}
		if p[i] != '<' && p[i] != '`' {
			continue
		}
		rest := p[i:]
		for _, m := range agentHoldMarkers {
			if strings.HasPrefix(rest, m) {
				if m == "```" && !agentAtLineStart(full, f.sent+i) {
					continue
				}
				cut, f.hold = i, true
				break scan
			}
			if len(rest) < len(m) && strings.HasPrefix(m, rest) {
				cut = i
				break scan
			}
		}
	}
	if cut > 0 {
		f.emit(p[:cut])
		f.sent += cut
	}
	f.pending = p[cut:]
}

// Finish sends the rest of final, the round's visible text after any tool
// call was removed, when it extends what was already sent.
func (f *agentTextFilter) Finish(final string) {
	sent := f.all.String()[:f.sent]
	if strings.HasPrefix(final, sent) && len(final) > len(sent) {
		f.emit(final[len(sent):])
	}
	f.sent = len(final)
	f.pending, f.hold = "", true
}

// Received is all text written so far.
func (f *agentTextFilter) Received() string { return f.all.String() }

// ---------------------------------------------------------------------------
// Transient upstream errors.

// agentHTTPError is a non-200 answer from the model endpoint.
type agentHTTPError struct {
	Status        int
	Body          string
	RetryAfter    time.Duration
	HasRetryAfter bool
}

func (e *agentHTTPError) Error() string {
	return fmt.Sprintf("proxy returned HTTP %d: %s", e.Status, e.Body)
}

// agentNetError is a transport failure talking to the model endpoint: no
// connection, a reset, or a stream cut short.
type agentNetError struct{ err error }

func (e *agentNetError) Error() string { return e.err.Error() }
func (e *agentNetError) Unwrap() error { return e.err }

func agentParseRetryAfter(v string) (time.Duration, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, false
	}
	if secs, err := strconv.Atoi(v); err == nil && secs >= 0 {
		return time.Duration(secs) * time.Second, true
	}
	if t, err := http.ParseTime(v); err == nil {
		return max(0, time.Until(t)), true
	}
	return 0, false
}

const agentMaxRetries = 2

// agentRetryDelays are the waits before the first and second retry when the
// endpoint gives no Retry-After. Jitter is added so parallel turns spread.
var agentRetryDelays = []time.Duration{time.Second, 3 * time.Second}

// agentRetryDelay reports whether err is worth retrying and how long to wait
// first. Client errors (400, 401, 403, 404) are never retried: they repeat.
func agentRetryDelay(err error, attempt int) (time.Duration, bool) {
	if attempt >= agentMaxRetries {
		return 0, false
	}
	base := agentRetryDelays[min(attempt, len(agentRetryDelays)-1)]
	var httpErr *agentHTTPError
	if errors.As(err, &httpErr) {
		switch httpErr.Status {
		case http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusInternalServerError,
			http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		default:
			return 0, false
		}
		if httpErr.HasRetryAfter {
			return min(httpErr.RetryAfter, 30*time.Second), true
		}
		return base + time.Duration(rand.Int64N(int64(250*time.Millisecond))), true
	}
	var netErr *agentNetError
	if errors.As(err, &netErr) {
		return base + time.Duration(rand.Int64N(int64(250*time.Millisecond))), true
	}
	return 0, false
}

// agentShortError is an error for a one-line notice.
func agentShortError(err error) string {
	var httpErr *agentHTTPError
	if errors.As(err, &httpErr) {
		return fmt.Sprintf("HTTP %d", httpErr.Status)
	}
	return agentClip(err.Error(), 120)
}

// ---------------------------------------------------------------------------
// Tool output size.

// agentFitOutput keeps a tool result within limit bytes of JSON. A result
// over the limit is cut, never replaced by an error: the longest arrays
// lose their last elements first (the tools put the most relevant rows
// first), then long strings are clipped, and the result says so with
// truncated:true. Only a result that still does not fit becomes a clipped
// JSON string. A cut result is returned decoded the ordinary way (numbers as
// float64), as the step output other code reads counts from.
func agentFitOutput(output any, limit int) (any, []byte, bool) {
	v, encoded, truncated := agentFitOutputRaw(output, limit)
	if !truncated {
		return v, encoded, false
	}
	var plain any
	if json.Unmarshal(encoded, &plain) != nil {
		return v, encoded, true
	}
	return plain, encoded, true
}

func agentFitOutputRaw(output any, limit int) (any, []byte, bool) {
	encoded, err := json.Marshal(output)
	if err != nil {
		v := map[string]any{"error": "tool output could not be encoded: " + err.Error()}
		encoded, _ = json.Marshal(v)
		return v, encoded, false
	}
	if len(encoded) <= limit {
		return output, encoded, false
	}
	var generic any
	dec := json.NewDecoder(bytes.NewReader(encoded))
	dec.UseNumber()
	if dec.Decode(&generic) != nil {
		return agentClippedOutput(encoded, limit)
	}
	var m map[string]any
	switch v := generic.(type) {
	case map[string]any:
		m = v
	case []any:
		m = map[string]any{"items": v}
	case string:
		clipped := agentClip(v, max(64, limit-64)) + " [truncated: output exceeded the tool output limit]"
		out, _ := json.Marshal(clipped)
		return clipped, out, true
	default:
		return agentClippedOutput(encoded, limit)
	}
	m["truncated"] = true
	var notes []string
	// Leave room for the note added at the end.
	fits := func() bool {
		b, _ := json.Marshal(m)
		return len(b)+300 <= limit
	}
	for range 8 {
		if fits() {
			break
		}
		parent, key, arr, top := agentLargestArray(m)
		if arr == nil {
			break
		}
		lo, hi := 0, len(arr)-1
		for lo < hi {
			mid := (lo + hi + 1) / 2
			parent[key] = arr[:mid]
			if fits() {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		parent[key] = arr[:lo]
		notes = append(notes, fmt.Sprintf("%s: showing %d of %d", key, lo, len(arr)))
		if top {
			if _, ok := m["returned"]; ok || key == "rows" || key == "items" {
				m["returned"] = lo
			}
		}
	}
	if !fits() {
		agentClipStrings(m, 300)
		notes = append(notes, "long strings clipped")
	}
	m["truncated_note"] = strings.Join(notes, "; ") + fmt.Sprintf(". The result was cut to fit the %d KiB tool output limit; narrow the query or lower limit for the rest.", max(1, limit/1024))
	out, _ := json.Marshal(m)
	if len(out) > limit {
		return agentClippedOutput(encoded, limit)
	}
	return m, out, true
}

// agentLargestArray finds the array with the longest encoding at the top
// level (top) or one map below it.
func agentLargestArray(m map[string]any) (map[string]any, string, []any, bool) {
	var bestParent map[string]any
	bestKey, best, bestSize, bestTop := "", []any(nil), 0, false
	consider := func(parent map[string]any, top bool) {
		for k, v := range parent {
			arr, ok := v.([]any)
			if !ok || len(arr) == 0 {
				continue
			}
			b, _ := json.Marshal(arr)
			if len(b) > bestSize {
				bestParent, bestKey, best, bestSize, bestTop = parent, k, arr, len(b), top
			}
		}
	}
	consider(m, true)
	for _, v := range m {
		if child, ok := v.(map[string]any); ok {
			consider(child, false)
		}
	}
	return bestParent, bestKey, best, bestTop
}

func agentClipStrings(v any, n int) any {
	switch x := v.(type) {
	case map[string]any:
		for k, child := range x {
			x[k] = agentClipStrings(child, n)
		}
	case []any:
		for i, child := range x {
			x[i] = agentClipStrings(child, n)
		}
	case string:
		if len(x) > n {
			return agentClip(x, n) + " [clipped]"
		}
	}
	return v
}

func agentClippedOutput(encoded []byte, limit int) (any, []byte, bool) {
	// Escaping can grow the clipped text, so shrink until it fits.
	for n := max(64, limit-300); ; n = n * 3 / 4 {
		v := map[string]any{
			"truncated":      true,
			"truncated_note": fmt.Sprintf("The result was cut to fit the %d KiB tool output limit; narrow the query for the rest.", max(1, limit/1024)),
			"clipped_output": agentClip(string(encoded), n),
		}
		out, _ := json.Marshal(v)
		if len(out) <= limit || n <= 64 {
			return v, out, true
		}
	}
}

// agentClip shortens s to at most n bytes on a rune boundary, marking the cut.
func agentClip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

// agentCallKey identifies a call for repeat detection: the tool name and its
// arguments as JSON (encoding/json sorts map keys, so order does not matter).
func agentCallKey(name string, input map[string]any) string {
	encoded, _ := json.Marshal(input)
	return name + "\x00" + string(encoded)
}
