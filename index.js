/**
 * dsh-load-rings — Host half.
 *
 * Samples the machine this DSH process runs on (CPU, memory, GPU, VRAM) and
 * answers one read-only JSON route so a browser — including a remote one —
 * sees the *server's* hardware, not the visitor's.
 *
 * GPU sources:
 *   Windows  -> the built-in GPU performance counters (any vendor, no CUDA needed)
 *   Linux    -> nvidia-smi when present
 *   others   -> GPU section stays null and the UI hides it
 *
 * Every GPU source publishes into one small state object; a reading that stops
 * arriving is withheld (see readGpu) instead of being reported as current.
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
/** A GPU reading older than this is withheld rather than shown as current. */
const STALE_AFTER_MS = 15000

const MIB = 1024 * 1024

// ---------------------------------------------------------------------------
// CPU
// ---------------------------------------------------------------------------

/** Sum one os.cpus() snapshot into the two deltas a usage ratio needs. */
function totals(cpus) {
  let idle = 0
  let total = 0
  for (const { times } of cpus) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.irq + times.idle
  }
  return { idle, total }
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

class CpuSampler {
  constructor() {
    const cpus = os.cpus()
    this.count = cpus.length
    this.prev = totals(cpus)
    this.usage = 0
  }

  sample() {
    const cur = totals(os.cpus())
    const total = cur.total - this.prev.total
    const idle = cur.idle - this.prev.idle
    this.prev = cur
    if (total > 0) this.usage = clampPercent(100 - (idle / total) * 100)
    return this.usage
  }
}

// ---------------------------------------------------------------------------
// CSV helpers for the perf-counter output
// ---------------------------------------------------------------------------

/**
 * Split one PDH-CSV line into its fields. Every field is quoted and embedded
 * quotes are doubled, so the quoted runs are the fields — no state machine.
 */
function cells(line) {
  return (line.match(/"(?:[^"]|"")*"/g) ?? []).map((cell) =>
    cell.slice(1, -1).replace(/""/g, '"'),
  )
}

function toNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// ---------------------------------------------------------------------------
// GPU: Windows performance counters (vendor neutral)
// ---------------------------------------------------------------------------

const GPU_COUNTERS = [
  '\\\\GPU Engine(*)\\\\Utilization Percentage',
  '\\\\GPU Adapter Memory(*)\\\\Dedicated Usage',
  '\\\\GPU Adapter Memory(*)\\\\Shared Usage',
]

/**
 * Compile the typeperf header once per child.
 *
 * Utilization is reported per (process, engine) instance, so instances of the
 * same engine are folded into one group keyed by "{luid}_{phys}_{eng}"; the
 * row reader then sums each group — one engine's busy share — and the busiest
 * engine wins, the way Task Manager reports a single GPU percentage.
 */
function compileHeader(line) {
  const groups = new Map()
  const columns = cells(line)
    .slice(1)
    .map((path) => {
      const engine = /GPU Engine\(([^)]*)\)/.exec(path)?.[1]
      if (engine !== undefined) {
        // pid_<n>_luid_..._phys_..._eng_<n>_engtype_<type>: the pid is the
        // process sharing the engine, the rest identify the engine itself.
        const key = engine.replace(/^pid_\d+_/, '')
        if (!groups.has(key)) groups.set(key, groups.size)
        return { kind: 'util', group: groups.get(key) }
      }
      if (path.includes('Dedicated Usage')) return { kind: 'dedicated' }
      if (path.includes('Shared Usage')) return { kind: 'shared' }
      return { kind: 'other' }
    })
  return { columns, groupCount: groups.size }
}

/** Turn one typeperf data row into a GPU reading, or null for a non-row line. */
function interpretGpuRow(line, header) {
  if (!header || !line.startsWith('"')) return null
  const fields = cells(line)
  if (fields.length !== header.columns.length + 1) return null

  const busy = new Float64Array(header.groupCount)
  let dedicated = 0
  let shared = 0

  for (let i = 0; i < header.columns.length; i += 1) {
    const column = header.columns[i]
    const value = toNumber(fields[i + 1])
    if (column.kind === 'util') busy[column.group] += value
    else if (column.kind === 'dedicated') dedicated += value
    else if (column.kind === 'shared') shared += value
  }

  if (header.groupCount === 0) return null
  let usage = 0
  for (const value of busy) if (value > usage) usage = value

  return {
    usage: clampPercent(usage),
    usedBytes: dedicated > 0 ? dedicated : shared,
    shared: dedicated <= 0,
  }
}

const ADAPTER_SCRIPT = [
  "$keys = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*'",
  '$items = Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DriverDesc }',
  '@{ adapters = @($items | ForEach-Object { @{ name = $_.DriverDesc; bytes = [double]$_.HardwareInformation.qwMemorySize } }) } | ConvertTo-Json -Compress -Depth 4',
].join('; ')

/** PowerShell may wrap its stream with a CLIXML prologue; take the JSON object. */
function parseJsonObject(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/** Display-only adapters (remote-screen IDD drivers) report no real VRAM. */
const VIRTUAL_ADAPTER = /idd|virtual|parsec|spacedesk|remote/i

/**
 * Adapter names and dedicated VRAM live in the display class registry key.
 * The same filter drops virtual adapters from both the name and the total, so
 * a remote-screen driver can neither name the GPU nor inflate its VRAM.
 */
function readAdapterInfo(gpu) {
  // -EncodedCommand keeps the script out of the command line, where the
  // brace-containing registry path and quoted literals would be re-parsed.
  const encoded = Buffer.from(ADAPTER_SCRIPT, 'utf16le').toString('base64')
  try {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 15000 },
      (error, stdout) => {
        if (error) return
        const parsed = parseJsonObject(String(stdout))
        if (!parsed) return
        const listed = Array.isArray(parsed.adapters)
          ? parsed.adapters
          : parsed.adapters
            ? [parsed.adapters]
            : []
        const adapters = listed.filter(
          (adapter) =>
            typeof adapter?.name === 'string' &&
            adapter.name.length > 0 &&
            !VIRTUAL_ADAPTER.test(adapter.name),
        )
        const bytes = adapters.reduce((sum, adapter) => {
          const value = Number(adapter.bytes)
          return Number.isFinite(value) && value > 0 ? sum + value : sum
        }, 0)
        gpu.adapter.name = adapters[0]?.name ?? null
        gpu.adapter.totalBytes = bytes > 0 ? bytes : null
      },
    )
  } catch {
    // A restricted process tree can refuse child processes; GPU usage still
    // works through typeperf there and the adapter name simply stays unknown.
  }
}

class WindowsGpuSampler {
  constructor(gpu) {
    this.gpu = gpu
    this.child = null
    this.timer = null
    this.buffer = ''
    this.header = null
  }

  start() {
    this.launch()
    this.timer = setInterval(() => {
      this.stopChild()
      this.launch()
    }, GPU_RESTART_MS)
    this.timer.unref?.()
    readAdapterInfo(this.gpu)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.stopChild()
  }

  stopChild() {
    const child = this.child
    this.child = null
    this.buffer = ''
    this.header = null
    if (!child) return
    // Dropping the listeners keeps a late chunk from a killed child out of the
    // next reading; kill() itself cannot throw for an already-exited process.
    child.stdout?.removeAllListeners()
    child.removeAllListeners()
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }

  launch() {
    let child
    try {
      child = spawn('typeperf.exe', [...GPU_COUNTERS, '-si', '1'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      // A restricted process tree refuses children synchronously; report the
      // source as unavailable instead of letting it take the host down.
      this.gpu.fail('typeperf')
      return
    }
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this.consume(chunk))
    child.on('error', () => {
      if (this.child === child) this.child = null
      this.gpu.fail('typeperf')
    })
    child.on('exit', () => {
      if (this.child === child) this.child = null
    })
  }

  consume(chunk) {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) this.handle(line)
      index = this.buffer.indexOf('\n')
    }
    // Guard against unbounded growth if the tool never emits a newline.
    if (this.buffer.length > 512 * 1024) this.buffer = ''
  }

  handle(line) {
    if (line.startsWith('"(PDH-CSV')) {
      this.header = compileHeader(line)
      return
    }
    const row = interpretGpuRow(line, this.header)
    if (!row) return
    this.gpu.publish({
      source: 'windows-perfcounter',
      name: this.gpu.adapter.name,
      usage: row.usage,
      vramUsedBytes: row.usedBytes,
      vramShared: row.shared,
    })
  }
}

// ---------------------------------------------------------------------------
// GPU: nvidia-smi (Linux hosts that have a driver)
// ---------------------------------------------------------------------------

class NvidiaGpuSampler {
  constructor(gpu) {
    this.gpu = gpu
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
          // A host without the tool keeps the GPU section hidden; a tool that
          // disappears after reporting lets its reading go stale instead.
          if (error) {
            this.missing = true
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
                usedBytes: toNumber(used) * MIB,
                totalBytes: toNumber(total) * MIB,
              }
            })
          if (devices.length === 0) return

          const busiest = devices.reduce((a, b) => (b.usage > a.usage ? b : a))
          this.gpu.publish({
            source: 'nvidia-smi',
            name: busiest.name,
            usage: busiest.usage,
            vramUsedBytes: devices.reduce((sum, device) => sum + device.usedBytes, 0),
            vramTotalBytes: devices.reduce((sum, device) => sum + device.totalBytes, 0),
            vramShared: false,
          })
        },
      )
    } catch {
      // A restricted process tree can refuse child processes; stay hidden.
      this.missing = true
    }
  }
}

const GPU_SAMPLERS = { win32: WindowsGpuSampler, linux: NvidiaGpuSampler }

// ---------------------------------------------------------------------------
// GPU state
// ---------------------------------------------------------------------------

function createGpuState() {
  return {
    /** Adapter inventory, filled once by the Windows source. */
    adapter: { name: null, totalBytes: null },
    /** Latest reading and the wall-clock time it arrived. */
    last: null,
    /** Hard failure reported by the source; a published reading clears it. */
    error: null,
    publish(reading) {
      this.last = { ...reading, sampledAt: Date.now() }
      this.error = null
    },
    fail(reason) {
      this.error = reason
    },
  }
}

/**
 * Withhold a reading that stopped arriving rather than reporting it as live.
 * `stale` is only claimed when there *was* a reading; a source that never
 * produced one reports its own reason (or nothing, which hides the section).
 */
function readGpu(state, now = Date.now()) {
  if (!state.last) return { gpu: null, gpuError: state.error }
  if (now - state.last.sampledAt > STALE_AFTER_MS) return { gpu: null, gpuError: 'stale' }
  return {
    gpu: {
      ...state.last,
      vramTotalBytes: state.last.vramTotalBytes ?? state.adapter.totalBytes ?? null,
    },
    gpuError: null,
  }
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const cpu = new CpuSampler()
  const gpu = createGpuState()

  function snapshot() {
    const now = Date.now()
    const reading = readGpu(gpu, now)
    const totalBytes = os.totalmem()
    const freeBytes = os.freemem()
    const usedBytes = totalBytes - freeBytes
    return {
      host: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        cpus: cpu.count,
      },
      cpu: { usage: cpu.usage },
      mem: {
        totalBytes,
        freeBytes,
        usedBytes,
        usage: totalBytes > 0 ? clampPercent((usedBytes / totalBytes) * 100) : 0,
      },
      gpu: reading.gpu,
      gpuError: reading.gpuError,
      process: { rssBytes: process.memoryUsage().rss },
      sampledAt: now,
    }
  }

  ctx.effect(() => {
    cpu.sample()
    const timer = setInterval(() => cpu.sample(), CPU_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  })

  ctx.effect(() => {
    const Sampler = GPU_SAMPLERS[process.platform]
    if (!Sampler) return
    const sampler = new Sampler(gpu)
    sampler.start()
    return () => sampler.stop()
  })

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      resource: async () =>
        Response.json(snapshot(), {
          headers: { 'cache-control': 'no-store, max-age=0' },
        }),
    }),
  )
}

/** Exposed for this package's `node --test` suite; not a public API. */
export const __internals = {
  cells,
  compileHeader,
  interpretGpuRow,
  parseJsonObject,
  createGpuState,
  readGpu,
  clampPercent,
  CpuSampler,
  WindowsGpuSampler,
}
