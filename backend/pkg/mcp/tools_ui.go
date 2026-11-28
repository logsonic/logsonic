package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
)

// uiCommandTimeoutMS is how long the server waits for the UI's ack. The
// browser caps its own work per command at 8s (search and chart waits
// included), so leave room for that and stay under the 30s HTTP client
// timeout.
const uiCommandTimeoutMS = 10000

// maxShowViewFilters bounds ui_show_view: each filter is one UI round trip.
const maxShowViewFilters = 8

var apiErrorRE = regexp.MustCompile(`(?s)^LogSonic API (\d+): (.*)$`)

// uiTimeoutMessage is what the model sees when the UI did not answer: the
// command may still have been applied, so it must check before retrying.
func uiTimeoutMessage() string {
	return fmt.Sprintf("the LogSonic UI did not answer within %ds; the change may still have applied. "+
		"Call ui_get_state to check before retrying", uiCommandTimeoutMS/1000)
}

// uiCommand sends one command to the connected web UI via POST /ui/command
// and returns the UI's response (status, visible summary, warnings, state
// after the command). A rejected command or a timeout becomes a short,
// readable error instead of the raw HTTP body.
func (c *client) uiCommand(ctx context.Context, cmdType string, args map[string]any) (json.RawMessage, error) {
	if args == nil {
		args = map[string]any{}
	}
	data, err := c.postContext(ctx, "/ui/command", map[string]any{
		"type":       cmdType,
		"args":       args,
		"timeout_ms": uiCommandTimeoutMS,
	})
	if err != nil {
		return nil, uiCommandError(err)
	}
	return shapeUIResponse(data), nil
}

// uiCommandError turns the server's error responses into plain messages.
// no_ui_connected keeps its status word: callers match on it.
func uiCommandError(err error) error {
	m := apiErrorRE.FindStringSubmatch(err.Error())
	if m == nil {
		return err
	}
	code, _ := strconv.Atoi(m[1])
	var body struct {
		Status   string          `json:"status"`
		Error    string          `json:"error"`
		Warnings []string        `json:"warnings"`
		State    json.RawMessage `json:"state"`
	}
	if json.Unmarshal([]byte(m[2]), &body) != nil {
		if code == 504 {
			return errors.New(uiTimeoutMessage())
		}
		return err
	}
	switch {
	case body.Status == "timeout" || code == 504:
		return errors.New(uiTimeoutMessage())
	case body.Status == "error" && code == 422:
		msg := body.Error
		if msg == "" {
			msg = "the UI rejected the command"
		}
		var parts []string
		parts = append(parts, msg)
		if len(body.Warnings) > 0 {
			parts = append(parts, "warnings: "+strings.Join(body.Warnings, "; "))
		}
		var state struct {
			Visible json.RawMessage `json:"visible"`
		}
		if len(body.State) > 0 && json.Unmarshal(body.State, &state) == nil && len(state.Visible) > 0 {
			parts = append(parts, "visible: "+string(state.Visible))
		}
		return errors.New(strings.Join(parts, "\n"))
	}
	return err
}

// shapeUIResponse puts the summary first: status, visible (what the table
// shows, copied from state.visible), warnings, then the rest, state last.
// Unknown or non-object bodies pass through unchanged.
func shapeUIResponse(data json.RawMessage) json.RawMessage {
	var top map[string]json.RawMessage
	if json.Unmarshal(data, &top) != nil {
		return data
	}
	if _, ok := top["visible"]; !ok {
		var state struct {
			Visible json.RawMessage `json:"visible"`
		}
		if raw, ok := top["state"]; ok && json.Unmarshal(raw, &state) == nil && len(state.Visible) > 0 {
			top["visible"] = state.Visible
		}
	}
	return orderedJSON(top, []string{"status", "error", "visible", "warnings"}, []string{"state"})
}

// orderedJSON encodes an object with the first keys in order, then the
// remaining keys sorted, then the last keys.
func orderedJSON(m map[string]json.RawMessage, first, last []string) json.RawMessage {
	placed := map[string]bool{}
	var keys []string
	for _, k := range first {
		if _, ok := m[k]; ok {
			keys = append(keys, k)
			placed[k] = true
		}
	}
	for _, k := range last {
		placed[k] = true
	}
	var middle []string
	for k := range m {
		if !placed[k] {
			middle = append(middle, k)
		}
	}
	sort.Strings(middle)
	keys = append(keys, middle...)
	for _, k := range last {
		if _, ok := m[k]; ok {
			keys = append(keys, k)
		}
	}
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		name, _ := json.Marshal(k)
		buf.Write(name)
		buf.WriteByte(':')
		buf.Write(m[k])
	}
	buf.WriteByte('}')
	return buf.Bytes()
}

// uiTool registers a tool that sends one UI command; shape builds the
// command's args from the call (nil sends none).
func uiTool(s *server.MCPServer, c *client, tool mcp.Tool, cmdType string, shape func(mcp.CallToolRequest) (map[string]any, error)) {
	s.AddTool(tool, func(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		args := map[string]any{}
		if shape != nil {
			var err error
			if args, err = shape(req); err != nil {
				return resultErr(err), nil
			}
		}
		data, err := c.uiCommand(ctx, cmdType, args)
		if err != nil {
			return resultErr(err), nil
		}
		return resultText(data), nil
	})
}

var runArg = mcp.WithBoolean("run", mcp.Description("Run the search after the change (default true). Pass false to batch several changes, then call ui_run_search."))

func registerUITools(s *server.MCPServer, c *client) {
	// --------------------------------------------------------------- ui_focus
	s.AddTool(mcp.NewTool("ui_focus",
		mcp.WithDescription("Bring the LogSonic app window to the front (macOS app), optionally at a route. "+
			"In browser mode nothing raises a window: give the user ui_url instead so they can open it."),
		mcp.WithString("route", mcp.Description("Optional route: / (logs), /import, /settings/patterns, /settings/storage, /settings/watches")),
	), func(_ context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		route := strings.TrimSpace(req.GetString("route", ""))
		body := map[string]string{}
		if route != "" {
			if !strings.HasPrefix(route, "#") {
				route = "#" + route
			}
			body["route"] = route
		}
		if _, err := c.post("/ui/focus", body); err != nil {
			return resultErr(err), nil
		}
		return jsonResult(map[string]string{"status": "ok", "ui_url": c.serverBaseURL() + "/"}), nil
	})

	// ----------------------------------------------------------- ui_get_state
	uiTool(s, c, mcp.NewTool("ui_get_state",
		mcp.WithDescription("Read the full LogSonic viewer state and available options: query, filters, sources, time and timezone, columns and widths, layout lock, sort, page, preview rows, sidebar, color rules, saved query drafts, and bounded workspace summaries. "+
			"Other ui_* tools return a compact state after their change, led by visible {rows_total, rows_on_page, empty, error, still_loading}. "+
			"Fails with no_ui_connected when no UI is open (then use ui_focus, or ask the user to open the server URL)."),
		mcp.WithReadOnlyHintAnnotation(true),
	), "get_state", nil)

	uiTool(s, c, mcp.NewTool("ui_list_workspaces",
		mcp.WithDescription("Refresh and list saved workspace summaries in the connected UI (up to 100, with a truncation indicator)."),
		mcp.WithReadOnlyHintAnnotation(true),
	), "list_workspaces", nil)

	uiTool(s, c, mcp.NewTool("ui_get_workspace",
		mcp.WithDescription("Refresh and read a saved workspace by id without applying it to the viewer. Returns requested_workspace in the state; large workspaces are summarized with truncated=true."),
		mcp.WithString("id", mcp.Required(), mcp.Description("Workspace id")),
		mcp.WithReadOnlyHintAnnotation(true),
	), "get_workspace", func(req mcp.CallToolRequest) (map[string]any, error) {
		id, err := requiredString(req, "id")
		return map[string]any{"id": id}, err
	})

	uiTool(s, c, mcp.NewTool("ui_save_workspace",
		mcp.WithDescription("Save the current viewer as a new workspace: query, sources, time, sort, columns and widths, color rules, and saved query drafts. Returns saved_workspace id and name. Timezone, column lock, page, and sidebar are viewer preferences and are not saved by the workspace format."),
		mcp.WithString("name", mcp.Required(), mcp.Description("Workspace name")),
		mcp.WithString("description", mcp.Description("Optional description")),
	), "save_workspace", func(req mcp.CallToolRequest) (map[string]any, error) {
		name, err := requiredString(req, "name")
		if err != nil {
			return nil, err
		}
		return map[string]any{"name": name, "description": req.GetString("description", "")}, nil
	})

	uiTool(s, c, mcp.NewTool("ui_set_viewer_options",
		mcp.WithDescription("Set viewer-only preferences. timezone must be a valid IANA timezone; column_locked controls column layout editing. These preferences are not saved in workspaces."),
		mcp.WithString("timezone", mcp.Description("IANA timezone, for example Europe/Zurich")),
		mcp.WithBoolean("column_locked", mcp.Description("Lock or unlock column layout")),
	), "set_viewer_options", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// ----------------------------------------------------------- ui_navigate
	uiTool(s, c, mcp.NewTool("ui_navigate",
		mcp.WithDescription("Switch the UI to a page."),
		mcp.WithString("route", mcp.Required(), mcp.Enum("/", "/agent", "/import", "/settings/patterns", "/settings/storage", "/settings/watches", "/settings/mcp", "/settings/about"),
			mcp.Description("/ is the log viewer; /agent shows logs and chat")),
	), "navigate", func(req mcp.CallToolRequest) (map[string]any, error) {
		route, err := requiredString(req, "route")
		return map[string]any{"route": route}, err
	})

	// ----------------------------------------------------------- ui_show_view
	s.AddTool(mcp.NewTool("ui_show_view",
		mcp.WithDescription("Set up the whole log view in one call and run one search: query, time range, sources, filters, columns, sort. "+
			"Only the fields you pass change. The usual way to show the user an analysis result."),
		mcp.WithString("query", mcp.Description("Bleve query (replaces the current one; filters below are added on top)")),
		mcp.WithString("relative_time", mcp.Description(relativeTimeHelp)),
		mcp.WithString("start_date", mcp.Description("Absolute start, RFC3339 or Unix ms (with end_date); no zone means UTC")),
		mcp.WithString("end_date", mcp.Description("Absolute end, RFC3339 or Unix ms (with start_date); no zone means UTC")),
		mcp.WithArray("sources", mcp.WithStringItems(), mcp.Description("Sources to show (empty array = all); \"payments\" matches payments.jsonl")),
		mcp.WithArray("filters", mcp.Description("Up to 8 field filters: [{\"field\":\"level\",\"value\":\"error\"},{\"field\":\"host\",\"value\":\"db1\",\"exclude\":true}]; \"level:error\" and \"-host:db1\" also work"),
			mcp.Items(map[string]any{"type": "object", "properties": map[string]any{
				"field": map[string]any{"type": "string"}, "value": map[string]any{"type": "string"}, "exclude": map[string]any{"type": "boolean"},
			}, "required": []string{"field", "value"}})),
		mcp.WithArray("columns", mcp.WithStringItems(), mcp.Description("Columns to show, in order (timestamp is always first)")),
		mcp.WithString("sort_by", mcp.Description("Sort field")),
		mcp.WithString("sort_order", mcp.Enum("asc", "desc"), mcp.Description("Sort order")),
	), func(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		steps, notes, err := showViewSteps(req)
		if err != nil {
			return resultErr(err), nil
		}
		var last json.RawMessage
		warnings := append([]string(nil), notes...)
		var applied []string
		for _, step := range steps {
			data, err := c.uiCommand(ctx, step.cmd, step.args)
			if err != nil {
				msg := fmt.Sprintf("%s: %v", step.cmd, err)
				if len(applied) > 0 {
					msg += fmt.Sprintf("\nEarlier changes in this call were applied (%s); call ui_get_state to see the table before retrying.",
						strings.Join(applied, ", "))
				}
				return resultErr(errors.New(msg)), nil
			}
			applied = append(applied, step.cmd)
			var resp struct {
				Warnings []string `json:"warnings"`
			}
			if json.Unmarshal(data, &resp) == nil {
				warnings = append(warnings, resp.Warnings...)
			}
			last = data
		}
		var out map[string]json.RawMessage
		if json.Unmarshal(last, &out) != nil {
			return resultText(last), nil
		}
		if len(warnings) > 0 {
			encoded, _ := json.Marshal(warnings)
			out["warnings"] = encoded
		}
		return resultText(shapeUIResponse(orderedJSON(out, nil, nil))), nil
	})

	// ------------------------------------------------------------ ui_set_query
	uiTool(s, c, mcp.NewTool("ui_set_query",
		mcp.WithDescription("Replace the search bar query (Bleve syntax, same as query_logs) and run it. Empty string clears it."),
		mcp.WithString("query", mcp.Required(), mcp.Description("Bleve query")),
		runArg,
	), "set_query", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// ------------------------------------------------------------- ui_set_time
	uiTool(s, c, mcp.NewTool("ui_set_time",
		mcp.WithDescription("Set the UI time range: a relative preset, or an absolute start/end."),
		mcp.WithString("relative", mcp.Description(relativeTimeHelp)),
		mcp.WithString("start", mcp.Description("Absolute start, RFC3339 or Unix ms; no zone means UTC")),
		mcp.WithString("end", mcp.Description("Absolute end, RFC3339 or Unix ms; no zone means UTC")),
		runArg,
	), "set_time", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// ---------------------------------------------------------- ui_set_sources
	uiTool(s, c, mcp.NewTool("ui_set_sources",
		mcp.WithDescription("Choose which sources the UI shows. Empty list shows all. Names match case-insensitively and by unique stem (\"payments\" -> payments.jsonl); an unknown name fails with the list of available sources."),
		mcp.WithArray("sources", mcp.WithStringItems(), mcp.Description("Source names (list_sources)")),
		runArg,
	), "set_sources", func(req mcp.CallToolRequest) (map[string]any, error) {
		sources, err := stringList(req, "sources")
		if sources == nil {
			sources = []string{}
		}
		args := argsWithout(req)
		args["sources"] = sources
		return args, err
	})

	// ---------------------------------------------------------- ui_set_columns
	s.AddTool(mcp.NewTool("ui_set_columns",
		mcp.WithDescription("Choose the log table's columns. mode=set replaces the visible columns (in this order), "+
			"mode=show adds columns, mode=hide removes them. timestamp is mandatory and always shown first. "+
			"Unknown names come back as warnings; state.columns.available lists the valid ones."),
		mcp.WithArray("columns", mcp.Required(), mcp.WithStringItems(), mcp.Description("Column names")),
		mcp.WithString("mode", mcp.Enum("set", "show", "hide"), mcp.Description("Default set")),
	), func(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		columns, err := stringList(req, "columns")
		if err != nil {
			return resultErr(err), nil
		}
		cmd := map[string]string{"set": "set_columns", "show": "show_columns", "hide": "hide_columns"}[req.GetString("mode", "set")]
		if cmd == "" {
			return resultErr(fmt.Errorf("mode must be set, show or hide")), nil
		}
		data, err := c.uiCommand(ctx, cmd, map[string]any{"columns": columns})
		if err != nil {
			return resultErr(err), nil
		}
		return resultText(data), nil
	})

	// ------------------------------------------------------ ui_set_column_widths
	uiTool(s, c, mcp.NewTool("ui_set_column_widths",
		mcp.WithDescription("Set column widths in pixels, e.g. {\"message\": 600}."),
		mcp.WithObject("widths", mcp.Required(), mcp.Description("Column -> width in px")),
	), "set_column_widths", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// ----------------------------------------------------------- ui_add_filter
	uiTool(s, c, mcp.NewTool("ui_add_filter",
		mcp.WithDescription("Add a field filter to the UI search, like clicking a value in the Fields panel: adds +field:\"value\" "+
			"(or -field:\"value\" with exclude=true) to the query and runs it. Adding the same filter twice is a no-op; "+
			"adding the opposite polarity flips it."),
		mcp.WithString("field", mcp.Required(), mcp.Description("Field name (letters, digits, _ and .)")),
		mcp.WithString("value", mcp.Required(), mcp.Description("Exact value")),
		mcp.WithBoolean("exclude", mcp.Description("Exclude matching rows instead of requiring them")),
		runArg,
	), "add_filter", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// -------------------------------------------------------- ui_remove_filter
	uiTool(s, c, mcp.NewTool("ui_remove_filter",
		mcp.WithDescription("Remove a field filter from the UI search. With value, removes that field/value (either polarity); without, every filter on the field."),
		mcp.WithString("field", mcp.Required(), mcp.Description("Field name")),
		mcp.WithString("value", mcp.Description("Value to remove (omit for all values of the field)")),
		runArg,
	), "remove_filter", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// -------------------------------------------------------- ui_clear_filters
	uiTool(s, c, mcp.NewTool("ui_clear_filters",
		mcp.WithDescription("Clear the UI search. keep_text=true drops only field filters and keeps the free-text part."),
		mcp.WithBoolean("keep_text", mcp.Description("Keep free text, drop only field filters")),
		runArg,
	), "clear_filters", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// ------------------------------------------------------------- ui_set_sort
	uiTool(s, c, mcp.NewTool("ui_set_sort",
		mcp.WithDescription("Sort the log table by a field."),
		mcp.WithString("field", mcp.Description("Field (default: current)")),
		mcp.WithString("order", mcp.Enum("asc", "desc"), mcp.Description("Order (default: current)")),
	), "set_sort", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// ------------------------------------------------------------- ui_set_page
	uiTool(s, c, mcp.NewTool("ui_set_page",
		mcp.WithDescription("Go to a result page and/or change the page size."),
		mcp.WithNumber("page", mcp.Description("1-based page")),
		mcp.WithNumber("page_size", mcp.Description("Rows per page, 1-10000")),
	), "set_page", func(req mcp.CallToolRequest) (map[string]any, error) {
		return argsWithout(req), nil
	})

	// -------------------------------------------------------- ui_fields_panel
	uiTool(s, c, mcp.NewTool("ui_fields_panel",
		mcp.WithDescription("Open or close the Fields panel (top values per field for the current search)."),
		mcp.WithBoolean("open", mcp.Required(), mcp.Description("true to open")),
	), "set_fields_panel", func(req mcp.CallToolRequest) (map[string]any, error) {
		open, err := requiredBool(req, "open")
		return map[string]any{"open": open}, err
	})

	// ------------------------------------------------------------- ui_sidebar
	uiTool(s, c, mcp.NewTool("ui_sidebar",
		mcp.WithDescription("Open or close a log-view sidebar panel: filter (source checkboxes), fields (top values per field), "+
			"sources (source list and import history), styling (color rules). Opening one replaces the open one. "+
			"state.sidebar reports what is shown."),
		mcp.WithString("panel", mcp.Required(), mcp.Enum("filter", "fields", "sources", "styling"), mcp.Description("Panel")),
		mcp.WithBoolean("open", mcp.Required(), mcp.Description("true to open, false to close")),
	), "set_sidebar", func(req mcp.CallToolRequest) (map[string]any, error) {
		panel, err := requiredString(req, "panel")
		if err != nil {
			return nil, err
		}
		open, err := requiredBool(req, "open")
		return map[string]any{"panel": panel, "open": open}, err
	})

	// -------------------------------------------------------- ui_open_workspace
	uiTool(s, c, mcp.NewTool("ui_open_workspace",
		mcp.WithDescription("Load a saved workspace into the UI (query, time, sources, columns, color rules) and run it."),
		mcp.WithString("id", mcp.Required(), mcp.Description("Workspace id (list_workspaces)")),
	), "open_workspace", func(req mcp.CallToolRequest) (map[string]any, error) {
		id, err := requiredString(req, "id")
		return map[string]any{"id": id}, err
	})

	// ----------------------------------------------------------- ui_run_search
	uiTool(s, c, mcp.NewTool("ui_run_search",
		mcp.WithDescription("Run the UI's current search (after changes made with run=false)."),
	), "run_search", nil)
}

type uiStep struct {
	cmd  string
	args map[string]any
}

const relativeTimeHelp = "Relative range: last-5-minutes, last-15-minutes, last-30-minutes, last-60-minutes, last-24-hours, last-7-days, last-30-days, last-quarter, year-to-date, last-1-year, last-10-years, all-time. Short forms such as 1h, 90m, 7d, last hour and today are accepted."

// requiredBool reads a boolean that small models may send as a string
// ("true", "no") or a number (1/0). Missing or unreadable values fail
// instead of silently defaulting.
func requiredBool(req mcp.CallToolRequest, key string) (bool, error) {
	raw, ok := req.GetArguments()[key]
	if !ok || raw == nil {
		return false, fmt.Errorf("%s is required (true or false)", key)
	}
	if b, ok := lenientBool(raw); ok {
		return b, nil
	}
	return false, fmt.Errorf("%s must be true or false", key)
}

func lenientBool(v any) (bool, bool) {
	switch b := v.(type) {
	case bool:
		return b, true
	case float64:
		if b == 1 || b == 0 {
			return b == 1, true
		}
	case int:
		if b == 1 || b == 0 {
			return b == 1, true
		}
	case string:
		switch strings.ToLower(strings.TrimSpace(b)) {
		case "true", "yes", "y", "on", "1":
			return true, true
		case "false", "no", "n", "off", "0":
			return false, true
		}
	}
	return false, false
}

// showViewSteps turns ui_show_view's arguments into UI commands that each
// skip the search (run:false), then one run_search, then the columns. It
// also returns notes on how loosely shaped arguments were read.
func showViewSteps(req mcp.CallToolRequest) ([]uiStep, []string, error) {
	args := req.GetArguments()
	noRun := func(m map[string]any) map[string]any {
		m["run"] = false
		return m
	}
	var steps []uiStep
	var notes []string
	if q, ok := args["query"]; ok && q != nil {
		steps = append(steps, uiStep{"set_query", noRun(map[string]any{"query": fmt.Sprint(q)})})
	}
	rel := strings.TrimSpace(req.GetString("relative_time", ""))
	start, end := timeArg(args["start_date"]), timeArg(args["end_date"])
	switch {
	case start != nil || end != nil:
		if start == nil || end == nil {
			return nil, nil, fmt.Errorf("pass both start_date and end_date")
		}
		if rel != "" {
			notes = append(notes, "both relative_time and start_date/end_date were given; used start_date/end_date")
		}
		steps = append(steps, uiStep{"set_time", noRun(map[string]any{"start": start, "end": end})})
	case rel != "":
		steps = append(steps, uiStep{"set_time", noRun(map[string]any{"relative": rel})})
	}
	if _, ok := args["sources"]; ok {
		sources, err := stringList(req, "sources")
		if err != nil {
			return nil, nil, err
		}
		if sources == nil {
			sources = []string{}
		}
		steps = append(steps, uiStep{"set_sources", noRun(map[string]any{"sources": sources})})
	}
	if raw, ok := args["filters"]; ok {
		filters, filterNotes, err := parseFilters(raw)
		if err != nil {
			return nil, nil, err
		}
		if len(filters) > maxShowViewFilters {
			return nil, nil, fmt.Errorf("ui_show_view accepts at most %d filters; put the rest in query", maxShowViewFilters)
		}
		notes = append(notes, filterNotes...)
		for _, f := range filters {
			f["run"] = false
			steps = append(steps, uiStep{"add_filter", f})
		}
	}
	if by, order := strings.TrimSpace(req.GetString("sort_by", "")), strings.TrimSpace(req.GetString("sort_order", "")); by != "" || order != "" {
		sort := map[string]any{}
		if by != "" {
			sort["field"] = by
		}
		if order != "" {
			sort["order"] = strings.ToLower(order)
		}
		steps = append(steps, uiStep{"set_sort", sort})
	}
	steps = append(steps, uiStep{"run_search", map[string]any{}})
	// Columns last: once the search has run, the UI knows which columns
	// exist and warns about unknown names.
	if _, ok := args["columns"]; ok {
		columns, err := stringList(req, "columns")
		if err != nil {
			return nil, nil, err
		}
		steps = append(steps, uiStep{"set_columns", map[string]any{"columns": columns}})
	}
	return steps, notes, nil
}

// timeArg keeps a start/end value as sent (string or Unix number) so the
// UI can read it; empty strings count as absent.
func timeArg(v any) any {
	switch t := v.(type) {
	case nil:
		return nil
	case string:
		if s := strings.TrimSpace(t); s != "" {
			return s
		}
		return nil
	default:
		return t
	}
}

var filterFieldRE = regexp.MustCompile(`^[A-Za-z0-9_.@]+$`)

var filterStartRE = regexp.MustCompile(`^\s*[+!-]?[A-Za-z0-9_.@]+\s*(:|=|!=|==)`)

// splitFilterString splits a comma-separated filter string, but only at
// commas that begin another field:value filter, so a comma inside a value
// ("message:connection reset, retrying") stays part of that value.
func splitFilterString(s string) []string {
	var parts []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == ',' && filterStartRE.MatchString(s[i+1:]) {
			parts = append(parts, s[start:i])
			start = i + 1
		}
	}
	parts = append(parts, s[start:])
	out := parts[:0]
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// parseFilters reads ui_show_view filters in the shapes models send:
// an array (or one object) of {field, value, exclude?}, single-key objects
// ({"level":"error"}), strings ("level:error", "+level:error",
// "-host:db1", "host!=db1", "level=error"), a JSON string of any of these,
// or a comma-separated string of filter strings (split only where the next
// piece starts with field:value). Notes describe readings.
func parseFilters(raw any) ([]map[string]any, []string, error) {
	var notes []string
	if s, ok := raw.(string); ok {
		s = strings.TrimSpace(s)
		if s == "" {
			return nil, nil, nil
		}
		if strings.HasPrefix(s, "[") || strings.HasPrefix(s, "{") {
			var v any
			if err := json.Unmarshal([]byte(s), &v); err != nil {
				return nil, nil, fmt.Errorf("filters: invalid JSON: %w", err)
			}
			raw = v
		} else {
			var list []any
			for _, part := range splitFilterString(s) {
				list = append(list, part)
			}
			raw = list
		}
	}
	if m, ok := raw.(map[string]any); ok {
		raw = []any{m}
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, nil, fmt.Errorf("filters must be an array of {field, value, exclude?}")
	}
	out := make([]map[string]any, 0, len(list))
	for i, item := range list {
		var field string
		var value any
		exclude := false
		switch v := item.(type) {
		case string:
			f, val, ex, err := parseFilterString(v)
			if err != nil {
				return nil, nil, fmt.Errorf("filters[%d]: %w", i, err)
			}
			field, value, exclude = f, val, ex
			sign := ""
			if exclude {
				sign = " (excluded)"
			}
			notes = append(notes, fmt.Sprintf("read filter %q as %s = %s%s", v, field, val, sign))
		case map[string]any:
			field, _ = v["field"].(string)
			value = v["value"]
			if field == "" && len(v) == 1 {
				for k, val := range v {
					field, value = k, val
				}
			}
			if ex, ok := v["exclude"]; ok && ex != nil {
				b, ok := lenientBool(ex)
				if !ok {
					return nil, nil, fmt.Errorf("filters[%d].exclude must be true or false", i)
				}
				exclude = b
			}
		default:
			return nil, nil, fmt.Errorf("filters[%d] must be an object like {\"field\":\"level\",\"value\":\"error\"} or a string like \"level:error\"", i)
		}
		field = strings.TrimSpace(field)
		if field == "" || value == nil {
			return nil, nil, fmt.Errorf("filters[%d] needs field and value", i)
		}
		f := map[string]any{"field": field, "value": fmt.Sprint(value)}
		if exclude {
			f["exclude"] = true
		}
		out = append(out, f)
	}
	return out, notes, nil
}

// parseFilterString reads "level:error", "+level:error", "-host:db1",
// "!host:db1", "host!=db1", "level=error" and quoted values.
func parseFilterString(s string) (field, value string, exclude bool, err error) {
	s = strings.TrimSpace(s)
	switch {
	case strings.HasPrefix(s, "-"), strings.HasPrefix(s, "!"):
		exclude = true
		s = s[1:]
	case strings.HasPrefix(s, "+"):
		s = s[1:]
	}
	sep := -1
	width := 1
	for i := 0; i < len(s); i++ {
		if strings.HasPrefix(s[i:], "!=") {
			sep, width, exclude = i, 2, true
			break
		}
		if strings.HasPrefix(s[i:], "==") {
			sep, width = i, 2
			break
		}
		if s[i] == ':' || s[i] == '=' {
			sep = i
			break
		}
	}
	if sep <= 0 {
		return "", "", false, fmt.Errorf("%q is not field:value", s)
	}
	field = strings.TrimSpace(s[:sep])
	value = strings.TrimSpace(s[sep+width:])
	if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
		value = value[1 : len(value)-1]
	}
	if !filterFieldRE.MatchString(field) || value == "" {
		return "", "", false, fmt.Errorf("%q is not field:value", s)
	}
	return field, value, exclude, nil
}
