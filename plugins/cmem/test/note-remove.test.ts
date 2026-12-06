import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { draftFor } from '../src/capture'
import type { ClassifyAnswer } from '../src/classify'
import {
  dropIndexLine,
  noteProofs,
  putIndexLine,
  readRemoved,
  removeArgv,
  removeNote,
  removedPaths,
  restoreNote,
} from '../src/note-remove'
import type { ProofEvent, RemoveFs, TrialFile } from '../src/note-remove'
import { psQuote, renameArgv } from '../src/mod-fs'
import { buildPaneModel, paneHandlers, readPaneState } from '../src/pane-actions'
import type { PaneEvent } from '../src/pane-actions'
import { join, storeRoot } from '../src/paths'
import { cachePath, rawPath, sha256Hex } from '../src/review'
import { openStore } from '../src/store'
import type { Store } from '../src/store'
import type { Offer, Rule } from '../types'

// A temp memory folder held in memory: nothing touches the real home or disk.
const HOME = '/tmp/cmem-note-remove'
const ROOT = storeRoot(HOME)
const PROJECTS = `${HOME}/.claude/projects`
const DIR = '-tmp-app'
const MEMORY = `${PROJECTS}/${DIR}/memory`
const NOTE = `${MEMORY}/pnpm.md`
const INDEX = `${MEMORY}/MEMORY.md`
const NOW = new Date('2026-12-06T10:00:00Z')

const PNPM = '---\nname: pnpm\ndescription: use pnpm\ntype: feedback\n---\nAlways use pnpm, never npm, in this repo.\n'
const OTHER = '---\nname: tabs\ntype: feedback\n---\nIndent with tabs.\n'
const INDEX_TEXT =
  '# Memory\r\n\r\n- [Tabs](tabs.md) - indent with tabs\r\n- [Use pnpm](pnpm.md) - installs\r\n- [Tests](tests.md)\r\nTrailing words, no newline'

const ANSWER: ClassifyAnswer = {
  is_memory: true,
  kind: 'rule',
  scope: 'project',
  updates: null,
  text: 'Use pnpm, not npm.',
  when: { tools: ['Bash'], match: '\\bnpm\\b', words: ['npm', 'install'], always: false },
  instead: 'Run pnpm.',
}

function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

function memFs(files: Map<string, string>, fail: { write?: (path: string) => boolean } = {}): RemoveFs {
  return {
    read: async path => {
      const text = files.get(norm(path))
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    write: async (path, text) => {
      if (fail.write?.(norm(path))) throw new Error(`EACCES: ${path}`)
      files.set(norm(path), text)
    },
    exists: async path => files.has(norm(path)),
    rename: async (from, to) => {
      const text = files.get(norm(from))
      if (text === undefined) throw new Error(`ENOENT: ${from}`)
      files.delete(norm(from))
      files.set(norm(to), text)
    },
    remove: async path => {
      files.delete(norm(path))
    },
  }
}

/** The memory folder after a review: the note, its index, the raw copy, the manifest and the cache. */
function reviewedFiles(): Map<string, string> {
  const files = new Map<string, string>()
  files.set(NOTE, PNPM)
  files.set(`${MEMORY}/tabs.md`, OTHER)
  files.set(INDEX, INDEX_TEXT)
  const item = {
    key: `${DIR}/pnpm.md`,
    path: NOTE,
    dir: DIR,
    file: 'pnpm.md',
    project: 'app',
    stage: 'offers',
    status: 'done',
    attempts: 0,
    lastError: null,
    hash: sha256Hex(PNPM),
    cacheKey: 'k-pnpm',
  }
  files.set(norm(`${ROOT}/review/manifest.jsonl`), `${JSON.stringify(item)}\n`)
  files.set(norm(rawPath(ROOT, item)), PNPM)
  files.set(norm(cachePath(ROOT, 'k-pnpm')), JSON.stringify({ answer: ANSWER, model: 'test-model' }))
  return files
}

const RULE = { id: 'r-pnpm', sourceRef: NOTE }

function deps(files: Map<string, string>, fail: { write?: (path: string) => boolean } = {}) {
  return { fs: memFs(files, fail), root: ROOT, now: () => NOW }
}

// Remove -------------------------------------------------------------------------

test('remove: deletes the note and its index line, keeps every other line byte for byte, CRLF kept', async () => {
  const files = reviewedFiles()
  const result = await removeNote(RULE, deps(files), { proven: true })
  expect(result.result).toBe('removed')
  expect(files.has(NOTE)).toBe(false)
  expect(files.get(INDEX)).toBe(
    '# Memory\r\n\r\n- [Tabs](tabs.md) - indent with tabs\r\n- [Tests](tests.md)\r\nTrailing words, no newline',
  )
  // The other note is untouched.
  expect(files.get(`${MEMORY}/tabs.md`)).toBe(OTHER)
  // The copy and the record, with the line and its position.
  const where = removedPaths(ROOT, NOTE)
  expect(norm(where.copy)).toBe(norm(`${ROOT}/removed/${DIR}/pnpm-${sha256Hex(NOTE).slice(0, 8)}.md`))
  expect(norm(where.record)).toBe(`${norm(where.copy)}.json`)
  expect(files.get(norm(where.copy))).toBe(PNPM)
  const record = JSON.parse(files.get(norm(where.record)) as string)
  expect(record.line).toBe('- [Use pnpm](pnpm.md) - installs\r\n')
  expect(record.position).toBe(3)
  expect(record.ruleId).toBe('r-pnpm')
})

test('remove: keeps the note when it is not proven and not confirmed a second time', async () => {
  const files = reviewedFiles()
  const before = new Map(files)
  expect((await removeNote(RULE, deps(files), { proven: false })).result).toBe('confirm')
  expect((await removeNote(RULE, deps(files), { proven: false, confirmed: false })).result).toBe('confirm')
  expect(files).toEqual(before)
  // With the second confirmation it goes.
  expect((await removeNote(RULE, deps(files), { proven: false, confirmed: true })).result).toBe('removed')
  expect(files.has(NOTE)).toBe(false)
})

test('remove: a changed note is not removed, and its new text comes back', async () => {
  const files = reviewedFiles()
  const changed = `${PNPM}Also in CI.\n`
  files.set(NOTE, changed)
  const before = new Map(files)
  const result = await removeNote(RULE, deps(files), { proven: true })
  expect(result).toEqual({ result: 'changed', text: changed })
  expect(files).toEqual(before)
})

test('remove: when the copy cannot be written, nothing is deleted', async () => {
  const files = reviewedFiles()
  const before = new Map(files)
  const result = await removeNote(RULE, deps(files, { write: path => path.includes('/removed/') }), { proven: true })
  expect(result.result).toBe('copy_failed')
  expect(files).toEqual(before)
})

// Restore ------------------------------------------------------------------------

test('restore: puts the note back and its line back in its place', async () => {
  const files = reviewedFiles()
  await removeNote(RULE, deps(files), { proven: true })
  const result = await restoreNote(NOTE, deps(files))
  expect(result).toEqual({ result: 'restored', atEnd: false })
  expect(files.get(NOTE)).toBe(PNPM)
  expect(files.get(INDEX)).toBe(INDEX_TEXT)
  expect(files.has(norm(removedPaths(ROOT, NOTE).record))).toBe(false)
  expect(files.has(norm(removedPaths(ROOT, NOTE).copy))).toBe(false)
})

test('restore: puts the line at the end when the index changed since', async () => {
  const files = reviewedFiles()
  await removeNote(RULE, deps(files), { proven: true })
  const edited = `- [New](new.md)\r\n${files.get(INDEX)}`
  files.set(INDEX, edited)
  const result = await restoreNote(NOTE, deps(files))
  expect(result).toEqual({ result: 'restored', atEnd: true })
  expect(files.get(INDEX)).toBe(`${edited}\r\n- [Use pnpm](pnpm.md) - installs\r\n`)
  expect(files.get(NOTE)).toBe(PNPM)
})

test('restore: leaves a different file at the note path alone', async () => {
  const files = reviewedFiles()
  await removeNote(RULE, deps(files), { proven: true })
  files.set(NOTE, 'someone else wrote this')
  expect((await restoreNote(NOTE, deps(files))).result).toBe('occupied')
  expect(files.get(NOTE)).toBe('someone else wrote this')
})

test('restore: refuses a record whose path or MEMORY.md names another file, and writes nothing', async () => {
  for (const tamper of [{ path: `${MEMORY}/tabs.md` }, { memoryPath: `${HOME}/.claude/CLAUDE.md` }]) {
    const files = reviewedFiles()
    await removeNote(RULE, deps(files), { proven: true })
    const at = norm(removedPaths(ROOT, NOTE).record)
    files.set(at, JSON.stringify({ ...JSON.parse(files.get(at) as string), ...tamper }))
    const before = new Map(files)
    expect(await restoreNote(NOTE, deps(files))).toEqual({ result: 'refused', why: 'path' })
    expect(files).toEqual(before)
  }
})

test('restore: refuses a note path outside a memory folder, even with a matching record', async () => {
  const files = reviewedFiles()
  const outside = `${HOME}/.claude/projects/${DIR}/agents.md`
  const where = removedPaths(ROOT, outside)
  files.set(norm(where.copy), PNPM)
  const record = { ruleId: 'r-x', path: outside, memoryPath: `${PROJECTS}/${DIR}/MEMORY.md`, line: null, position: null, indexAfter: null, hash: sha256Hex(PNPM), removed: NOW.toISOString() }
  files.set(norm(where.record), JSON.stringify(record))
  const before = new Map(files)
  expect(await restoreNote(outside, deps(files))).toEqual({ result: 'refused', why: 'path' })
  expect(files).toEqual(before)
})

test('restore: refuses when the kept copy changed since the Remove', async () => {
  const files = reviewedFiles()
  await removeNote(RULE, deps(files), { proven: true })
  files.set(norm(removedPaths(ROOT, NOTE).copy), 'not the note')
  const before = new Map(files)
  expect(await restoreNote(NOTE, deps(files))).toEqual({ result: 'refused', why: 'copy' })
  expect(files).toEqual(before)
})

test('remove: refuses MEMORY.md and any path outside projects/<folder>/memory/', async () => {
  const paths = [
    INDEX,
    `${MEMORY}/memory.md`,
    `${HOME}/.claude/CLAUDE.md`,
    `${PROJECTS}/${DIR}/notes.md`,
    `${PROJECTS}/${DIR}/memory/sub/x.md`,
    `${PROJECTS}/${DIR}/memory/../memory/pnpm.md`,
    `${MEMORY}/pnpm.txt`,
    `/elsewhere/.claude/projects/${DIR}/memory/pnpm.md`,
  ]
  for (const sourceRef of paths) {
    const files = reviewedFiles()
    const before = new Map(files)
    expect((await removeNote({ id: 'r-x', sourceRef }, deps(files), { proven: true })).result).toBe('refused')
    expect(files).toEqual(before)
  }
})

test('remove: after a Remove that stopped part way, a second Remove keeps the first record and Restore gives the line back', async () => {
  const files = reviewedFiles()
  await removeNote(RULE, deps(files), { proven: true })
  // As if the old order stopped after the index write: the note is back, the line is not.
  files.set(NOTE, PNPM)
  const second = await removeNote(RULE, deps(files), { proven: true })
  expect(second.result).toBe('removed')
  expect(second.result === 'removed' ? second.record.line : null).toBe('- [Use pnpm](pnpm.md) - installs\r\n')
  expect(files.has(NOTE)).toBe(false)
  expect(await restoreNote(NOTE, deps(files))).toEqual({ result: 'restored', atEnd: false })
  expect(files.get(NOTE)).toBe(PNPM)
  expect(files.get(INDEX)).toBe(INDEX_TEXT)
})

test('remove: the note goes before the index; when MEMORY.md cannot be written, index_failed and Restore mends it', async () => {
  const files = reviewedFiles()
  const result = await removeNote(RULE, deps(files, { write: path => path === `${INDEX}.cmem-tmp` }), { proven: true })
  expect(result.result).toBe('index_failed')
  expect(files.has(NOTE)).toBe(false)
  expect(files.get(INDEX)).toBe(INDEX_TEXT)
  expect(await restoreNote(NOTE, deps(files))).toEqual({ result: 'restored', atEnd: false })
  expect(files.get(NOTE)).toBe(PNPM)
  expect(files.get(INDEX)).toBe(INDEX_TEXT)
})

test('remove: when the note cannot be deleted, the index is left as it was and no record says removed', async () => {
  const files = reviewedFiles()
  const fs = memFs(files)
  const removeFile = fs.remove
  fs.remove = async path => {
    if (norm(path) === NOTE) throw new Error('EBUSY')
    await removeFile(path)
  }
  const message = await removeNote(RULE, { fs, root: ROOT, now: () => NOW }, { proven: true }).then(
    () => '',
    (error: Error) => error.message,
  )
  expect(message).toBe('EBUSY')
  expect(files.get(NOTE)).toBe(PNPM)
  expect(files.get(INDEX)).toBe(INDEX_TEXT)
  expect(files.has(norm(removedPaths(ROOT, NOTE).record))).toBe(false)
  expect(files.has(norm(removedPaths(ROOT, NOTE).copy))).toBe(false)
})

test('remove: a note edited while its copy was written is kept, with its new text, and the copy goes', async () => {
  const files = reviewedFiles()
  const fs = memFs(files)
  const write = fs.write
  const edited = `${PNPM}Edited meanwhile.\n`
  fs.write = async (path, text) => {
    await write(path, text)
    // The record is the last thing written before the delete: the note changes just then.
    if (norm(path).endsWith('.json.cmem-tmp')) files.set(NOTE, edited)
  }
  const result = await removeNote(RULE, { fs, root: ROOT, now: () => NOW }, { proven: true })
  expect(result).toEqual({ result: 'changed', text: edited })
  expect(files.get(NOTE)).toBe(edited)
  expect(files.get(INDEX)).toBe(INDEX_TEXT)
  expect(files.has(norm(removedPaths(ROOT, NOTE).record))).toBe(false)
  expect(files.has(norm(removedPaths(ROOT, NOTE).copy))).toBe(false)
})

test('remove: a line added to MEMORY.md during the Remove stays, and Restore puts the note line back in place', async () => {
  const files = reviewedFiles()
  const fs = memFs(files)
  const removeFile = fs.remove
  const added = '- [Added](added.md) - written meanwhile\r\n'
  fs.remove = async path => {
    // Another session adds a line at the top of the index while the note goes.
    if (norm(path) === NOTE) files.set(INDEX, `${added}${files.get(INDEX)}`)
    await removeFile(path)
  }
  const result = await removeNote(RULE, { fs, root: ROOT, now: () => NOW }, { proven: true })
  expect(result.result).toBe('removed')
  expect(files.get(INDEX)).toBe(
    `${added}# Memory\r\n\r\n- [Tabs](tabs.md) - indent with tabs\r\n- [Tests](tests.md)\r\nTrailing words, no newline`,
  )
  expect(result.result === 'removed' ? result.record.position : null).toBe(4)
  expect(await restoreNote(NOTE, deps(files))).toEqual({ result: 'restored', atEnd: false })
  expect(files.get(INDEX)).toBe(`${added}${INDEX_TEXT}`)
})

test('removed names: notes whose safe names collide get their own copy and record; an old-named record is still read', async () => {
  const plus = `${MEMORY}/a+b.md`
  const under = `${MEMORY}/a_b.md`
  const upper = `${MEMORY}/Pnpm.md`
  const names = [plus, under, upper, NOTE].map(path => norm(removedPaths(ROOT, path).record).toLowerCase())
  expect(new Set(names).size).toBe(4)

  // A record from before the hash, under the old name `a_b.md`, for the note `a+b.md`.
  const files = reviewedFiles()
  const oldCopy = norm(`${ROOT}/removed/${DIR}/a_b.md`)
  const record = { ruleId: 'r-ab', path: plus, memoryPath: join(MEMORY, 'MEMORY.md'), line: null, position: null, indexAfter: null, hash: sha256Hex(OTHER), removed: NOW.toISOString() }
  files.set(oldCopy, OTHER)
  files.set(`${oldCopy}.json`, JSON.stringify(record))
  // It is not `a_b.md`'s record, so that note shows nothing removed and Restore finds nothing.
  expect(await readRemoved(memFs(files), ROOT, under)).toBe(null)
  expect((await restoreNote(under, deps(files))).result).toBe('missing')
  // It is `a+b.md`'s, which Restore puts back and then clears.
  expect((await readRemoved(memFs(files), ROOT, plus))?.ruleId).toBe('r-ab')
  expect(await restoreNote(plus, deps(files))).toEqual({ result: 'restored', atEnd: false })
  expect(files.get(plus)).toBe(OTHER)
  expect(files.has(oldCopy)).toBe(false)
  expect(files.has(`${oldCopy}.json`)).toBe(false)
})

test('index lines: drop and put back are exact inverses with LF too', () => {
  const text = 'a\n- [X](x.md)\nb\n'
  const dropped = dropIndexLine(text, 'x.md')
  expect(dropped).toEqual({ text: 'a\nb\n', line: '- [X](x.md)\n', position: 1 })
  expect(putIndexLine(dropped.text, dropped.line as string, 1, true)).toBe(text)
  // A line already there is not added twice.
  expect(putIndexLine(text, '- [X](x.md)\n', 1, false)).toBe(text)
  // A note without an index line removes nothing from the index.
  expect(dropIndexLine(text, 'y.md')).toEqual({ text, line: null, position: null })
})

test('index lines: every line linking the note goes, a "title" too, and comes back in place', () => {
  const text = '# M\r\n- [X](x.md "the x")\r\n- [Y](y.md)\r\n* [X again](./x.md)\r\nend'
  const dropped = dropIndexLine(text, 'x.md')
  expect(dropped).toEqual({
    text: '# M\r\n- [Y](y.md)\r\nend',
    line: '- [X](x.md "the x")\r\n* [X again](./x.md)\r\n',
    position: 1,
    positions: [1, 3],
  })
  expect(putIndexLine(dropped.text, dropped.line as string, 1, true, dropped.positions)).toBe(text)
  // Changed since: both lines go at the end, once each.
  const changed = `- [Z](z.md)\r\n${dropped.text}`
  const back = putIndexLine(changed, dropped.line as string, 1, false, dropped.positions)
  expect(back).toBe(`${changed}\r\n- [X](x.md "the x")\r\n* [X again](./x.md)\r\n`)
  expect(putIndexLine(back, dropped.line as string, 1, false, dropped.positions)).toBe(back)
})

/** The script an `-EncodedCommand` value carries (base64 of UTF-16LE). */
function decodeCommand(encoded: string): string {
  const bytes = atob(encoded)
  let out = ''
  for (let i = 0; i < bytes.length; i += 2) out += String.fromCharCode(bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8))
  return out
}

test('remove argv: the path is a quoted literal in an encoded script on Windows, one argument elsewhere', () => {
  const argv = removeArgv('win32', "C:/a b/it's $(calc);‘x’.md")
  expect(argv.slice(0, 4)).toEqual(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  expect(argv.length).toBe(5)
  expect(decodeCommand(argv[4] as string)).toBe(
    "$ErrorActionPreference = 'Stop'; Remove-Item -LiteralPath 'C:/a b/it''s $(calc);‘‘x’’.md' -Force",
  )
  expect(removeArgv('linux', '/a b/x.md')).toEqual(['rm', '-f', '--', '/a b/x.md'])
})

test('windows argv, real run: Move-Item and Remove-Item act on an odd file name in the temp folder', () => {
  // Runs only where a Windows PowerShell can be started from the test; the
  // mod test runner has no process spawn, so there it is skipped.
  type Spawned = { exitCode: number }
  const host = globalThis as unknown as {
    process?: { platform?: string; env?: Record<string, string | undefined> }
    Bun?: { spawnSync: (argv: string[]) => Spawned }
  }
  const temp = host.process?.env?.TEMP
  if (host.process?.platform !== 'win32' || host.Bun?.spawnSync === undefined || !temp) return
  const dir = `${temp.replace(/\\/g, '/')}/cmem-argv-${Date.now()}`
  const from = `${dir}/it's $(x) ‘a’.txt`
  const to = `${dir}/b'$y.txt`
  const run = (script: string) => host.Bun?.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-Command', script])
  run(`New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null; Set-Content -LiteralPath ${psQuote(from)} -Value x`)
  expect(host.Bun.spawnSync(renameArgv('win32', from, to)).exitCode).toBe(0)
  expect(host.Bun.spawnSync(removeArgv('win32', to)).exitCode).toBe(0)
  expect(host.Bun.spawnSync(['powershell', '-NoProfile', '-Command', `if (Test-Path -LiteralPath ${psQuote(to)}) { exit 1 }`]).exitCode).toBe(0)
  run(`Remove-Item -Recurse -Force -LiteralPath '${dir}'`)
})

// Proven -------------------------------------------------------------------------

function noteRule(id: string): Rule {
  return {
    id,
    scope: 'project',
    project: 'app',
    text: 't',
    hard: false,
    source: 'auto-memory',
    sourceRef: `${MEMORY}/${id}.md`,
    status: 'active',
    created: NOW.toISOString(),
    updated: NOW.toISOString(),
    stats: { injected: 0, denied: 0, lastFired: null },
  } as Rule
}

const KEPT: TrialFile = { state: 'on', started: '2026-11-20T09:00:00Z', ended: null, outcome: 'kept' }

test('proven: replay passed, trial kept and no repeat; a clash, a fail, a repeat or a restored trial is not', () => {
  const ids = ['ok', 'failed', 'repeated', 'clashing']
  const rules = ids.map(noteRule)
  const noteStates = new Map(ids.map(id => [id, 'migrated']))
  const proof = { rules: { ok: { pass: true }, failed: { pass: false }, repeated: { pass: true }, clashing: { pass: true } } }
  const clash = { id: 'o-1', kind: 'clash', updates: 'clashing', note: null } as unknown as Offer
  const events: ProofEvent[] = [
    { type: 'rule_injected', ruleIds: ['ok', 'repeated'], ts: '2026-11-21T10:00:00Z' },
    { type: 'rule_denied', ruleId: 'ok', ts: '2026-11-22T10:00:00Z' },
    { type: 'rule_injected', ruleIds: ['ok'], ts: '2026-11-10T10:00:00Z' },
    { type: 'rule_repeated', ruleId: 'repeated', ts: '2026-11-23T10:00:00Z' },
  ]
  const out = noteProofs(rules, { noteStates, offers: [clash], proof, trial: KEPT, events })
  expect(out.get('ok')).toEqual({ proven: true, trialFired: 2 })
  expect(out.get('failed')?.proven).toBe(false)
  expect(out.get('repeated')).toEqual({ proven: false, trialFired: 1 })
  expect(out.get('clashing')?.proven).toBe(false)

  const restored = { ...KEPT, state: 'off', ended: '2026-11-25T09:00:00Z', outcome: 'restored' }
  expect(noteProofs(rules, { noteStates, offers: [], proof, trial: restored, events }).get('ok')?.proven).toBe(false)
  // A later trial, not yet kept, proves nothing either.
  const later = { state: 'on', started: '2026-11-26T09:00:00Z', ended: null, outcome: null }
  expect(noteProofs(rules, { noteStates, offers: [], proof, trial: later, events }).get('ok')?.proven).toBe(false)
  expect(noteProofs(rules, { noteStates, offers: [], proof, trial: null, events }).get('ok')).toEqual({ proven: false })
})

// The pane's handlers ------------------------------------------------------------

function fakeEngine(): EngineInterface {
  const values = new Map<string, unknown>()
  return {
    state: {
      get: async (ref: { key: string }) => ({ value: values.get(ref.key), version: 0 }),
      set: async (ref: { key: string }, value: unknown) => {
        values.set(ref.key, value)
        return { isSet: true }
      },
    },
    ui: { toast: async () => {}, invalidate: async () => {} },
  } as unknown as EngineInterface
}

async function saveFromNote(store: Store): Promise<Rule> {
  const draft = draftFor(ANSWER, 'app')
  return store.addRule({
    id: 'r-pnpm',
    scope: 'project',
    project: 'app',
    text: draft.text,
    ...(draft.when === undefined ? {} : { when: draft.when }),
    hard: false,
    ...(draft.instead === undefined ? {} : { instead: draft.instead }),
    source: 'auto-memory',
    sourceRef: NOTE,
  })
}

const YARN_NOTE = `${MEMORY}/yarn.md`
const YARN = '---\nname: yarn\ntype: feedback\n---\nAlways use pnpm, never npm or yarn.\n'

/** A second reviewed note, with its manifest entry, raw copy and cache, and its rule. */
async function addYarn(files: Map<string, string>, store: Store): Promise<void> {
  files.set(YARN_NOTE, YARN)
  const item = { key: `${DIR}/yarn.md`, path: YARN_NOTE, dir: DIR, file: 'yarn.md', project: 'app', stage: 'offers', status: 'done', attempts: 0, lastError: null, hash: sha256Hex(YARN), cacheKey: 'k-yarn' }
  const manifest = norm(`${ROOT}/review/manifest.jsonl`)
  files.set(manifest, `${files.get(manifest)}${JSON.stringify(item)}\n`)
  files.set(norm(rawPath(ROOT, item)), YARN)
  files.set(norm(cachePath(ROOT, 'k-yarn')), JSON.stringify({ answer: ANSWER, model: 'test-model' }))
  const draft = draftFor(ANSWER, 'app')
  await store.addRule({
    id: 'r-yarn',
    scope: 'project',
    project: 'app',
    text: draft.text,
    ...(draft.when === undefined ? {} : { when: draft.when }),
    hard: false,
    ...(draft.instead === undefined ? {} : { instead: draft.instead }),
    source: 'auto-memory',
    sourceRef: YARN_NOTE,
  })
}

async function pane(options: { proven: boolean; yarn?: boolean; fail?: { write?: (path: string) => boolean } }) {
  const files = reviewedFiles()
  const fs = memFs(files, options.fail)
  const store = openStore({ fs, root: ROOT })
  await saveFromNote(store)
  if (options.yarn === true) await addYarn(files, store)
  const pass = { pass: options.proven }
  files.set(norm(`${ROOT}/proof.json`), JSON.stringify({ rules: { 'r-pnpm': pass, 'r-yarn': pass } }))
  files.set(norm(`${ROOT}/cmem-only.json`), JSON.stringify(KEPT))
  const logged: PaneEvent[] = []
  const engine = fakeEngine()
  const check = { fs, root: ROOT, now: () => NOW }
  const handlers = paneHandlers(engine, {
    store,
    log: async event => void logged.push(event),
    project: 'app',
    notes: { check, fs, root: ROOT, onlyRoot: ROOT, readEvents: async () => [], now: () => NOW },
  })
  const model = async () =>
    buildPaneModel({
      store,
      settings: { shadow: false, classifier: 'on' },
      key: { status: 'not set' },
      events: [],
      project: 'app',
      now: NOW,
      notes: check,
      cmemOnlyFile: { fs, root: ROOT },
      ...(await readPaneState(engine)),
    })
  return { files, fs, handlers, logged, model, store }
}

test('pane: a proven note shows proven and goes on Remove note, with note_removed', async () => {
  const p = await pane({ proven: true })
  const rule = (await p.model()).rules.find(r => r.id === 'r-pnpm')
  expect(rule?.note).toEqual({ state: 'proven', trialFired: 0 })
  await p.handlers.onRemoveNote('r-pnpm')
  expect(p.files.has(NOTE)).toBe(false)
  expect(p.logged).toEqual([{ type: 'note_removed', ruleId: 'r-pnpm', path: NOTE }])
  const after = (await p.model()).rules.find(r => r.id === 'r-pnpm')
  expect(after?.note?.state).toBe('removed')

  await p.handlers.onRestore('r-pnpm')
  expect(p.files.get(NOTE)).toBe(PNPM)
  expect(p.files.get(INDEX)).toBe(INDEX_TEXT)
  expect(p.logged[1]).toEqual({ type: 'note_restored', ruleId: 'r-pnpm', path: NOTE })
})

test('pane: a note not proven asks a second time; Cancel keeps it, Remove anyway removes it', async () => {
  const p = await pane({ proven: false })
  expect((await p.model()).rules.find(r => r.id === 'r-pnpm')?.note?.state).toBe('migrated')
  await p.handlers.onRemoveNote('r-pnpm')
  expect(p.files.get(NOTE)).toBe(PNPM)
  const asked = (await p.model()).notes?.confirm
  expect(asked?.ruleId).toBe('r-pnpm')
  expect(asked?.text.includes('not proven')).toBe(true)

  await p.handlers.onRemoveNoteCancel()
  expect((await p.model()).notes).toBe(undefined)
  expect(p.files.get(NOTE)).toBe(PNPM)
  expect(p.logged).toEqual([])

  await p.handlers.onRemoveNote('r-pnpm', true)
  expect(p.files.has(NOTE)).toBe(false)
  expect(p.logged).toEqual([{ type: 'note_removed', ruleId: 'r-pnpm', path: NOTE }])
})

test('pane: Remove all proven skips a note that is not proven', async () => {
  const p = await pane({ proven: false })
  await p.handlers.onRemoveAllProven()
  expect(p.files.get(NOTE)).toBe(PNPM)
  expect(p.logged).toEqual([])
  const q = await pane({ proven: true })
  await q.handlers.onRemoveAllProven()
  expect(q.files.has(NOTE)).toBe(false)
})

test('pane: a note in clash is not proven and Remove note refuses it', async () => {
  const p = await pane({ proven: true })
  await p.store.addOffer({ kind: 'clash', draft: { text: 'Use npm.' }, updates: 'r-pnpm', note: NOTE })
  expect((await p.model()).rules.find(r => r.id === 'r-pnpm')?.note?.state).not.toBe('proven')
  await p.handlers.onRemoveNote('r-pnpm', true)
  await p.handlers.onRemoveAllProven()
  expect(p.files.get(NOTE)).toBe(PNPM)
  expect(p.logged).toEqual([])
})

test('pane: a changed note shows its new text and stays', async () => {
  const p = await pane({ proven: false })
  // The note changed on disk after the review: the check says differs, so Remove note refuses.
  p.files.set(NOTE, `${PNPM}More.\n`)
  await p.handlers.onRemoveNote('r-pnpm', true)
  expect(p.files.get(NOTE)).toBe(`${PNPM}More.\n`)
  expect(p.logged).toEqual([])
  // What the pane shows: the changed notice with the note's new text.
  const notice = (await p.model()).notes?.notice
  expect(notice?.text.includes('changed since the review')).toBe(true)
  expect(notice?.changed).toBe(`${PNPM}More.\n`)
})

test('pane: two removals pressed at once run one after the other', async () => {
  const p = await pane({ proven: true, yarn: true })
  let release = (): void => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let held = false
  let touchedWhileHeld = false
  const { read, write, exists, remove } = p.fs
  p.fs.read = async path => ((touchedWhileHeld ||= held), read(path))
  p.fs.write = async (path, text) => ((touchedWhileHeld ||= held), write(path, text))
  p.fs.exists = async path => ((touchedWhileHeld ||= held), exists(path))
  p.fs.remove = async path => {
    if (norm(path) === NOTE) {
      // The first removal stops at the delete until released.
      held = true
      await gate
      held = false
    }
    await remove(path)
  }
  const first = p.handlers.onRemoveNote('r-pnpm')
  const second = p.handlers.onRemoveAllProven()
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(held).toBe(true)
  // The second press waits: it read nothing and wrote nothing while the first was held.
  expect(touchedWhileHeld).toBe(false)
  expect(p.files.get(YARN_NOTE)).toBe(YARN)
  release()
  expect(await Promise.all([first, second])).toEqual([true, true])
  expect(p.files.has(NOTE)).toBe(false)
  expect(p.files.has(YARN_NOTE)).toBe(false)
  expect(p.logged).toEqual([
    { type: 'note_removed', ruleId: 'r-pnpm', path: NOTE },
    { type: 'note_removed', ruleId: 'r-yarn', path: YARN_NOTE },
  ])
})

test('pane: a rule whose note was removed is not retired until the note is restored', async () => {
  const p = await pane({ proven: true })
  const active = async () => (await p.store.listRules({ scope: 'project', project: 'app' })).some(r => r.id === 'r-pnpm')
  await p.handlers.onRemoveNote('r-pnpm')
  await p.handlers.onRuleRetire('r-pnpm')
  expect(await active()).toBe(true)
  expect((await p.model()).rules.find(r => r.id === 'r-pnpm')?.note?.state).toBe('removed')
  await p.handlers.onRestore('r-pnpm')
  expect(p.files.get(NOTE)).toBe(PNPM)
  await p.handlers.onRuleRetire('r-pnpm')
  expect(await active()).toBe(false)
})

test('pane: Remove all proven with two notes that fail says how many and why', async () => {
  const p = await pane({ proven: true, yarn: true, fail: { write: path => path.includes('/removed/') } })
  const model = await p.model()
  expect(model.rules.find(r => r.id === 'r-yarn')?.note?.state).toBe('proven')
  await p.handlers.onRemoveAllProven()
  expect(p.files.get(NOTE)).toBe(PNPM)
  expect(p.files.get(YARN_NOTE)).toBe(YARN)
  expect(p.logged).toEqual([])
  const text = (await p.model()).notes?.notice?.text ?? ''
  expect(text.startsWith('2 notes need a look. ')).toBe(true)
  expect(text.includes('could not keep a copy of')).toBe(true)
  expect(text.includes('pnpm.md')).toBe(true)
  expect(text.includes('yarn.md')).toBe(true)
})

test('pane: a record left by a Remove that stopped part way shows removed and offers Restore, not Remove', async () => {
  const p = await pane({ proven: true })
  await p.handlers.onRemoveNote('r-pnpm')
  p.files.set(NOTE, PNPM)
  expect((await p.model()).rules.find(r => r.id === 'r-pnpm')?.note?.state).toBe('removed')
  await p.handlers.onRemoveNote('r-pnpm', true)
  expect(p.files.get(NOTE)).toBe(PNPM)
  await p.handlers.onRestore('r-pnpm')
  expect(p.files.get(NOTE)).toBe(PNPM)
  expect(p.files.get(INDEX)).toBe(INDEX_TEXT)
  expect(p.files.has(norm(removedPaths(ROOT, NOTE).record))).toBe(false)
})

test('pane: when MEMORY.md cannot be written, the note is still logged removed and the notice says Restore mends it', async () => {
  const p = await pane({ proven: true, fail: { write: path => path === `${INDEX}.cmem-tmp` } })
  await p.handlers.onRemoveNote('r-pnpm')
  expect(p.files.has(NOTE)).toBe(false)
  expect(p.logged).toEqual([{ type: 'note_removed', ruleId: 'r-pnpm', path: NOTE }])
  expect((await p.model()).notes?.notice?.text.includes('could not update MEMORY.md')).toBe(true)
})
