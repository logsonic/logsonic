# Run the agent on a local model (LFM3 with Ollama)

The agent can run on a model on your own computer instead of a cloud API.
Your logs then never leave the machine, and you need no API key. This guide
uses [Ollama](https://ollama.com) and Liquid AI's
[LFM3](https://ollama.com/library/lfm3) 1.7B model: a 1.2 GB download that
supports tool calls and runs on a laptop. The same steps work for any Ollama
model whose `ollama show` output lists `tools`.

Tested on 2026-10-30 with Ollama 0.40.13 on macOS (Apple silicon) and Ubuntu
26.04 (NVIDIA RTX 4090).

## What to expect

A 1.7B model is good at the routine part of an investigation: importing a file
you name, searching, counting by field, and putting the evidence in the log
table. It is weaker at reasoning over many results. In our tests it once
reported three errors where the table showed two, and it described viewer
settings that did not exist. Check its claims against the rows it shows in the
table. For open-ended investigations, use a larger model.

The model thinks before it acts, and that is where most of a turn goes. Under
**Settings > Agent > Advanced > Thinking** you can turn thinking off (or set
`LOGSONIC_AGENT_REASONING=off`). On an Apple silicon Mac a turn then took
about 3 to 4 s instead of 16 to 27 s, but the agent passed fewer of our
checks (33 of 53 turns against 46 of 53), mostly by answering without
searching first. Leave thinking on unless speed matters more.

One agent turn (import a file, search it, summarize, show the evidence) took,
with thinking on:

| Machine | Time |
| --- | --- |
| Mac, Apple silicon, model on GPU | 12 to 14 s |
| Linux, RTX 4090, model on GPU | 13 s |
| Linux, model on CPU (GPU memory full) | about 80 s |

## 1. Install Ollama

- **macOS**: install the app from [ollama.com/download](https://ollama.com/download),
  or run `brew install ollama` and then `ollama serve` (or
  `brew services start ollama` to start it at login).
- **Linux**: `curl -fsSL https://ollama.com/install.sh | sh`. This installs
  Ollama as a systemd service on port 11434.
- **Windows**: run the installer from [ollama.com/download](https://ollama.com/download).

LFM3 needs a recent Ollama. An older version (we saw this with 0.6.2) refuses
the download and ends with "Please download the latest version at:
https://ollama.com/download". Install the current version over it; your other
models are kept.

## 2. Download the model

```sh
ollama pull lfm3:1.7b
ollama show lfm3:1.7b
```

Under **Capabilities**, the output must list `tools`.

## 3. Give the model enough context

Each agent request carries the instructions, the tool definitions and the tool
results so far: about 10,000 to 15,000 tokens. Ollama sizes its default context
window from your GPU memory, and on a machine with little memory it can be as
small as 4,096 tokens. The request is then cut short and the agent misbehaves.

Create a copy of the model with a 32,768-token window:

```sh
printf 'FROM lfm3:1.7b\nPARAMETER num_ctx 32768\n' > Modelfile
ollama create lfm3-logsonic -f Modelfile
```

On Windows (PowerShell):

```powershell
"FROM lfm3:1.7b`nPARAMETER num_ctx 32768" | Out-File -Encoding ascii Modelfile
ollama create lfm3-logsonic -f Modelfile
```

After the first agent request, `ollama ps` shows `32768` under **CONTEXT**
(on Linux the row may carry the base name `lfm3:1.7b`), and **PROCESSOR** shows
whether the model runs on the GPU.

LogSonic asks Ollama for the window it runs the model with (`/api/ps` once
the model is loaded, else `num_ctx` from `/api/show`) and sizes its requests
to fit. Below 16,000 tokens it switches to the compact profile: a shorter
prompt, ten core tools (imports only when you name a path, URL or log group)
and smaller tool results. It also caps the model's answer at a quarter of the
window and shortens old tool results when a long investigation nears it. To
set the window yourself, save `context_tokens` through Settings > Agent
(`PUT /api/v1/agent/settings`), or set `LOGSONIC_AGENT_CONTEXT=32768`; `LOGSONIC_AGENT_PROFILE=full` or
`compact` overrides the automatic choice.

## 4. Connect LogSonic

In **Settings > Agent** (the gear in the agent dock):

1. Under **API format**, choose **OpenAI compatible**.
2. Under **Endpoint URL**, click the Ollama example,
   `http://localhost:11434/v1/chat/completions`.
3. Next to **Model**, click the refresh button and pick `lfm3-logsonic`.
   For a local Ollama the list says whether each model supports tools and,
   when Ollama knows it (the model is loaded, or its Modelfile sets
   `num_ctx`), the context window it runs with.
4. Leave **API key** empty. Ollama does not need one.
5. Click **Test**. It should say "Works: lfm3-logsonic at localhost:11434
   answered in … ms".
6. Click **Save**.

`GET /api/v1/agent/detect` finds Ollama (`localhost:11434`) and LM Studio
(`localhost:1234`) when they are running and lists their models with the
same details; it never probes any other address.

Or set the same values as environment variables before starting LogSonic.
Environment variables win over saved settings.

```sh
export LOGSONIC_AGENT_PROVIDER=openai
export LOGSONIC_AGENT_PROXY_URL=http://localhost:11434/v1/chat/completions
export LOGSONIC_AGENT_MODEL=lfm3-logsonic
logsonic
```

On Windows (PowerShell):

```powershell
$env:LOGSONIC_AGENT_PROVIDER = "openai"
$env:LOGSONIC_AGENT_PROXY_URL = "http://localhost:11434/v1/chat/completions"
$env:LOGSONIC_AGENT_MODEL = "lfm3-logsonic"
logsonic
```

Ollama also serves the Anthropic format. If you prefer it, choose
**Anthropic** and use `http://localhost:11434/v1/messages`.

## 5. Try it

Open the agent dock (**Cmd/Ctrl+J**, **Agent** in the top bar, or **Agent** in
the left rail) and ask, for example:

> Import ~/logs/app.log and summarize the errors.

The dock sits on the right while the log table stays visible on the left (at
least `560px` wide before the dock switches to an overlay), so you can check a
small model's claims straight against the rows: the step driving the view is
marked **In table**, **Show in table** loads any other search step, and inline
code identifiers in the answer click through to filter the table. The model
name shows next to the investigation title. An import of a path you named runs
straight away. If the model picks a path or URL you did not write, LogSonic
asks you first; see [Agent security](agent-security.md).

## Ollama on another computer

Use this when a desktop with a GPU should serve a laptop. LogSonic accepts
plain `http://` endpoints only on localhost, so forward the port over SSH
instead of opening Ollama to the network:

```sh
ssh -N -L 11434:127.0.0.1:11434 you@gpu-box
```

Keep that running and use `http://localhost:11434/v1/chat/completions` as
above. A remote `http://` address fails with "plain HTTP model endpoints must
be on localhost; use HTTPS for a remote endpoint".

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `ollama pull` asks you to download the latest version | Update Ollama (step 1). |
| **Test** reports connection refused | Ollama is not running. Start it with `ollama serve`, the Ollama app, or `sudo systemctl start ollama` on Linux. |
| The model list is empty | Run `ollama pull lfm3:1.7b`, then click the refresh button again. |
| The agent answers without calling tools, or forgets the question | The context window is too small (step 3), or the model lacks `tools` in `ollama show`. |
| A tool result says "unknown source" or that a time "has no date" | Nothing to fix: the model gets the list of sources or an example timestamp and retries. |
| A step says "The model wrote its tool call as text" or "Repaired malformed arguments" | Nothing to fix: LogSonic recovered the call. If it happens on most turns, try a larger model. |
| The answer is marked partial or says "The model returned no summary" | The model hit a limit or replied with nothing. Ask a narrower question, or use a larger model. |
| Answers are very slow | `ollama ps` shows the model on CPU. Free GPU memory (close other GPU programs) or use a smaller model. |
