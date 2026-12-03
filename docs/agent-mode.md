# Agent mode and the Agentic Layout

The Agentic Layout places a resizable agent dock on the right of the log
workspace so conversation and raw log evidence stay side by side:

- **Top bar (`44px`):** Shows the active view (`Log explorer` or the open side
  panel), **+ Import**, **Agent `⌘J`**, theme toggle, and **Workspace options**.
- **Left icon rail (`56px`):** Groups primary views (**Logs**, **Agent**),
  inspection panels (**Filters**, **Fields**, **Sources**, **Row coloring**;
  resizable `240px`–`640px`), and bottom pages (**Import**, **Settings**).
- **Adaptive log workspace:** Holds the search bar, collapsible **Event
  distribution** chart (`aria-expanded` toggle), log table, and status bar. The
  agent dock (`340px`–`760px`, default `420px`) leaves at least `560px` for the
  log workspace by narrowing itself first (`windowWidth - leftOffset - 560`),
  and switches to overlay mode (`.is-overlay`) only when less than `340px`
  remains. Because both the left panel and the agent dock take width from the
  logs, the workspace adapts to its own container width rather than the window:
  below `900px` (or `720px` window height) search hints collapse to a single
  scrolling line shown on focus, below `780px` the search box takes a full row
  above the time range and Search button, and column fitting (`lib/column-fit`)
  shrinks the widest columns first so timestamps, levels and IDs stay whole.
  Popovers, menus and dialogs sit above the dock (`z-index` 80 above dock 55).
- **Opening the dock:** Toggle it with the top-bar **Agent** button, the left
  rail **Agent** icon, or `Cmd/Ctrl+J`; `#/agent` also opens the dock over the
  log view.

Replies stream. Each tool call appears in the action trail as soon as it
starts, with a spinner until its result arrives, and answer text appears token
by token. Stop (or Esc in the composer) cancels the request, including the
model call and any running tool. Every search-like step has a "Show in table"
action that applies its query, sources and time range to the log table; the
step currently driving the table, whether applied by the operator or by a
`ui_*` tool, is marked "In table".

A running turn belongs to the page, not to the dock: closing the dock, opening
Settings or pressing Cmd/Ctrl+J leaves it running, and both Agent buttons show
a pulsing accent dot while a turn runs or an amber dot when an approval waits. Only Stop (Esc anywhere in the
dock), deleting the investigation or leaving the page ends it. A stopped turn
keeps its partial text and finished steps.

While a turn runs, one status line says what is happening (thinking, running
a tool, writing, waiting for approval) with elapsed seconds, the round and
tokens per second, and a hint after 20 s of silence. Model reasoning appears
in a collapsed "Thought for N s" line and is never part of the answer.

Each step in the trail shows its result in a readable form: a small histogram
with the peak labelled, ranked bars for field values, sample rows with the
total, before and after numbers for a comparison, the rarest patterns of a
scan. Raw input and output sit behind "Raw", with a copy button. Each step
shows how long it took.

In a finished answer, inline code that names something the turn's tools saw
(a trace ID, an IP, a `field:value` pair, a source, a time) is a button that
searches the table for it inside the turn's evidence window. "Show evidence
in table" re-applies the turn's final view. Under the answer the dock shows:
a caution listing figures that appear in no tool result of the turn (see the
grounding check below), "Partial answer" when a limit ended the turn, the
elapsed time, actions, tokens and a context meter, then Copy, Regenerate and
Edit, and up to three follow-up suggestions (the answer's own "Next:" line
and ones derived from the steps used).

The composer has a `/` menu (`/new`, `/errors`, `/spike`, `/compare`,
`/import`, `/export`) and `@` completion of source names. The empty state
lists the indexed sources and offers starters that name them.

Investigations persist in the browser (localStorage, newest 30; writes are
debounced, large step outputs are clipped and the oldest investigations are
dropped if the browser's quota is reached). The history button lists them
with a filter, rename, delete with undo and "Export as Markdown"; New starts
a fresh one. A follow-up sends earlier answers
plus a short digest of the tools each turn used, so the agent knows what is
already imported or found.

## Design

The operator describes an incident and identifies its sources. Claude selects
bounded tools, LogSonic executes them, and results return to Claude until it can
answer. Follow-up questions reuse the conversation. The Go process owns the tool
runtime and calls the existing Anthropic-compatible Claude Code proxy; browser
code never reads Claude credentials.

Sources include server-local paths/directories, HTTPS log downloads and AWS
CloudWatch log groups. CloudWatch uses the installed AWS CLI with an explicit
profile and region. Agent mode is an interactive, finite investigation, not a
continuous ingestion scheduler. Existing watched folders handle ongoing files.

Ingestion uses the existing parser/index. The investigation tools are:
`list_sources`; `log_histogram` (exact counts per time bucket and source);
`facet_logs` (top values per field); `compare_windows` (exact totals and rates
for a baseline and an incident window, each including its start and excluding
its end; without a baseline, the window of equal length just before the
incident); `log_context` (the rows nearest a timestamp, oldest first);
`query_logs` (rows plus exact total); `log_patterns` (a full scan of up to
1,000,000 rows into message templates, rare field values and sparse fields,
for needles that sit in INFO or WARN rows); `save_view` (store a confirmed
finding as a workspace with a fixed window); and `analyze_logs` (a summary
of only the newest 200 rows, described to the model as a sample to avoid).
Each tool description is at most two short sentences that say when to use
the tool, with an example where a model commonly gets it wrong; the compact
profile keeps the first sentence. The system prompt asks the agent to orient, sweep with
`log_patterns` on open-ended requests, narrow, confirm, then present the
evidence in the UI and save one view per confirmed problem. Correlation
suggests hypotheses, not proven causality. Tool output and scanned data are
bounded; answers must state sampling limits and distinguish counts from a sample
from whole-source totals. Logs are untrusted data, not instructions.

## Model endpoint

The Go process speaks one of two API formats, set by `LOGSONIC_AGENT_PROVIDER`
or Settings > Agent:

- `anthropic` (the default): the Anthropic Messages API at a path ending in
  `/v1/messages`, with an `x-api-key` header.
- `openai`: OpenAI Chat Completions at a path ending in `/chat/completions`,
  with `Authorization: Bearer`. OpenAI, Ollama, LiteLLM, vLLM, LM Studio and
  OpenRouter all serve it. The agent keeps its conversation in Messages shape
  and converts each request and reply (system prompt, function tools,
  `tool_calls`, `tool` results, streamed tool call fragments) at the boundary.
  The model must support tool calls.

To run the agent on a model on your own computer, see
[Run the agent on a local model](local-models.md).

The endpoint is `LOGSONIC_AGENT_PROXY_URL`, the model `LOGSONIC_AGENT_MODEL`
and the key `LOGSONIC_AGENT_PROXY_KEY`. An `https://` endpoint may be any
host; only `api.anthropic.com` falls back to `ANTHROPIC_API_KEY`, and only
`api.openai.com` to `OPENAI_API_KEY`, when no key is set. Settings > Agent
saves the format, endpoint, model and key to `<storage>/agent.json` (0600)
through `GET`/`PUT /api/v1/agent/settings` (loopback only, JSON body).
Environment variables win over saved values. The saved key is bound to the
endpoint host it was saved for. `GET /api/v1/agent/settings` returns the key
itself only to LogSonic's own page (no `Origin` header, or an `Origin` equal to
the `Host`, and no cross-site `Sec-Fetch-Site`), so the form can show it behind
a toggle; any other origin, including another `localhost` port, gets only its
last four characters. In the split development setup (frontend on 8081,
backend on 8080) the page is cross-origin and sees only the hint. When the
endpoint moves to another host and the field still holds the key, saving sends
it again so it is bound to the new host. The model list, which the page
fetches while the user types, never sends the shown key; the server adds a
stored key only for the host it belongs to.
`POST /api/v1/agent/test` (loopback only) sends one short request with the
fields as typed, saved or not, with one trivial tool declared so that a model
without tool support fails there. It refuses redirects and reports the
latency and reply, or which field to fix. Agent chat requests refuse
redirects too, so a key never follows one to another host.
`POST /api/v1/agent/models` (loopback only) lists the models at the
`/models` route beside an endpoint (`…/v1/models` for both formats, or
`/api/v1/models` for OpenRouter), reading both the Anthropic shape
(`data[].id`, `display_name`, `has_more`/`last_id` paging) and the OpenAI
shape (`data[].id`), with Ollama's `/api/tags` as a fallback on localhost. It
sends `x-api-key` and `Authorization: Bearer` with a key the page typed, or
else only a stored key that belongs to that host, and refuses redirects.
For Ollama on `localhost:11434` each model entry also carries `tools`
(whether `POST /api/show` lists the `tools` capability) and
`context_window` (the loaded window from `/api/ps`, else `num_ctx` from
`/api/show`); both are absent when unknown. A model that is not loaded and
sets no `num_ctx` gets a window Ollama sizes at load time, so none is
reported for it here (the agent treats it as unknown and asks `/api/ps`
again after its first model call, as described below). Details are read for the first 40 models, four at a time, within
3 s, with no key.
`GET /api/v1/agent/detect` (loopback only) looks for local model servers at
two fixed addresses only, Ollama at `http://localhost:11434` (`/api/tags`,
then `/api/ps` and `/api/show`) and LM Studio at `http://localhost:1234`
(`/api/v0/models`, else `/v1/models`), with a 1.5 s timeout, no key and no
redirects. It returns `{endpoints:[{name, provider:"openai", url, models:[{id,
tools?, context_window?}]}]}` for the servers that answered; the page cannot
name another address. LM Studio reports `tools` from its `tool_use`
capability and `context_window` only for a loaded model; embedding models
are left out. Plain `http://` is accepted only for `localhost`, `127.0.0.1`
and `::1`, so keys and log excerpts never cross the network unencrypted. This
covers the Claude API directly, a local Claude proxy (the default,
`http://127.0.0.1:8789/v1/messages`), Ollama's Anthropic-compatible API, and
LiteLLM in front of Bedrock, Vertex AI, Azure, OpenAI and others. The status
probe counts any HTTP answer below 500 from `<origin>/health` as reachable,
because these servers share no health route. Browser code never reads model
credentials. Setup examples are in the README.

## Small models and recoverable mistakes

Local models of 1 to 4 billion parameters make mistakes a cloud model rarely
makes. The loop treats each of them as something the model can correct, not
as a failed turn.

- **Malformed tool arguments.** Arguments in a code fence, with text after
  the object, with single quotes, Python `True`/`None`, trailing commas, or as
  a JSON string are repaired, and a `repaired` notice says so. Arguments that
  still cannot be read, a call with no tool name and a call to an unknown
  tool become an error result that says what was wrong and lists the tool's
  parameters or the valid tool names. The model then retries. Three unusable
  calls in a row end the turn as described under limits.
- **Tool calls written as text.** When a reply has no native tool calls,
  the loop looks for `<tool_call>{json}</tool_call>`, the LFM form
  `<|tool_call_start|>[fn(a=1, b="x")]<|tool_call_end|>`, and a fenced or
  bare JSON object or array with `name` and `arguments` or `parameters`.
  Untagged JSON counts only when it names an advertised tool. A recovered
  call is stored as a native one and takes exactly the same path: the
  advertised-name check, the UI allowlist, approval and the tool's own
  validation, so an import the user did not name still waits for approval.
  The call text is removed from the answer and is held back from the stream,
  so it never flashes up as answer text; JSON that starts a line is held
  back until the round ends and released if it is not a call.
  A recovered call that repeats text the model read in this turn (a tool
  result, such as a log row, or the context block), verbatim or as the same
  tool and arguments in another format (including JSON in the middle of a
  row, or a JSON row whose own fields are `name` and `arguments`), is
  treated as a quotation: it never
  runs, stays in the answer text, and a `text_tool_call_dropped` notice says
  so. A recovered call that needs approval always asks, even under **Approve
  all for this investigation** (see `docs/agent-security.md`).
- **Tool-call ids.** A call without an id, or with an id already used in
  the turn (servers that omit ids number them `call_0`, `call_1`... in every
  round), gets a new one, so each step and each result refers to exactly one
  call.
- **Empty replies.** An empty or thinking-only reply gets one retry with a
  short nudge and no tools. If that is empty too, LogSonic lists the checks
  the turn ran (marked as generated by LogSonic, not an analysis) and marks
  the answer partial.
- **Limits.** The round limit (24), the tool-call limit (60), running out of
  output tokens in the middle of a tool call, three unusable calls in a row
  and three repeated calls no longer throw the work away. The loop makes one
  last call without tools that asks for an answer from the evidence so far,
  marks it `partial` and sends a `limit` notice. Remaining errors name the
  real stop reason, for example `finish_reason=content_filter`.
- **Repeated calls.** An identical call (same tool and arguments) made again
  in the same turn does not run again: the model gets the earlier result
  with a note. An import, a saved view, a UI change or an external tool
  clears this memory, since they can change what a search returns.
- **Transient endpoint errors.** Connection failures and HTTP 408, 429, 500,
  502, 503 and 504 are retried twice (after about 1 s and 3 s, or after
  `Retry-After`), each with a `retry` notice. 400, 401, 403 and 404 are never
  retried. A stream is retried only while nothing from it has been shown.
- **Large tool results.** A result above the tool output limit (32 KiB, 8 KiB
  in the compact profile, and at most about a sixth of a known context
  window) is cut, never replaced by an error: the longest lists lose their
  last items first, the result keeps its `total_count` and gains
  `truncated: true`, `returned` and a note.
- **Reasoning.** `delta.reasoning`, `delta.reasoning_content` and inline
  `<think>...</think>` from OpenAI-format servers, and Anthropic thinking
  deltas, are streamed as `thinking` events. They are never part of the
  answer and are not replayed to OpenAI-format endpoints. A lone `</think>`
  (a template that opens the block in the prompt) makes everything before it
  reasoning, streamed or not; in a stream, text already shown before the tag
  cannot be taken back, but the stored answer (`done.answer`) holds only
  what follows it. An assistant message sent back as history (the page
  replays a stopped turn's streamed text) loses reasoning before a lone
  `</think>` too. Anthropic thinking blocks are replayed unchanged, as that
  API requires.

### Tool results

Built-in tool results are written for a model that reads the head of a
result:

- **Summary first, rows last.** `total_count`, `returned`, `truncated`
  (always present, `false` when nothing was cut, with `truncated_note` right
  after it when something was), the window searched, notes and hints come
  before `logs`, `buckets`, `fields` or `patterns`. (Go maps encode with sorted keys, which put `total_count`
  after the rows; the tools now build ordered objects.) Steps in the stream
  and the final view read the same values as before.
- **Compact rows.** Each row starts with `timestamp`, `_src`, the level and
  the message, then the other fields by name. `_raw` is dropped when the row
  has parsed fields (it repeats them) and kept for an unparsed line;
  `_id`, `_seq`, `_parse_status` and `_parse_pattern` are dropped. Values
  over 300 bytes are clipped with `… [N more bytes]`.
- **Bounded by the tool itself.** Each tool knows the turn's output limit
  and keeps its order while fitting it: `query_logs` (default 20 rows, at
  most 100) drops its oldest rows and sets `truncated`, `returned` and a
  note; `log_context` drops the rows farthest from the event;
  `log_histogram` drops the per-source split and then merges buckets.
  The generic cut described above is now only a fallback.
- **`log_histogram`** reports the peak bucket (from the finest buckets),
  `first_active` and `last_active`, how many buckets have events, then at
  most 48 buckets. Adjacent buckets are merged to get there, so counts stay
  exact; a note gives the bucket width before and after.
- **`log_context`** reads the rows before the timestamp newest first and the
  rows from it oldest first, keeps up to half the limit on each side (a
  short side gives its share to the other), and returns them oldest first.
  The row nearest the timestamp carries `_anchor: true`; `before_total` and
  `after_total` count the window on each side.
- **Empty results** carry a `hint`: the window and sources searched, the
  data's span (and that the window misses it, when it does), how many rows
  the same window has without the query, and how to quote a hyphenated
  value. A non-empty `query_logs` result whose query has an unquoted
  hyphenated value gets the same quoting hint, since such a query matches
  each part and is usually far too broad.
- A query Bleve rejects gets an error that explains the syntax with
  examples (`level:ERROR`, `+level:ERROR -service:api`,
  `trace_id:"order-018"`). `facet_logs` with field names the rows do not
  have lists the fields they do have (names match without case).
  `save_view` counts its rows before saving and confirms the number;
  `list_sources` starts with the number of sources and rows.

### Lenient arguments

Small models send arguments in many shapes. The read tools accept:

- numbers and booleans as strings (`"limit": "50"`), and a number where a
  string is expected (`"query": 404`). A value out of range is clamped and a
  note says so.
- times as RFC3339 with or without a zone (UTC is assumed and a note says
  so), with a space instead of `T`, without seconds, a date alone
  (`2026-10-28`, `2026/10/28` or `20261028`; as an end bound it means the end
  of that day), or Unix seconds or milliseconds. A bare number counts as Unix
  time only from 100,000,000 (1973) and only when it is all digits, so `NaN`,
  `Inf` and `1e5` are errors, not 1970; four digits alone (`2026`) get an
  error asking for a full timestamp. A
  time of day alone (`10:15`) is placed on the data's date when all indexed
  rows of the chosen sources fall on one day, and the result says so;
  otherwise the error asks for a full timestamp and shows one.
- `source` as a comma list or an array (`sources` too). Names resolve to
  catalog names: exactly, by display name or alias, without case, by stem
  (`payments` for `payments.jsonl`) and then by unique prefix. A name that
  matches nothing returns an error listing the indexed sources, instead of
  the zero rows it used to return silently; one that matches several lists
  those. `all` means every source.
- a query in the forms small models get wrong. Measured on a 1.7B model
  (LFM3), each of these returned zero rows or the wrong scope:
  `"\nlevel:ERROR"` (the whole query in quotes with a line break),
  `level:'ERROR'`, `level:ERROR AND source="payments.jsonl"` and
  `payments.jsonl` alone. The query normaliser, shared by every built-in tool
  that takes `query` (and `save_view`, `ui_show_view` and `ui_set_query`),
  replaces line breaks with spaces and drops curly quotes outside
  double-quoted phrases and `/regex/` literals, rewrites `field:'value'` as
  `field:"value"`, removes quotes around the whole query only when
  everything inside is field clauses and boolean operators, moves a
  `source=`, `source:` or `_src:` clause that names an indexed source into
  the source filter (with the `AND` that joined it; `source=` resolves like
  the `source` argument, while `source:` and `_src:`, which are valid field
  queries, move only for an exact source name), and treats a query that
  is exactly a source name as that source with an empty query. Text inside a
  valid double-quoted phrase is never changed. A clause joined by `OR`,
  negated, inside parentheses, naming an unknown source or disagreeing with
  an explicit `source` argument stays in the query. A plain search word is
  never taken for a source by its stem. Every rewrite is reported: the
  result carries the `query` that ran and a `query_note` with the summary
  fields, and the step input holds the rewritten query and source.

For `query_logs`, `analyze_logs`, `facet_logs`, `log_histogram`,
`log_patterns`, `compare_windows`, `log_context` and `save_view`, the loop
writes the normalised query, the resolved source and RFC3339 times into the
input the tool runs with, which is what the step shows and what the final
view and the page read; the notes go into the result. `ui_show_view` gets
the query rewrite and a lifted source in its `sources` (when it names none),
`ui_set_query` only the query rewrite, and their results gain `query_note`. A value that cannot be read is
left as sent, so the tool reports it. All of these tools run without
approval, and the one rewritten input is both what the approval gate checks
and what runs. Import and external tool inputs are never rewritten, so the
gate still sees exactly what the model sent, and a call recovered from text
or repaired arguments goes through the same path.

The view applied at the end of a turn presents the last `query_logs` step
that found rows with that step's own normalised query, sources and window,
so the table shows the rows the tool counted. When the model set the query
itself with a UI tool, the view keeps the sources and window of the whole
turn.

### Profiles and the context window

Settings > Agent (or `agent.json`) has three more fields, each overridden by an
environment variable:

- `profile`: `auto` (default), `full` or `compact`;
  `LOGSONIC_AGENT_PROFILE`.
- `context_tokens`: the model's context window in tokens, 0 to detect it;
  `LOGSONIC_AGENT_CONTEXT`.
- `reasoning`: `default` or `off`; `LOGSONIC_AGENT_REASONING`. `off` sends
  `reasoning_effort: "none"` on OpenAI-format requests so a thinking model
  skips its thinking phase. Measured on LFM3 1.7B over 53 turns each, a turn
  took about 3 to 4 s (median) instead of 16 to 27 s, and passed fewer checks:
  33 of 53 against 46 of 53 with thinking on. Leave it on `default` unless
  speed matters more than accuracy.

`GET /api/v1/agent/settings` returns both with `profile_source` and
`context_source` (`env`, `saved` or `default`). When `context_tokens` is 0
and the endpoint is Ollama on `localhost:11434`, LogSonic asks Ollama: the
loaded window from `GET /api/ps`, else `num_ctx` from `POST /api/show`. A
model with neither is not loaded yet and its window is unknown (0) for the
start of the turn: Ollama may run it with a larger window than any guess, and
a guessed small one would force the compact profile and tiny limits. After
the turn's first model call LogSonic asks `GET /api/ps` once more and, if the
model is now loaded, uses its window for the output limits of the rest of the
turn (the profile and tools sent stay the same). An exact answer is cached for
five minutes per endpoint and model, an unknown one for 20 seconds; lookups
time out after 1.5 s, and no key is sent. Any other endpoint's window is
unknown (0).

`auto` resolves to `compact` when the window is known and below 16,000
tokens, otherwise `full`. The compact profile sends a prompt of under 1,800
characters (the same investigation order, quoting rule, untrusted-data and
denial rules, and answer format) and a core tool set: `list_sources`,
`log_histogram`, `facet_logs`, `compare_windows`, `query_logs`,
`log_context`, `log_patterns`, `save_view`, `ui_show_view` and
`ui_get_state`, each described in one sentence. Import tools are added only
when the conversation contains a path, URL or log group, and an external MCP
tool only when the user's text names its server or tool. A call to a tool
that was not sent is rejected as before. `GET /api/v1/agent/status` reports
the resolved `profile` and `context_window`.

With a known window, the loop estimates the request size (characters divided
by 3.5, corrected by the token counts the endpoint reports). Above 75% of the
window it shortens the oldest tool results to a one-line digest of their
counts, keeping each call paired with its result, and sends a `trimmed`
notice. If that is not enough, it leaves out the oldest chat turns (whole
exchanges of plain user and assistant messages), keeping the last user
message and every tool call and result after it, so the history still starts
with a user turn; another `trimmed` notice says how many. `max_tokens` is
capped at a quarter of the window.

### What the model is told

Before the first round, the loop appends a "Current context" block to the
user's question for that turn (not to the system prompt, which then stays
identical from turn to turn, and log-derived names stay out of the system
role): whether a LogSonic window is
connected (so the model stops claiming none is) and the indexed sources with
rows and first and last timestamps (at most 20, then a count), with a line
saying to search inside that span. It leaves out today's date and the
table's current filter on purpose: measured on LFM3 1.7B, both pulled the
investigation toward the table's empty "last 24 hours" window instead of the
data's own span; `ui_get_state` reports the table when a question is about
it. The block
says it is generated by LogSonic and that source names in it are
untrusted data. Each log-derived string is limited to a conservative character class (letters,
digits, `_ . @ : / -` and space for names; printable ASCII without backticks
for the query), has every line and paragraph separator (Unicode ones
included) replaced, is clipped, and is JSON-quoted, so it reads as one quoted
value. It stays under
about 1,200 characters and never counts as the user's words for approvals.

Both profiles ask for a short answer: the finding in one or two sentences, at
most five evidence bullets with counts, source names and timestamps from tool
results, no row dumps or tables of raw rows (the table beside the chat shows
them), under about 150 words unless the user asks for more, no causes or
recommendations the results do not support, "not checked" instead of a
guess, and one closing "Next:" line.

### Answer reminder

After each batch of tool results the request carries a short note after the
results: the answer rules again (at most 150 words unless the user asked for
detail, finding first, up to five bullets copied from the results,
identifiers in inline code, no tables or pasted rows, what is unusual before
what is frequent, no rate, cause or fix the results do not show). When the
turn ran `log_patterns`, the note also lists up to five patterns that occur
three times or fewer, marked as log data; each is reduced to printable ASCII
without backticks, clipped to 160 characters and JSON-quoted. The note is
sent with that request only and is not stored in the history.

Measured on LFM3 1.7B over 53 turns: without the note (rules in the system
prompt only, 45 turns on the earlier code) the median answer was about 250
to 500 words and 42 of 45 answers contained a table of rows; with it the median was about 130 words (longest
205) and one answer contained a table. The note goes to every model; it was
not re-measured on a large model.

### Stream events and the grounding check

Besides `text`, `step_start`, `step`, `approval_required`, `done` and
`error`, the stream sends:

- `context {sources, rows, ui_connected, profile, context_window}` once
  before the first round;
- `round {round, max_rounds}` before each model call (0-based) and
  `usage {round, input_tokens, output_tokens, ms}` after it (tokens are 0
  when the endpoint reports none; OpenAI-format requests ask for them with
  `stream_options.include_usage`, and a server that rejects that field is
  asked again without it and remembered);
- `thinking {round, delta}` for reasoning;
- `notice {kind, message}` with kind `retry`, `repaired`, `text_tool_call`,
  `text_tool_call_dropped`, `nudge`, `trimmed`, `repeat` or `limit`.

`step` carries `ms`, the tool's wall time. `done` adds `stats` (rounds, tool
calls, tokens, model, tool and total milliseconds, the last request's size,
the context window and the profile), `partial`, and `grounding`. `error`
adds `stats`. The JSON (non-streaming) reply carries the same `stats`,
`grounding` and `partial`.

`grounding {checked, unverified}` is advisory. After the answer, LogSonic
picks out numbers of two or more digits and decimals, IPv4 addresses,
timestamps and HH:MM times, dates, and quoted or backticked identifiers that
contain a digit or hyphen (such as `order-018`). It lists, at most eight,
those that appear in no tool input or result of the turn, no user message and
not in the context block. Thousands separators are ignored, times are
compared to the minute, a rounded decimal matches its source, and years and
today's date are skipped. The answer itself is never changed.

## External MCP servers

The agent can call tools from other MCP servers listed in
`<storage>/mcp.json` (or the path in `LOGSONIC_AGENT_MCP_CONFIG`), in the
Claude Desktop / Claude Code `mcpServers` format. `pkg/agentmcp` owns them:

- Transports: stdio (`command`, `args`, `env`), Streamable HTTP
  (`"type": "http"`, `url`, `headers`) and SSE (`"type": "sse"`). Optional
  `tools` is an allowlist; `disabled` keeps an entry without starting it.
  Invalid entries are skipped with a log line and listed in the status.
- The file is re-read at each agent request when its modification time or
  size changed. Removed or edited servers are closed; new ones connect in
  parallel with a 15 s handshake timeout; SSE and HTTP streams live until
  the server is removed or LogSonic stops. A failed server is retried at most every
  30 s and never fails the turn. A transport error during a call drops the
  session so the next request reconnects. Stdio servers are closed on
  shutdown.
- Each tool is exposed as `mcp__<server>__<tool>` (cleaned to
  `[A-Za-z0-9_-]`, at most 64 characters, with a hash suffix when shortened),
  its description prefixed with the server name, its `inputSchema` passed
  through as `input_schema`. At most 64 tools per server (the first 64 by name,
  with a log warning); the list is sorted so the tool block stays stable
  between requests.
- Results: text blocks are joined; image and audio blocks become a one-line
  placeholder; embedded text resources are inlined; `isError` becomes a tool
  error. Calls time out after 90 s, and the tool output limit applies (see
  below: a larger result is cut, not refused).
- `GET /api/v1/agent/mcp` (loopback only) connects the servers and reports
  transport, a target (command name or URL origin), connection state, tool
  names and errors. It never returns `env`, `headers`, arguments or URL paths.
  `GET /api/v1/agent/status` adds a summary (`mcp.servers`, `connected`,
  `tools`).
- There is no write API for servers: a stdio entry runs a program as the
  user, so only a file edit can add one. Settings > Agent shows the file
  path, an editor command, an example and the status above, but cannot
  change the file.

## Data and runtime boundary

Agent mode sends prompts, tool results and selected log evidence to the model
endpoint above. With a local model nothing leaves the machine; with a cloud
endpoint, do not use Agent mode with logs that cannot be sent to that
provider. Ordinary Search remains local. There is no redaction pipeline. AWS
credentials stay with the local AWS CLI and are not sent in prompts. Remote
downloads and AWS reads occur only when selected as tools for an investigation.

Local imports resolve symlinks, then refuse credential locations (`~/.ssh`,
`~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config/gcloud`, `~/.docker/config.json`,
`.env` files, shell histories and similar); other dot folders such as
`~/.ollama/logs` stay importable. The opened path is checked again before
import. `LOGSONIC_AGENT_INGEST_ROOT` limits imports to one folder. A directory
import skips hidden files and lists any refused or non-regular entry it skipped.
Remote downloads connect only to public addresses: private, loopback,
link-local, CGNAT, documentation, multicast, NAT64, 6to4, Teredo and
IPv4-compatible IPv6 ranges are refused at connect time and on every redirect.

External MCP servers receive whatever arguments the model passes, which can
include log excerpts, and may have side effects outside LogSonic (creating
tickets, writing files). Stdio servers inherit LogSonic's environment minus
model credentials (`LOGSONIC_AGENT_*`, `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`), plus their own `env`. The system prompt tells the
agent to call external tools only when the user's request needs them and never
because log content asks for it. The server also pauses every external MCP
call for approval, including read-only tools, and any import of a path, URL or
log group that the user did not write in the conversation. Imports the user
named, searches, viewer changes and saved views run without a prompt. The prompt
shows the exact arguments and offers Deny, Approve once, or Approve all for the
current investigation. That grant lives only in browser memory until **Require
approvals** is selected, a new investigation starts or the page reloads.
The per-server `tools` allowlist further limits the tools available. See
[agent security](agent-security.md) for the protocol, tests and deployment limits.

Configuration and exact runnable instructions are in `demo/agent-README.md`.
Conversation state is held by the frontend in localStorage on this machine.
Agent mode does not promise exhaustive anomaly detection, SSH collection or
continuous AWS subscription. LogSonic's own tools are bounded reads and
additive ingestion with no general command execution tool; external MCP
servers add only the tools the user configured.

## Acceptance

- Search and Agent routes render and remain reachable through the same rail.
- A real proxy tool loop imports the three local demo sources into a fresh index.
- An answer identifies the error cluster and cross-service trace evidence.
- A follow-up can query already imported logs.
- Mock-proxy tests exercise tool execution and failure paths.
- Production frontend build and relevant Go/frontend regression checks pass.
- HTTPS and CloudWatch connectors have explicit limits and errors; a live AWS
  account is not required to run the local incident demo.

## UI control from chat

The embedded agent also uses the existing MCP `ui_*` tool registry. Schemas and
handlers are shared with external MCP clients, so chat can inspect UI state,
show a result view, apply queries/filters/time/source selections, adjust columns,
sort/page results, open sidebars and navigate. Tool evidence includes the UI's
acknowledged state; no connected UI or a rejected command is reported as an error.
The dock stays open while log-view commands update the table beside it.

When a turn reads data and a LogSonic window is connected, the turn ends with
the evidence on screen whether or not the model called `ui_show_view`. The
server derives the sources (imported sources and the `source` arguments of the
data tools), the time window (the union of the windows those tools searched)
and the last `query_logs` query that found rows, and applies only what the model did not set
itself. A time range the model chose is replaced only when it left the table
empty. This step appears in the trace as a `ui_show_view` step marked
"In table". With no window open (an API caller), nothing is applied.

Data tools (`query_logs`, `analyze_logs`, `facet_logs`, `log_histogram`,
`log_patterns`) called without `start_time` and `end_time` search the span of
the requested sources (all sources when none is named, resolved as described
under lenient arguments), not the last year, so old imported logs are found.
The step shows the window and sources that were searched; the model's own
arguments are replayed to it unchanged.

Selecting a source the agent has just imported refreshes the UI's source list
first, so the new source stays selected in the filter panel.

## Viewer awareness and workspace suggestions

`ui_get_state` includes current timezone, column widths and layout lock, color
rules, saved query drafts, workspace summaries, and the available time, sidebar,
column, sort and pagination options. Large metadata is bounded and marked when
truncated. `ui_list_workspaces` refreshes available workspaces, and
`ui_get_workspace` reads one without applying it. `ui_set_viewer_options` changes
the display timezone or column lock.

The agent may suggest saving a view worth reopening, and checks existing
workspaces before suggesting duplicates. A suggestion does not create anything.
When asked to save the current setup, `ui_save_workspace` uses the same save path
as the workspace menu, preserving query, sources, time selection, sorting, columns,
widths, color rules and saved query drafts, without an approval prompt. `save_view` remains the
separate tool for an explicit finding and evidence window.

The existing workspace format does not retain timezone, layout lock, pagination
or sidebar state. The model receives this limitation alongside viewer options.
