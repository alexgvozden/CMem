#!/usr/bin/env node
// CMem-only mode: back up every auto-memory note, switch auto memory off, and restore.
// Plain Node ESM using only Node's own modules (fs, path, os, crypto, url) and nothing from
// src/, so it runs when the rule store is broken or the plugin does not load. It is copied
// into each backup as restore.mjs: `node <backup>/restore.mjs off` restores with CMem
// uninstalled. It never reads rules/ or offers.json. Backups are never deleted.
//
// Node's modules are loaded with process.getBuiltinModule (Node 20.16 or later) rather than
// import declarations, so the mod's test runner, which allows no node: imports, can load this
// file and run the same functions against an in-memory file system (the `io` option).
//
// Usage: node cmem-only.mjs on | off | restore <timestamp> | keep | status

const KEY = 'autoMemoryEnabled'
const DAY_MS = 86400000

export const USAGE = 'usage: node cmem-only.mjs on | off | restore <timestamp> | keep | status'

/** The real file system and environment, through Node's own modules. */
export function nodeIo() {
  const load = globalThis.process.getBuiltinModule
  const fs = load('node:fs')
  const path = load('node:path')
  const os = load('node:os')
  const crypto = load('node:crypto')
  const url = load('node:url')
  return {
    path,
    scriptPath: url.fileURLToPath(import.meta.url),
    env: (name) => process.env[name],
    homedir: () => os.homedir(),
    now: () => new Date(),
    sha256: (data) => crypto.createHash('sha256').update(data).digest('hex'),
    readBytes: (file) => fs.readFileSync(file),
    readText: (file) => fs.readFileSync(file, 'utf8'),
    writeBytes: (file, data) => fs.writeFileSync(file, data),
    appendBytes: (file, data) => fs.appendFileSync(file, data),
    rename: (from, to) => fs.renameSync(from, to),
    mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }),
    exists: (p) => fs.existsSync(p),
    list: (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory(), file: e.isFile() })),
    readHead: (file, max) => {
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(max)
        const len = fs.readSync(fd, buf, 0, max, 0)
        return buf.toString('utf8', 0, len)
      } finally {
        fs.closeSync(fd)
      }
    },
  }
}

function ioOf(opts) {
  return opts.io || nodeIo()
}

/**
 * The `.claude` folder Claude Code uses: CLAUDE_CONFIG_DIR when set (it is that folder
 * itself), else the home folder's `.claude`. `opts.home` and `io` are the tests' seams.
 */
export function resolveClaudeDir(opts = {}) {
  const io = ioOf(opts)
  if (opts.home) return io.path.join(opts.home, '.claude')
  const config = io.env('CLAUDE_CONFIG_DIR')
  if (config) return config
  return io.path.join(io.homedir(), '.claude')
}

/** A backup's timestamp as `on` names it: `2026-12-06T10-00-00-000Z`, or with `-1` after a clash. */
export const TIMESTAMP_RE = /^\d{4}-\d\d-\d\dT[\d-]+Z(-\d+)?$/

/**
 * The trial day: day 1 is the start's local calendar day, day 2 the next local day.
 * The same count as `trialDay` in src/pane-actions.ts; keep the two alike.
 */
export function trialDay(started, now) {
  const s = new Date(started)
  if (Number.isNaN(s.getTime())) return 1
  const dayOf = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
  return Math.max(1, Math.round((dayOf(now) - dayOf(s)) / DAY_MS) + 1)
}

export function cmemOnlyPaths(opts = {}) {
  const io = ioOf(opts)
  const j = io.path.join
  const claude = resolveClaudeDir({ ...opts, io })
  const cmem = j(claude, 'cmem')
  return {
    claude,
    settings: j(claude, 'settings.json'),
    projects: j(claude, 'projects'),
    cmem,
    state: j(cmem, 'cmem-only.json'),
    backups: j(cmem, 'backup'),
  }
}

function readJsonOrNull(io, file) {
  try {
    return JSON.parse(io.readText(file))
  } catch {
    return null
  }
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

/** Reads settings.json fresh: {ok, data, text, missing} or {ok: false, reason}. */
function readSettings(io, file) {
  if (!io.exists(file)) return { ok: true, data: {}, text: '', missing: true }
  let text
  try {
    text = io.readText(file)
  } catch (e) {
    return { ok: false, reason: `cannot read ${file}: ${e.message}` }
  }
  let data
  try {
    data = JSON.parse(text.replace(/^﻿/, ''))
  } catch (e) {
    return { ok: false, reason: `${file} does not parse: ${e.message}` }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: `${file} is not a JSON object` }
  return { ok: true, data, text, missing: false }
}

/** Writes settings in 2-space JSON, keeping the file's line ending and final newline. */
function writeSettings(io, file, data, oldText) {
  const eol = oldText.includes('\r\n') ? '\r\n' : '\n'
  let out = JSON.stringify(data, null, 2)
  if (eol !== '\n') out = out.replace(/\n/g, eol)
  if (oldText === '' || /\n$/.test(oldText)) out += eol
  io.mkdirp(io.path.dirname(file))
  const tmp = `${file}.cmem-tmp`
  io.writeBytes(tmp, out)
  io.rename(tmp, file)
}

/** Writes JSON through a temp file in the same folder, then renames it into place. */
function writeJson(io, file, data) {
  io.mkdirp(io.path.dirname(file))
  const tmp = `${file}.cmem-tmp`
  io.writeBytes(tmp, JSON.stringify(data, null, 2) + '\n')
  io.rename(tmp, file)
}

function copyFile(io, from, to) {
  io.mkdirp(io.path.dirname(to))
  io.writeBytes(to, io.readBytes(from))
}

function listFiles(io, root, rel = '') {
  const out = []
  let entries = []
  try {
    entries = io.list(rel ? io.path.join(root, rel) : root)
  } catch {
    return out
  }
  for (const e of entries) {
    const r = rel ? io.path.join(rel, e.name) : e.name
    if (e.dir) out.push(...listFiles(io, root, r))
    else if (e.file) out.push(r)
  }
  return out.sort()
}

/** Every file under ~/.claude/projects/<key>/memory/, as {key, rel, original}. */
function memoryFiles(io, paths) {
  const out = []
  let keys = []
  try {
    keys = io.list(paths.projects).filter((d) => d.dir).map((d) => d.name).sort()
  } catch {
    return out
  }
  for (const key of keys) {
    const mem = io.path.join(paths.projects, key, 'memory')
    for (const rel of listFiles(io, mem)) out.push({ key, rel, original: io.path.join(mem, rel) })
  }
  return out
}

/** A project's real folder, only when a transcript in its projects folder records its cwd. */
function recordedProjectPath(io, paths, key) {
  const dir = io.path.join(paths.projects, key)
  let names = []
  try {
    names = io.list(dir).filter((e) => e.file && e.name.endsWith('.jsonl')).map((e) => e.name).sort()
  } catch {
    return null
  }
  for (const n of names) {
    try {
      const m = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(io.readHead(io.path.join(dir, n), 65536))
      if (m) return JSON.parse(m[1])
    } catch {
      // an unreadable transcript: try the next one
    }
  }
  return null
}

/** Settings that would keep notes loading: a project's autoMemoryEnabled true, or any autoMemoryDirectory. */
function findOverrides(io, paths, userSettings, keys) {
  const warnings = []
  if (userSettings && userSettings.autoMemoryDirectory !== undefined) {
    warnings.push(`${paths.settings} sets autoMemoryDirectory (${userSettings.autoMemoryDirectory}); notes there may still load`)
  }
  const seen = new Set()
  for (const key of keys) {
    const proj = recordedProjectPath(io, paths, key)
    if (!proj || seen.has(proj)) continue
    seen.add(proj)
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = io.path.join(proj, '.claude', name)
      const data = io.exists(file) ? readJsonOrNull(io, file) : null
      if (!data || typeof data !== 'object') continue
      if (data[KEY] === true) warnings.push(`${file} sets autoMemoryEnabled: true; project settings win, so notes still load there`)
      if (data.autoMemoryDirectory !== undefined) warnings.push(`${file} sets autoMemoryDirectory (${data.autoMemoryDirectory}); notes there may still load`)
    }
  }
  return warnings
}

function newTimestamp(io, paths) {
  const base = io.now().toISOString().replace(/[:.]/g, '-')
  let ts = base
  for (let i = 1; io.exists(io.path.join(paths.backups, ts)); i++) ts = `${base}-${i}`
  return ts
}

function priorLabel(v) {
  return v === 'absent' ? 'absent' : JSON.stringify(v)
}

/** The old value recorded in the newest backup's manifest (not `skip`), or undefined. */
function newestManifestPrior(io, paths, skip) {
  let names = []
  try {
    names = io.list(paths.backups).filter((d) => d.dir && d.name !== skip).map((d) => d.name)
  } catch {
    return undefined
  }
  const order = (n) => {
    const m = /^(.*Z)(?:-(\d+))?$/.exec(n)
    return m ? [m[1], Number(m[2] ?? 0)] : [n, 0]
  }
  names.sort((a, b) => {
    const [x, i] = order(a)
    const [y, k] = order(b)
    return x < y ? -1 : x > y ? 1 : i - k
  })
  for (const n of names.reverse()) {
    const m = readJsonOrNull(io, io.path.join(paths.backups, n, 'manifest.json'))
    if (m && typeof m === 'object' && has(m, 'prior')) return m.prior
  }
  return undefined
}

/**
 * autoMemoryEnabled's old value in these settings, or 'absent'. A false that an earlier
 * trial may have left (its state lost) takes the newest manifest's old value instead.
 */
function priorOf(io, paths, data, skip) {
  if (!has(data, KEY)) return 'absent'
  if (data[KEY] === false) {
    const fromManifest = newestManifestPrior(io, paths, skip)
    if (fromManifest !== undefined) return fromManifest
  }
  return data[KEY]
}

function segmentsOf(p) {
  return String(p).split(/[\\/]+/)
}

/** True when `original` is a file under `<claude>/projects/<name>/memory/`, with no `..`. */
function isMemoryPath(io, paths, original) {
  if (typeof original !== 'string' || original === '') return false
  if (segmentsOf(original).some((s) => s === '..' || s === '.')) return false
  const root = io.path.resolve(paths.projects)
  const full = io.path.resolve(original)
  if (!full.startsWith(root + io.path.sep)) return false
  const parts = segmentsOf(full.slice(root.length + 1))
  return parts.length >= 3 && parts[0] !== '' && parts[1] === 'memory' && parts.slice(2).every((s) => s !== '')
}

/** The backup copy's full path for a manifest entry, or null when it would leave `backupDir`. */
function backupSource(io, backupDir, rel) {
  if (typeof rel !== 'string' || rel === '') return null
  const segs = segmentsOf(rel)
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s.includes(':'))) return null
  const src = io.path.join(backupDir, ...segs)
  return io.path.resolve(src).startsWith(io.path.resolve(backupDir) + io.path.sep) ? src : null
}

/** Turns CMem-only on: a verified backup first, then autoMemoryEnabled false. Returns {code, lines}. */
export function cmemOnlyOn(opts = {}) {
  const io = ioOf(opts)
  const paths = cmemOnlyPaths({ ...opts, io })
  const j = io.path.join
  const lines = []
  const first = readSettings(io, paths.settings)
  if (!first.ok) {
    lines.push(`CMem-only failed: ${first.reason}. Nothing was changed.`)
    return { code: 1, lines }
  }
  const state = readJsonOrNull(io, paths.state)
  if (state && state.state === 'on') {
    lines.push(`CMem-only is already on (backup ${state.backup}). Nothing was changed.`)
    return { code: 0, lines }
  }

  const ts = newTimestamp(io, paths)
  const backupDir = j(paths.backups, ts)
  const files = memoryFiles(io, paths)
  const corrupt = opts.corruptCopy ?? io.env('CMEM_ONLY_TEST_CORRUPT_COPY')
  const entries = []
  try {
    io.mkdirp(backupDir)
    for (const f of files) {
      const backupRel = ['files', f.key, ...f.rel.split(/[\\/]/)].join('/')
      const dest = j(backupDir, ...backupRel.split('/'))
      const data = io.readBytes(f.original)
      io.mkdirp(io.path.dirname(dest))
      io.writeBytes(dest, data)
      if (corrupt && io.path.basename(f.original) === corrupt) io.appendBytes(dest, 'x')
      entries.push({ original: f.original, backup: backupRel, size: data.length, sha256: io.sha256(data) })
    }
    if (!first.missing) copyFile(io, paths.settings, j(backupDir, 'settings.json'))
    copyFile(io, opts.scriptPath || io.scriptPath, j(backupDir, 'restore.mjs'))
    const prior = priorOf(io, paths, first.data, ts)
    writeJson(io, j(backupDir, 'manifest.json'), { created: io.now().toISOString(), prior, files: entries })
  } catch (e) {
    lines.push(`CMem-only failed: the backup could not be written (${e.message}). Nothing was switched.`)
    return { code: 1, lines }
  }

  // Read each copy back and compare its SHA-256 before anything is switched.
  for (const e of entries) {
    let got
    try {
      got = io.sha256(io.readBytes(j(backupDir, ...e.backup.split('/'))))
    } catch (err) {
      lines.push(`CMem-only failed: ${e.original}: the copy could not be read back (${err.message}). Nothing was switched.`)
      return { code: 1, lines }
    }
    if (got !== e.sha256) {
      lines.push(`CMem-only failed: ${e.original}: the copy's SHA-256 does not match the original. Nothing was switched.`)
      return { code: 1, lines }
    }
  }

  // Read settings fresh again and change only autoMemoryEnabled.
  const fresh = readSettings(io, paths.settings)
  if (!fresh.ok) {
    lines.push(`CMem-only failed: ${fresh.reason}. Nothing was switched.`)
    return { code: 1, lines }
  }
  const prior = priorOf(io, paths, fresh.data, ts)
  // The state (backup and old value) goes first, so a failed settings write leaves a way back.
  try {
    writeJson(io, paths.state, { state: 'on', backup: ts, prior, started: io.now().toISOString(), ended: null, outcome: null })
  } catch (e) {
    lines.push(`CMem-only failed: ${paths.state} could not be written (${e.message}). Nothing was switched.`)
    return { code: 1, lines }
  }
  fresh.data[KEY] = false
  try {
    writeSettings(io, paths.settings, fresh.data, fresh.text)
  } catch (e) {
    lines.push(`CMem-only failed: ${paths.settings} could not be written (${e.message}). The backup is at ${backupDir}; run off to undo.`)
    return { code: 1, lines }
  }

  const keys = [...new Set(files.map((f) => f.key))]
  lines.push(`Backed up ${entries.length} files from ${keys.length} projects to ${backupDir}`)
  lines.push(`all ${entries.length} hashes equal`)
  lines.push(`autoMemoryEnabled is now false (was ${priorLabel(prior)}). It applies to new sessions.`)
  for (const w of findOverrides(io, paths, fresh.data, keys)) lines.push(`Warning: ${w}`)
  lines.push(`Restore: node "${j(backupDir, 'restore.mjs')}" off`)
  return { code: 0, lines }
}

/**
 * Turns CMem-only off, or restores the backup named by `timestamp`: the old setting back,
 * then every manifest file compared and put back. `scriptDir` is restore.mjs's own folder.
 */
export function cmemOnlyOff(opts = {}) {
  const io = ioOf(opts)
  const paths = cmemOnlyPaths({ ...opts, io })
  const j = io.path.join
  const lines = []
  const state = readJsonOrNull(io, paths.state)
  // Like `on` twice: only `restore <timestamp>` restores again on purpose.
  if (!opts.timestamp && state && state.state === 'off') {
    lines.push('CMem-only is already off.')
    return { code: 0, lines }
  }
  let backupDir = null
  if (opts.timestamp) backupDir = j(paths.backups, opts.timestamp)
  else if (opts.scriptDir && io.exists(j(opts.scriptDir, 'manifest.json'))) backupDir = opts.scriptDir
  if (!backupDir && state && state.backup) backupDir = j(paths.backups, state.backup)
  if (!backupDir) {
    lines.push('No CMem-only backup found: nothing to restore.')
    return { code: 1, lines }
  }
  const manifestPath = j(backupDir, 'manifest.json')
  const manifest = io.exists(manifestPath) ? readJsonOrNull(io, manifestPath) : null
  if (!manifest || !Array.isArray(manifest.files)) {
    lines.push(`Restore failed: ${manifestPath} is missing or does not parse. Nothing was changed.`)
    return { code: 1, lines }
  }
  const ts = io.path.basename(backupDir)

  const settings = readSettings(io, paths.settings)
  if (!settings.ok) {
    lines.push(`Restore failed: ${settings.reason}. Nothing was changed.`)
    return { code: 1, lines }
  }
  const prior = state && state.backup === ts && state.prior !== undefined ? state.prior : (manifest.prior ?? 'absent')
  const had = has(settings.data, KEY)
  if (prior === 'absent') {
    if (had) {
      delete settings.data[KEY]
      writeSettings(io, paths.settings, settings.data, settings.text)
    }
    lines.push('autoMemoryEnabled removed (it was absent before). It applies to new sessions.')
  } else {
    if (!had || settings.data[KEY] !== prior) {
      settings.data[KEY] = prior
      writeSettings(io, paths.settings, settings.data, settings.text)
    }
    lines.push(`autoMemoryEnabled set back to ${JSON.stringify(prior)}. It applies to new sessions.`)
  }

  // A file that failed, was refused, or still differs from its backup afterwards.
  const failed = []
  for (const e of manifest.files) {
    const original = e && e.original
    if (!isMemoryPath(io, paths, original)) {
      lines.push(`${original}: refused, not under ${j(paths.projects, '<project>', 'memory')}`)
      failed.push(String(original))
      continue
    }
    const src = backupSource(io, backupDir, e.backup)
    if (!src) {
      lines.push(`${original}: refused, its backup ${e.backup} is outside ${backupDir}`)
      failed.push(original)
      continue
    }
    try {
      if (!io.exists(e.original)) {
        copyFile(io, src, e.original)
        lines.push(`${e.original}: missing, put back`)
      } else if (io.sha256(io.readBytes(e.original)) !== e.sha256) {
        const rel = e.backup.replace(/^files\//, '').split('/')
        let displaced = j(backupDir, 'displaced', ...rel)
        for (let i = 1; io.exists(displaced); i++) displaced = `${j(backupDir, 'displaced', ...rel)}.${i}`
        copyFile(io, e.original, displaced)
        copyFile(io, src, e.original)
        lines.push(`${e.original}: changed, kept in ${displaced}, put back`)
      } else {
        lines.push(`${e.original}: unchanged`)
      }
    } catch (err) {
      lines.push(`${e.original}: could not be put back (${err.message})`)
    }
    let ok = false
    try {
      ok = io.sha256(io.readBytes(e.original)) === e.sha256
    } catch {
      ok = false
    }
    if (!ok) failed.push(e.original)
  }
  const total = manifest.files.length
  const ours = state && state.backup === ts
  const { failed: _lastFailed, ...kept } = ours ? state : {}
  if (failed.length > 0) {
    // CMem-only stays on, so the pane shows the failure and `off` tries again.
    lines.push(`Restore failed: ${failed.length} of ${total} files: ${failed.join(', ')}`)
    const record = { state: 'on', ended: null, outcome: 'restore-failed', failed: failed.length }
    if (ours) writeJson(io, paths.state, { ...kept, ...record })
    else if (!state || state.state !== 'on') writeJson(io, paths.state, { backup: ts, prior, started: state?.started ?? null, ...record })
    return { code: 1, lines }
  }
  lines.push(`all ${total} hashes equal`)

  const ended = io.now().toISOString()
  if (ours) writeJson(io, paths.state, { ...kept, state: 'off', ended, outcome: 'restored' })
  else if (!state || state.state !== 'on') writeJson(io, paths.state, { state: 'off', backup: ts, prior, started: state?.started ?? null, ended, outcome: 'restored' })
  return { code: 0, lines }
}

/** Records the outcome kept, and the trial's end now: auto memory stays off and the backup stays. */
export function cmemOnlyKeep(opts = {}) {
  const io = ioOf(opts)
  const paths = cmemOnlyPaths({ ...opts, io })
  const state = readJsonOrNull(io, paths.state)
  if (!state || state.state !== 'on') return { code: 1, lines: ['CMem-only is not on: nothing to keep.'] }
  writeJson(io, paths.state, { ...state, ended: io.now().toISOString(), outcome: 'kept' })
  return { code: 0, lines: [`Kept: auto memory stays off, and the backup stays at ${io.path.join(paths.backups, state.backup)}.`] }
}

/** The state, the backup's timestamp and path, the trial day and the notes counted. */
export function cmemOnlyStatus(opts = {}) {
  const io = ioOf(opts)
  const paths = cmemOnlyPaths({ ...opts, io })
  const state = readJsonOrNull(io, paths.state)
  const files = memoryFiles(io, paths)
  const notes = files.length
  // The pane's Turn on shows these two lines before it asks.
  const counted = [`projects counted: ${new Set(files.map((f) => f.key)).size}`, `backups go to: ${paths.backups}`]
  if (!state) return { code: 0, lines: ['CMem-only: off (never turned on)', `notes counted: ${notes}`, ...counted] }
  const lines = [`CMem-only: ${state.state}${state.outcome ? ` (outcome ${state.outcome})` : ''}`]
  if (state.backup) lines.push(`backup: ${state.backup} at ${io.path.join(paths.backups, state.backup)}`)
  if (state.state === 'on' && state.started) {
    lines.push(`trial day: ${trialDay(state.started, io.now())} (since ${state.started})`)
  }
  const manifestPath = state.backup ? io.path.join(paths.backups, state.backup, 'manifest.json') : null
  const manifest = manifestPath && io.exists(manifestPath) ? readJsonOrNull(io, manifestPath) : null
  lines.push(`notes counted: ${notes}${manifest && Array.isArray(manifest.files) ? ` (${manifest.files.length} in the backup)` : ''}`)
  lines.push(...counted)
  return { code: 0, lines }
}

/** Runs one command and returns {code, lines}. Run as restore.mjs, `off` restores its own backup. */
export function runCmemOnly(argv, opts = {}) {
  const io = ioOf(opts)
  const o = { ...opts, io }
  const [cmd, arg] = argv
  const scriptPath = opts.scriptPath || io.scriptPath
  const scriptDir = io.path.basename(scriptPath) === 'restore.mjs' ? io.path.dirname(scriptPath) : undefined
  switch (cmd) {
    case 'on':
      return cmemOnlyOn(o)
    case 'off':
      return cmemOnlyOff({ ...o, scriptDir })
    case 'restore':
      return arg && TIMESTAMP_RE.test(arg) ? cmemOnlyOff({ ...o, timestamp: arg }) : { code: 2, lines: [USAGE] }
    case 'keep':
      return cmemOnlyKeep(o)
    case 'status':
      return cmemOnlyStatus(o)
    default:
      return { code: 2, lines: [USAGE] }
  }
}

const proc = globalThis.process
if (proc && Array.isArray(proc.argv) && /(cmem-only|restore)\.mjs$/i.test(proc.argv[1] || '') && typeof proc.getBuiltinModule !== 'function') {
  console.error('cmem-only needs Node 20.16 or later (process.getBuiltinModule). Nothing was changed.')
  proc.exitCode = 1
} else if (proc && typeof proc.getBuiltinModule === 'function' && Array.isArray(proc.argv) && proc.argv[1]) {
  const io = nodeIo()
  const fs = proc.getBuiltinModule('node:fs')
  // Real paths on both sides, so a start through a symlink or junction still runs.
  const real = (p) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return io.path.resolve(p)
    }
  }
  if (real(proc.argv[1]) === real(io.scriptPath)) {
    const r = runCmemOnly(proc.argv.slice(2), { io })
    for (const l of r.lines) console.log(l)
    proc.exitCode = r.code
  }
}
