/**
 * xOllama (the Ollama community build) as a DSH model provider.
 *
 * xOllama speaks the OpenAI chat protocol on `/v1/chat/completions`, so this
 * adapter translates the Harness message and stream vocabulary to and from that
 * route. Thinking models may report their reasoning as `reasoning_content` or
 * `thinking` deltas, so both are mapped onto Harness reasoning chunks; the model
 * list, its context window and its input modalities come from `/api/tags`, which
 * xOllama extends with `details.context_length` and `capabilities`.
 *
 * It registers under the route `xollama`, and advertises the models the running
 * server serves, so the model selector lists them like any other provider.
 */

/** Chunk kinds the Harness understands, produced as a stream. */
const CHUNK = {
  BLOCK_START: 'block-start',
  TEXT_DELTA: 'text-delta',
  REASONING_DELTA: 'reasoning-delta',
  TOOL_CALL_DELTA: 'tool-call-delta',
  USAGE: 'usage',
  FINISH: 'finish',
}

/** Methods the llm registry calls on an adapter, enumerated from the running
 * runtime's own call sites. All must exist: a missing one throws at
 * registration with a bare "is not a function", and `prepareCall` is missing
 * per-request instead. */
export const REQUIRED_ADAPTER_METHODS = [
  'providerInfo',
  'providerRetryPolicy',
  'imageRequestPricing',
  'imageRequestTarget',
  'listModels',
  'resolveModel',
  'prepareCall',
  'stream',
]

/** Throw a readable error naming every method an adapter instance lacks. */
export function checkAdapter(adapter) {
  const missing = REQUIRED_ADAPTER_METHODS.filter(
    (m) => typeof adapter?.[m] !== 'function')
  if (missing.length) {
    throw new Error(`the xOllama adapter is missing ${missing.join(', ')}`)
  }
  return adapter
}

/** Map an HTTP status to the failure code the Harness routes on. */
function failureCodeForStatus(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 404) return 'UNKNOWN_MODEL'
  if (status === 400 || status === 422) return 'INVALID_CONFIG'
  if (status === 413) return 'CONTEXT_WINDOW_EXCEEDED'
  return `HTTP_${status}`
}

/** Harness models two input modalities (`text`, `image`); xOllama also reports
 * `audio` and `embedding`, which have no entry, so anything outside the pair is
 * dropped rather than passed through. */
function safeModalities(list, fallback) {
  const kept = Array.isArray(list) ? list.filter((m) => m === 'text' || m === 'image') : []
  return kept.length ? kept : fallback
}

/** Capabilities xOllama reports that imply a modality. Every chat model reads
 * text; `vision` adds image input. */
function modalitiesFromCaps(caps, fallback) {
  if (!Array.isArray(caps)) return fallback
  const out = ['text']
  if (caps.includes('vision')) out.push('image')
  return out
}

/** Whether a model can answer a chat turn. xOllama reports capabilities; a model
 * that names them without `completion` (embedding-only, decision-only) cannot be
 * a chat route, so the selector must not offer it. Unknown caps are kept. */
function isChatModel(m) {
  const caps = m && m.capabilities
  if (!Array.isArray(caps) || caps.length === 0) return true
  return caps.includes('completion')
}

/** Combine the caller's cancellation with a timeout. */
function callSignal(signal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timer]) : timer
}

/** One Harness message to one OpenAI message. Image parts carry base64. */
function toOpenAiMessage(m) {
  if (!m || typeof m !== 'object') return null
  const role = m.role === 'assistant' || m.role === 'system' || m.role === 'user' ? m.role : 'user'
  let content = m.content
  if (Array.isArray(content)) {
    const parts = content.map((part) => {
      if (part && part.type === 'image_url' && part.image_url) {
        return { type: 'image_url', image_url: { url: part.image_url.url || part.image_url } }
      }
      if (part && typeof part.text === 'string') return { type: 'text', text: part.text }
      return null
    }).filter(Boolean)
    content = parts.length ? parts : (parts.length === 0 ? undefined : content)
  }
  if (content === undefined || content === null) content = ''
  const msg = { role, content }
  if (m.tool_call_id) msg.tool_call_id = m.tool_call_id
  return msg
}

/** Harness tool definitions to OpenAI tool specs. */
function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return null
  return tools
    .filter((t) => t && typeof t.name === 'string' && (t.parameters || t.input_schema || t.inputSchema))
    .map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || t.input_schema || t.inputSchema || { type: 'object', properties: {} },
      },
    }))
}

/** Map one OpenAI `finish_reason` onto the Harness finish vocabulary. */
function finishKindFor(stopReason, toolCallCount) {
  if (stopReason === 'length') return 'max-tokens'
  if (stopReason === 'tool_calls' || stopReason === 'function_call') return 'tool-calls'
  if (stopReason == null && toolCallCount > 0) return 'tool-calls'
  return 'stop'
}

/** OpenAI usage fields to the Harness `TokenUsage` names. */
function toHarnessUsage(u) {
  const inputTokens = Number(u.prompt_tokens ?? u.inputTokens ?? 0)
  const outputTokens = Number(u.completion_tokens ?? u.outputTokens ?? 0)
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.cacheReadTokens
  const reasoning = u.completion_tokens_details?.reasoning_tokens ?? u.reasoningTokens
  return {
    inputTokens,
    outputTokens,
    totalTokens: Number(u.total_tokens ?? inputTokens + outputTokens),
    ...(cached === undefined ? {} : { cacheReadTokens: Number(cached) }),
    ...(reasoning === undefined ? {} : { reasoningTokens: Number(reasoning) }),
  }
}

/**
 * Read one OpenAI-compatible SSE stream and yield Harness chunks.
 *
 * Blocks are opened once and pinned by index, so reasoning, visible text and
 * tool calls each get their own block for the whole turn.
 */
async function* readStream(body, signal) {
  const decoder = new TextDecoder()
  let buf = ''
  let nextIndex = 0
  let textIndex = -1
  let reasoningIndex = -1
  const toolSlots = new Map()
  let stopReason = null
  let usage = null

  function* drain() {
    while (true) {
      const idx = buf.indexOf('\n\n')
      if (idx < 0) break
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      let data = ''
      for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, '')
      }
      if (!data || data === '[DONE]') continue
      let chunk
      try { chunk = JSON.parse(data) } catch { continue }
      if (chunk.usage) usage = chunk.usage
      const choice = chunk.choices && chunk.choices[0]
      if (!choice) continue
      if (choice.finish_reason) stopReason = choice.finish_reason
      const delta = choice.delta || {}
      /* xOllama thinking models report reasoning as reasoning_content or
       * thinking; both mean the same thing to the Harness. */
      const reasoning = delta.reasoning_content ?? delta.thinking
      if (typeof reasoning === 'string' && reasoning) {
        if (reasoningIndex < 0) {
          reasoningIndex = nextIndex++
          yield { type: CHUNK.BLOCK_START, index: reasoningIndex, blockType: 'reasoning' }
        }
        yield { type: CHUNK.REASONING_DELTA, index: reasoningIndex, text: reasoning }
      }
      if (typeof delta.content === 'string' && delta.content) {
        if (textIndex < 0) {
          textIndex = nextIndex++
          yield { type: CHUNK.BLOCK_START, index: textIndex, blockType: 'text' }
        }
        yield { type: CHUNK.TEXT_DELTA, index: textIndex, text: delta.content }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (!tc) continue
          /* Fragments of one call share tc.index; the id and name usually ride
           * only on the first one, so the slot is keyed by index and the stored
           * id is replayed on every delta. */
          const slotKey = Number.isInteger(tc.index) ? tc.index : (tc.id || 'anon-' + toolSlots.size)
          let entry = toolSlots.get(slotKey)
          if (entry === undefined) {
            entry = { index: nextIndex++, id: tc.id || 'call-' + slotKey, name: undefined }
            toolSlots.set(slotKey, entry)
            yield { type: CHUNK.BLOCK_START, index: entry.index, blockType: 'tool-call' }
          }
          if (tc.id) entry.id = tc.id
          if (tc.function?.name) entry.name = tc.function.name
          yield {
            type: CHUNK.TOOL_CALL_DELTA,
            index: entry.index,
            id: entry.id,
            name: entry.name,
            argumentsDelta: tc.function?.arguments || '',
          }
        }
      }
    }
  }

  for await (const value of body) {
    buf += decoder.decode(value, { stream: true })
    yield* drain()
    if (signal?.aborted) {
      yield {
        type: CHUNK.FINISH,
        reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the request was cancelled' } },
      }
      return
    }
  }
  buf += decoder.decode()
  yield* drain()
  if (usage) yield { type: CHUNK.USAGE, usage: toHarnessUsage(usage) }
  yield { type: CHUNK.FINISH, reason: { kind: finishKindFor(stopReason, toolSlots.size) } }
}

/**
 * The adapter: one provider route, speaking OpenAI chat to xOllama.
 */
export class XollamaAdapter {
  constructor({ endpoint, requestTimeoutMs, defaultModel, contextWindow, headers }) {
    this.endpoint = String(endpoint || '').replace(/\/+$/, '')
    this.requestTimeoutMs = requestTimeoutMs
    this.defaultModel = defaultModel || ''
    /* Static capacity used when the server is not answering: compaction needs a
     * declared contextWindow, and a missing one fails the model switch. */
    this.fallbackContextWindow = Number.isInteger(contextWindow) && contextWindow > 0
      ? contextWindow
      : undefined
    this.headers = headers || {}
    this.ProviderName = 'xOllama'
  }

  providerInfo(provider) {
    return {
      id: provider,
      name: 'xOllama (local)',
      badge: { text: 'local', tone: 'info' },
    }
  }

  /** Returning `undefined` selects the runtime's normal defaults. Must exist. */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /** Per-image pricing is not modelled for a local server. */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** A local server reads the image inline, so it travels with the request. */
  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
    }
  }

  async listModels(provider) {
    /* Ask the running server what it serves, so the selector matches reality.
     * `/api/tags` is xOllama's richer listing (context window and caps). */
    try {
      const res = await fetch(`${this.endpoint}/api/tags`, {
        headers: { Accept: 'application/json', ...this.headers },
        signal: AbortSignal.timeout(8000),
      })
      if (res.ok) {
        const data = await res.json()
        const rows = Array.isArray(data?.models) ? data.models : []
        if (rows.length) {
          return rows
            .filter((m) => m?.name && isChatModel(m))
            .map((m) => ({
              provider,
              id: m.name,
              name: m.name,
              description: m.details?.parameter_size
                ? `${m.details.parameter_size} · ${m.details.quantization_level || 'quantized'}`
                : 'Local model served by xOllama',
              inputModalities: modalitiesFromCaps(m.capabilities, ['text']),
            }))
        }
      }
    } catch { /* fall through to the config-provided default */ }
    if (this.defaultModel) {
      return [{
        provider,
        id: this.defaultModel,
        name: this.defaultModel,
        description: 'Local model served by xOllama (server offline)',
        inputModalities: ['text'],
      }]
    }
    return []
  }

  async resolveModel(provider, model, signal) {
    let contextWindow
    let modalities
    let thinking = true
    try {
      const res = await fetch(`${this.endpoint}/api/tags`, {
        headers: { Accept: 'application/json', ...this.headers },
        signal: callSignal(signal, 5000),
      })
      if (res.ok) {
        const data = await res.json()
        const row = Array.isArray(data?.models)
          ? data.models.find((m) => m?.name === model)
          : undefined
        /* xOllama reports the context window in details.context_length. */
        if (Number.isInteger(row?.details?.context_length) && row.details.context_length > 0) {
          contextWindow = row.details.context_length
        }
        modalities = modalitiesFromCaps(row?.capabilities, undefined)
        /* Only a model that reports `thinking` should advertise reasoning. */
        thinking = Array.isArray(row?.capabilities) ? row.capabilities.includes('thinking') : true
      }
    } catch { /* keep the seed values */ }

    if (!contextWindow) contextWindow = this.fallbackContextWindow || null
    if (!modalities) modalities = ['text', 'image']

    return {
      provider,
      id: model,
      name: `xOllama ${model}`,
      description: 'Local model served by this machine\'s xOllama server',
      inputModalities: safeModalities(modalities, ['text']),
      ...(contextWindow ? { context: { contextWindow } } : {}),
      ...(thinking ? { reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      } } : {}),
    }
  }

  /** Bind one model route to this adapter generation. Must be explicit. */
  async prepareCall(provider, model, signal) {
    const info = await this.resolveModel(provider, model, signal)
    return {
      model: info,
      stream: (options) => this.stream(options),
    }
  }

  /** One streamed model call. */
  async *stream(options) {
    const messages = (options.messages || []).map((m) => toOpenAiMessage(m)).filter(Boolean)

    if (typeof options.system === 'string' && options.system.trim()) {
      const hasSystem = messages.some((m) => m.role === 'system')
      if (!hasSystem) messages.unshift({ role: 'system', content: options.system })
    }

    const model = options.model || this.defaultModel
    const body = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    }

    const tools = toOpenAiTools(options.tools)
    if (tools) body.tools = tools

    if (typeof options.temperature === 'number') body.temperature = options.temperature
    if (typeof options.maxTokens === 'number') body.max_tokens = options.maxTokens
    if (Array.isArray(options.stop) && options.stop.length) body.stop = options.stop
    if (typeof options.topP === 'number') body.top_p = options.topP

    const controller = new AbortController()
    const onAbort = () => controller.abort()
    options.signal?.addEventListener?.('abort', onAbort)
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs || 600000)

    let res
    try {
      res = await fetch(`${this.endpoint}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...this.headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (err) {
      clearTimeout(timer)
      const aborted = err?.name === 'AbortError'
      yield {
        type: CHUNK.FINISH,
        reason: {
          kind: aborted ? 'aborted' : 'error',
          failure: {
            code: aborted ? 'ABORTED' : 'HTTP_0',
            message: `cannot reach xOllama at ${this.endpoint}: ${err.message}`,
          },
        },
      }
      return
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      clearTimeout(timer)
      yield {
        type: CHUNK.FINISH,
        reason: {
          kind: 'error',
          failure: {
            code: failureCodeForStatus(res.status),
            message: `xOllama answered ${res.status}${text ? ': ' + text.slice(0, 300) : ''}`,
            status: res.status,
          },
        },
      }
      return
    }

    try {
      yield* readStream(res.body, controller.signal)
    } catch (err) {
      /* The reader rejects with AbortError when the timeout timer (or the
       * caller's signal) aborts the fetch mid-read. Escaping the generator
       * would surface as a fatal failure in the host, so it becomes a
       * terminal finish chunk like the pre-stream failures. */
      const aborted = err?.name === 'AbortError' || controller.signal.aborted
      const callerAborted = options.signal?.aborted === true
      const ms = this.requestTimeoutMs || 600000
      yield {
        type: CHUNK.FINISH,
        reason: aborted && callerAborted
          ? {
              kind: 'aborted',
              failure: { code: 'ABORTED', message: 'the request was cancelled' },
            }
          : aborted
            ? {
                kind: 'error',
                failure: {
                  code: 'TIMEOUT',
                  message: `xOllama did not finish within ${Math.round(ms / 1000)}s`,
                },
              }
            : {
                kind: 'error',
                failure: {
                  code: 'STREAM_ERROR',
                  message: `xOllama stream failed: ${err?.message || String(err)}`,
                },
              },
      }
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener?.('abort', onAbort)
    }
  }
}
