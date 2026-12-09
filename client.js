/**
 * dsh-load-rings — Client half.
 *
 * Renders one compact line under the composer with the *server's* load. The
 * numbers come from the Host route the package's index.js registers, so a
 * remote browser shows the machine DSH runs on.
 *
 * Layout: a separator glyph followed by four rings — CPU, RAM, GPU, VRAM —
 * drawn exactly like the composer's context meter (14px viewBox, r 5.5, 2px
 * stroke, border-l3 track, label-tertiary arc). Rings carry the reading
 * alone; hovering the line opens a floating panel with the exact numbers.
 * VRAM is the one exception: a GPU without a known capacity exposes no ratio,
 * so its used amount is printed inline next to the open ring.
 *
 * The composer dock is a flex row whose last child is the context meter. Our
 * root sets `order: 1` so it paints after that meter (every other entry keeps
 * the default order 0).
 */

window.__ModuleLoader__.load({
  id: 'dsh-load-rings',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useState, useSyncExternalStore } = React

    const NS = 'dsh-load-rings'
    const ENDPOINT = '/api/plugin/dsh-load-rings/stats'
    const POLL_MS = 2000
    const FETCH_TIMEOUT_MS = 5000

    /** Ring geometry copied from the composer's ContextMeter. */
    const RING_RADIUS = 5.5
    const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

    const DICT = {
      en: {
        cpu: 'CPU',
        ram: 'RAM',
        gpu: 'GPU',
        vram: 'VRAM',
        model: 'Model',
        host: 'Host',
        system: 'System',
        cores: 'cores',
        process: 'DSH process',
        shared: 'shared',
        integrated: 'integrated GPU',
        discrete: 'dedicated GPU',
        loading: 'Reading server…',
        offline: 'Server unreachable',
        gpuUnavailable: 'GPU unavailable',
        gpuStale: 'GPU reading stale',
      },
      zh: {
        cpu: 'CPU',
        ram: 'RAM',
        gpu: 'GPU',
        vram: 'vRAM',
        model: '型号',
        host: '主机',
        system: '系统',
        cores: '核',
        process: 'DSH 进程',
        shared: '共享',
        integrated: '集成显卡',
        discrete: '独立显卡',
        loading: '读取服务端…',
        offline: '服务端未响应',
        gpuUnavailable: 'GPU 不可用',
        gpuStale: 'GPU 数据已过期',
      },
      ja: {
        cpu: 'CPU',
        ram: 'RAM',
        gpu: 'GPU',
        vram: 'VRAM',
        model: '型番',
        host: 'ホスト',
        system: 'システム',
        cores: 'コア',
        process: 'DSH プロセス',
        shared: '共有',
        integrated: '内蔵 GPU',
        discrete: '外部 GPU',
        loading: 'サーバーを読み込み中…',
        offline: 'サーバー応答なし',
        gpuUnavailable: 'GPU を取得できません',
        gpuStale: 'GPU データが古い',
      },
    }

    const GB = 1024 * 1024 * 1024
    const MB = 1024 * 1024

    const bytes = (value) => (Number.isFinite(value) && value > 0 ? value : 0)

    /** 16.0G / 512M — one unit per reading. */
    function amount(value) {
      const size = bytes(value)
      return size >= GB ? `${(size / GB).toFixed(1)}G` : `${Math.round(size / MB)}M`
    }

    /** 11.7/32.0G — a pair sharing one unit. */
    function pair(usedValue, totalValue) {
      const used = bytes(usedValue)
      const total = bytes(totalValue)
      if (total <= 0) return amount(used)
      const [unit, digits, suffix] = total >= GB ? [GB, 1, 'G'] : [MB, 0, 'M']
      return `${(used / unit).toFixed(digits)}/${(total / unit).toFixed(digits)}${suffix}`
    }

    /** A ratio the panel can print: never above 100, never below 0. */
    function ratio(usedValue, totalValue) {
      const total = bytes(totalValue)
      if (total <= 0) return 0
      return Math.min(100, (bytes(usedValue) / total) * 100)
    }

    /** Same idle tone as the context meter; only real pressure changes it. */
    function levelColor(percent) {
      if (percent >= 95) return 'var(--dsw-alias-state-error-primary)'
      if (percent >= 80) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    const s = {
      wrap: {
        display: 'flex',
        alignItems: 'center',
        gap: '9px',
        padding: '0',
        // Same type ramp as the composer's context meter: its trigger uses the
        // secondary content size and its 20px line box.
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
        color: 'var(--dsw-alias-label-tertiary)',
        fontVariantNumeric: 'tabular-nums',
        userSelect: 'none',
        // The dock is a flex row and the context meter is its last built-in
        // child; order 1 keeps this reading to the right of that meter.
        order: 1,
      },
      sep: {
        // An inline span would collapse to zero width, so the hairline must
        // lay out as a block inside the flex row.
        display: 'block',
        width: '1px',
        height: '12px',
        flex: 'none',
        borderRadius: '1px',
        background: 'var(--dsw-alias-label-tertiary)',
        opacity: 0.5,
      },
      group: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        whiteSpace: 'nowrap',
      },
      panel: {
        position: 'fixed',
        zIndex: 1200,
        transform: 'translate(-50%, -100%)',
        minWidth: '190px',
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-overlay)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.16)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '12px',
        lineHeight: '1.55',
        fontVariantNumeric: 'tabular-nums',
        pointerEvents: 'none',
        whiteSpace: 'nowrap',
      },
      row: {
        display: 'flex',
        justifyContent: 'space-between',
        gap: '18px',
      },
      rowLabel: {
        color: 'var(--dsw-alias-label-tertiary)',
      },
      rowValue: {
        color: 'var(--dsw-alias-label-primary)',
      },
    }

    /** One ring: track plus an arc from 12 o'clock, identical to ContextMeter. */
    function Ring({ percent }) {
      const value = Math.max(0, Math.min(100, percent))
      const dash = (RING_CIRCUMFERENCE * value) / 100
      return h(
        'svg',
        {
          viewBox: '0 0 14 14',
          width: 14,
          height: 14,
          'aria-hidden': true,
          style: { display: 'block', flex: 'none' },
        },
        h('circle', {
          cx: 7,
          cy: 7,
          r: RING_RADIUS,
          fill: 'none',
          stroke: 'var(--dsw-alias-border-l3)',
          strokeWidth: 2,
        }),
        h('circle', {
          cx: 7,
          cy: 7,
          r: RING_RADIUS,
          fill: 'none',
          stroke: levelColor(value),
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeDasharray: `${dash} ${RING_CIRCUMFERENCE}`,
          transform: 'rotate(-90 7 7)',
          style: { transition: 'stroke-dasharray 400ms ease, stroke 400ms ease' },
        }),
      )
    }

    function useStats() {
      const [stats, setStats] = useState(null)
      const [offline, setOffline] = useState(false)

      useEffect(() => {
        let alive = true
        let timer = null

        async function run() {
          if (document.visibilityState === 'hidden') {
            schedule()
            return
          }
          try {
            const response = await fetch(ENDPOINT, {
              headers: { accept: 'application/json' },
              cache: 'no-store',
              credentials: 'same-origin',
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = await response.json()
            if (!alive) return
            setStats(data)
            setOffline(false)
          } catch {
            if (alive) setOffline(true)
          }
          schedule()
        }

        function schedule() {
          if (alive) timer = setTimeout(run, POLL_MS)
        }

        run()

        return () => {
          alive = false
          if (timer) clearTimeout(timer)
        }
      }, [])

      return { stats, offline }
    }

    /**
     * Re-render whenever the locale snapshot changes. `t` itself is stable and
     * reads the active locale at call time, so only the notification is needed.
     */
    function useLocale(locale) {
      const subscribe = useCallback((onChange) => locale.subscribe(onChange), [locale])
      useSyncExternalStore(subscribe, () => locale.getSnapshot())
    }

    function Sysmon({ t, locale }) {
      const { stats, offline } = useStats()
      const [anchor, setAnchor] = useState(null)
      useLocale(locale)

      if (!stats) {
        return h(
          'div',
          { style: s.wrap },
          h('span', { style: s.sep }),
          h('span', null, offline ? t('offline') : t('loading')),
        )
      }

      const host = stats.host ?? {}
      const proc = stats.process ?? {}
      const cpu = stats.cpu ?? {}
      const mem = stats.mem ?? {}
      const gpu = stats.gpu ?? null

      const metric = (key, label, percent, value) =>
        h(
          'span',
          { key, style: s.group },
          h('span', null, label),
          percent === null ? null : h(Ring, { percent }),
          value === undefined ? null : h('span', null, value),
        )

      const children = [
        h('span', { key: 'sep', style: s.sep }),
        metric('cpu', t('cpu'), Number(cpu.usage ?? 0)),
        metric('ram', t('ram'), Number(mem.usage ?? 0)),
      ]

      if (gpu) {
        children.push(metric('gpu', t('gpu'), Number(gpu.usage ?? 0)))
        const used = gpu.vramUsedBytes ?? 0
        const total = gpu.vramTotalBytes ?? 0
        // Without a capacity there is no ratio to draw, so the ring is omitted
        // and only the used amount is printed.
        children.push(
          total > 0
            ? metric('vram', t('vram'), ratio(used, total))
            : metric('vram', t('vram'), null, amount(used)),
        )
      }

      const rows = [
        [t('host'), host.hostname ?? '—'],
        [t('system'), `${host.platform ?? ''}/${host.arch ?? ''} · ${host.cpus ?? '?'} ${t('cores')}`],
        [t('cpu'), `${Math.round(cpu.usage ?? 0)}%`],
        [t('ram'), `${pair(mem.usedBytes, mem.totalBytes)} (${Math.round(mem.usage ?? 0)}%)`],
      ]
      if (gpu) {
        // The ring already shows the ratio; the panel repeats it as a number
        // and keeps the adapter name on its own row.
        rows.push([t('gpu'), `${Math.round(gpu.usage ?? 0)}%`])
        rows.push([t('model'), gpu.name ?? (gpu.vramShared ? t('integrated') : t('discrete'))])
        const used = gpu.vramUsedBytes ?? 0
        const total = gpu.vramTotalBytes ?? 0
        rows.push([
          t('vram'),
          total > 0
            ? `${pair(used, total)} (${Math.round(ratio(used, total))}%)`
            : `${amount(used)}${gpu.vramShared ? ` ${t('shared')}` : ''}`,
        ])
      } else if (stats.gpuError) {
        // Codes, so the reason is translated instead of leaking English.
        const reason =
          stats.gpuError === 'stale'
            ? t('gpuStale')
            : stats.gpuError === 'typeperf'
              ? t('gpuUnavailable')
              : String(stats.gpuError)
        rows.push([t('gpu'), reason])
      }
      rows.push([t('process'), amount(proc.rssBytes)])

      const panel =
        anchor && typeof document !== 'undefined'
          ? ReactDOM.createPortal(
              h(
                'div',
                {
                  style: {
                    ...s.panel,
                    left: `${anchor.left + anchor.width / 2}px`,
                    top: `${anchor.top - 6}px`,
                  },
                },
                rows.map(([label, value]) =>
                  h(
                    'div',
                    { key: label, style: s.row },
                    h('span', { style: s.rowLabel }, label),
                    h('span', { style: s.rowValue }, value),
                  ),
                ),
              ),
              document.body,
            )
          : null

      return h(
        'div',
        {
          style: offline ? { ...s.wrap, opacity: 0.55 } : s.wrap,
          onMouseEnter: (event) => setAnchor(event.currentTarget.getBoundingClientRect()),
          onMouseLeave: () => setAnchor(null),
          // Touch has no hover: a tap opens the panel, another tap closes it.
          // The rect is read during the event, since currentTarget is gone by
          // the time the state updater runs.
          onPointerDown: (event) => {
            if (event.pointerType === 'mouse') return
            const rect = event.currentTarget.getBoundingClientRect()
            setAnchor((current) => (current ? null : rect))
          },
          onFocus: (event) => setAnchor(event.currentTarget.getBoundingClientRect()),
          onBlur: () => setAnchor(null),
          tabIndex: 0,
          role: 'group',
          'aria-label': rows.map(([label, value]) => `${label}: ${value}`).join('; '),
        },
        children,
        panel,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.locale.register(NS, DICT)

        const t = ctx.locale.bind(NS)

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'dsh-load-rings',
              order: 4,
            },
            (props) => h(Sysmon, { ...props, t, locale: ctx.locale }),
          ),
        )
      },
    }
  },
})
