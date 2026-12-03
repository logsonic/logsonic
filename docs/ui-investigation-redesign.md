# LogSonic Agentic Layout

LogSonic pairs manual log exploration with a built-in AI investigation dock in a single workspace. Chat started above the logs in early prototypes and moved to a right-hand dock beside the log table so evidence and reasoning remain visible together. External MCP UI controls share the same state bridge.

## Direction

Desktop coding agents keep conversation, progress trails, approvals, and live workspace previews side by side with progressive detail. LogSonic applies that pattern to log evidence: the table, distribution chart, and facet panels stay live on the left while the agent streams tool steps and grounded answers on the right.

References inspected:
- https://claude.com/blog/claude-code-desktop-redesign
- https://cursor.com/docs/agent/overview

The visual language uses neutral panel surfaces, graphite text, and violet accents for active selections. System sans type preserves native rendering while timestamps, queries, and identifiers stay monospaced, with zero remote font requests.

## Layout and interaction

- **Shell zones:** Top bar (`44px`, clearing macOS traffic lights in `Logsonic.app`), left icon rail (`56px`), optional left inspection sidebar (`240px`–`640px`), central log workspace, and resizable right-hand Agent dock (`340px`–`760px`, default `420px`).
- **Navigation hierarchy:** The left rail groups primary modes (**Logs**, **Agent**), inspection tools (**Filters**, **Fields**, **Sources**, **Row coloring**), and bottom actions (**Import**, **Settings**). Top-bar actions expose **+ Import**, **Agent `⌘J`**, theme switching, and **Workspace options** (including protected log deletion). Both Agent buttons display a pulsing dot while a turn runs and an amber dot when an approval is pending.
- **Container-adaptive workspace:** Because both the left inspection sidebar and the right Agent dock share width with the log view, the workspace responds to its own container width (`@container workspace`) rather than viewport width:
  - The dock yields width first so the log workspace keeps at least `560px`, switching to `.is-overlay` only when less than `340px` remains.
  - Below `900px` workspace width (or `720px` window height), search syntax and field hints collapse into one horizontally scrolling row shown only on focus.
  - Below `780px` workspace width, the search box takes a full line above the time range picker and Search button.
  - Column fitting (`lib/column-fit`) shrinks the widest columns first so timestamps, levels, and IDs remain readable.
- **Evidence-linked agent dock:** Steps stream in with wall-clock durations and compact visual summaries (peak-labelled mini histograms, ranked facet bars, before/after window deltas, rare templates, sample rows, and expandable raw JSON). Search steps offer **Show in table** and highlight **In table** when active; inline code tokens in answers that match observed evidence click through to filter the table inside the turn's evidence window. Risky calls (external MCP tools and unrequested imports) pause inline with an approval card (**Deny**, **Approve all for this investigation**, **Approve once**).
- **Restrained table styling:** Log rows use compact severity badges and optional row-coloring rules rather than saturated full-row fills, and expanded rows render JSON fields as collapsible trees.

## Verification

Covered by 48 frontend test files (573 unit tests), TypeScript checks, production Vite builds, the embedded network/CSP audit (`frontend/e2e-network-audit.mjs`), the 14-check hostile-model and approval browser harness (`demo/agent-security-e2e.mjs`), and live MCP UI round-trips (`demo/agent-demo.mjs`, `demo/agent-ui-demo.mjs`).
