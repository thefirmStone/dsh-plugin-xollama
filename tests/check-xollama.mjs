/* check-xollama.mjs — the plugin's own contracts, offline.
 *
 * Verifies the adapter exposes every method the llm registry calls, that the
 * config normalizes, that the client dictionaries match the locale JSON files,
 * and that the tools are registered with the expected names and shapes. No
 * xOllama server is needed.
 */
import { readFileSync } from 'node:fs'
import { XollamaAdapter, checkAdapter, REQUIRED_ADAPTER_METHODS } from '../provider.js'
import { defaultConfig, normalizeConfig, name } from '../config.js'

let failures = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : '!   '} ${msg}`)
  if (!cond) failures++
}

/* --- adapter contract ---------------------------------------------------- */
const adapter = new XollamaAdapter({
  endpoint: 'http://127.0.0.1:11434',
  defaultModel: 'qwen3.6:35b-a3b',
  contextWindow: 262144,
})
const missing = REQUIRED_ADAPTER_METHODS.filter((m) => typeof adapter[m] !== 'function')
ok(missing.length === 0, `the adapter implements all required methods (${missing.join(', ') || 'none missing'})`)
ok(checkAdapter(adapter) === adapter, 'checkAdapter accepts a complete adapter')

let threw = false
try { checkAdapter({}) } catch (e) { threw = /missing/.test(e.message) }
ok(threw, 'checkAdapter names what a partial adapter lacks')

/* providerInfo shape */
const info = adapter.providerInfo('xollama')
ok(info.id === 'xollama' && typeof info.name === 'string' && info.badge,
  'providerInfo returns id, name and a badge')

/* --- config ------------------------------------------------------------- */
ok(name === 'dsh-plugin-xollama', 'the plugin name is dsh-plugin-xollama')
ok(defaultConfig.endpoint === 'http://127.0.0.1:11434', 'the default endpoint is 11434')

const norm = normalizeConfig({ endpoint: 'http://127.0.0.1:11434/', headers: 'bad', defaultModel: 'x', contextWindow: 0 })
ok(norm.endpoint === 'http://127.0.0.1:11434', 'normalizeConfig strips the trailing slash')
ok(norm.headers && typeof norm.headers === 'object', 'normalizeConfig coerces a bad headers value')
ok(norm.contextWindow === 0, 'normalizeConfig keeps an invalid contextWindow at 0')
ok(normalizeConfig(undefined).endpoint === defaultConfig.endpoint, 'normalizeConfig falls back to the default endpoint')

/* --- client dictionaries match the locale files ---------------------------- */
const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const en = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
const zh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))

const flatten = (o, p = '', out = {}) => {
  for (const [k, v] of Object.entries(o)) {
    const key = p ? `${p}.${k}` : k
    if (v && typeof v === 'object') flatten(v, key, out)
    else out[key] = String(v)
  }
  return out
}
const enFlat = flatten(en)
const zhFlat = flatten(zh)

for (const key of Object.keys(enFlat)) {
  const leaf = key.split('.').pop()
  ok(client.includes(`${leaf}:`), `client en dictionary has ${key}`)
}
ok(Object.keys(enFlat).length === Object.keys(zhFlat).length,
  `en and zh have the same key count (${Object.keys(enFlat).length})`)
ok(Object.keys(enFlat).every((k) => zhFlat[k] !== undefined),
  'every english key has a Chinese translation')

/* --- tools and routes registered ------------------------------------------ */
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
for (const tool of ['xollama_status', 'xollama_models', 'xollama_hardware', 'xollama_chat']) {
  ok(index.includes(`name: '${tool}'`), `tool ${tool} is registered`)
}
ok(index.includes("path: '/plugin-xollama/snapshot'"), 'the settings snapshot route is registered')
ok(index.includes('const server = child.webServer'), 'the route uses the injected webServer service (not a bare child.register)')
ok(index.includes("pluginState.routes.snapshot = true"), 'the snapshot route registration state is tracked for status')
ok(index.includes("registerAdapter(providers, adapter)"), 'the llm adapter is registered')
ok(index.includes('registerConfigurableProviders'), 'the provider directory entry is registered')
ok(client.includes("id: 'xollama'"), 'the settings section is registered with id xollama')

/* --- stream mapping with a synthetic SSE body ----------------------------- */
const frames = [
  { choices: [{ delta: { thinking: 'let me think' } }] },
  { choices: [{ delta: { reasoning_content: ' more' } }] },
  { choices: [{ delta: { content: 'Hello' } }] },
  { choices: [{ delta: { content: ' world' }, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
]
const sse = frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n'
const realFetch = globalThis.fetch
globalThis.fetch = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
let chunks = []
try {
  for await (const c of adapter.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) chunks.push(c)
} finally {
  globalThis.fetch = realFetch
}
const types = chunks.map((c) => c.type)
ok(types.includes('reasoning-delta') && types.includes('text-delta') && types.includes('finish'),
  'stream yields reasoning, text and finish chunks')
ok(chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('') === 'let me think more',
  'thinking and reasoning_content both map to reasoning-delta')
ok(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('') === 'Hello world',
  'content maps to text-delta')
ok(chunks.some((c) => c.type === 'usage' && c.usage.inputTokens === 10 && c.usage.outputTokens === 5),
  'usage maps to Harness TokenUsage')
ok(chunks.some((c) => c.type === 'finish' && c.reason && c.reason.kind === 'stop'), 'finish reason maps to stop')
ok(chunks.some((c) => c.type === 'block-start' && c.blockType === 'reasoning') &&
   chunks.some((c) => c.type === 'block-start' && c.blockType === 'text'),
  'block-start chunks pin reasoning and text blocks')

/* tool calls: fragments keyed by index, id replayed, argumentsDelta accumulates */
const toolFrames = [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"city"' } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"x"}' } }] }, finish_reason: 'tool_calls' }] },
]
const toolSse = toolFrames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('')
globalThis.fetch = async () => new Response(toolSse, { status: 200 })
let toolChunks = []
try {
  for await (const c of adapter.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) toolChunks.push(c)
} finally {
  globalThis.fetch = realFetch
}
const deltas = toolChunks.filter((c) => c.type === 'tool-call-delta')
ok(toolChunks.some((c) => c.type === 'block-start' && c.blockType === 'tool-call'),
  'a tool call opens a tool-call block')
ok(deltas.length === 2 && deltas.every((c) => c.id === 'call_1') && deltas[0].name === 'get_weather',
  'tool-call deltas carry the stable id and name')
ok(deltas.map((c) => c.argumentsDelta).join('') === '{"city":"x"}',
  'argumentsDelta accumulates across fragments')
ok(toolChunks.some((c) => c.type === 'finish' && c.reason.kind === 'tool-calls'),
  'finish_reason tool_calls maps to tool-calls')

/* --- timeout abort must not throw out of stream() ------------------------- */
{
  const enc = new TextEncoder()
  const short = new XollamaAdapter({ endpoint: 'http://127.0.0.1:1', requestTimeoutMs: 40, defaultModel: 'm' })
  globalThis.fetch = async (url, init) => new Response(new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }) + '\n\n'))
      init.signal.addEventListener('abort', () => c.error(new DOMException('This operation was aborted', 'AbortError')))
    },
  }), { status: 200 })
  const abortChunks = []
  let abortThrew = null
  try {
    for await (const c of short.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })) abortChunks.push(c)
  } catch (err) { abortThrew = err } finally { globalThis.fetch = realFetch }
  const fins = abortChunks.filter((c) => c.type === 'finish')
  ok(abortThrew === null, 'a timed-out stream does not throw out of stream()')
  ok(fins.length === 1 && fins[0].reason.kind === 'error' && fins[0].reason.failure.code === 'TIMEOUT',
    `the timeout ends with one error/TIMEOUT finish chunk (got: ${JSON.stringify(fins[0]?.reason)})`)
}

console.log(failures === 0
  ? '\ncheck-xollama: PASS — adapter, config, dictionaries and tools are wired'
  : `\ncheck-xollama: FAIL (${failures})`)
process.exit(failures === 0 ? 0 : 1)
