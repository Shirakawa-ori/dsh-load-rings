#!/usr/bin/env node
/**
 * Generate the README's ring badges from live data.
 *
 * Each badge is a small pill with a donut in the plugin's ring language
 * (same track/accent palette as the composer rings). Values come from the npm
 * registry, the npm downloads API, the GitHub API and package.json.
 *
 * Usage: node scripts/badges.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'assets', 'badges')
const REPO = 'Shirakawa-ori/dsh-load-rings'
const FONT = 'Segoe UI, Microsoft YaHei, sans-serif'
const TRACK = '#E3E8EE'
const BORDER = '#CBD2DB'
const LABEL = '#6B7280'
const VALUE = '#374151'
const RING_R = 6
const RING_C = 2 * Math.PI * RING_R

const escape = (text) =>
  String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const measure = (text, size) => text.length * size * 0.58

function badge({ label, value, accent, percent }) {
  const labelWidth = measure(label, 12)
  const valueWidth = measure(value, 13)
  const width = Math.max(92, Math.ceil(30 + labelWidth + 10 + valueWidth + 12))
  const dash = Math.max(0, Math.min(100, percent)) * (RING_C / 100)

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="30" viewBox="0 0 ${width} 30" role="img" aria-label="${escape(`${label}: ${value}`)}">
  <rect x="0.75" y="0.75" width="${width - 1.5}" height="28.5" rx="14.25" fill="#FFFFFF" stroke="${BORDER}" stroke-width="1.5"/>
  <g transform="translate(17 15)">
    <circle r="${RING_R}" fill="none" stroke="${TRACK}" stroke-width="2.5"/>
    <circle r="${RING_R}" fill="none" stroke="${accent}" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${RING_C.toFixed(2)}" transform="rotate(-90)"/>
  </g>
  <text x="30" y="19" font-family="${FONT}" font-size="12" fill="${LABEL}">${escape(label)}</text>
  <text x="${width - 12}" y="19.5" text-anchor="end" font-family="${FONT}" font-size="13" font-weight="600" fill="${VALUE}">${escape(value)}</text>
</svg>
`
}

const compact = (value) => {
  if (!Number.isFinite(value)) return null
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1000)}k`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

async function getJson(url, headers = {}) {
  const response = await fetch(url, {
    headers: { 'user-agent': 'dsh-load-rings-badges', ...headers },
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) return null
  return response.json()
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const latest = await getJson(`https://registry.npmjs.org/${pkg.name}/latest`)
const downloads = await getJson(`https://api.npmjs.org/downloads/point/last-month/${pkg.name}`)
const repo = await getJson(`https://api.github.com/repos/${REPO}`, {
  ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
})

const badges = {
  npm: {
    label: 'npm',
    value: latest?.version ?? pkg.version,
    accent: '#3E86BE',
    percent: 100,
  },
  license: {
    label: 'license',
    value: pkg.license ?? 'unknown',
    accent: '#4E7A9B',
    percent: 100,
  },
  stars: {
    label: 'stars',
    value: repo ? compact(repo.stargazers_count) : '—',
    accent: '#E0A33B',
    percent: 60,
  },
  downloads: {
    label: 'downloads',
    value: downloads?.downloads !== undefined ? `${compact(downloads.downloads)}/mo` : '—',
    accent: '#2E9E6B',
    percent: 75,
  },
}

fs.mkdirSync(OUT, { recursive: true })
for (const [name, spec] of Object.entries(badges)) {
  fs.writeFileSync(path.join(OUT, `${name}.svg`), badge(spec))
  console.log(`${name}: ${spec.value}`)
}
