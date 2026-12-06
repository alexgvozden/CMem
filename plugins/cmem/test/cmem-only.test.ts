import { expect, test } from 'claude-code/testing'

import { cmemOnlyKeep, cmemOnlyOff, cmemOnlyOn, cmemOnlyPaths, cmemOnlyStatus, runCmemOnly, trialDay } from '../scripts/cmem-only.mjs'
import { cmemOnlyStatus as paneStatus } from '../src/pane-actions'

// The test runner allows no node: imports, so the script's functions run here against an
// in-memory file system through their `io` option; HOME and USERPROFILE point at a temp home.

const HOME = '/tmp/cmem-only-home'
const CLAUDE = `${HOME}/.claude`
const SETTINGS = `${CLAUDE}/settings.json`
const STATE = `${CLAUDE}/cmem/cmem-only.json`
const BACKUPS = `${CLAUDE}/cmem/backup`
const MEM_A = `${CLAUDE}/projects/proj-a/memory`
const MEM_B = `${CLAUDE}/projects/proj-b/memory`
const PROJ_A = '/tmp/work/a'
const SCRIPT = '/plugin/scripts/cmem-only.mjs'
const SCRIPT_TEXT = '// cmem-only script body\n'
const OTHER_KEYS = { model: 'opus', permissions: { allow: ['Bash(git status)'] }, env: { FOO: '1' } }

function hash(s: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619) >>> 0
    h2 = Math.imul(h2 + s.charCodeAt(i), 2246822519) >>> 0
  }
  return `${h1.toString(16)}${h2.toString(16)}${s.length}`
}

const posix = {
  sep: '/',
  join: (...parts: string[]) => parts.filter(Boolean).join('/').replace(/\/+/g, '/'),
  dirname: (p: string) => p.slice(0, p.lastIndexOf('/')) || '/',
  basename: (p: string) => p.slice(p.lastIndexOf('/') + 1),
  resolve: (p: string) => p,
}

/** An in-memory file system: files and directories, with the env the script reads. */
function memIo(files: Map<string, string>, env: Record<string, string> = { HOME, USERPROFILE: HOME }) {
  const dirs = new Set<string>(['/'])
  const addDirs = (p: string) => {
    for (let d = posix.dirname(p); d !== '/' && !dirs.has(d); d = posix.dirname(d)) dirs.add(d)
  }
  for (const f of files.keys()) addDirs(f)
  const need = (p: string) => {
    const v = files.get(p)
    if (v === undefined) throw new Error(`ENOENT: ${p}`)
    return v
  }
  const io = {
    path: posix,
    scriptPath: SCRIPT,
    env: (n: string) => env[n],
    // Like os.homedir(): the env's home, so CLAUDE_CONFIG_DIR is the only other way in.
    homedir: () => env.HOME || env.USERPROFILE || '/nowhere',
    now: () => new Date('2026-12-06T10:00:00.000Z'),
    sha256: (d: string) => hash(String(d)),
    readBytes: need,
    readText: need,
    writeBytes: (p: string, d: string) => {
      if (!dirs.has(posix.dirname(p))) throw new Error(`ENOENT dir: ${p}`)
      files.set(p, String(d))
    },
    appendBytes: (p: string, d: string) => files.set(p, need(p) + d),
    rename: (a: string, b: string) => {
      files.set(b, need(a))
      files.delete(a)
    },
    // Adds d and every parent, as mkdir -p does.
    mkdirp: (d: string) => addDirs(`${d}/x`),
    exists: (p: string) => files.has(p) || dirs.has(p),
    list: (d: string) => {
      if (!dirs.has(d)) throw new Error(`ENOENT: ${d}`)
      const out = new Map<string, { name: string; dir: boolean; file: boolean }>()
      const prefix = `${d}/`
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const name = f.slice(prefix.length).split('/')[0]
        const isFile = !f.slice(prefix.length).includes('/')
        out.set(name, { name, dir: !isFile, file: isFile })
      }
      for (const x of dirs) {
        if (x.startsWith(prefix) && !x.slice(prefix.length).includes('/')) out.set(x.slice(prefix.length), { name: x.slice(prefix.length), dir: true, file: false })
      }
      return [...out.values()]
    },
    readHead: (p: string, max: number) => need(p).slice(0, max),
  }
  return { io, dirs }
}

/** A temp home with two projects' memory folders and a settings.json with other keys. */
function makeHome(settings: Record<string, unknown> | string = OTHER_KEYS) {
  const files = new Map<string, string>()
  files.set(`${MEM_A}/MEMORY.md`, '- [Use pnpm](use-pnpm.md)\n- [Tabs](tabs.md)\n')
  files.set(`${MEM_A}/use-pnpm.md`, '---\nname: Use pnpm\n---\nAlways use pnpm.\n')
  files.set(`${MEM_A}/tabs.md`, '---\nname: Tabs\n---\nIndent with tabs.\n')
  files.set(`${MEM_B}/MEMORY.md`, '- [Short replies](short.md)\n')
  files.set(`${MEM_B}/short.md`, '---\nname: Short replies\n---\nKeep replies short.\n')
  // proj-a's real folder is recorded in a transcript's cwd.
  files.set(`${CLAUDE}/projects/proj-a/s1.jsonl`, JSON.stringify({ type: 'user', cwd: PROJ_A }) + '\n')
  files.set(`${PROJ_A}/README.md`, 'a project\n')
  files.set(SETTINGS, typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2) + '\n')
  files.set(SCRIPT, SCRIPT_TEXT)
  const { io, dirs } = memIo(files)
  return { files, io, dirs, opts: { io } }
}

type Home = ReturnType<typeof makeHome>

function notes(h: Home): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [p, v] of h.files) if (p.startsWith(`${CLAUDE}/projects/`) && p.includes('/memory/')) out[p] = hash(v)
  return out
}

const settingsOf = (h: Home) => JSON.parse(h.files.get(SETTINGS) as string)
const stateOf = (h: Home) => JSON.parse(h.files.get(STATE) as string)
const backupOf = (h: Home) => `${BACKUPS}/${stateOf(h).backup}`

test('on: the backup holds every note and MEMORY.md with matching hashes; only autoMemoryEnabled changes', () => {
  const h = makeHome()
  const before = notes(h)
  const r = cmemOnlyOn(h.opts)
  expect(r.code).toBe(0)
  expect(r.lines).toContain('all 5 hashes equal')
  const dir = backupOf(h)
  const manifest = JSON.parse(h.files.get(`${dir}/manifest.json`) as string)
  expect(manifest.files).toHaveLength(5)
  expect(manifest.files.map((e: { original: string }) => e.original).sort()).toEqual(Object.keys(before).sort())
  for (const e of manifest.files) {
    expect(e.sha256).toBe(before[e.original])
    expect(hash(h.files.get(`${dir}/${e.backup}`) as string)).toBe(e.sha256)
  }
  expect(h.files.get(`${dir}/files/proj-b/short.md`)).toBe(h.files.get(`${MEM_B}/short.md`))
  expect(h.files.get(`${dir}/settings.json`)).toBe(JSON.stringify(OTHER_KEYS, null, 2) + '\n')
  expect(h.files.get(`${dir}/restore.mjs`)).toBe(SCRIPT_TEXT)
  const s = settingsOf(h)
  expect(s.autoMemoryEnabled).toBe(false)
  const { autoMemoryEnabled: _, ...rest } = s
  expect(rest).toEqual(OTHER_KEYS)
  expect(h.files.get(SETTINGS)).toBe(JSON.stringify(s, null, 2) + '\n')
  expect(notes(h)).toEqual(before)
  expect(stateOf(h)).toEqual({ state: 'on', backup: '2026-12-06T10-00-00-000Z', prior: 'absent', started: '2026-12-06T10:00:00.000Z', ended: null, outcome: null })
  const status = cmemOnlyStatus(h.opts).lines.join('\n')
  expect(status).toContain('CMem-only: on')
  expect(status).toContain(`backup: 2026-12-06T10-00-00-000Z at ${dir}`)
  expect(status).toContain('trial day: 1')
  expect(status).toContain('notes counted: 5 (5 in the backup)')
  // The pane's Turn on question reads these two.
  expect(status).toContain('projects counted: ')
  expect(status).toContain('backups go to: ')
})

test('a copy that fails its read-back check stops on before the switch, with the file and reason', () => {
  const h = makeHome()
  const text = h.files.get(SETTINGS)
  const r = cmemOnlyOn({ ...h.opts, corruptCopy: 'tabs.md' })
  expect(r.code).toBe(1)
  expect(r.lines.join('\n')).toBe(`CMem-only failed: ${MEM_A}/tabs.md: the copy's SHA-256 does not match the original. Nothing was switched.`)
  expect(h.files.get(SETTINGS)).toBe(text)
  expect(h.files.has(STATE)).toBe(false)
})

test('off puts autoMemoryEnabled back to absent, or to true', () => {
  const a = makeHome()
  expect(cmemOnlyOn(a.opts).code).toBe(0)
  const offA = cmemOnlyOff(a.opts)
  expect(offA.code).toBe(0)
  expect(settingsOf(a)).toEqual(OTHER_KEYS)
  expect('autoMemoryEnabled' in settingsOf(a)).toBe(false)
  expect(stateOf(a).state).toBe('off')
  expect(stateOf(a).outcome).toBe('restored')

  const b = makeHome({ ...OTHER_KEYS, autoMemoryEnabled: true })
  expect(cmemOnlyOn(b.opts).code).toBe(0)
  expect(settingsOf(b).autoMemoryEnabled).toBe(false)
  expect(stateOf(b).prior).toBe(true)
  expect(cmemOnlyOff(b.opts).code).toBe(0)
  expect(settingsOf(b)).toEqual({ ...OTHER_KEYS, autoMemoryEnabled: true })
})

test('off puts back a deleted and a changed note, the changed one kept in displaced/; an added note is left alone', () => {
  const h = makeHome()
  const before = notes(h)
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  const deleted = `${MEM_A}/use-pnpm.md`
  const changed = `${MEM_B}/short.md`
  const added = `${MEM_B}/new.md`
  h.files.delete(deleted)
  h.files.set(changed, 'changed during the trial\n')
  h.files.set(added, 'added during the trial\n')
  const r = cmemOnlyOff(h.opts)
  expect(r.code).toBe(0)
  const dir = backupOf(h)
  expect(r.lines).toContain(`${deleted}: missing, put back`)
  expect(r.lines).toContain(`${changed}: changed, kept in ${dir}/displaced/proj-b/short.md, put back`)
  expect(r.lines).toContain(`${MEM_A}/tabs.md: unchanged`)
  expect(r.lines[r.lines.length - 1]).toBe('all 5 hashes equal')
  expect(h.files.get(`${dir}/displaced/proj-b/short.md`)).toBe('changed during the trial\n')
  expect(h.files.get(added)).toBe('added during the trial\n')
  const after = notes(h)
  delete after[added]
  expect(after).toEqual(before)
})

test('off works with rules/ deleted and offers.json corrupt, and so does <backup>/restore.mjs off', () => {
  const h = makeHome()
  h.files.set(`${CLAUDE}/cmem/rules/user.json`, '[]')
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  for (const p of [...h.files.keys()]) if (p.startsWith(`${CLAUDE}/cmem/rules/`)) h.files.delete(p)
  h.dirs.delete(`${CLAUDE}/cmem/rules`)
  h.files.set(`${CLAUDE}/cmem/offers.json`, '{not json')
  h.files.delete(`${MEM_A}/tabs.md`)
  const first = cmemOnlyOff(h.opts)
  expect(first.code).toBe(0)
  expect(first.lines).toContain(`${MEM_A}/tabs.md: missing, put back`)
  expect(first.lines).toContain('all 5 hashes equal')

  // A second trial, then CMem uninstalled: its state file gone, restore.mjs finds its own backup.
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  const dir = backupOf(h)
  expect(dir).toBe(`${BACKUPS}/2026-12-06T10-00-00-000Z-1`)
  h.files.delete(STATE)
  h.files.delete(`${MEM_B}/MEMORY.md`)
  const r = runCmemOnly(['off'], { ...h.opts, scriptPath: `${dir}/restore.mjs` })
  expect(r.code).toBe(0)
  expect(r.lines).toContain(`${MEM_B}/MEMORY.md: missing, put back`)
  expect(r.lines).toContain('all 5 hashes equal')
  expect(settingsOf(h)).toEqual(OTHER_KEYS)
  expect(stateOf(h).backup).toBe('2026-12-06T10-00-00-000Z-1')
})

test('on twice says it is already on and changes nothing; a project autoMemoryEnabled true is warned about', () => {
  const h = makeHome()
  h.files.set(`${PROJ_A}/.claude/settings.local.json`, JSON.stringify({ autoMemoryEnabled: true }))
  const first = cmemOnlyOn(h.opts)
  expect(first.code).toBe(0)
  expect(first.lines).toContain(`Warning: ${PROJ_A}/.claude/settings.local.json sets autoMemoryEnabled: true; project settings win, so notes still load there`)
  const snapshot = new Map(h.files)
  const second = cmemOnlyOn(h.opts)
  expect(second.code).toBe(0)
  expect(second.lines).toEqual(['CMem-only is already on (backup 2026-12-06T10-00-00-000Z). Nothing was changed.'])
  expect(h.files).toEqual(snapshot)
})

test('a settings.json that does not parse stops the script with nothing changed', () => {
  const h = makeHome('{ "model": "opus", ')
  const snapshot = new Map(h.files)
  const r = cmemOnlyOn(h.opts)
  expect(r.code).toBe(1)
  expect(r.lines.join('\n')).toContain(`${SETTINGS} does not parse`)
  expect(h.files).toEqual(snapshot)
  expect(h.dirs.has(`${CLAUDE}/cmem`)).toBe(false)
  expect(runCmemOnly(['restore'], h.opts).code).toBe(2)
})

const TS = '2026-12-06T10-00-00-000Z'

test('off twice says it is already off and changes nothing; restore <timestamp> still restores', () => {
  const h = makeHome()
  const before = notes(h)
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  expect(cmemOnlyOff(h.opts).code).toBe(0)
  // A note written after the restore must survive a second off.
  h.files.set(`${MEM_A}/tabs.md`, 'edited after the restore\n')
  const snapshot = new Map(h.files)
  const second = cmemOnlyOff(h.opts)
  expect(second.code).toBe(0)
  expect(second.lines).toEqual(['CMem-only is already off.'])
  expect(h.files).toEqual(snapshot)
  const again = runCmemOnly(['restore', TS], h.opts)
  expect(again.code).toBe(0)
  expect(again.lines).toContain(`${MEM_A}/tabs.md: changed, kept in ${BACKUPS}/${TS}/displaced/proj-a/tabs.md, put back`)
  expect(notes(h)).toEqual(before)
})

test('a settings write that fails leaves the state naming the backup and the old value, so off undoes it', () => {
  const h = makeHome({ ...OTHER_KEYS, autoMemoryEnabled: true })
  const text = h.files.get(SETTINGS)
  const rename = h.io.rename
  h.io.rename = (a: string, b: string) => {
    if (b === SETTINGS) throw new Error('EPERM')
    rename(a, b)
  }
  const r = cmemOnlyOn(h.opts)
  expect(r.code).toBe(1)
  expect(r.lines.join('\n')).toBe(`CMem-only failed: ${SETTINGS} could not be written (EPERM). The backup is at ${BACKUPS}/${TS}; run off to undo.`)
  expect(h.files.get(SETTINGS)).toBe(text)
  expect(stateOf(h)).toEqual({ state: 'on', backup: TS, prior: true, started: '2026-12-06T10:00:00.000Z', ended: null, outcome: null })
  expect(h.files.has(`${STATE}.cmem-tmp`)).toBe(false)
  h.io.rename = rename
  expect(cmemOnlyOff(h.opts).code).toBe(0)
  expect(settingsOf(h)).toEqual({ ...OTHER_KEYS, autoMemoryEnabled: true })
})

test('with the state lost and settings still false, on takes the old value from the newest manifest', () => {
  const h = makeHome({ ...OTHER_KEYS, autoMemoryEnabled: true })
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  h.files.delete(STATE)
  expect(settingsOf(h).autoMemoryEnabled).toBe(false)
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  expect(stateOf(h).backup).toBe(`${TS}-1`)
  expect(stateOf(h).prior).toBe(true)
  expect(JSON.parse(h.files.get(`${BACKUPS}/${TS}-1/manifest.json`) as string).prior).toBe(true)
  expect(cmemOnlyOff(h.opts).code).toBe(0)
  expect(settingsOf(h).autoMemoryEnabled).toBe(true)
})

test('CLAUDE_CONFIG_DIR wins over the home folder, and printed commands quote a path with a space', () => {
  expect(cmemOnlyPaths({ io: memIo(new Map(), { HOME }).io }).settings).toBe(SETTINGS)
  const cfg = '/tmp/my home/claude config'
  const files = new Map<string, string>()
  files.set(`${cfg}/settings.json`, '{}\n')
  files.set(`${cfg}/projects/p/memory/MEMORY.md`, '- [A](a.md)\n')
  files.set(SCRIPT, SCRIPT_TEXT)
  const { io } = memIo(files, { HOME, CLAUDE_CONFIG_DIR: cfg })
  expect(cmemOnlyPaths({ io }).state).toBe(`${cfg}/cmem/cmem-only.json`)
  const r = cmemOnlyOn({ io })
  expect(r.code).toBe(0)
  expect(r.lines[r.lines.length - 1]).toBe(`Restore: node "${cfg}/cmem/backup/${TS}/restore.mjs" off`)
  expect(JSON.parse(files.get(`${cfg}/settings.json`) as string)).toEqual({ autoMemoryEnabled: false })
  expect([...files.keys()].some(p => p.startsWith(`${HOME}/`))).toBe(false)
})

test('a manifest naming a file outside the memory folders, or a backup path with .., is refused and recorded as restore-failed', () => {
  const h = makeHome()
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  const manifestPath = `${BACKUPS}/${TS}/manifest.json`
  const manifest = JSON.parse(h.files.get(manifestPath) as string)
  const tabs = manifest.files.find((e: { original: string }) => e.original.endsWith('/tabs.md'))
  manifest.files.push({ ...tabs, original: SETTINGS })
  manifest.files.push({ ...tabs, original: `${MEM_A}/../../../settings.json` })
  const pnpm = manifest.files.find((e: { original: string }) => e.original.endsWith('/use-pnpm.md'))
  pnpm.backup = '../../../settings.json'
  h.files.set(manifestPath, JSON.stringify(manifest))
  const settingsText = h.files.get(SETTINGS)
  const r = cmemOnlyOff(h.opts)
  expect(r.code).toBe(1)
  expect(r.lines).toContain(`${SETTINGS}: refused, not under ${CLAUDE}/projects/<project>/memory`)
  expect(r.lines).toContain(`${MEM_A}/use-pnpm.md: refused, its backup ../../../settings.json is outside ${BACKUPS}/${TS}`)
  expect(r.lines[r.lines.length - 1]).toBe(`Restore failed: 3 of 7 files: ${MEM_A}/use-pnpm.md, ${SETTINGS}, ${MEM_A}/../../../settings.json`)
  // Only autoMemoryEnabled went back; the refused targets were not written.
  expect(h.files.get(SETTINGS)).not.toBe(settingsText)
  expect(settingsOf(h)).toEqual(OTHER_KEYS)
  expect(stateOf(h)).toEqual({ state: 'on', backup: TS, prior: 'absent', started: '2026-12-06T10:00:00.000Z', ended: null, outcome: 'restore-failed', failed: 3 })
  expect(paneStatus(stateOf(h), new Date('2026-12-06T12:00:00.000Z'))?.failed).toBe(3)
})

test('restore needs a timestamp in the backup format', () => {
  const h = makeHome()
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  const snapshot = new Map(h.files)
  for (const bad of ['../x', '..', 'C:/x', '2026-12-06', `${TS}/..`]) {
    expect(runCmemOnly(['restore', bad], h.opts).code).toBe(2)
  }
  expect(h.files).toEqual(snapshot)
  expect(runCmemOnly(['restore', TS], h.opts).code).toBe(0)
})

test('the trial day counts local calendar days, the same in the script and the pane', () => {
  const started = new Date(2026, 11, 5, 23, 0)
  const morning = new Date(2026, 11, 6, 8, 0)
  expect(trialDay(started.toISOString(), morning)).toBe(2)
  expect(paneStatus({ state: 'on', backup: TS, started: started.toISOString() }, morning)?.day).toBe(2)
  expect(trialDay(started.toISOString(), new Date(2026, 11, 5, 23, 30))).toBe(1)
  const last = new Date(2026, 11, 12, 9, 0)
  expect(trialDay(started.toISOString(), last)).toBe(8)
  expect(paneStatus({ state: 'on', backup: TS, started: started.toISOString() }, last)?.ended).toBe('11 Dec')
})

test('keep ends the trial: ended is now and the outcome kept, auto memory stays off', () => {
  const h = makeHome()
  expect(cmemOnlyOn(h.opts).code).toBe(0)
  expect(stateOf(h).ended ?? null).toBe(null)
  expect(cmemOnlyKeep(h.opts).code).toBe(0)
  expect(stateOf(h).ended).toBe('2026-12-06T10:00:00.000Z')
  expect(stateOf(h).outcome).toBe('kept')
  expect(settingsOf(h).autoMemoryEnabled).toBe(false)
})
