# LogSonic

> **Drop a log file, watch a folder, or pipe stdin. Search locally in milliseconds, and investigate problems side by side with an AI assistant.**

[![CI](https://github.com/logsonic/logsonic/actions/workflows/ci.yml/badge.svg)](https://github.com/logsonic/logsonic/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/logsonic/logsonic?label=release)](https://github.com/logsonic/logsonic/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Stars](https://img.shields.io/github/stars/logsonic/logsonic?style=social)](https://github.com/logsonic/logsonic/stargazers)

LogSonic is a local-first log analyzer for macOS, Linux, and Windows. One self-contained binary (and a signed macOS app) detects common log formats, indexes everything on your disk, and pairs fast manual search with an optional AI investigation panel and an MCP (Model Context Protocol) server for tools like Claude Desktop, Cursor, and Windsurf.

Import and search never make network calls. Pairing the AI panel with a local model (Ollama or LM Studio) keeps every log line on your machine.

<img src="docs/agent-dock.jpg" alt="LogSonic workspace: log histogram and filtered table on the left, AI investigation panel on the right" width="1000" />

## Quick start

**macOS (Homebrew: native app and `logsonic` CLI):**

```bash
brew tap logsonic/logsonic
brew install logsonic
open -a Logsonic
```

**Linux, Windows, or Docker:** download a pre-built binary from [GitHub Releases](https://github.com/logsonic/logsonic/releases), run `logsonic`, and open `http://localhost:8080`. Or run the container:

```bash
docker run -p 8080:8080 -v logsonic-data:/data logsonic
```

See [Installation](docs/installation.md) for upgrades, Docker builds, source builds, and storage paths.

**Open a file or follow a live stream from your terminal:**

```bash
logsonic open app.log                             # detect format, index, and print UI link
logsonic tail -f /var/log/app.log --source app    # follow a growing file
tail -f /var/log/app.log | logsonic tail - --source app
```

See [Live Streaming](docs/live-streaming.md) for stdin and file-following options.

<details>
<summary><strong>One-paste setup for Claude Code, Codex, Cursor, or Windsurf</strong></summary>

Paste this prompt into your coding agent to install LogSonic and connect its local MCP server automatically:

```text
Download and set up LogSonic locally on my desktop:
1. Install & launch for my OS:
   - macOS: run `brew tap logsonic/logsonic && brew install logsonic`, then launch `open -a Logsonic` (or run `logsonic -open` to serve on http://localhost:8080).
   - Linux / Windows: download the latest archive for my OS and CPU architecture from https://github.com/logsonic/logsonic/releases, extract the `logsonic` binary onto my PATH, and start `logsonic` in the background on http://localhost:8080.
2. Connect MCP: add `"logsonic": { "url": "http://localhost:8080/mcp" }` to my MCP configuration and call `ping` and `log_info` to verify connectivity.
3. Offline AI for guaranteed ZDR: check if Ollama (`http://localhost:11434`) or LM Studio (`http://localhost:1234`) is available locally and configure LogSonic (`LOGSONIC_AGENT_PROXY_URL=http://localhost:11434/v1/messages`) with a local tool-capable model such as `qwen3-coder` or `lfm3:1.7b` (`PARAMETER num_ctx 32768`). Do not configure external LLM APIs without asking me first, as external APIs transmit read log excerpts off-device and do not guarantee Zero Data Retention (ZDR).
```

</details>

## What you can do

- **Import any common format.** Auto-detects JSON lines, Nginx, Apache, syslog, mixed-format files, and multiline stack traces (including `.gz` and `.zst` archives), or lets you save custom Grok (log-parsing) rules.
- **Search and slice in milliseconds.** Indexes logs by day on disk with Bleve, an embedded full-text search engine. Filter by field (`+level:error -service:test`), click values in the **Fields** panel to include (`Alt`-click to exclude), and expand any row into a collapsible JSON tree.
- **Follow live logs without losing lines.** Watch whole folders or pipe `stdin`. Pausing the live browser feed never drops lines being indexed in the background.
- **Investigate incidents with AI (`Cmd/Ctrl+J`).** Ask plain questions ("checkout started failing around 11:30, why?") in the right-hand panel. Every answer links its claims and identifiers (`trace_id`, IPs, timestamps) directly to the matching rows in the table.
- **Find rare anomalies (`log_patterns`).** Scans up to 1,000,000 lines and groups messages into templates (`Failed password for <*> from <*>`) so rare failures hidden in `INFO` and `WARN` lines stand out alongside `ERROR` spikes.
- **Control LogSonic from external AI clients.** Serves 60+ MCP tools at `http://localhost:8080/mcp` for ingestion, search, facets, saved workspaces, and live UI updates.

<img src="demo/demo.gif" alt="LogSonic demo: import logs, search them, then livestream rows with pause and resume" width="1000" />

## Agent mode

Press **Cmd/Ctrl+J** (or click **Agent**) to open the investigation panel beside the log table. When you ask an open-ended question, the agent checks indexed sources and time histograms, sweeps for rare patterns (`log_patterns`), compares the problem window against a quiet baseline, inspects surrounding rows, and puts the matching evidence on screen. Searches and view updates run automatically; importing paths you did not name or calling external MCP tools pauses for your approval ([Agent Mode](docs/agent-mode.md), [Agent Security](docs/agent-security.md)).

Tested blind on a 188,864-line synthetic day with three hidden incidents plus a 187,807-line clean control day, `claude-sonnet-5-5` pinpoints all three incidents with zero medium-or-higher false alarms. Small local models such as 1.7B `lfm3` also run offline through a compact tool profile ([Agent Validation](docs/agent-validation.md), [`demo/agent-eval`](demo/agent-eval/README.md)).

### Connect a model

Open **Settings > Agent** (the gear icon in the agent panel) to pick a detected local **Ollama** (`localhost:11434`) or **LM Studio** (`localhost:1234`) model, or enter any [Anthropic-compatible](https://docs.ollama.com/api/anthropic-compatibility) (`/v1/messages`) or OpenAI-compatible (`/chat/completions`) endpoint and click **Test**.

You can also configure models with environment variables (full list in [Configuration](docs/configuration.md)):

```bash
# Offline local model with Ollama (see docs/local-models.md)
ollama pull qwen3-coder
export LOGSONIC_AGENT_PROXY_URL=http://localhost:11434/v1/messages
export LOGSONIC_AGENT_MODEL=qwen3-coder
logsonic
```

```bash
# Claude API (cloud)
export LOGSONIC_AGENT_PROXY_URL=https://api.anthropic.com/v1/messages
export ANTHROPIC_API_KEY=sk-ant-...
export LOGSONIC_AGENT_MODEL=claude-sonnet-5-5
logsonic
```

```bash
# OpenAI, LM Studio, vLLM, or OpenRouter
export LOGSONIC_AGENT_PROVIDER=openai
export LOGSONIC_AGENT_PROXY_URL=https://api.openai.com/v1/chat/completions
export OPENAI_API_KEY=sk-...
export LOGSONIC_AGENT_MODEL=gpt-5
logsonic
```

For Amazon Bedrock, Google Vertex AI, or Azure, point `LOGSONIC_AGENT_PROXY_URL` at a local [LiteLLM proxy](https://docs.litellm.ai/docs/anthropic_unified/) exposing `/v1/messages` in front of your cloud credentials. See [Local Models](docs/local-models.md) for offline tuning tips.

### Give the agent external MCP tools

List external MCP servers (runbooks, issue trackers, or metrics) in `mcp.json` inside your LogSonic storage directory (`~/Library/Application Support/Logsonic/mcp.json` on macOS, `~/.local/share/logsonic/mcp.json` on Linux, `%APPDATA%\Logsonic\mcp.json` on Windows). Every external tool call (`mcp__<server>__<tool>`) pauses for your approval before running:

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/oncall-notes"],
      "tools": ["read_text_file", "list_directory", "search_files"]
    },
    "tickets": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ..." }
    }
  }
}
```

## Connect Claude Desktop, Cursor, or Windsurf

Point any MCP client at LogSonic's built-in HTTP endpoint (no extra binary setup required):

```json
{
  "mcpServers": {
    "logsonic": {
      "url": "http://localhost:8080/mcp"
    }
  }
}
```

See [MCP Setup](mcp/README.md) and the [Agent Playbook](mcp/SKILLS.md) for tool recipes and stdio usage (`logsonic mcp`).

## Privacy & Zero Data Retention (ZDR)

- **Core log features are 100% local:** Import, indexing, search, watched folders, live tail, and local MCP queries make zero outbound network calls, enforced by browser Content-Security-Policy and verified in CI.
- **Local models guarantee ZDR:** Running the built-in agent on `localhost` with Ollama or LM Studio sends zero bytes off your machine. Zero Data Retention (ZDR, meaning no third party receives or stores your logs) holds on-device.
- **External LLM APIs do not guarantee ZDR:** Pointing the agent at Anthropic, OpenAI, OpenRouter, or a remote gateway sends your prompts and the log excerpts read during that turn to that provider under their retention policy, with no automatic PII or secret redaction. Use a local model whenever logs cannot leave your machine.
- **Local path guards:** Agent imports always block credential paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `.env`, shell histories), agent HTTP routes accept local loopback callers only, and `mcp.json` can only be edited on disk.

## How LogSonic compares

| Capability | **LogSonic** | lnav | Logdy | GoAccess | Datadog / ELK |
|---|:---:|:---:|:---:|:---:|:---:|
| Fully offline / local-first | yes | yes | yes | yes | no |
| Native macOS app + browser GUI | yes | terminal | browser | HTML report | browser |
| Built-in AI investigation panel (local or cloud LLM) | yes | no | no | no | cloud only |
| MCP server with live UI control (`60+` tools) | yes | no | no | no | partial |
| Full-scan rare-pattern detection (`log_patterns`) | yes | no | no | no | paid add-on |
| Auto-detect & mixed-format Grok parsing | yes | partial | no | web logs only | yes |
| Indexed full-text search & facets | yes | yes | no | no | yes |
| Single binary, zero runtime deps | yes | yes | yes | yes | no |
| Live tail & watched folders | yes | yes | tail only | yes | yes |

## Documentation

- **Getting started:** [Installation](docs/installation.md) · [Getting Started](docs/getting-started.md) · [Configuration](docs/configuration.md) · [Live Streaming](docs/live-streaming.md)
- **AI agent & MCP:** [Agent Mode](docs/agent-mode.md) · [Agent Security](docs/agent-security.md) · [Agent Validation](docs/agent-validation.md) · [Local Models](docs/local-models.md) · [MCP Setup](mcp/README.md) · [Agent Playbook](mcp/SKILLS.md)
- **Internals & contributing:** [Mixed-Format Ingestion](docs/mixed-log-ingestion.md) · [Timestamp Resolution](docs/timestamp-resolution.md) · [Architecture](docs/System_Architecture.md) · [Development](docs/development.md) · [Roadmap](ROADMAP.md)

## Support & License

Open an issue on [GitHub](https://github.com/logsonic/logsonic/issues) for bugs, questions, or feature requests. Released under the [MIT License](LICENSE).
