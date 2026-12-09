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
 * VRAM is the one exception: a shared-memory GPU exposes no capacity, so its
 * used amount is printed inline next to the open ring.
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
    const { useEffect, useState } = React

    const NS = 'dsh-load-rings'
    const ENDPOINT = '/api/plugin/dsh-load-rings/stats'
    const POLL_MS = 2000

    /** Ring geometry copied from the composer's ContextMeter. */
    const RING_RADIUS = 5.5
    const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

    const DICT = {
      en: {
        cpu: 'CPU',
        ram: 'RAM',
        gpu: 'GPU',
        vram: 'VRAM',
        host: 'Host',
        system: 'System',
        cores: 'cores',
        process: 'DSH process',
        shared: 'shared',
        integrated: 'integrated GPU',
        discrete: 'dedicated GPU',
        loading: 'Reading server…',
        offline: 'Server unreachable',
      },
      zh: {
        cpu: 'CPU',
        ram: 'RAM',
        gpu: 'GPU',
        vram: 'vRAM',
        host: '主机',
        system: '系统',
        cores: '核',
        process: 'DSH 进程',
        shared: '共享',
        integrated: '集成显卡',
        discrete: '独立显卡',
        loading: '读取服务端…',
        offline: '服务端未响应',
      },
      ja: {
        cpu: 'CPU',
        ram: 'RAM',
        gpu: 'GPU',
        vram: 'VRAM',
        host: 'ホスト',
        system: 'システム',
        cores: 'コア',
        process: 'DSH プロセス',
        shared: '共有',
        integrated: '内蔵 GPU',
        discrete: '外部 GPU',
        loading: 'サーバーを読み込み中…',
        offline: 'サーバー応答なし',
      },
    }

    const GB = 1024 * 1024 * 1024
    const MB = 1024 * 1024

    /** 16G / 512M — one unit per reading. */
    function amount(bytes) {
      const value = Number.isFinite(bytes) ? bytes : 0
      return value >= GB ? `${(value / GB).toFixed(1)}G` : `${Math.round(value / MB)}M`
    }

    /** 11.7/32.0G — a pair sharing one unit. */
    function amountPair(usedBytes, totalBytes) {
      const used = Number.isFinite(usedBytes) ? usedBytes : 0
      const total = Number.isFinite(totalBytes) ? totalBytes : 0
      if (total >= GB) return `${(used / GB).toFixed(1)}/${(total / GB).toFixed(1)}G`
      return `${Math.round(used / MB)}/${Math.round(total / MB)}M`
    }

    /** Same idle tone as the context meter; only real pressure changes it. */
    function levelColor(percent) {
      if (percent === null) return 'transparent'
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
      label: {
        color: 'var(--dsw-alias-label-tertiary)',
      },
      value: {
        color: 'var(--dsw-alias-label-tertiary)',
      },
      muted: {
        color: 'var(--dsw-alias-label-tertiary)',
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

    /**
     * One ring: track plus an arc from 12 o'clock, identical to ContextMeter.
     * A null percent keeps the track and draws no arc (unknown capacity).
     */
    function Ring({ percent }) {
      const known = percent !== null && Number.isFinite(percent)
      const value = Math.max(0, Math.min(100, known ? percent : 0))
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
        known
          ? h('circle', {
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
            })
          : null,
      )
    }

    function useStats() {
      const [stats, setStats] = useState(null)
      const [offline, setOffline] = useState(false)

      useEffect(() => {
        let alive = true
        let timer = null

        const schedule = () => {
          if (alive) timer = setTimeout(run, POLL_MS)
        }

        const run = async () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            schedule()
            return
          }
          try {
            const response = await fetch(ENDPOINT, {
              headers: { accept: 'application/json' },
              cache: 'no-store',
              credentials: 'same-origin',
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

        run()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
        }
      }, [])

      return { stats, offline }
    }

    function useLocaleVersion(locale) {
      const [, setVersion] = useState(0)
      useEffect(() => {
        if (!locale || typeof locale.subscribe !== 'function') return undefined
        return locale.subscribe(() => setVersion((v) => v + 1))
      }, [locale])
    }

    function Sysmon({ t, locale }) {
      const { stats, offline } = useStats()
      const [anchor, setAnchor] = useState(null)
      useLocaleVersion(locale)

      if (!stats) {
        return h(
          'div',
          { style: s.wrap },
          h('span', { key: 'sep', style: s.sep }),
          h('span', { style: s.muted }, offline ? t('offline') : t('loading')),
        )
      }

      const host = stats.host ?? {}
      const proc = stats.process ?? {}
      const cpu = stats.cpu ?? {}
      const mem = stats.mem ?? {}
      const gpu = stats.gpu ?? null

      const metric = (key, label, percent, suffix, withRing = true) =>
        h(
          'span',
          { key, style: s.group },
          h('span', { style: s.label }, label),
          withRing ? h(Ring, { percent }) : null,
          suffix === undefined ? null : h('span', { style: s.value }, suffix),
        )

      const children = [h('span', { key: 'sep', style: s.sep })]
      children.push(metric('cpu', t('cpu'), Number(cpu.usage ?? 0)))
      children.push(metric('ram', t('ram'), Number(mem.usage ?? 0)))

      if (gpu) {
        children.push(metric('gpu', t('gpu'), Number(gpu.usage ?? 0)))
        const used = gpu.vramUsedBytes ?? 0
        const total = gpu.vramTotalBytes ?? 0
        // A shared-memory GPU exposes no capacity: there is no ratio to draw,
        // so the ring is omitted and only the used amount is printed.
        if (total > 0) children.push(metric('vram', t('vram'), (used / total) * 100))
        else children.push(metric('vram', t('vram'), null, amount(used), false))
      }

      const rows = [
        [t('host'), host.hostname ?? '—'],
        [t('system'), `${host.platform ?? ''}/${host.arch ?? ''} · ${host.cpus ?? '?'} ${t('cores')}`],
        [t('cpu'), `${Math.round(cpu.usage ?? 0)}%`],
        [t('ram'), `${amountPair(mem.usedBytes, mem.totalBytes)} (${Math.round(mem.usage ?? 0)}%)`],
      ]
      if (gpu) {
        rows.push([t('gpu'), gpu.name ?? (gpu.vramShared ? t('integrated') : t('discrete'))])
        const used = gpu.vramUsedBytes ?? 0
        const total = gpu.vramTotalBytes ?? 0
        rows.push([
          t('vram'),
          total > 0
            ? `${amountPair(used, total)} (${Math.round((used / total) * 100)}%)`
            : `${amount(used)}${gpu.vramShared ? ` ${t('shared')}` : ''}`,
        ])
      } else if (stats.gpuError) {
        rows.push([t('gpu'), stats.gpuError])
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
          style: s.wrap,
          onMouseEnter: (event) => setAnchor(event.currentTarget.getBoundingClientRect()),
          onMouseLeave: () => setAnchor(null),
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
