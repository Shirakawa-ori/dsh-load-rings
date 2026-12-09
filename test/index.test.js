import assert from 'node:assert/strict'
import { test } from 'node:test'
import { __internals } from '../index.js'

const {
  cells,
  clampPercent,
  compileHeader,
  CpuSampler,
  createGpuState,
  interpretGpuRow,
  parseJsonObject,
  readGpu,
  WindowsGpuSampler,
} = __internals

const GB = 1024 * 1024 * 1024

// Shape copied from a real `typeperf` run: two processes share engine 0, a
// second engine carries different work, and both memory counters are present.
const HEADER = String.raw`"(PDH-CSV 4.0)","\\HOST\GPU Engine(pid_100_luid_0x00000000_0x0000ABCD_phys_0_eng_0_engtype_3D)\Utilization Percentage","\\HOST\GPU Engine(pid_200_luid_0x00000000_0x0000ABCD_phys_0_eng_0_engtype_3D)\Utilization Percentage","\\HOST\GPU Engine(pid_100_luid_0x00000000_0x0000ABCD_phys_0_eng_1_engtype_Copy)\Utilization Percentage","\\HOST\GPU Adapter Memory(luid_0x00000000_0x0000ABCD_phys_0)\Dedicated Usage","\\HOST\GPU Adapter Memory(luid_0x00000000_0x0000ABCD_phys_0)\Shared Usage"`

const BUSY = String.raw`"12/09/2026 16:22:41.312","40.000000","40.000000","30.000000","1073741824","0.000000"`
const SHARED = String.raw`"12/09/2026 16:22:42.312","0.000000","0.000000","0.000000","0.000000","2097152.000000"`

test('cells splits quoted PDH fields and unescapes doubled quotes', () => {
  assert.deepEqual(cells('"(PDH-CSV 4.0)","\\\\HOST\\GPU Engine(x)\\Utilization Percentage"'), [
    '(PDH-CSV 4.0)',
    String.raw`\\HOST\GPU Engine(x)\Utilization Percentage`,
  ])
  assert.deepEqual(cells(String.raw`"(a,b)","say ""hi"""`), ['(a,b)', 'say "hi"'])
  assert.deepEqual(cells('Exiting, please wait...'), [])
})

test('compileHeader folds instances of one engine into a single group', () => {
  const header = compileHeader(HEADER)
  assert.equal(header.columns.length, 5)
  assert.equal(header.groupCount, 2)
  assert.deepEqual(
    header.columns.map((column) => column.kind),
    ['util', 'util', 'util', 'dedicated', 'shared'],
  )
  assert.deepEqual(
    header.columns.slice(0, 3).map((column) => column.group),
    [0, 0, 1],
  )
})

test('interpretGpuRow sums per-process engine shares and keeps the busiest engine', () => {
  const header = compileHeader(HEADER)
  const row = interpretGpuRow(BUSY, header)
  assert.deepEqual(row, {
    usage: 80,
    usedBytes: 1073741824,
    shared: false,
  })
})

test('interpretGpuRow falls back to shared memory when no dedicated VRAM is used', () => {
  const header = compileHeader(HEADER)
  const row = interpretGpuRow(SHARED, header)
  assert.equal(row.usage, 0)
  assert.equal(row.usedBytes, 2097152)
  assert.equal(row.shared, true)
})

test('interpretGpuRow ignores anything that is not a well-shaped data row', () => {
  const header = compileHeader(HEADER)
  assert.equal(interpretGpuRow('Exiting, please wait...', header), null)
  assert.equal(interpretGpuRow('"(PDH-CSV 4.0)"', header), null)
  assert.equal(interpretGpuRow('"1","2"', header), null)
  assert.equal(interpretGpuRow(BUSY, null), null)
})

test('a header without engines yields no reading', () => {
  const header = compileHeader('"(PDH-CSV 4.0)","\\\\HOST\\Memory\\Available Bytes"')
  assert.equal(header.groupCount, 0)
  assert.equal(
    interpretGpuRow('"12/09/2026 16:22:41.312","1024"', header),
    null,
  )
})

test('WindowsGpuSampler folds a whole typeperf stream into one reading', () => {
  const gpu = createGpuState()
  gpu.adapter.name = 'Test GPU'
  gpu.adapter.totalBytes = 8 * GB
  const sampler = new WindowsGpuSampler(gpu)

  sampler.consume(`${HEADER}\r\n\r\n${BUSY}\r\nExiting, please wait...\r\n`)

  assert.equal(gpu.last.usage, 80)
  assert.equal(gpu.last.name, 'Test GPU')
  assert.equal(gpu.last.vramUsedBytes, 1073741824)
  assert.equal(gpu.last.source, 'windows-perfcounter')
  assert.equal(readGpu(gpu, gpu.last.sampledAt).gpu.vramTotalBytes, 8 * GB)
})

test('WindowsGpuSampler survives a chunk boundary in the middle of a line', () => {
  const gpu = createGpuState()
  const sampler = new WindowsGpuSampler(gpu)
  const stream = `${HEADER}\r\n${BUSY}\r\n`

  sampler.consume(stream.slice(0, 40))
  assert.equal(gpu.last, null)
  sampler.consume(stream.slice(40))

  assert.equal(gpu.last.usage, 80)
})

test('parseJsonObject survives a CLIXML prologue around the payload', () => {
  const text = '#< CLIXML\n<Objs><S S="Error">noise</S></Objs>{"adapters":[{"name":"GPU","bytes":8589934592}]}\n'
  assert.deepEqual(parseJsonObject(text), {
    adapters: [{ name: 'GPU', bytes: 8589934592 }],
  })
  assert.equal(parseJsonObject('no object here'), null)
  assert.equal(parseJsonObject('{"broken":'), null)
})

test('readGpu keeps a fresh reading and fills the adapter total', () => {
  const gpu = createGpuState()
  gpu.adapter.name = 'Test GPU'
  gpu.adapter.totalBytes = 8 * GB
  gpu.publish({
    source: 'windows-perfcounter',
    name: 'Test GPU',
    usage: 12.5,
    vramUsedBytes: GB,
    vramShared: false,
  })

  const fresh = readGpu(gpu, gpu.last.sampledAt + 1000)
  assert.equal(fresh.gpuError, null)
  assert.equal(fresh.gpu.name, 'Test GPU')
  assert.equal(fresh.gpu.usage, 12.5)
  assert.equal(fresh.gpu.vramTotalBytes, 8 * GB)
})

test('readGpu withholds a reading that stopped arriving', () => {
  const gpu = createGpuState()
  gpu.publish({ source: 'nvidia-smi', name: 'GPU', usage: 1, vramUsedBytes: 0, vramShared: false })

  assert.deepEqual(readGpu(gpu, gpu.last.sampledAt + 16000), { gpu: null, gpuError: 'stale' })
})

test('readGpu reports a source failure only when it never produced a reading', () => {
  const missing = createGpuState()
  missing.fail('typeperf')
  assert.deepEqual(readGpu(missing, Date.now()), { gpu: null, gpuError: 'typeperf' })
  assert.deepEqual(readGpu(createGpuState(), Date.now()), { gpu: null, gpuError: null })
})

test('a published reading clears the previous failure', () => {
  const gpu = createGpuState()
  gpu.fail('typeperf')
  gpu.publish({ source: 'windows-perfcounter', usage: 3, vramUsedBytes: 0, vramShared: true })
  assert.equal(readGpu(gpu, gpu.last.sampledAt).gpuError, null)
})

test('clampPercent keeps one decimal inside 0..100', () => {
  assert.equal(clampPercent(-5), 0)
  assert.equal(clampPercent(105), 100)
  assert.equal(clampPercent(12.345), 12.3)
  assert.equal(clampPercent(Number.NaN), 0)
})

test('CpuSampler reports a bounded usage ratio after two samples', () => {
  const sampler = new CpuSampler()
  sampler.sample()
  const usage = sampler.sample()
  assert.ok(sampler.count > 0)
  assert.ok(usage >= 0 && usage <= 100)
})
