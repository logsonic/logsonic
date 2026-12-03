# Getting Started

## The Agentic Layout

LogSonic arranges manual search and AI investigation side by side in one workspace so log evidence stays visible while you or the agent work:

- **Top bar:** Shows the active view (`Log explorer` or the open side panel), **+ Import**, **Agent `⌘J`** (with a pulsing accent dot while a turn runs and an amber dot when an approval waits), the theme switcher, and **Workspace options** (`...` for storage details, MCP setup, and clearing logs).
- **Left icon rail:** Groups primary views (**Logs**, **Agent**), inspection panels (**Filters**, **Fields**, **Sources**, **Row coloring**), and setup pages (**Import**, **Settings**). Clicking an active inspection icon collapses its side panel.
- **Adaptive log workspace:** Holds the search bar (`/` or `Cmd/Ctrl+K`), collapsible **Event distribution** chart, virtualized log table (click any row to inspect fields and expand nested JSON trees), and status bar. Because both the left inspection panel and the right agent dock share horizontal room with the logs, the workspace adapts to its own container width: below `900px` (or `720px` window height) search hints collapse to a single scrolling row shown on focus, below `780px` the search input takes its own row above the time range picker, and wide columns shrink first so timestamps, levels, and IDs stay whole.
- **Right-hand Agent dock (`Cmd/Ctrl+J`):** Resizable between `340px` and `760px` (default `420px`). It yields its own width first so the log workspace keeps at least `560px`, and switches to an overlay only when less than `340px` remains.

## Import Logs

1. Start LogSonic and open `http://localhost:8080` (or launch **Logsonic.app** on macOS).
2. Click **+ Import** in the top bar or **Import** in the left rail.
3. Drop one or many `.log`, `.txt`, or `.json` files into the file picker. In the macOS app, you can also drop a file onto the Dock icon or use Finder's "Open With" — the app hands the server the file's path, and the server reads it from disk (gzip and zstd are detected automatically), so there's no size limit and no browser round-trip.
4. LogSonic auto-detects the format for each file with [log2grok](https://github.com/logsonic/log2grok). If detection succeeds, the page shows a **Pattern found** badge with a coverage score. If not, paste a custom Grok pattern and test it inline against a sample.
5. Confirm timestamp resolution and click **Import**. Files are indexed in parallel and become searchable as soon as ingestion completes.

For timestamp controls, see [Timestamp Resolution](timestamp-resolution.md).

## Search And Analysis

1. Focus the search bar with `/` or `Cmd/Ctrl+K` to filter logs by keywords, field clauses (`level:error`), exclusions (`-service:test`), regex, and time range. Recall earlier searches with `↑` and `↓`, or star queries in the search box menu.
2. Open **Fields** in the left rail to click values to include (`+field:"value"`) or `Alt`-click to exclude (`-field:"value"`), **Filters** to scope by source, or **Row coloring** to highlight matching rows.
3. Expand any row in the table to inspect extracted fields and browse structured JSON payloads as a collapsible tree.
4. Save recurring views from the **Workspaces** menu under the search bar to restore query, time range, sources, columns, widths, and row coloring later.

## Investigate With The Built-In Agent

Press `Cmd/Ctrl+J` (or click **Agent** in the top bar or left rail) to open the agent dock beside the log table:

1. Connect an Anthropic or OpenAI-compatible endpoint (including local Ollama or LM Studio models) in **Settings → Agent** (the gear icon in the dock header).
2. Ask a question in plain language or use `/` commands (`/errors`, `/spike`, `/compare`, `/import`, `/new`, `/export`) and `@` source completion.
3. Watch each tool step stream into the action trail. Click **Show in table** on any search step to load its exact query, sources, and time range on the left (the active step shows **In table**), or click inline code identifiers in the answer (trace IDs, IPs, `field:value` pairs, timestamps) to filter the table inside the turn's evidence window.

For model setup, security boundaries, and local model tuning, see [Agent Mode](agent-mode.md), [Local Models](local-models.md), and [Agent Security](agent-security.md).

## Watch A Folder

**Settings → Watched folders** points LogSonic at a directory: every file whose name matches the pattern (default `*.log`) is read when it appears and followed as it grows, with no further import step. Choose **Auto-detect per file** or a saved Grok pattern, and optionally include subfolders. Files land under sources named `watch.<folder>.<file>`, so they show up in the Sources panel and the `_src` facet like any import; the status bar shows **Watching N folders** while a watch is running.

Watches survive restarts and continue from where each file was left, so an appended line is indexed once. Rotated files (renamed away and recreated) are read from the start again. Compressed files (`.gz`, `.zst`) in the folder are imported once but not followed. Pause a watch to stop following without forgetting its files; delete it to stop for good — rows already indexed stay. Up to 100 files per folder are tracked.

## Managing Sources

Every import, live tail or stream becomes a **source** (the `_src` field on each row). Click **Sources** in the left rail to see them all with their row counts; expand one for where it came from, which pattern parsed it, the days it covers and its import history.

- **Rename** gives a source a display name. Searches by the old and new names both keep working — the stored `_src` never changes, and the Filter tab, source chips and the Fields panel keep showing it.
- **Re-import** re-reads a source that was imported by path (Dock drop, Finder "Open With", `POST /ingest/file`) with the same pattern and settings, replacing its rows. Sources uploaded from the browser have no file path to re-read, so the button is disabled for them.
- **Delete** removes a source's rows from every day. The confirmation names the row count; it can't be undone, and it is refused while a live tail or an import is still writing to that source.

**Settings → Storage** shows what is on disk per day with a **Delete** per day, the total size, and where the index lives (in the macOS app, **Reveal in Finder**). It is also where retention is set: **Keep logs for N days** is saved to the index's `config.json` and takes precedence over the `-retention-days` flag — `0` keeps everything. Older days are removed at startup, once a day, and right after you save. See [Retention precedence](configuration.md#retention-precedence) for the full order.

The same operations are available on the API: `GET /api/v1/sources`, `DELETE /api/v1/sources/{name}`, `PATCH /api/v1/sources/{name}`, `POST /api/v1/sources/{name}/reimport`, and `GET`/`PUT /api/v1/storage`, `DELETE /api/v1/storage/days/{date}` — documented in the Swagger UI at `/api/v1/swagger/index.html`.

## MCP Server For AI Clients

LogSonic ships with an MCP server so Claude Desktop, Cursor, Windsurf, and other MCP-capable clients can query your logs and drive the open UI.

- Setup: [mcp/README.md](../mcp/README.md)
- Agent playbook: [mcp/SKILLS.md](../mcp/SKILLS.md)

Point your client at the playbook so the model knows which tools and query patterns to use.
