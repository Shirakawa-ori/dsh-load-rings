/**
 * dsh-load-rings — Host half.
 *
 * Samples the machine this DSH process runs on (CPU, memory, GPU, VRAM) and
 * answers one read-only JSON route so a browser — including a remote one —
 * sees the *server's* hardware, not the visitor's.
 *
 * GPU sources, in order of preference:
 *   Windows  -> the built-in GPU performance counters (any vendor, no CUDA needed)
 *   Linux    -> nvidia-smi when present
 *   others   -> GPU section stays null and the UI hides it
 */
import { execFile, spawn } from 'node:child_process'
import os from 'node:os'

export const inject = ['webServer']

/** Read-only snapshot route consumed by the Client half. */
const ROUTE_PATH = '/api/plugin/dsh-load-rings/stats'
/** CPU / memory sampling cadence (cheap, in-process). */
const CPU_INTERVAL_MS = 1000
/** typeperf fixes its column set at start, so re-enumerate periodically. */
const GPU_RESTART_MS = 30000
/** A snapshot older than this is reported as stale rather than current. */
const STALE_AFTER_MS = 15000

// ---------------------------------------------------------------------------
// CPU
// ---------------------------------------------------------------------------

function tickOf(cpu) {
  const t = cpu.times
  return {
    idle: t.idle,
    total: t.user + t.nice + t.sys + t.irq + t.idle,
  }
}

class CpuSampler {
  constructor() {
    this.prev = os.cpus()
    this.usage = 0
    this.cores = new Array(this.prev.length).fill(0)
  }

  sample() {
    const cur = os.cpus()
    const prev = this.prev
    const n = Math.min(cur.length, prev.length)
    const cores = new Array(n)
    let idleDelta = 0
    let totalDelta = 0

    for (let i = 0; i < n; i += 1) {
      const a = tickOf(prev[i])
      const b = tickOf(cur[i])
      const dIdle = b.idle - a.idle
      const dTotal = b.total - a.total
      idleDelta += dIdle
      totalDelta += dTotal
      cores[i] = dTotal > 0 ? clampPercent(100 - (dIdle / dTotal) * 100) : this.cores[i] ?? 0
    }

    this.prev = cur
    if (totalDelta > 0) {
      this.usage = clampPercent(100 - (idleDelta / totalDelta) * 100)
      this.cores = cores
    }
    return this.usage
  }
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

// ---------------------------------------------------------------------------
// CSV helpers for typeperf / nvidia-smi output
// ---------------------------------------------------------------------------

function parseCsvLine(line) {
  const out = []
  let i = 0
  while (i < line.length) {
    if (line[i] === '"') {
      let j = i + 1
      let buf = ''
      while (j < line.length) {
        if (line[j] === '"') {
          if (line[j + 1] === '"') {
            buf += '"'
            j += 2
            continue
          }
          j += 1
          break
        }
        buf += line[j]
        j += 1
      }
      out.push(buf)
      i = j
      if (line[i] === ',') i += 1
    } else {
      const j = line.indexOf(',', i)
      if (j === -1) {
        out.push(line.slice(i))
        break
      }
      out.push(line.slice(i, j))
      i = j + 1
    }
  }
  return out
}

function toNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// ---------------------------------------------------------------------------
// GPU: Windows performance counters (vendor neutral)
// ---------------------------------------------------------------------------

const GPU_COUNTERS = [
  '\\GPU Engine(*)\\Utilization Percentage',
  '\\GPU Adapter Memory(*)\\Dedicated Usage',
  '\\GPU Adapter Memory(*)\\Shared Usage',
]

/** Map each typeperf column path to the value it carries. */
function classifyColumns(header) {
  // header[0] is the PDH-CSV marker; the rest are counter paths.
  return header.slice(1).map((path) => {
    if (path.includes('GPU Engine(')) return 'util'
    if (path.includes('GPU Adapter Memory(') && path.includes('Dedicated Usage')) return 'dedicated'
    if (path.includes('GPU Adapter Memory(') && path.includes('Shared Usage')) return 'shared'
    return 'other'
  })
}

/**
 * Turn one typeperf data row into a GPU reading.
 * Utilisation follows Task Manager: the busiest engine wins, because engines
 * run in parallel and summing them would exceed 100%.
 */
function interpretGpuRow(line, columns) {
  if (!columns || !line.startsWith('"')) return null
  const fields = parseCsvLine(line)
  if (fields.length !== columns.length + 1) return null

  const values = fields.slice(1)
  let usage = 0
  let dedicated = 0
  let shared = 0
  let sawEngine = false

  for (let i = 0; i < columns.length; i += 1) {
    const value = toNumber(values[i])
    if (columns[i] === 'util') {
      sawEngine = true
      if (value > usage) usage = value
    } else if (columns[i] === 'dedicated') {
      dedicated += value
    } else if (columns[i] === 'shared') {
      shared += value
    }
  }

  if (!sawEngine) return null
  return {
    usage: clampPercent(usage),
    usedBytes: dedicated > 0 ? dedicated : shared,
    shared: dedicated <= 0,
  }
}

class WindowsGpuSampler {
  constructor(store) {
    this.store = store
    this.child = null
    this.restartTimer = null
    this.buffer = ''
    this.columns = null
    this.stopped = false
  }

  start() {
    this.launch()
    this.restartTimer = setInterval(() => {
      if (this.stopped) return
      this.stopChild()
      this.launch()
    }, GPU_RESTART_MS)
    this.restartTimer.unref?.()
    this.readAdapterInfo()
  }

  stop() {
    this.stopped = true
    if (this.restartTimer) clearInterval(this.restartTimer)
    this.stopChild()
  }

  stopChild() {
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        /* already gone */
      }
      this.child = null
    }
    this.buffer = ''
    this.columns = null
  }

  launch() {
    let child
    try {
      child = spawn('typeperf.exe', [...GPU_COUNTERS, '-si', '1'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      this.markUnavailable()
      return
    }
    this.child = child

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this.consume(chunk))
    child.on('error', () => {
      if (this.child === child) this.child = null
      this.markUnavailable()
    })
    child.on('exit', () => {
      if (this.child === child) this.child = null
    })
  }

  markUnavailable() {
    if (!this.store.gpu) {
      this.store.gpu = null
      this.store.gpuError = 'typeperf unavailable'
    }
  }

  consume(chunk) {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) this.handleLine(line)
      index = this.buffer.indexOf('\n')
    }
    // Guard against unbounded growth if the tool never emits a newline.
    if (this.buffer.length > 512 * 1024) this.buffer = ''
  }

  handleLine(line) {
    if (line.startsWith('"(PDH-CSV')) {
      this.columns = classifyColumns(parseCsvLine(line))
      return
    }
    const row = interpretGpuRow(line, this.columns)
    if (!row) return

    this.store.gpu = {
      source: 'windows-perfcounter',
      name: this.store.gpuName ?? null,
      usage: row.usage,
      vramUsedBytes: row.usedBytes,
      vramTotalBytes: this.store.gpuTotalBytes ?? null,
      vramShared: row.shared,
    }
    this.store.gpuError = null
  }

  /** Adapter names and dedicated VRAM live in the display class registry key. */
  readAdapterInfo() {
    const script = [
      "$keys = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*'",
      '$items = Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DriverDesc }',
      '$names = @($items | ForEach-Object { $_.DriverDesc })',
      '$sum = 0',
      'foreach ($item in $items) { $size = $item.HardwareInformation.qwMemorySize; if ($size -is [uint64] -and $size -gt 0) { $sum += [double]$size } }',
      '[pscustomobject]@{ names = $names; bytes = [int64]$sum } | ConvertTo-Json -Compress',
    ].join('; ')

    let handle
    try {
      // -EncodedCommand keeps the script out of the command line, where the
      // brace-containing registry path and quoted literals would be re-parsed.
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      handle = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 15000 },
        (error, stdout) => {
          if (error) return
          // PowerShell may wrap the stream with a CLIXML prologue; take the
          // JSON object and ignore anything around it.
          const text = String(stdout)
          const start = text.indexOf('{')
          const end = text.lastIndexOf('}')
          if (start === -1 || end <= start) return
          let parsed
          try {
            parsed = JSON.parse(text.slice(start, end + 1))
          } catch {
            return
          }
          const names = Array.isArray(parsed?.names) ? parsed.names : []
          // Display-only adapters (remote-screen IDD drivers) are not the GPU.
          const real = names.filter((name) => !/idd|virtual|parsec|spacedesk|remote/i.test(name))
          this.store.gpuName = (real[0] ?? names[0]) ?? null
          const total = Number(parsed?.bytes)
          if (Number.isFinite(total) && total > 0) this.store.gpuTotalBytes = total
        },
      )
    } catch {
      // A restricted process tree can refuse child processes; the route still
      // answers with GPU usage and the adapter name simply stays unknown.
      handle = null
    }
    return handle
  }
}

// ---------------------------------------------------------------------------
// GPU: nvidia-smi (Linux hosts that have a driver)
// ---------------------------------------------------------------------------

class NvidiaGpuSampler {
  constructor(store) {
    this.store = store
    this.timer = null
    this.stopped = false
    this.missing = false
  }

  start() {
    this.poll()
    this.timer = setInterval(() => this.poll(), 2000)
    this.timer.unref?.()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
  }

  poll() {
    if (this.stopped || this.missing) return
    try {
      execFile(
        'nvidia-smi',
        ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
        { timeout: 4000 },
        (error, stdout) => {
          if (this.stopped) return
          if (error) {
            this.missing = true
            this.store.gpu = null
            return
          }
          const devices = String(stdout)
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
              const [name, usage, used, total] = line.split(',').map((part) => part.trim())
              return {
                name,
                usage: clampPercent(toNumber(usage)),
                usedBytes: toNumber(used) * 1024 * 1024,
                totalBytes: toNumber(total) * 1024 * 1024,
              }
            })
          if (devices.length === 0) {
            this.store.gpu = null
            return
          }
          const dominant = devices.reduce((a, b) => (b.usage > a.usage ? b : a))
          this.store.gpu = {
            source: 'nvidia-smi',
            usage: dominant.usage,
            vramUsedBytes: devices.reduce((sum, d) => sum + d.usedBytes, 0),
            vramTotalBytes: devices.reduce((sum, d) => sum + d.totalBytes, 0),
            vramShared: false,
          }
        },
      )
    } catch {
      this.missing = true
      this.store.gpu = null
    }
  }
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const store = {
    startedAt: Date.now(),
    cpu: 0,
    gpu: null,
    gpuName: null,
    gpuTotalBytes: null,
    gpuError: null,
  }

  const cpu = new CpuSampler()

  let lastAt = Date.now()

  function snapshot() {
    const total = os.totalmem()
    const free = os.freemem()
    const used = total - free
    lastAt = Date.now()
    return {
      host: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        uptimeSec: Math.round(os.uptime()),
      },
      cpu: {
        usage: cpu.usage,
        cores: cpu.cores.length,
      },
      mem: {
        totalBytes: total,
        freeBytes: free,
        usedBytes: used,
        usage: total > 0 ? clampPercent((used / total) * 100) : 0,
      },
      gpu: store.gpu
        ? {
            ...store.gpu,
            vramTotalBytes: store.gpu.vramTotalBytes ?? store.gpuTotalBytes ?? null,
          }
        : null,
      gpuError: store.gpuError,
      process: {
        pid: process.pid,
        rssBytes: process.memoryUsage().rss,
        uptimeSec: Math.round(process.uptime()),
      },
      sampledAt: lastAt,
    }
  }

  ctx.effect(() => {
    cpu.sample()
    const cpuTimer = setInterval(() => cpu.sample(), CPU_INTERVAL_MS)
    cpuTimer.unref?.()

    let gpuSampler = null
    if (process.platform === 'win32') {
      gpuSampler = new WindowsGpuSampler(store)
    } else if (process.platform === 'linux') {
      gpuSampler = new NvidiaGpuSampler(store)
    }
    gpuSampler?.start()

    return () => {
      clearInterval(cpuTimer)
      gpuSampler?.stop()
    }
  })

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      resource: async () =>
        new Response(JSON.stringify(snapshot()), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store, max-age=0',
          },
        }),
    }),
  )
}

/** Exposed for this package's offline self-check; not a public API. */
export const __internals = { parseCsvLine, classifyColumns, interpretGpuRow, CpuSampler }
