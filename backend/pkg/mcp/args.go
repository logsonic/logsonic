package mcp

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/araddon/dateparse"
	"github.com/mark3labs/mcp-go/mcp"
)

// stringList reads a list argument that clients send in any of three
// shapes: a JSON array, a JSON-array string ("[\"a\",\"b\"]"), or a
// comma-separated string ("a,b"). Missing or empty yields nil.
func stringList(req mcp.CallToolRequest, key string) ([]string, error) {
	raw, ok := req.GetArguments()[key]
	if !ok || raw == nil {
		return nil, nil
	}
	switch v := raw.(type) {
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			s, ok := item.(string)
			if !ok {
				return nil, fmt.Errorf("%s must contain only strings", key)
			}
			if s = strings.TrimSpace(s); s != "" {
				out = append(out, s)
			}
		}
		return out, nil
	case string:
		trimmed := strings.TrimSpace(v)
		if strings.HasPrefix(trimmed, "[") {
			var out []string
			if err := json.Unmarshal([]byte(trimmed), &out); err != nil {
				return nil, fmt.Errorf("%s: invalid JSON array: %w", key, err)
			}
			return out, nil
		}
		return splitCSV(trimmed), nil
	default:
		return nil, fmt.Errorf("%s must be an array of strings or a comma-separated string", key)
	}
}

// stringMap reads an object argument sent as a JSON object or a JSON string.
func stringMap(req mcp.CallToolRequest, key string) (map[string]string, error) {
	raw, ok := req.GetArguments()[key]
	if !ok || raw == nil {
		return nil, nil
	}
	switch v := raw.(type) {
	case map[string]any:
		out := make(map[string]string, len(v))
		for k, item := range v {
			s, ok := item.(string)
			if !ok {
				return nil, fmt.Errorf("%s.%s must be a string", key, k)
			}
			out[k] = s
		}
		return out, nil
	case string:
		if strings.TrimSpace(v) == "" {
			return nil, nil
		}
		var out map[string]string
		if err := json.Unmarshal([]byte(v), &out); err != nil {
			return nil, fmt.Errorf("%s: invalid JSON object: %w", key, err)
		}
		return out, nil
	default:
		return nil, fmt.Errorf("%s must be an object of string values", key)
	}
}

// argsWithout copies the call's arguments minus the named keys, for tools
// that forward most of their arguments to a UI command.
func argsWithout(req mcp.CallToolRequest, drop ...string) map[string]any {
	out := maps.Clone(req.GetArguments())
	if out == nil {
		out = map[string]any{}
	}
	for _, k := range drop {
		delete(out, k)
	}
	return out
}

func requiredString(req mcp.CallToolRequest, key string) (string, error) {
	v := strings.TrimSpace(req.GetString(key, ""))
	if v == "" {
		return "", fmt.Errorf("%s is required", key)
	}
	return v, nil
}

// optionalIntRange parses an optional integer argument and enforces [minVal, maxVal].
// It rejects non-integers, unparseable strings, and out-of-bounds numbers so
// malformed arguments fail loudly instead of silently falling back to defaults.
func optionalIntRange(req mcp.CallToolRequest, key string, minVal, maxVal int) (int, bool, error) {
	raw, ok := req.GetArguments()[key]
	if !ok || raw == nil {
		return 0, false, nil
	}
	var parsed int64
	switch v := raw.(type) {
	case int:
		parsed = int64(v)
	case int64:
		parsed = v
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v {
			return 0, false, fmt.Errorf("%s must be a whole integer", key)
		}
		parsed = int64(v)
	case json.Number:
		n, err := v.Int64()
		if err != nil {
			return 0, false, fmt.Errorf("%s must be an integer: %w", key, err)
		}
		parsed = n
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return 0, false, nil
		}
		n, err := strconv.ParseInt(trimmed, 10, 64)
		if err != nil {
			return 0, false, fmt.Errorf("%s must be an integer: %w", key, err)
		}
		parsed = n
	default:
		return 0, false, fmt.Errorf("%s must be an integer", key)
	}
	if parsed < int64(minVal) || parsed > int64(maxVal) {
		return 0, false, fmt.Errorf("%s must be between %d and %d", key, minVal, maxVal)
	}
	return int(parsed), true, nil
}

// optionalDateArg validates an optional RFC3339 / dateparse time bound.
// Integer strings are accepted only at the lengths dateparse treats as Unix
// seconds (10) or milliseconds (13). A shorter number is rejected so it
// cannot be forwarded and then ignored by GET /logs.
func optionalDateArg(req mcp.CallToolRequest, key string) (string, error) {
	raw, ok := req.GetArguments()[key]
	if !ok || raw == nil {
		return "", nil
	}
	var s string
	switch v := raw.(type) {
	case string:
		s = strings.TrimSpace(v)
		if s == "" {
			return "", nil
		}
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v != math.Trunc(v) {
			return "", fmt.Errorf("%s: invalid timestamp", key)
		}
		s = strconv.FormatInt(int64(v), 10)
	case int64:
		s = strconv.FormatInt(v, 10)
	case int:
		s = strconv.Itoa(v)
	default:
		return "", fmt.Errorf("%s must be an RFC3339 timestamp string", key)
	}
	if _, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return s, nil
	}
	if _, err := dateparse.ParseAny(s); err == nil {
		return s, nil
	}
	return "", fmt.Errorf("%s: invalid timestamp %q (expected RFC3339, e.g. 2025-01-15T10:00:00Z)", key, s)
}
