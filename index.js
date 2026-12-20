/**
 * dsh-plugin-xollama — register the local xOllama (Ollama community) server as a
 * DSH model provider.
 *
 * xOllama is an always-running service on this machine (the desktop app starts
 * `xollama serve`); this plugin never starts or stops it. It reads what the
 * service reports, exposes a few read-only tools, serves the settings page, and
 * registers the provider so the model selector lists the models xOllama serves.
 *
 * Everything visible goes through the Client locale service; the same
 * dictionaries live in locale/*.json.
 */

import { readFileSync } from 'node:fs'
import { name as PLUGIN_NAME, defaultConfig, normalizeConfig } from './config.js'
import { XollamaAdapter, checkAdapter } from './provider.js'

export const name = PLUGIN_NAME

/** The provider route the adapter and the directory both use. */
export const XOLLAMA_PROVIDER_ID = 'xollama'

const VERSION_FALLBACK = '?'

function fmtGiB(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MiB`
  return `${Math.round(n)} B`
}

function fmtUptime(seconds) {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s < 0) return '—'
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function textResult(text) {
  return [{ type: 'text', text }]
}

/** Read the configured endpoint as a base URL, tolerating every way it fails. */
function endpointOf(cfg) {
  return String(cfg.endpoint || '').replace(/\/+$/, '')
}

/** A request against xOllama, returning shaped JSON or a transport error. */
async function request(cfg, path, { method = 'GET', body, signal } = {}) {
  const url = `${endpointOf(cfg)}${path}`
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(cfg.headers || {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: signal || AbortSignal.timeout(10000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { __transportError: `HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}` }
    }
    return await res.json().catch(() => ({ __transportError: 'the server returned something that is not JSON' }))
  } catch (err) {
    return { __transportError: err?.name === 'AbortError' ? 'timed out' : err.message }
  }
}

/** The version and reachability, in one probe. */
async function probe(cfg, signal) {
  const v = await request(cfg, '/api/version', { signal })
  if (v.__transportError) return { reachable: false, error: v.__transportError }
  return { reachable: true, version: v.version || 'unknown' }
}

/** The models xOllama serves, from `/api/tags`. */
async function listModels(cfg, signal) {
  const data = await request(cfg, '/api/tags', { signal })
  if (data.__transportError) return { error: data.__transportError, models: [] }
  return { models: Array.isArray(data.models) ? data.models : [] }
}

/** The models loaded in memory right now, from `/api/ps`. */
async function listLoaded(cfg, signal) {
  const data = await request(cfg, '/api/ps', { signal })
  if (data.__transportError) return { error: data.__transportError, models: [] }
  return { models: Array.isArray(data.models) ? data.models : [] }
}

/** The GPU devices xOllama reports, from `/api/xollama/devices`. */
async function devices(cfg, signal) {
  const data = await request(cfg, '/api/xollama/devices', { signal })
  if (data.__transportError) return { error: data.__transportError, devices: [] }
  return { devices: Array.isArray(data.devices) ? data.devices : [] }
}

/** A compact, human-readable status report for the status tool. */
async function statusReport(cfg, signal) {
  const pr = await probe(cfg, signal)
  if (!pr.reachable) return { ...pr, error: pr.error }
  const [models, loaded, dev] = await Promise.all([
    listModels(cfg, signal),
    listLoaded(cfg, signal),
    devices(cfg, signal),
  ])
  return {
    reachable: true,
    version: pr.version,
    models: models.models,
    loaded: loaded.models,
    devices: dev.devices,
  }
}

/** Render a status report as plain text. */
function renderStatus(r, cfg) {
  if (!r.reachable) {
    return [
      `xOllama is not reachable at ${endpointOf(cfg)}.`,
      `error: ${r.error || 'unknown'}`,
    ].join('\n')
  }
  const lines = [
    `xOllama ${r.version} at ${endpointOf(cfg)}`,
    `models     ${r.models.length} served`,
    `loaded     ${r.loaded.length} in memory`,
  ]
  for (const d of r.devices || []) {
    lines.push(
      `device     ${d.backend || d.name} ${d.description || ''} ` +
      `${fmtGiB(d.free_memory)} free / ${fmtGiB(d.total_memory)}`)
  }
  if (r.loaded.length) {
    lines.push('loaded: ' + r.loaded.map((m) => m.name).join(', '))
  }
  return lines.join('\n')
}

/** Read the version this plugin was built against, for the status footer. */
function readVersion() {
  try {
    const here = new URL('./package.json', import.meta.url)
    return JSON.parse(readFileSync(here, 'utf8')).version || VERSION_FALLBACK
  } catch {
    return VERSION_FALLBACK
  }
}

export async function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const pluginState = {
    version: readVersion(),
    provider: { id: XOLLAMA_PROVIDER_ID, registered: false, listed: false, error: null },
    routes: { snapshot: false },
  }
  const disposers = []
  ctx.effect(() => {
    return () => {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* ignore */ }
      }
    }
  })

  /* ---- tools ---- */
  disposers.push(ctx.tools.register({
    name: 'xollama_status',
    description:
      'Report the local xOllama (Ollama community) inference server: whether it is reachable, ' +
      'its version, the models it serves, which are loaded in memory, and the GPU devices it ' +
      'can use. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_a, v) => textResult(v) },
    async execute(args, exec) {
      const r = await statusReport(cfg, exec?.signal)
      const p = pluginState.provider
      return [
        renderStatus(r, cfg),
        '',
        `plugin     dsh-plugin-xollama v${pluginState.version}`,
        `provider   ${p.id} — adapter ${p.registered ? 'registered' : 'NOT registered'}, ` +
        `directory ${p.listed ? 'listed' : 'NOT listed'}`,
        `route      /plugin-xollama/snapshot — ${pluginState.routes.snapshot ? 'registered' : 'NOT registered'}`,
        ...(p.error ? [`  error: ${p.error}`] : []),
      ].join('\n')
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'xollama_models',
    description:
      'List every model the local xOllama server serves, with its parameter size, quantization, ' +
      'context window and capabilities. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_a, v) => textResult(v) },
    async execute(args, exec) {
      const { models, error } = await listModels(cfg, exec?.signal)
      if (error) return `xOllama is not reachable: ${error}`
      if (!models.length) return 'xOllama serves no models.'
      const rows = models.map((m) => {
        const d = m.details || {}
        const ctx = d.context_length ? `ctx ${d.context_length}` : ''
        const caps = Array.isArray(m.capabilities) ? m.capabilities.join(',') : ''
        return `${m.name}\n    ${d.parameter_size || '-'} · ${d.quantization_level || '-'} ${ctx ? ctx + ' · ' : ''}${caps}`
      })
      return [`${models.length} models:`, '', ...rows].join('\n')
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'xollama_hardware',
    description:
      'Report the GPU devices xOllama can use, from its own device probe: backend, name, VRAM ' +
      'total and free, and the engine. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_a, v) => textResult(v) },
    async execute(args, exec) {
      const result = await devices(cfg, exec?.signal)
      if (result.error) return `xOllama device probe failed: ${result.error}`
      const list = result.devices
      if (!list.length) return 'xOllama reports no devices.'
      const rows = list.map((d) =>
        `${d.backend || d.name}: ${d.description || ''}\n    ` +
        `${fmtGiB(d.free_memory)} free / ${fmtGiB(d.total_memory)} total` +
        `${d.engine ? ` · ${d.engine}` : ''}`)
      return ['devices:', '', ...rows].join('\n')
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'xollama_chat',
    description:
      'Send one chat turn to a model on the local xOllama server and return its reply with ' +
      'timing. Read-only (it generates, it does not change configuration).',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'The model name, e.g. "qwen3.6:35b-a3b".' },
        prompt: { type: 'string', description: 'The user turn to send.' },
        system: { type: 'string', description: 'An optional system instruction.' },
      },
      required: ['model', 'prompt'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => textResult(v) },
    async execute(args, exec) {
      const model = args.model
      const prompt = args.prompt
      if (!model || !prompt) return 'xollama_chat needs a model and a prompt.'
      const messages = []
      if (args.system) messages.push({ role: 'system', content: args.system })
      messages.push({ role: 'user', content: prompt })
      const data = await request(cfg, '/v1/chat/completions', {
        method: 'POST',
        body: { model, messages, stream: false },
        signal: exec?.signal,
      })
      if (data.__transportError) return `xOllama is not reachable: ${data.__transportError}`
      const text = data?.choices?.[0]?.message?.content
      if (typeof text !== 'string' || !text) {
        return `xOllama returned no content for ${model}: ${JSON.stringify(data).slice(0, 200)}`
      }
      const usage = data?.usage || {}
      return [
        text,
        '',
        `— ${model} · ${usage.prompt_tokens ?? '?'} in / ${usage.completion_tokens ?? '?'} out`,
      ].join('\n')
    },
  }))

  /* ---- settings page routes ---- */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (child) => {
      const server = child.webServer
      if (!server || typeof server.register !== 'function') return
      child.effect(() => {
        const dispose = server.register({
          path: '/plugin-xollama/snapshot',
          kind: 'exact',
          async handler(req, res) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error: 'GET only' }))
              return
            }
            const report = await statusReport(cfg, undefined)
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(report))
          },
        })
        pluginState.routes.snapshot = true
        return () => {
          pluginState.routes.snapshot = false
          try { dispose?.() } catch { /* ignore */ }
        }
      }, 'xollama: snapshot route')
    })
  }

  /* ---- register the local server as an LLM provider ----
   * Two registrations are needed for the model selector to show it:
   *   registerAdapter               gives the route a wire implementation
   *   registerConfigurableProviders adds it to the provider directory the
   *                                 Models page and the selector read
   */
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['llm'], (child) => {
        try {
          pluginState.provider.llm = child
          const adapter = checkAdapter(new XollamaAdapter({
            endpoint: cfg.endpoint,
            requestTimeoutMs: cfg.requestTimeoutMs,
            defaultModel: cfg.defaultModel,
            contextWindow: Number(cfg.contextWindow) > 0 ? Number(cfg.contextWindow) : undefined,
            headers: cfg.headers,
          }))
          const providers = [XOLLAMA_PROVIDER_ID]

          const settingsNs = ctx.fiber?.entry?.options?.id ?? name
          child.effect(() => {
            const handle = child.llm.registerConfigurableProviders([{
              provider: XOLLAMA_PROVIDER_ID,
              displayName: 'xOllama (local)',
              settingsNs,
              settingsPath: [],
            }])
            pluginState.provider.listed = true
            return () => {
              pluginState.provider.listed = false
              try { handle?.dispose?.() } catch { /* ignore */ }
            }
          }, 'xollama: provider directory')

          child.effect(() => {
            const registration = child.llm.registerAdapter(providers, adapter)
            pluginState.provider.registered = true
            pluginState.provider.error = null
            return () => {
              pluginState.provider.registered = false
              try { registration?.dispose?.() } catch { /* ignore */ }
            }
          }, 'xollama: llm adapter')

          /* Announce the catalog so the selector refreshes; the adapter answers
           * from /api/tags when asked. */
          const announce = () => {
            try { child.emit?.('llm/models-updated', XOLLAMA_PROVIDER_ID) } catch { /* no emit */ }
          }
          setTimeout(announce, 3000)
          announce()
        } catch (err) {
          pluginState.provider.error = err.message
          ctx.logger?.warn?.(`xollama: llm registration failed: ${err.message}`)
        }
      })
    } catch (err) {
      pluginState.provider.error = err.message
      ctx.logger?.warn?.(`xollama: llm service unavailable: ${err.message}`)
    }
  }
}

export const inject = ['tools']
