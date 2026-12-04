# LogSonic

> **Drop a log file, watch a folder, or livestream stdin. Search locally in milliseconds. Investigate side by side with a built-in AI agent or your own MCP client.**

[![CI](https://github.com/logsonic/logsonic/actions/workflows/ci.yml/badge.svg)](https://github.com/logsonic/logsonic/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/logsonic/logsonic?label=release)](https://github.com/logsonic/logsonic/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Stars](https://img.shields.io/github/stars/logsonic/logsonic?style=social)](https://github.com/logsonic/logsonic/stargazers)

LogSonic is a local-first log analytics and AI investigation workbench for macOS, Linux, and Windows. One self-contained binary (and a signed, notarized native macOS app) serves a fast UI, auto-detects log formats, indexes everything on disk with Bleve, and pairs manual log exploration with two agentic workflows:

1. **Built-in Investigation Agent (`Cmd/Ctrl+J`):** A resizable right-hand dock beside the log table that sweeps day-shards for rare patterns, correlates events across sources, projects its evidence directly into the table, and runs against local models (Ollama, LM Studio) or cloud endpoints (Anthropic, OpenAI, LiteLLM).
2. **Agent-first MCP Server (`/mcp` & `logsonic mcp`):** 63 tools covering ingestion, search, facets, workspaces, and live UI control (`ui_show_view`, `ui_add_filter`, `ui_set_columns`) so Claude Desktop, Cursor, Windsurf, or custom agents can query local logs and drive the open LogSonic window.

No telemetry and no required cloud: import, indexing, search, and local-model investigations (`Ollama`, `LM Studio` on `localhost`) never leave your machine, enforced by Content-Security-Policy and verified in CI. **Zero Data Retention (ZDR) is guaranteed only with local models on your desktop — using external LLM APIs sends prompts and inspected log excerpts to that third-party provider and does not guarantee ZDR.**

<img src="docs/agent-dock.jpg" alt="LogSonic Agentic Layout: log workspace with histogram and filtered table on the left, resizable AI investigation dock on the right" width="1000" />

## Highlights

- **Agentic Layout.** A `44px` top bar, grouped `56px` left icon rail (**Logs** / **Agent**, **Filters** / **Fields** / **Sources** / **Row coloring**, **Import** / **Settings**), container-adaptive log workspace, and resizable `340px`–`760px` right-hand Agent dock. The dock yields width first so the log table keeps at least `560px` before switching to an overlay, while search hints and table columns adapt to the workspace's own width.
- **Full-scan rare-pattern detection (`log_patterns`).** Scans up to `1,000,000` rows into masked templates (`Failed password for <*> from <*>`) and rare categorical values (`psp_code=invalid_amount`) so anomalies hidden in `INFO` and `WARN` lines surface alongside `ERROR` spikes.
- **Evidence-linked answers and grounding checks.** Each tool call renders compact visual summaries (peak-labelled mini histograms, ranked facet bars, before/after window deltas, rare templates, sample rows). **Show in table** applies any search step to the table (**In table**), inline code identifiers (`trace_id`, IPs, `field:value`, timestamps) click through to filter the table inside the turn's evidence window, and an advisory grounding check flags figures absent from tool results.
- **Cryptographic approval gate.** Searches, viewer changes, saved workspaces, and imports of paths or URLs you wrote in your prompt run automatically. External MCP tool calls and unrequested imports pause inline with **Deny**, **Approve all for this investigation**, and **Approve once** ([Agent Security](docs/agent-security.md)).
- **Small-model resilience.** Auto-detects local Ollama (`localhost:11434`) and LM Studio (`localhost:1234`), switches to a compact prompt and core toolset below `16,000` context tokens, repairs malformed JSON or text-written tool calls, and normalizes small-model query mistakes ([Local models](docs/local-models.md)).
- **Collapsible JSON tree & faceted inspection.** Expand any log row to browse nested JSON payloads as an interactive tree, click values in the **Fields** panel to include (`+field:"val"`) or `Alt`-click to exclude (`-field:"val"`), manage **Sources** and per-day retention, and follow directories automatically with **Watched folders**.
- **Single-surface import & `logsonic open`.** Async path-based imports with live SSE progress, cancellation, `.gz`/`.zst` streaming, mixed-format discovery, and `logsonic open app.log` from any terminal.

<img src="demo/demo.gif" alt="LogSonic demo: import logs, search them, then livestream rows with pause and resume" width="1000" />

## Agent mode

Press **Cmd/Ctrl+J** (or click **Agent** in the top bar or left icon rail) to open the agent dock beside the log workspace. Describe the problem in plain language ("checkout started failing around 11:30, find out why"), use `/` commands (`/errors`, `/spike`, `/compare`, `/import`, `/new`, `/export`), or `@`-mention indexed sources. Closing the dock or opening Settings leaves a running turn alive; the **Agent** buttons display a pulsing violet dot while working and an amber dot when waiting for approval.

### What the agent can do

| Tool | What it does |
|---|---|
| `ingest_local`, `ingest_remote`, `ingest_cloudwatch` | Import a local file or folder, a public HTTPS log file, or a CloudWatch log group (through your AWS CLI profile). Imports of paths/URLs not named in your prompt require approval. |
| `list_sources`, `log_histogram` | See what is indexed, and when activity or errors spike, with exact counts per time bucket and source |
| `log_patterns` | **Full scan for rare events.** Reads every matching row (300,000 by default, up to 1,000,000) and groups messages into templates (`Failed password for <*> from <*>`), then lists the rarest templates, rare values of categorical fields (a single `psp_code=invalid_amount` among thousands of `authorised`) and fields that appear in only a few rows. This is how the agent finds problems hidden in INFO and WARN lines rather than only looking at ERROR rows. |
| `facet_logs`, `compare_windows` | Top values per field for a slice; an incident window compared with a baseline (totals, rates, level and source changes) |
| `query_logs`, `log_context` | Matching rows with exact totals; the rows just before and after a moment (`_anchor: true` on the nearest row) |
| `save_view`, `ui_save_workspace` | Save a confirmed finding with a fixed evidence window, or save the viewer's full current setup as a workspace |
| `ui_*` | Drive the live log view: set query, time, sources, filters, columns and widths, sort, page, open left-rail panels, or switch views. Every turn that reads data ends with its evidence on screen. |
| `mcp__<server>__<tool>` | Tools from external MCP servers configured in `<storage>/mcp.json` (always gated by operator approval) |

For an open-ended request ("something is wrong, find out what"), the agent orients with `list_sources` and `log_histogram`, sweeps with `log_patterns`, narrows with facets and window comparisons, confirms with rows, projects the evidence into the log table, and saves one view per confirmed problem. Each claim cites sources, times and counts, separating real problems from routine background noise. A turn is bounded to 10 minutes, 24 model rounds and 60 tool calls.

We test this against a synthetic day of 188,864 log lines that hides an intrusion, a payment regression and a Safari-only UI bug among routine noise, plus a 187,807-line clean control day to check false positives. With `claude-sonnet-5-5`, the agent pinpoints all three real incidents blind and raises zero medium-or-higher false alarms on the clean day. On smaller models, the 53-turn scenario benchmark in [`demo/agent-eval`](demo/agent-eval/README.md) scores `53/53` on Claude Haiku 5.5 and `46/53` locally on Liquid AI's 1.7B `lfm3` via Ollama; see [Agent validation](docs/agent-validation.md).

### Connect a model

The agent speaks two API formats: the Anthropic Messages API (ending in `/v1/messages`) and OpenAI Chat Completions (ending in `/chat/completions`, served by OpenAI, Ollama, LM Studio, LiteLLM, vLLM, OpenRouter and most gateways; the model must support tool calls).

Open **Settings > Agent** (the gear in the agent dock): LogSonic automatically detects running local **Ollama** (`localhost:11434`) and **LM Studio** (`localhost:1234`) servers and lists their tool-capable models and context windows. For any other endpoint, pick **Anthropic** or **OpenAI compatible**, enter the URL, paste an API key if required, pick a model from the live dropdown, click **Test** (which verifies tool-calling support before saving), and **Save**. Settings are stored in `agent.json` (`0600`) with the API key bound to its endpoint host and never sent across redirects.

Environment variables win over saved settings (shown as locked in the UI):

| Variable | Meaning | Default |
|---|---|---|
| `LOGSONIC_AGENT_PROVIDER` | API format: `anthropic` (Messages API) or `openai` (Chat Completions) | `anthropic` |
| `LOGSONIC_AGENT_PROXY_URL` | Full endpoint, ending in `/v1/messages` (`anthropic`) or `/chat/completions` (`openai`). Plain `http://` is allowed only for `localhost`; remote endpoints must use `https://`. | `http://127.0.0.1:8789/v1/messages` |
| `LOGSONIC_AGENT_MODEL` | Model name sent with each request | `claude-sonnet-5-5` (none for `openai`) |
| `LOGSONIC_AGENT_PROXY_KEY` | Sent as `x-api-key` (`anthropic`) or `Authorization: Bearer` (`openai`). Falls back to `ANTHROPIC_API_KEY` solely for `https://api.anthropic.com` and `OPENAI_API_KEY` solely for `https://api.openai.com`. | `local-proxy` |
| `LOGSONIC_AGENT_PROFILE` | Prompt and tool set: `auto` (`compact` when known context window `< 16,000` tokens, else `full`), `full`, or `compact` | `auto` |
| `LOGSONIC_AGENT_CONTEXT` | Model context window in tokens (`0` auto-detects on local Ollama and leaves other endpoints unknown) | `0` |
| `LOGSONIC_AGENT_REASONING` | `default` or `off` (`off` sends `reasoning_effort: "none"` on OpenAI-compatible endpoints) | `default` |
| `LOGSONIC_AGENT_INGEST_ROOT` | Optional. Limits `ingest_local` to files inside this folder. Credential paths (`~/.ssh`, `~/.aws`, `.env`, etc.) are always refused. | unset |
| `LOGSONIC_AGENT_MCP_CONFIG` | Optional path to external MCP server config file | `<storage>/mcp.json` |

**Local model with Ollama or LM Studio (100% offline):** Ollama serves both [Anthropic-compatible](https://docs.ollama.com/api/anthropic-compatibility) (`/v1/messages`) and OpenAI (`/v1/chat/completions`) endpoints on port `11434`; LM Studio serves `/v1/chat/completions` on port `1234`. For step-by-step setup with a `32,768`-token window on LFM3 1.7B (or SSH port-forwarding from a GPU box), see [Run the agent on a local model](docs/local-models.md):

```bash
ollama pull qwen3-coder
export LOGSONIC_AGENT_PROXY_URL=http://localhost:11434/v1/messages
export LOGSONIC_AGENT_MODEL=qwen3-coder
logsonic
```

**Claude API (cloud):**

```bash
export LOGSONIC_AGENT_PROXY_URL=https://api.anthropic.com/v1/messages
export ANTHROPIC_API_KEY=sk-ant-...
export LOGSONIC_AGENT_MODEL=claude-sonnet-5-5   # or claude-opus-5-5
logsonic
```

**OpenAI, LM Studio, vLLM, or OpenRouter:**

```bash
export LOGSONIC_AGENT_PROVIDER=openai
export LOGSONIC_AGENT_PROXY_URL=https://api.openai.com/v1/chat/completions
export OPENAI_API_KEY=sk-...
export LOGSONIC_AGENT_MODEL=gpt-5
logsonic
```

**Amazon Bedrock, Google Vertex AI, Azure, and enterprise gateways via LiteLLM:** The [LiteLLM proxy](https://docs.litellm.ai/docs/anthropic_unified/) exposes `/v1/messages` in front of your cloud credentials:

```yaml
# litellm.yaml
model_list:
  - model_name: logs-agent
    litellm_params:
      model: bedrock/<your Bedrock model id>   # or vertex_ai/..., azure/..., openai/...
```

```bash
litellm --config litellm.yaml               # listens on port 4000
export LOGSONIC_AGENT_PROXY_URL=http://127.0.0.1:4000/v1/messages
export LOGSONIC_AGENT_MODEL=logs-agent
export LOGSONIC_AGENT_PROXY_KEY=<your LiteLLM key, if you set one>
logsonic
```

### Use other MCP servers from the agent

The built-in agent can also call tools from external MCP servers (issue trackers, runbooks on disk, metrics, deploy history). List them in `mcp.json` in your LogSonic storage folder (`~/Library/Application Support/Logsonic/mcp.json` on macOS, `%APPDATA%\Logsonic\mcp.json` on Windows, `~/.local/share/logsonic/mcp.json` on Linux, or set `LOGSONIC_AGENT_MCP_CONFIG`). **Settings > Agent** displays the exact file path, an OS-specific editor command, and live server/tool status on **Recheck**:

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/oncall-notes"],
      "tools": ["read_text_file", "list_directory", "search_files"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." }
    },
    "tickets": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ..." }
    },
    "old-server": { "command": "old-mcp", "disabled": true }
  }
}
```

- **Transports & allowlists:** Supports local `stdio` (`command` + `args` + `env`), Streamable HTTP (`"type": "http"`), and SSE (`"type": "sse"`). Use `tools` to restrict servers to read-only operations (capped at 64 tools when omitted) and `disabled: true` to pause an entry.
- **Hot-reload & isolation:** Re-read on each agent turn when `mcp.json` changes; failed servers retry at most every 30 seconds without blocking other tools. Every external MCP tool (`mcp__<server>__<tool>`) pauses for explicit operator approval before running.

### Connect external AI clients via LogSonic's MCP server

Claude Desktop, Cursor, Windsurf, and custom MCP agents connect directly to LogSonic's built-in Streamable HTTP MCP endpoint with no extra binary setup:

```json
{
  "mcpServers": {
    "logsonic": {
      "url": "http://localhost:8080/mcp"
    }
  }
}
```

Every UI capability has a matching MCP tool (`ingest_file`, `tail_file`, `create_watch`, `query_logs`, `log_distribution`, `log_facets`, `ui_show_view`, `ui_add_filter`, `ui_set_columns`, `ui_sidebar`, `ui_save_workspace`, and more, enforced by a CI parity test against all REST routes). See [MCP Setup](mcp/README.md) and the [Agent Playbook](mcp/SKILLS.md).

### What leaves your machine (ZDR & privacy)

Agent mode is optional; import, search, watched folders, livetail, and the local MCP server make zero outbound network calls. When you use the built-in agent:

- **Local models guarantee ZDR; external LLM APIs do not.** With Ollama or LM Studio on `localhost`, zero bytes leave your machine and Zero Data Retention (ZDR) is guaranteed on-device. **Using external LLM APIs (Anthropic, OpenAI, OpenRouter, or remote gateways) does NOT guarantee ZDR:** prompts, tool outputs, and log excerpts read during a turn are transmitted to that external provider under their retention and logging policies, with no automatic secret or PII redaction step. Do not connect external LLM APIs when investigating logs that cannot leave your machine.
- External MCP servers receive only the arguments passed to approved calls. Stdio child processes strip LogSonic's model credentials (`LOGSONIC_AGENT_*`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`).
- `mcp.json` can only be edited on disk; no HTTP route can register a command.
- Local imports resolve symlinks and always block credential paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `.env`, shell histories). Remote HTTPS imports reject private/loopback/link-local ranges on every hop.
- Agent routes accept loopback connections only, require local `Host`/`Origin` headers, and keep investigation history in browser `localStorage` (while session-wide approval grants live strictly in page memory). See [Agent Mode](docs/agent-mode.md) and [Agent Security](docs/agent-security.md).

## Livestream & CLI ingest

Stream logs into LogSonic while the UI is open, or import any local file straight from your terminal:

```bash
logsonic open app.log                             # auto-detect format, index by path, print UI link
tail -f /var/log/app.log | logsonic tail - --source app
logsonic tail -f /var/log/app.log --source app
```

`logsonic tail` publishes rows to the UI over SSE while indexing in the background, so pausing the browser feed never drops rows from search. See [Live Streaming](docs/live-streaming.md) or run `node demo/combined-demo.mjs`.

## Installation

### Agentic setup (paste into Claude Code, Codex, Cursor, or Windsurf)

Copy this prompt into your desktop AI coding agent to download, launch, and wire up LogSonic automatically:

```text
Download and set up LogSonic locally on my desktop:
1. Install & launch for my OS:
   - macOS: run `brew tap logsonic/logsonic && brew install logsonic`, then launch `open -a Logsonic` (or run `logsonic -open` to serve on http://localhost:8080).
   - Linux / Windows: download the latest archive for my OS and CPU architecture from https://github.com/logsonic/logsonic/releases, extract the `logsonic` binary onto my PATH, and start `logsonic` in the background on http://localhost:8080.
2. Connect MCP: add `"logsonic": { "url": "http://localhost:8080/mcp" }` to my MCP configuration and call `ping` and `log_info` to verify connectivity.
3. Offline AI for guaranteed ZDR: check if Ollama (`http://localhost:11434`) or LM Studio (`http://localhost:1234`) is available locally and configure LogSonic (`LOGSONIC_AGENT_PROXY_URL=http://localhost:11434/v1/messages`) with a local tool-capable model such as `qwen3-coder` or `lfm3:1.7b` (`PARAMETER num_ctx 32768`). Do not configure external LLM APIs without asking me first, as external APIs transmit read log excerpts off-device and do not guarantee Zero Data Retention (ZDR).
```

### Manual install (macOS, Linux, Windows)

Install on macOS with Homebrew:

```bash
brew tap logsonic/logsonic
brew install logsonic
open -a Logsonic
```

Homebrew installs the signed and notarized native **Logsonic.app** into `/Applications` and symlinks the `logsonic` CLI into your `PATH`. Launch it from Applications, Spotlight, Finder ("Open With" or drag onto the Dock icon), or run `logsonic -open` for the browser CLI workflow.

Upgrade an existing installation with:

```bash
brew update
brew upgrade logsonic
```

Or download a pre-built binary for macOS, Linux, or Windows from [GitHub Releases](https://github.com/logsonic/logsonic/releases), run `logsonic`, and open `http://localhost:8080`. For Docker, source builds, storage paths, and retention precedence, see [Installation](docs/installation.md).

## Who It's For

- Engineers and security teams who cannot upload logs to third-party cloud tools.
- AI-native developers investigating incidents with a local Ollama model, their own LLM key, or MCP clients (Claude Desktop, Cursor, Windsurf).
- Backend and SRE teams triaging multi-gigabyte dumps and live streams without standing up an ELK stack.

## Why LogSonic

| Capability | **LogSonic** | lnav | Logdy | GoAccess | Datadog / ELK |
|---|:---:|:---:|:---:|:---:|:---:|
| Fully offline / local-first | yes | yes | yes | yes | no |
| Native macOS app + browser GUI | yes | terminal | browser | HTML report | browser |
| Built-in AI investigation dock (local or cloud LLM) | yes | no | no | no | cloud only |
| MCP server with live UI control (`60+` tools) | yes | no | no | no | partial |
| Full-scan rare-pattern detection (`log_patterns`) | yes | no | no | no | paid add-on |
| Auto-detect & mixed-format Grok parsing | yes | partial | no | web logs only | yes |
| Indexed full-text search & facets | yes | yes | no | no | yes |
| Single binary, zero runtime deps | yes | yes | yes | yes | no |
| Live tail & watched folders | yes | yes | tail only | yes | yes |

## Features

- **Agentic Layout:** Side-by-side log workspace and resizable AI investigation dock (`Cmd/Ctrl+J`) with container-responsive search/columns and a `560px` log-table floor.
- **Built-in investigation agent:** Full-scan rare-pattern sweeps (`log_patterns`), window comparisons, visual step summaries, clickable evidence chips, grounding checks, small-model recovery, cryptographic approvals, and external `mcp.json` support.
- **Agent-first MCP server:** Streamable HTTP (`/mcp`) and `stdio` (`logsonic mcp`) exposing every ingest, analysis, workspace, and UI display action.
- **Native macOS app:** Signed and notarized app bundle with inset titlebar chrome, Dock/Finder path-based file drops, automatic port selection, and graceful shutdown.
- **Format detection & timestamps:** Automatic and mixed-format parsing with [log2grok](https://github.com/logsonic/log2grok), custom Grok library, multiline folding, and smart timestamp inference for year-less or timezone-less logs.
- **Fast search & structured inspection:** Time-sharded Bleve indices (plus opt-in template-compressed storage), faceted **Fields** panel (`click` to include, `Alt`-click to exclude), collapsible JSON trees in expanded rows, `↑/↓` query recall, starred queries, and saved workspaces.
- **Continuous local sources:** `logsonic open`, `logsonic tail` (stdin or file), **Watched folders**, **Sources** catalog (rename with preserved aliases, re-import, delete), and per-day retention controls.

## Documentation

- [Installation](docs/installation.md): Homebrew, app bundle, binaries, Docker, source builds, and storage paths.
- [Configuration](docs/configuration.md): command flags, environment variables, CLI subcommands, and security model.
- [Getting Started](docs/getting-started.md): the Agentic Layout, importing logs, searching, built-in agent, watched folders, and sources.
- [Agent Mode](docs/agent-mode.md): Agentic Layout geometry, streaming loop, tools, small-model recovery, grounding, and external MCP servers.
- [Agent Security](docs/agent-security.md): threat model, cryptographic approval contract, path/network guards, and E2E reproduction harness.
- [Agent Validation](docs/agent-validation.md): 188,864-line hidden-incident benchmark, clean false-positive control, and small-model results.
- [Local Models](docs/local-models.md): run the agent offline on LFM3 or Qwen with Ollama on macOS, Linux, or Windows.
- [Live Streaming](docs/live-streaming.md): `logsonic tail`, stdin streaming, server-side file following, and demos.
- [Mixed-Format Ingestion](docs/mixed-log-ingestion.md): adaptive multi-parser discovery and raw-record preservation.
- [Timestamp Resolution](docs/timestamp-resolution.md): how LogSonic derives real timestamps and when to override.
- [Development](docs/development.md): local backend/frontend setup, unit tests, browser E2E suites, and CI workflows.
- [Architecture](docs/System_Architecture.md): Agentic Layout, backend packages, storage shards, ingest sessions, and AI/MCP architecture.
- [Roadmap](ROADMAP.md): desktop-first principles, planned horizons, and what is deliberately out of scope.
- [MCP Setup](mcp/README.md): connect Claude Desktop, Cursor, Windsurf, or another MCP client.
- [Agent Playbook](mcp/SKILLS.md): query syntax, UI control recipes, and pitfalls for external AI clients.

## FAQ

**How does LogSonic handle large log files?**

Path-based imports (`logsonic open`, macOS Dock/Finder drops, watched folders, and agent local imports) stream directly from disk (including `.gz` and `.zst`) into daily time-sharded Bleve indices without browser upload size limits.

**Can I run the AI agent completely offline?**

Yes. Point **Settings > Agent** at a local Ollama (`http://localhost:11434/v1/chat/completions`) or LM Studio (`http://localhost:1234/v1/chat/completions`) model that supports tool calls. Prompts, tool calls, and log rows stay on your machine. See [Local Models](docs/local-models.md).

**Is my data sent to any servers, and is Zero Data Retention (ZDR) guaranteed?**

Never during import, search, watched folders, livetail, or local MCP queries. When you use the optional built-in agent, **ZDR is guaranteed only when running a local model on `localhost` (Ollama or LM Studio)** — using external LLM APIs sends prompts and read log excerpts to that third-party provider and does **not** guarantee ZDR. Tool arguments go only to external MCP calls you explicitly approve. See [What leaves your machine](#what-leaves-your-machine-zdr--privacy).

## Support

For issues, feature requests, or questions, open an issue on the [GitHub repository](https://github.com/logsonic/logsonic/issues).

## License

LogSonic is released under the [MIT License](LICENSE).
