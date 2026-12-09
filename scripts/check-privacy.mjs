#!/usr/bin/env node
/**
 * Privacy guard for this repository.
 *
 * Checks the working tree for machine-specific data, credentials and image
 * metadata before a commit. Findings never echo the offending value: only the
 * file, line and the rule that fired.
 *
 * Rules:
 *   - the current hostname / username
 *   - e-mail addresses
 *   - user profile paths (Windows, macOS, Linux)
 *   - absolute Windows paths (registry hive paths are exempt)
 *   - IPv4 addresses other than loopback
 *   - well-known token prefixes and private-key headers
 *   - text metadata inside PNG files
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SELF = path.join(ROOT, 'scripts', 'check-privacy.mjs')
// Intermediate files live here and are never committed, so they are not
// scanned (see AGENTS.md); anything that must be published moves out first.
const SKIP_DIRS = new Set(['.git', 'node_modules', '.agents', '.agent-workspace'])
const REGISTRY = /\bHK(?:LM|CU|CR|U|PD):/

const identity = [...new Set([os.hostname(), os.userInfo().username])]
  .filter((value) => typeof value === 'string' && value.trim().length >= 3)
  .map((value) => value.trim())

const CREDENTIALS = [
  ['token', /\bsk-[A-Za-z0-9]{16,}/],
  ['token', /\bghp_[A-Za-z0-9]{20,}/],
  ['token', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['token', /\bxox[abp]-/],
  ['token', /\bAKIA[0-9A-Z]{16}\b/],
  ['token', /\bAIza[0-9A-Za-z_-]{30,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g

/** True for IPv4 addresses that are not loopback / the wildcard address. */
function hasPublicIpv4(line) {
  for (const match of line.matchAll(IPV4)) {
    const parts = match.slice(1).map(Number)
    if (parts.some((part) => part > 255)) continue
    if (parts[0] === 127 || parts[0] === 0) continue
    return true
  }
  return false
}

const RULES = [
  [
    'current hostname or username',
    (line) => identity.some((value) => line.toLowerCase().includes(value.toLowerCase())),
  ],
  ['email address', (line) => /[\w.+-]+@[\w-]+\.[\w.-]{2,}/.test(line)],
  [
    'user profile path',
    (line) =>
      /[A-Za-z]:\\Users\\/i.test(line) ||
      /\/Users\/[^/\s]+/.test(line) ||
      /\/home\/[^/\s]+/.test(line),
  ],
  ['absolute path', (line) => !REGISTRY.test(line) && /[A-Za-z]:\\[^\s"'`]+/.test(line)],
  ['ip address', hasPublicIpv4],
  ...CREDENTIALS.map(([name, test]) => [name, (line) => test.test(line)]),
]

function walk(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(path.join(dir, entry.name), found)
    } else if (entry.isFile()) {
      found.push(path.join(dir, entry.name))
    }
  }
  return found
}

const mask = (value) => `${value.slice(0, 2)}***`
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/')
const findings = []

function scanImage(file) {
  const buffer = fs.readFileSync(file)
  let offset = 8
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const body = buffer.subarray(offset + 8, offset + 8 + length).toString('latin1')
      findings.push(`${rel(file)}: image text metadata "${mask(body.split('\0')[0])}"`)
      break
    }
    offset += 12 + length
  }
  const raw = buffer.toString('latin1').toLowerCase()
  for (const value of identity) {
    if (raw.includes(value.toLowerCase())) {
      findings.push(`${rel(file)}: image bytes contain the current host or username`)
      break
    }
  }
}

function scanText(file, text) {
  const seen = new Set()
  text.split(/\r?\n/).forEach((line, index) => {
    for (const [name, test] of RULES) {
      if (seen.has(name) || !test(line)) continue
      seen.add(name)
      findings.push(`${rel(file)}:${index + 1}: ${name}`)
    }
  })
}

const files = walk(ROOT)
for (const file of files) {
  if (file === SELF) continue
  if (/\.png$/i.test(file)) {
    scanImage(file)
    continue
  }
  const buffer = fs.readFileSync(file)
  if (buffer.includes(0)) continue
  scanText(file, buffer.toString('utf8'))
}

if (findings.length > 0) {
  console.error('Privacy check failed:')
  for (const finding of findings) console.error(`  - ${finding}`)
  console.error(`\n${findings.length} finding(s). Remove or mask the data before committing.`)
  process.exit(1)
}

console.log(`Privacy check passed (${files.length} files scanned).`)
