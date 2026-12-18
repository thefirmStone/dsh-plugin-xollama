# dsh-plugin-xollama

A DeepSeek Harness plugin that registers the local **xOllama** (Ollama community
build) inference server as a model provider, and gives it a settings page.

## What it does

- **Registers `xollama` as a model provider.** The models xOllama serves
  (`/api/tags`) appear in the model selector with their context window
  (`details.context_length`), capabilities and input modalities. Only models that
  can actually chat (`capabilities` includes `completion`) are offered.
- **A settings page of its own** (Settings → xOllama): server reachability and
  version, the models it serves (size, context, capabilities), which are loaded
  in memory (`/api/ps`), and the GPU devices it can use
  (`/api/xollama/devices` — CUDA / Vulkan / CPU, with free and total memory).
- **Four read-only tools:** `xollama_status`, `xollama_models`,
  `xollama_hardware`, `xollama_chat`.
- **Streams chat through `/v1/chat/completions`.** Thinking models report their
  reasoning as `reasoning_content` or `thinking`; both map onto Harness
  reasoning chunks, with text, tool calls and usage mapped as usual.

xOllama is a service this machine already runs — the desktop app starts
`xollama serve` on port 11434. This plugin **never starts or stops it**; it only
reads what the service reports and streams through it.

## Requirements

| | |
|---|---|
| DSH | `>=0.2.2-rc.1 <0.4.0-0` |
| OS | Windows (the plugin only talks HTTP to the local service; it should work anywhere) |
| Server | A running xOllama server (default `http://127.0.0.1:11434`) |

## Install

Link the folder into your DSH profile (it is a bundle: it carries a
`cordis.patch.yml` that inserts the `xollama` row):

```sh
# from your DSH profile directory
pnpm add link:E:/AISpace/xollama/dsh-plugin-xollama
# then add "dsh-plugin-xollama" to dsh.profile.bundles in package.json
```

## Configuration

Everything has a default; the plugin row can override any of these:

| key | default | meaning |
|---|---|---|
| `endpoint` | `http://127.0.0.1:11434` | Base URL of the xOllama server |
| `headers` | `{}` | Extra request headers (e.g. an API key for a remote server) |
| `defaultModel` | `''` | Model advertised when the server is offline |
| `contextWindow` | `0` | Static fallback window, used only when the server does not answer |
| `requestTimeoutMs` | `600000` | Per-request timeout |

## Development

```sh
node tests/check-xollama.mjs   # adapter contract, config, dictionaries, tools, stream mapping
```

The test is offline: it mocks the HTTP calls and checks the adapter's method
surface, the config normalisation, the client dictionaries against
`locale/*.json`, and the stream chunk mapping (`reasoning_content` / `thinking`
→ `reasoning-delta`, `content` → `text-delta`, usage, finish).
