# Changelog

## 0.1.1 — 2026-12-20

### Fixed

- A stream aborted mid-read (request timeout or caller's AbortController) no
  longer lets `AbortError` escape `stream()` as a fatal failure; it becomes a
  terminal `finish` chunk (`aborted`/`ABORTED` for a caller cancel,
  `error`/`TIMEOUT` for our timeout, `error`/`STREAM_ERROR` otherwise).
- `readStream()` no longer falls through to a `stop` finish when the signal is
  already aborted; it yields `aborted`/`ABORTED`.

## 0.1.0 — 2026-12-18

### Added

- First release: registers the local **xOllama** (Ollama community) server as a
  DSH model provider (`xollama`), with a settings page (Settings → xOllama),
  four read-only tools (`xollama_status`, `xollama_models`, `xollama_hardware`,
  `xollama_chat`) and streaming chat through `/v1/chat/completions`.
- Models are discovered from `/api/tags` (context window from
  `details.context_length`, capabilities, modalities); only chat-capable models
  (`capabilities` includes `completion`) are offered in the selector.
- Thinking models: `reasoning_content` and `thinking` deltas both map to Harness
  reasoning chunks.
- Devices are read from xOllama's own probe at `/api/xollama/devices`
  (CUDA / Vulkan / CPU with free and total memory).
- The plugin never starts or stops xOllama; it only reads what the running
  service reports.
