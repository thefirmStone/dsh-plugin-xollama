/**
 * Default configuration for dsh-plugin-xollama.
 *
 * xOllama is a service this machine already runs; the plugin only needs to know
 * where it listens. The desktop app starts `xollama serve` on 11434, so that is
 * the default. Everything here is overridable through the plugin's config row.
 */

export const name = 'dsh-plugin-xollama'

export const defaultConfig = Object.freeze({
  /** Base URL of the xOllama server, without a trailing slash. */
  endpoint: 'http://127.0.0.1:11434',
  /** Optional extra request headers (e.g. an API key for a remote server). */
  headers: {},
  /** The model advertised when the server is offline. */
  defaultModel: '',
  /** A static context window, used only when the server does not answer. */
  contextWindow: 0,
  /** Request timeout in milliseconds. */
  requestTimeoutMs: 600000,
})

/** Validate and normalize a raw config from the plugin row. */
export function normalizeConfig(raw) {
  const cfg = { ...defaultConfig, ...(raw || {}) }
  if (typeof cfg.endpoint !== 'string' || !cfg.endpoint.trim()) cfg.endpoint = defaultConfig.endpoint
  cfg.endpoint = cfg.endpoint.trim().replace(/\/+$/, '')
  if (typeof cfg.headers !== 'object' || cfg.headers === null || Array.isArray(cfg.headers)) cfg.headers = {}
  if (typeof cfg.defaultModel !== 'string') cfg.defaultModel = ''
  const cw = Number(cfg.contextWindow)
  cfg.contextWindow = Number.isInteger(cw) && cw > 0 ? cw : 0
  const t = Number(cfg.requestTimeoutMs)
  cfg.requestTimeoutMs = Number.isFinite(t) && t > 0 ? t : defaultConfig.requestTimeoutMs
  return cfg
}
