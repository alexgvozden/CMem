import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { draftFor } from '../src/capture'
import type { ClassifyAnswer } from '../src/classify'
import {
  dropIndexLine,
  noteProofs,
  putIndexLine,
  removeArgv,
  removeNote,
  removedPaths,
  restoreNote,
} from '../src/note-remove'
import type { ProofEvent, RemoveFs, TrialFile } from '../src/note-remove'
import { buildPaneModel, paneHandlers, readPaneState } from '../src/pane-actions'
import type { PaneEvent } from '../src/pane-actions'
import { storeRoot } from '../src/paths'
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
  expect(norm(where.copy)).toBe(norm(`${ROOT}/removed/${DIR}/pnpm.md`))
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

test('remove argv: the path is one argument on every platform', () => {
  expect(removeArgv('win32', 'C:/a b/x.md')).toEqual([
    'powershell',
    '-NoProfile',
    '-Command',
    'Remove-Item -LiteralPath $args[0] -Force',
    'C:/a b/x.md',
  ])
  expect(removeArgv('linux', '/a b/x.md')).toEqual(['rm', '-f', '--', '/a b/x.md'])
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

async function pane(options: { proven: boolean }) {
  const files = reviewedFiles()
  const fs = memFs(files)
  const store = openStore({ fs, root: ROOT })
  await saveFromNote(store)
  files.set(norm(`${ROOT}/proof.json`), JSON.stringify({ rules: { 'r-pnpm': { pass: options.proven } } }))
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
  return { files, handlers, logged, model, store }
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
})
