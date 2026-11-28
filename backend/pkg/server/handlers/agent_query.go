package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"strings"
	"unicode/utf8"

	"logsonic/pkg/types"
)

// Query normalisation. Small models wrap the whole query in stray quotes,
// put line breaks in it, quote values with single quotes, or write the
// source filter into the query, and each of these silently returns zero
// rows. agentNormalizeQuery repairs those forms only; text inside a valid
// double-quoted phrase or a /regex/ literal is never changed. Every rewrite
// is reported (query_note) so the model and the user see what ran.

var (
	// A field clause: field:value, optionally required or negated.
	agentQueryClause = regexp.MustCompile(`^[+-]?[A-Za-z_@][\w.@-]*:\S+$`)
	// A source constraint written into the query.
	agentQuerySourceClause = regexp.MustCompile(`^\+?(?i:source|_src)[:=](.+)$`)
	// field:'value', the single-quoted value a model meant as a phrase.
	agentQueryFieldChar = regexp.MustCompile(`[\w.@-]`)
)

func agentQueryOperator(tok string) bool {
	switch tok {
	case "AND", "OR", "NOT", "&&", "||":
		return true
	}
	return false
}

// agentQueryLineBreak reports runes that end a line, including the Unicode
// separators.
func agentQueryLineBreak(r rune) bool {
	switch r {
	case '\n', '\r', '\t', '\v', '\f', 0x85, 0x2028, 0x2029:
		return true
	}
	return false
}

func agentQueryCurlyQuote(r rune) bool {
	switch r {
	case '“', '”', '„', '‟', '‘', '’', '‚', '‛', '«', '»':
		return true
	}
	return false
}

// agentQueryPhraseEnd returns the index just past the double quote closing
// the phrase that opens at s[start], or -1 when it is not closed.
func agentQueryPhraseEnd(s string, start int) int {
	for i := start + 1; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '"':
			return i + 1
		}
	}
	return -1
}

// agentQueryRegexEnd returns the index just past the slash closing the
// regex that opens at s[start], or -1.
func agentQueryRegexEnd(s string, start int) int {
	for i := start + 1; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '/':
			return i + 1
		}
	}
	return -1
}

// agentQueryRegexStart reports whether a slash at s[i] opens a /regex/
// literal: at the start of a term or right after field:.
func agentQueryRegexStart(s string, i int) bool {
	if i == 0 {
		return true
	}
	switch s[i-1] {
	case ':', ' ', '+', '-', '(':
		return true
	}
	return false
}

// agentQueryClean replaces line breaks with spaces, drops curly quotes and
// rewrites field:'value' as field:"value", outside phrases and regexes.
func agentQueryClean(q string) (string, []string) {
	var b strings.Builder
	breaks, curly, single := false, false, false
	for i := 0; i < len(q); {
		c := q[i]
		switch {
		case c == '"':
			if end := agentQueryPhraseEnd(q, i); end > 0 {
				b.WriteString(q[i:end])
				i = end
				continue
			}
		case c == '/' && agentQueryRegexStart(q, i):
			if end := agentQueryRegexEnd(q, i); end > 0 {
				// Copied verbatim, escapes included.
				b.WriteString(q[i:end])
				i = end
				continue
			}
		case c == '\'' && i > 0 && q[i-1] == ':' && i >= 2 && agentQueryFieldChar.MatchString(q[i-2:i-1]):
			if j := strings.IndexByte(q[i+1:], '\''); j >= 0 && !strings.ContainsAny(q[i+1:i+1+j], "\"\\") {
				b.WriteString(`"` + q[i+1:i+1+j] + `"`)
				i += j + 2
				single = true
				continue
			}
		}
		r, size := rune(c), 1
		if c >= 0x80 {
			r, size = utf8.DecodeRuneInString(q[i:])
		}
		switch {
		case agentQueryLineBreak(r):
			b.WriteByte(' ')
			breaks = true
		case agentQueryCurlyQuote(r):
			curly = true
		default:
			b.WriteString(q[i : i+size])
		}
		i += size
	}
	var changes []string
	if breaks {
		changes = append(changes, "replaced line breaks with spaces")
	}
	if curly {
		changes = append(changes, "removed curly quotes")
	}
	if single {
		changes = append(changes, `replaced single quotes around a value with double quotes`)
	}
	return strings.TrimSpace(b.String()), changes
}

// agentQueryUnwrap removes one pair of quotes around the whole query when
// everything inside is field clauses and boolean operators, so it was
// never meant as a phrase.
func agentQueryUnwrap(q string) (string, bool) {
	if len(q) < 2 {
		return q, false
	}
	open, end := q[0], q[len(q)-1]
	if (open != '"' && open != '\'') || end != open {
		return q, false
	}
	inner := q[1 : len(q)-1]
	if strings.ContainsRune(inner, rune(open)) || strings.ContainsRune(inner, '"') {
		return q, false
	}
	fields := strings.FieldsFunc(inner, func(r rune) bool { return r == ' ' || agentQueryLineBreak(r) })
	clauses := 0
	for _, f := range fields {
		switch {
		case agentQueryOperator(f):
		case agentQueryClause.MatchString(f):
			clauses++
		default:
			return q, false
		}
	}
	if clauses == 0 {
		return q, false
	}
	return inner, true
}

// agentQueryTokens splits a query at spaces outside phrases and regexes.
func agentQueryTokens(q string) []string {
	var out []string
	start := -1
	for i := 0; i < len(q); i++ {
		c := q[i]
		if c == ' ' {
			if start >= 0 {
				out = append(out, q[start:i])
				start = -1
			}
			continue
		}
		if start < 0 {
			start = i
		}
		switch {
		case c == '"':
			if end := agentQueryPhraseEnd(q, i); end > 0 {
				i = end - 1
			}
		case c == '/' && agentQueryRegexStart(q, i):
			if end := agentQueryRegexEnd(q, i); end > 0 {
				i = end - 1
			}
		}
	}
	if start >= 0 {
		out = append(out, q[start:])
	}
	return out
}

func agentUnquote(s string) string {
	if len(s) >= 2 && (s[0] == '"' || s[0] == '\'') && s[len(s)-1] == s[0] {
		return s[1 : len(s)-1]
	}
	return s
}

// agentQuerySourceLookup resolves a name written as a source filter to a
// catalog name. strict accepts only an exact name, display name or alias
// (any case) or a path's base name, so an ordinary search word is never
// taken for a source.
type agentQuerySourceLookup func(name string, strict bool) (string, bool)

// agentNormalizeQuery repairs a query (see the comment at the top of this
// file). lifted are the catalog names of source clauses moved to the
// source filter; changes say what was done, in order.
func agentNormalizeQuery(q string, lookup agentQuerySourceLookup) (query string, lifted []string, changes []string) {
	query = strings.TrimSpace(q)
	if inner, ok := agentQueryUnwrap(query); ok {
		query = strings.TrimSpace(inner)
		changes = append(changes, "removed the quotes around the whole query")
	}
	cleaned, cleanChanges := agentQueryClean(query)
	query = cleaned
	changes = append(changes, cleanChanges...)
	if lookup == nil || query == "" {
		return query, nil, changes
	}
	if name, ok := lookup(agentUnquote(query), true); ok && !strings.ContainsAny(query, " \"") {
		return "", []string{name}, append(changes, fmt.Sprintf("the query was the source name %q; searched that source with an empty query", name))
	}
	tokens := agentQueryTokens(query)
	for _, tok := range tokens {
		// A source joined by OR, or inside a group, cannot be moved without
		// changing what the query means.
		// The same holds for a negation: "NOT source:x" excludes x, and
		// lifting it would search only x.
		if tok == "OR" || tok == "||" || tok == "NOT" || tok == "!" || strings.HasPrefix(tok, "(") || strings.HasSuffix(tok, ")") {
			return query, nil, changes
		}
	}
	kept := make([]string, 0, len(tokens))
	removed := false
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		m := agentQuerySourceClause.FindStringSubmatch(tok)
		if m == nil {
			kept = append(kept, tok)
			continue
		}
		// source=x is not Bleve syntax, so it was meant as a filter and
		// resolves like the source argument; source:x and _src:x are valid
		// field queries and move only when they name a source exactly.
		name, ok := lookup(agentUnquote(m[1]), !strings.Contains(tok, "="))
		if !ok {
			kept = append(kept, tok)
			continue
		}
		if !agentContains(lifted, name) {
			lifted = append(lifted, name)
		}
		changes = append(changes, fmt.Sprintf("moved %s from the query to the source filter", tok))
		removed = true
		// Drop the connector that joined the clause to the rest.
		if n := len(kept); n > 0 && (kept[n-1] == "AND" || kept[n-1] == "&&") {
			kept = kept[:n-1]
		} else if i+1 < len(tokens) && (tokens[i+1] == "AND" || tokens[i+1] == "&&") {
			i++
		}
	}
	if removed {
		query = strings.Join(kept, " ")
	}
	return query, lifted, changes
}

// agentQuerySources is the source lookup over the catalog. Lifted names
// must agree with an explicit source argument: a clause naming another
// source is left in the query, where it narrows the search as written.
func (h *Services) agentQuerySources(explicit []string) agentQuerySourceLookup {
	if h.Catalog == nil {
		return nil
	}
	list := h.Catalog.List()
	if len(list) == 0 {
		return nil
	}
	return func(name string, strict bool) (string, bool) {
		name = strings.TrimSpace(name)
		if name == "" {
			return "", false
		}
		resolved := ""
		if strict {
			resolved = agentStrictSource(name, list)
		} else if r, _, err := agentResolveSource(name, list); err == nil {
			resolved = r
		}
		if resolved == "" || (len(explicit) > 0 && !agentContains(explicit, resolved)) {
			return "", false
		}
		return resolved, true
	}
}

func agentStrictSource(name string, list []types.SourceEntry) string {
	found := ""
	for _, e := range list {
		match := strings.EqualFold(e.Name, name) || (e.DisplayName != "" && strings.EqualFold(e.DisplayName, name)) ||
			strings.EqualFold(path.Base(strings.ReplaceAll(e.Name, "\\", "/")), name)
		for _, a := range e.Aliases {
			match = match || strings.EqualFold(a, name)
		}
		if match {
			if found != "" && found != e.Name {
				return ""
			}
			found = e.Name
		}
	}
	return found
}

// agentQueryNoteText states a rewrite for the tool result.
func agentQueryNoteText(from, to string, changes []string) string {
	if len(changes) == 0 {
		return ""
	}
	return fmt.Sprintf("query rewritten from %s to %s: %s", agentQuoteJSON(from), agentQuoteJSON(to), strings.Join(changes, "; "))
}

func agentQuoteJSON(s string) string {
	var b strings.Builder
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.Encode(s)
	return strings.TrimSuffix(b.String(), "\n")
}

// agentNormalizeQueryInput returns in with its query normalised and any
// source clause lifted into the source argument (sourceKey: "source" for
// built-in tools, "sources" for ui_show_view, "" when the tool has no
// source filter and nothing may be lifted). in is not modified; note is ""
// when nothing changed.
func (h *Services) agentNormalizeQueryInput(in map[string]any, sourceKey string) (map[string]any, string) {
	raw, ok := in["query"].(string)
	if !ok || raw == "" {
		return in, ""
	}
	var lookup agentQuerySourceLookup
	if sourceKey != "" {
		explicit := agentSourceNames(in)
		if sourceKey == "sources" {
			explicit = agentSourceNames(map[string]any{"sources": in["sources"]})
		}
		if len(explicit) > 0 && h.Catalog != nil {
			explicit = h.agentResolveSources(explicit)
		}
		lookup = h.agentQuerySources(explicit)
	}
	query, lifted, changes := agentNormalizeQuery(raw, lookup)
	if len(changes) == 0 {
		return in, ""
	}
	out := make(map[string]any, len(in)+1)
	for k, v := range in {
		out[k] = v
	}
	out["query"] = query
	if len(lifted) > 0 {
		explicit := agentSourceNames(in)
		if sourceKey == "sources" {
			explicit = agentSourceNames(map[string]any{"sources": in["sources"]})
		}
		if len(explicit) == 0 {
			if sourceKey == "sources" {
				list := make([]any, 0, len(lifted))
				for _, s := range lifted {
					list = append(list, s)
				}
				out["sources"] = list
			} else {
				delete(out, "sources")
				out["source"] = strings.Join(lifted, ", ")
			}
		}
	}
	return out, agentQueryNoteText(raw, query, changes)
}

type agentQueryNoteKey struct{}

type agentQueryNoteValue struct{ query, note string }

// agentWithQueryNote carries a query rewrite to the tool's result.
func agentWithQueryNote(ctx context.Context, query, note string) context.Context {
	if note == "" {
		return ctx
	}
	return context.WithValue(ctx, agentQueryNoteKey{}, agentQueryNoteValue{query, note})
}

func agentQueryNote(ctx context.Context) (string, string) {
	v, _ := ctx.Value(agentQueryNoteKey{}).(agentQueryNoteValue)
	return v.query, v.note
}

// agentPrepareQuery normalises a built-in tool's query when it is called
// directly; in the agent loop agentFillWindow has already done it and the
// note arrives through ctx.
func (h *Services) agentPrepareQuery(ctx context.Context, in map[string]any) (context.Context, map[string]any) {
	if _, note := agentQueryNote(ctx); note != "" {
		return ctx, in
	}
	out, note := h.agentNormalizeQueryInput(in, "source")
	return agentWithQueryNote(ctx, toolString(out, "query"), note), out
}
