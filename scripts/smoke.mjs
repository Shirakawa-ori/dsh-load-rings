#!/usr/bin/env node
/**
 * Host-half smoke check: mount the route on a fake context, read it once and
 * assert the JSON contract the Client half depends on.
 *
 * The GPU section is allowed to be absent: a machine without a GPU source
 * reports no gpu and no error, while a blocked child process reports
 * gpuError "typeperf". Both are valid outcomes here; only a malformed payload
 * or a non-200 answer fails the check.
 */
import { GPU_COUNTERS, apply } from '../index.js'

const ROUTE = '/api/plugin/dsh-load-rings/stats'
const SETTLE_MS = 1500

const routes = new Map()
const disposers = []
const problems = []
const expect = (ok, message) => {
  if (!ok) problems.push(message)
}

apply({
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  },
})

const route = routes.get(ROUTE)
if (!route) {
  console.error('smoke check failed: the stats route was not registered')
  process.exit(1)
}

// typeperf needs single-backslash paths; a JS string with doubled backslashes
// reaches it as "\\GPU Engine..." and fails with "No valid counters".
for (const counter of GPU_COUNTERS) {
  expect(counter.startsWith('\\GPU '), `counter path is over-escaped: ${counter}`)
  expect(counter.includes('(*)\\'), `counter path is malformed: ${counter}`)
}

await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))

const response = await route.resource(new Request('http://localhost/'))
const body = await response.json()

expect(response.status === 200, 'route did not answer 200')
expect(
  response.headers.get('cache-control')?.includes('no-store'),
  'route lost cache-control: no-store',
)
expect(typeof body.host?.hostname === 'string' && body.host.hostname.length > 0, 'host.hostname missing')
expect(body.host?.cpus > 0, 'host.cpus missing')
expect(body.cpu?.usage >= 0 && body.cpu.usage <= 100, 'cpu.usage out of range')
expect(body.mem?.totalBytes > 0, 'mem.totalBytes missing')
expect(body.mem?.usage >= 0 && body.mem.usage <= 100, 'mem.usage out of range')
expect(body.process?.rssBytes > 0, 'process.rssBytes missing')
expect(typeof body.sampledAt === 'number', 'sampledAt missing')

if (body.gpu) {
  expect(body.gpu.usage >= 0 && body.gpu.usage <= 100, 'gpu.usage out of range')
  expect(body.gpu.vramUsedBytes >= 0, 'gpu.vramUsedBytes missing')
  expect(typeof body.gpu.source === 'string' && body.gpu.source.length > 0, 'gpu.source missing')
  expect(body.gpuError === null, 'gpuError should be null while gpu is present')
} else {
  expect(
    body.gpuError === null || body.gpuError === 'typeperf',
    `unexpected gpuError: ${body.gpuError}`,
  )
}

for (const dispose of disposers.reverse()) dispose()
await new Promise((resolve) => setTimeout(resolve, 200))

if (problems.length > 0) {
  console.error('smoke check failed:')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log('smoke check passed (host route answered the expected contract).')
