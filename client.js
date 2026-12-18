/**
 * dsh-plugin-xollama — Web settings page.
 *
 * Registers a `settings.section` page of its own: the xOllama server's
 * reachability and version, the models it serves (size, context, capabilities),
 * which are loaded in memory, and the GPU devices it can use. It reads one Host
 * route, `/plugin-xollama/snapshot`, because the browser cannot reach 11434
 * directly from a different origin.
 *
 * Every visible string goes through the Client locale service, with the same
 * dictionaries exported in locale/*.json.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-xollama',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const NS = 'xollama'

    /* ---------- dictionaries, mirrored in locale/*.json ---------- */

    const en = {
      meta: {
        title: 'xOllama local inference',
        description: 'A settings page for the local xOllama (Ollama community) server.',
      },
      card: {
        title: 'xOllama',
        subtitle: 'Local Ollama community inference, registered as a model provider.',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        error: 'Cannot reach xOllama',
      },
      status: {
        title: 'Server',
        state: 'State',
        version: 'Version',
        reachable: 'Reachable',
        unreachable: 'Not reachable',
        models: 'Models served',
        loaded: 'Loaded in memory',
      },
      model: {
        title: 'Models',
        subtitle: 'What this xOllama server can serve, from /api/tags.',
        name: 'Model',
        size: 'Size',
        context: 'Context',
        caps: 'Capabilities',
        loaded: 'Loaded now',
        params: 'Parameter size',
        quant: 'Quantization',
        empty: 'No models are configured.',
      },
      hardware: {
        title: 'Devices',
        subtitle: 'The GPUs xOllama can use, from its own device probe.',
        backend: 'Backend',
        name: 'Device',
        free: 'Free',
        total: 'Total',
        engine: 'Engine',
        empty: 'xOllama reports no devices.',
      },
      footer: {
        note: 'This page reads the local xOllama server; it never starts or stops it.',
      },
    }

    const zh = {
      meta: {
        title: 'xOllama 本地推理',
        description: '本机 xOllama（Ollama 社区版）服务设置页。',
      },
      card: {
        title: 'xOllama',
        subtitle: '本机 Ollama 社区版推理，已注册为模型提供商。',
        refresh: '刷新',
        refreshing: '刷新中…',
        error: '无法连接 xOllama',
      },
      status: {
        title: '服务',
        state: '状态',
        version: '版本',
        reachable: '在线',
        unreachable: '不可达',
        models: '已提供模型',
        loaded: '已加载',
      },
      model: {
        title: '模型',
        subtitle: '本机 xOllama 可提供的模型，来自 /api/tags。',
        name: '模型',
        size: '体积',
        context: '上下文',
        caps: '能力',
        loaded: '当前已加载',
        params: '参数规模',
        quant: '量化',
        empty: '尚未配置任何模型。',
      },
      hardware: {
        title: '设备',
        subtitle: 'xOllama 可使用的显卡，来自它自身的设备探测。',
        backend: '后端',
        name: '设备',
        free: '空闲',
        total: '总量',
        engine: '引擎',
        empty: 'xOllama 未报告任何设备。',
      },
      footer: {
        note: '本页只读取本机 xOllama 服务，不会启动或停止它。',
      },
    }

    /* ---------- helpers ---------- */

    function flatten(obj, prefix = '', out = {}) {
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object') flatten(v, key, out)
        else out[key] = String(v)
      }
      return out
    }
    const enFlat = flatten(en)
    const zhFlat = flatten(zh)

    function gib(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n < 0) return '—'
      if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`
      if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MiB`
      return `${Math.round(n)} B`
  }
    const g = (v, digits = 2) =>
      Number.isFinite(v) ? Number(v).toFixed(digits) : '—'

    /** Read the Host route as JSON, tolerating every way it can fail. */
    async function readJson(url) {
      let res
      try {
        res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' })
      } catch (err) {
        return { __transportError: `network: ${err.message}` }
      }
      try {
        const text = await res.text()
        if (!res.ok) {
          return { __transportError: `HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}` }
        }
        if (!text) return { __transportError: 'the Host returned an empty body' }
        return JSON.parse(text)
      } catch (err) {
        return { __transportError: err.message }
      }
    }

    /* ---------- styles from theme tokens ---------- */

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
        font: 'inherit',
      },
      sectionTitle: {
        fontSize: '11px',
        textTransform: 'uppercase',
        letterSpacing: '.05em',
        color: 'var(--dsw-alias-text-secondary, inherit)',
      },
      note: {
        fontSize: '12px',
        color: 'var(--dsw-alias-text-secondary, inherit)',
        overflowWrap: 'anywhere',
        whiteSpace: 'normal',
      },
      label: {
        fontSize: '11px',
        textTransform: 'uppercase',
        letterSpacing: '.04em',
        color: 'var(--dsw-alias-text-secondary, inherit)',
      },
      value: { fontSize: '14px' },
      cell: {
        border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.25))',
        borderRadius: '8px',
        padding: '8px 10px',
        background: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.06))',
        minWidth: '0',
      },
      grid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
        gap: '8px',
      },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
      th: { textAlign: 'left', padding: '5px 8px 5px 0', color: 'var(--dsw-alias-text-secondary, inherit)', fontWeight: 600 },
      td: { padding: '5px 8px 5px 0', borderBottom: '1px solid var(--dsw-alias-border, rgba(127,127,127,.15))' },
      ok: { fontSize: '12px', color: '#3fb950' },
      error: { fontSize: '12px', color: '#f85149' },
      warn: { fontSize: '12px', color: '#d29922' },
      button: {
        fontSize: '12px',
        padding: '5px 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.06))',
        cursor: 'pointer',
      },
      pill: {
        marginLeft: '6px',
        fontSize: '10px',
        padding: '1px 6px',
        borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border, rgba(127,127,127,.35))',
      },
    }

    /* ---------- the page ---------- */

    function XollamaPage(props) {
      const hostLocale = props && props.ctx ? props.ctx.locale : undefined
      useLocaleRevision(hostLocale)

      let t
      if (hostLocale && typeof hostLocale.bind === 'function') {
        const bound = hostLocale.bind(NS)
        t = (group, key) => bound(key === undefined ? group : `${group}.${key}`)
      } else {
        t = makeT(hostLocale)
      }

      const [snap, setSnap] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const alive = useRef(true)

      const loadSnap = useCallback(async () => {
        setBusy(true)
        try {
          const data = await readJson('/plugin-xollama/snapshot')
          if (alive.current) {
            setSnap(data)
            setError(data.__transportError ? data.__transportError : null)
          }
        } catch (err) {
          if (alive.current) setError(err.message)
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [])

      useEffect(() => {
        alive.current = true
        loadSnap()
        const timer = setInterval(loadSnap, 8000)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [loadSnap])

      const reachable = !!(snap && snap.reachable)
      const loadedNames = (snap && snap.loaded ? snap.loaded : []).map((m) => m.name)
      const models = (snap && snap.models) || []
      const devices = (snap && snap.devices) || []

      const blocks = []

      /* ---- header ---- */
      blocks.push(h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' } },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
          h('div', { style: { fontSize: '14px', fontWeight: 600 } }, t('card', 'title')),
          h('div', { style: S.note }, t('card', 'subtitle')),
        ),
        h('button', {
          type: 'button',
          style: S.button,
          onClick: loadSnap,
          disabled: busy,
          'aria-busy': busy ? 'true' : 'false',
        }, busy ? t('card', 'refreshing') : t('card', 'refresh')),
      ))

      if (error) {
        blocks.push(h('div', {
          key: 'err',
          role: 'alert',
          'aria-live': 'assertive',
          style: S.error,
        }, `${t('card', 'error')}: ${error}`))
      }

      /* ---- server status ---- */
      blocks.push(h('div', { key: 'status' },
        h('div', { style: S.sectionTitle }, t('status', 'title')),
        h('div', { style: S.grid },
          h('div', { style: S.cell },
            h('span', { style: S.label }, t('status', 'state')),
            h('span', { style: S.value }, reachable ? t('status', 'reachable') : t('status', 'unreachable')),
          ),
          reachable ? h('div', { style: S.cell },
            h('span', { style: S.label }, t('status', 'version')),
            h('span', { style: S.value }, snap.version || '—')) : null,
          reachable ? h('div', { style: S.cell },
            h('span', { style: S.label }, t('status', 'models')),
            h('span', { style: S.value }, String(models.length))) : null,
          reachable ? h('div', { style: S.cell },
            h('span', { style: S.label }, t('status', 'loaded')),
            h('span', { style: S.value }, String(loadedNames.length))) : null,
        ),
      ))

      /* ---- models ---- */
      if (reachable) {
        blocks.push(h('div', { key: 'models' },
          h('div', { style: S.sectionTitle }, t('model', 'title')),
          h('div', { style: S.note, marginBottom: '6px' }, t('model', 'subtitle')),
          models.length
            ? h('table', { style: S.table },
                h('thead', null, h('tr', null,
                  h('th', { style: S.th }, t('model', 'name')),
                  h('th', { style: S.th }, t('model', 'size')),
                  h('th', { style: S.th }, t('model', 'context')),
                  h('th', { style: S.th }, t('model', 'caps')),
                )),
                h('tbody', null, ...models.map((m) => h('tr', { key: m.name },
                  h('td', { style: S.td },
                    m.name,
                    loadedNames.includes(m.name)
                      ? h('span', { style: S.pill }, t('model', 'loaded')) : null),
                  h('td', { style: S.td }, m.details?.parameter_size
                    ? `${m.details.parameter_size} · ${m.details.quantization_level || ''}`
                    : gib(m.size)),
                  h('td', { style: S.td }, m.details?.context_length
                    ? String(m.details.context_length)
                    : '—'),
                  h('td', { style: S.td },
                    Array.isArray(m.capabilities) ? m.capabilities.join(', ') : '—'),
                ))),
              )
            : h('div', { style: S.note }, t('model', 'empty')),
        ))
      }

      /* ---- devices ---- */
      if (reachable) {
        blocks.push(h('div', { key: 'devices' },
          h('div', { style: S.sectionTitle }, t('hardware', 'title')),
          h('div', { style: S.note, marginBottom: '6px' }, t('hardware', 'subtitle')),
          devices.length
            ? h('div', { style: S.grid }, ...devices.map((d) => h('div', { style: S.cell, key: d.backend + d.name },
                h('span', { style: S.label }, `${t('hardware', 'backend')}: ${d.backend || d.name}`),
                h('div', { style: { fontSize: '11px' } }, d.description || ''),
                h('div', { style: { fontSize: '12px' } },
                  `${t('hardware', 'free')} ${gib(d.free_memory)} / ${t('hardware', 'total')} ${gib(d.total_memory)}`),
                d.engine ? h('div', { style: { fontSize: '11px' } }, `${t('hardware', 'engine')}: ${d.engine}`) : null,
              )))
            : h('div', { style: S.note }, t('hardware', 'empty')),
        ))
      }

      blocks.push(h('div', { style: { fontSize: '10px', color: 'var(--dsw-alias-text-secondary, inherit)', marginTop: '6px' } },
        t('footer', 'note')))

      return h('div', { style: S.root }, ...blocks)
    }

    /* ---------- the navigation glyph ---------- */

    function XollamaIcon(props) {
      const size = (props && props.size) || 16
      return h('svg', {
        viewBox: '0 0 64 64',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block' },
      },
        /* A rounded "O" — the Ollama loop. */
        h('circle', { cx: 32, cy: 32, r: 22, fill: 'none', stroke: 'currentColor', strokeWidth: 6 }),
        h('circle', { cx: 44, cy: 20, r: 5, fill: '#f0883e' }),
      )
    }

    /* ---------- locale helpers ---------- */

    function activeLocaleId(hostLocale) {
      if (!hostLocale) return 'en'
      try {
        if (typeof hostLocale.getSnapshot === 'function') {
          const snap = hostLocale.getSnapshot()
          if (snap && snap.locale) return snap.locale
        }
      } catch { /* fall through */ }
      return 'en'
    }

    function makeT(lang) {
      const dict = lang === 'zh' ? zhFlat : enFlat
      return (group, key) => {
        const k = key === undefined ? group : `${group}.${key}`
        return dict[k] || k
      }
    }

    function useLocaleRevision(hostLocale) {
      const [revision, setRevision] = useState(0)
      useEffect(() => {
        if (!hostLocale || typeof hostLocale.subscribe !== 'function') return undefined
        let alive = true
        const off = hostLocale.subscribe(() => { if (alive) setRevision(read()) })
        return () => { alive = false; try { off() } catch { /* ignore */ } }
      }, [hostLocale])
      return revision
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en: enFlat, zh: zhFlat }),
          'xollama: dictionaries')

        ctx.effect(
          () => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'xollama',
            order: 70,
            label: () => t('meta.title'),
            locale: NS,
          }, (props) => h(XollamaPage, { ...props, ctx, t }))),
          'xollama: settings page',
        )

        ctx.effect(
          () => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: 'xollama',
            order: 70,
            label: () => t('meta.title'),
            locale: NS,
          }, XollamaIcon)),
          'xollama: settings icon',
        )
      },
    }
  },
})
