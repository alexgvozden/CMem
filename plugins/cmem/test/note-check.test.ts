import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { draftFor } from '../src/capture'
import type { ClassifyAnswer } from '../src/classify'
import { checkNotes, sameAsDraft, shownNotePath } from '../src/note-check'
import type { NoteCheckDeps } from '../src/note-check'
import { CLASH_PROMPT_VERSION, clashSystemPrompt } from '../src/or-request'
import { buildPaneModel, firstRunOfferAtStart, paneHandlers } from '../src/pane-actions'
import type { NoteRemoveDeps, PaneEvent } from '../src/pane-actions'
import { storeRoot } from '../src/paths'
import {
  DEFAULT_FLAGS,
  REVIEW_TIMEOUT_MS,
  addClashOnce,
  clashKeyFor,
  clashStatePath,
  clashesPath,
  hasClashRecord,
  readManifest,
  reviewModels,
  runReview,
  sha256Hex,
  spreadByDir,
  withReviewLock,
  writeFirstRunDecline,
} from '../src/review'
import type { NoteClashEvent, ReviewDeps, ReviewEvent, ReviewFetch, ReviewFs } from '../src/review'
import { openStore } from '../src/store'
import type { Store } from '../src/store'
import type { Rule } from '../types'

// Everything here lives in an in-memory folder; nothing touches a real disk or network.
const HOME = '/tmp/cmem-note-check'
const ROOT = storeRoot(HOME)
const PROJECTS = `${HOME}/.claude/projects`
const MEMORY = `${PROJECTS}/-tmp-app/memory`
const NOW = new Date('2026-12-06T10:00:00Z')

function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

function memFs(files: Map<string, string>): ReviewFs {
  return {
    read: async path => {
      const text = files.get(norm(path))
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    write: async (path, text) => {
      files.set(norm(path), text)
    },
    exists: async path => files.has(norm(path)),
    rename: async (from, to) => {
      const text = files.get(norm(from))
      if (text === undefined) throw new Error(`ENOENT: ${from}`)
      files.delete(norm(from))
      files.set(norm(to), text)
    },
    list: async path => {
      const prefix = `${norm(path).replace(/\/+$/, '')}/`
      const seen = new Map<string, 'file' | 'dir'>()
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const slash = rest.indexOf('/')
        seen.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir')
      }
      if (seen.size === 0) throw new Error(`ENOENT: ${path}`)
      return [...seen].map(([name, kind]) => ({ name, kind, mtimeMs: 1_000 }))
    },
  }
}

const PNPM = '---\nname: pnpm\ndescription: use pnpm\ntype: feedback\n---\nAlways use pnpm, never npm, in this repo.\n'
const NPM = '---\nname: installs\ndescription: installs\ntype: project\n---\nThis repo installs packages with npm.\n'

const RULE_ANSWER: ClassifyAnswer = {
  is_memory: true,
  kind: 'rule',
  scope: 'project',
  updates: null,
  text: 'Use pnpm, not npm.',
  when: { tools: ['Bash'], match: '\\bnpm\\b', words: ['npm', 'install'], always: false },
  instead: 'Run pnpm.',
}
const NOT_RULE: ClassifyAnswer = {
  is_memory: false,
  kind: 'none',
  scope: 'none',
  updates: null,
  text: '',
  when: { tools: [], match: '', words: [], always: false },
  instead: null,
}

type Call = { body: Record<string, unknown>; user: string }
type ClashReply = { note: string; rule: string | null; other_note: string | null; reason: string }

/** The `[nX]` id the clash message gives the note whose text holds `marker`. */
function idOf(user: string, marker: string): string {
  let id = ''
  for (const line of user.split('\n')) {
    const m = /^\[(n\d+)\]$/.exec(line)
    if (m) id = m[1] ?? ''
    else if (id !== '' && line.includes(marker)) return id
  }
  throw new Error(`no note with ${marker}`)
}

/** A fake OpenRouter: feedback notes are rules; a clash call gets `clashes(user)`. */
function fakeFetch(clashes: (user: string) => ClashReply[]): { fetch: ReviewFetch; calls: Call[] } {
  const calls: Call[] = []
  const fetch: ReviewFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>
    const user = (body.messages as { content: string }[])[1]?.content ?? ''
    calls.push({ body, user })
    const format = body.response_format as { json_schema?: { name?: string } }
    const answer =
      format.json_schema?.name === 'clashes'
        ? { clashes: clashes(user) }
        : user.includes('type: feedback')
          ? RULE_ANSWER
          : NOT_RULE
    return {
      status: 200,
      text: async () =>
        JSON.stringify({ model: 'fake/model', choices: [{ message: { content: JSON.stringify(answer) } }], usage: { cost: 0.0001 } }),
    }
  }
  return { fetch, calls }
}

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

/** The notes, reviewed up to offers, with a store and the fake classifier. */
async function reviewed(extra: Record<string, string> = {}, clashes: (user: string) => ClashReply[] = () => []) {
  const files = new Map<string, string>()
  files.set(`${MEMORY}/pnpm.md`, PNPM)
  for (const [name, text] of Object.entries(extra)) files.set(`${MEMORY}/${name}`, text)
  const fs = memFs(files)
  const store = openStore({ fs, root: ROOT })
  const { fetch, calls } = fakeFetch(clashes)
  const clashEvents: NoteClashEvent[] = []
  const deps: ReviewDeps = {
    fs,
    projectsDir: PROJECTS,
    root: ROOT,
    key: 'test-key',
    fetch,
    store,
    resolveProject: async () => 'app',
    now: () => NOW.getTime(),
    sleep: ms => (ms === REVIEW_TIMEOUT_MS ? new Promise(() => {}) : Promise.resolve()),
    random: () => 0,
    log: (_event: ReviewEvent) => {},
    logClash: event => {
      clashEvents.push(event)
    },
  }
  for (const stage of ['scan', 'fetch', 'classify', 'offers'] as const) await runReview(stage, DEFAULT_FLAGS, deps)
  const path = (await readManifest(fs, ROOT)).find(item => item.file === 'pnpm.md')?.path as string
  const noteDeps: NoteCheckDeps = {
    fs,
    root: ROOT,
    store,
    now: () => NOW,
    log: event => {
      clashEvents.push(event)
    },
  }
  return { files, fs, store, deps, calls, clashEvents, path, noteDeps }
}

/** A rule saved from the pnpm note: the draft, changed by `over`. */
async function saveFromNote(store: Store, path: string, id: string, over: Partial<Rule> = {}): Promise<Rule> {
  const draft = draftFor(RULE_ANSWER, 'app')
  const scope = over.scope ?? 'project'
  return store.addRule({
    id,
    scope,
    ...(scope === 'project' ? { project: 'app' } : {}),
    text: over.text ?? draft.text,
    ...(draft.when === undefined ? {} : { when: draft.when }),
    hard: false,
    ...(draft.instead === undefined ? {} : { instead: draft.instead }),
    source: 'auto-memory',
    sourceRef: path,
  })
}

function notesHash(files: Map<string, string>): string {
  return sha256Hex(JSON.stringify([...files].filter(([path]) => path.startsWith(`${PROJECTS}/`))))
}

async function clashOffers(store: Store) {
  return (await store.listOffers()).filter(offer => offer.kind === 'clash')
}

function model(r: Awaited<ReturnType<typeof reviewed>>) {
  return buildPaneModel({
    store: r.store,
    settings: { shadow: false, classifier: 'on' },
    key: { status: 'not set' },
    events: [],
    project: 'app',
    now: NOW,
    notes: r.noteDeps,
  })
}

test('migrated: the same rule apart from whitespace and an unchanged note make no offer', async () => {
  const r = await reviewed()
  const before = notesHash(r.files)
  await saveFromNote(r.store, r.path, 'r-pnpm', { text: '  Use  pnpm,\n not npm. ' })

  const m = await model(r)

  expect(m.rules.find(rule => rule.id === 'r-pnpm')?.note).toEqual({ state: 'migrated' })
  expect(await clashOffers(r.store)).toHaveLength(0)
  expect(r.clashEvents).toHaveLength(0)
  expect(notesHash(r.files)).toBe(before)
})

test('migrated: other punctuation, trigger words or instead make no offer, and an older differs offer goes', async () => {
  const r = await reviewed()
  const draft = draftFor(RULE_ANSWER, 'app')
  const rule = await saveFromNote(r.store, r.path, 'r-tuned', { text: draft.text.replace(',', ';').toUpperCase() })
  const tuned = (await r.store.updateRule({ scope: 'project', project: 'app' }, 'r-tuned', {
    when: { tools: ['Bash'], words: ['install', 'lockfile'], always: false },
    instead: 'Run pnpm install.',
  })) as Rule
  // An offer an older check made for this rule.
  await addClashOnce(r.fs, ROOT, r.store, { kind: 'differs', key: 'differs|r-tuned|old', rule: 'r-tuned' }, {
    draft,
    updates: 'r-tuned',
    note: r.path,
    excerpt: 'old',
    model: 'm',
    project: 'app',
  }, NOW.toISOString())
  expect(await clashOffers(r.store)).toHaveLength(1)

  const states = await checkNotes([tuned], r.noteDeps)

  expect(rule.id).toBe('r-tuned')
  expect(states.get('r-tuned')).toBe('migrated')
  expect(await clashOffers(r.store)).toHaveLength(0)
  // Not made again.
  await checkNotes([tuned], r.noteDeps)
  expect(await clashOffers(r.store)).toHaveLength(0)
})

test('differs: another wording or scope gets one clash offer, never twice; Use the note replaces the rule', async () => {
  const r = await reviewed()
  const before = notesHash(r.files)
  await saveFromNote(r.store, r.path, 'r-words', { text: 'Prefer pnpm.' })
  await saveFromNote(r.store, r.path, 'r-scope', { scope: 'user' })

  const m = await model(r)
  await model(r)

  expect(m.rules.find(rule => rule.id === 'r-words')?.note).toEqual({ state: 'differs' })
  expect(m.rules.find(rule => rule.id === 'r-scope')?.note).toEqual({ state: 'differs' })
  const offers = await clashOffers(r.store)
  expect(offers.map(offer => offer.updates).sort()).toEqual(['r-scope', 'r-words'])
  const shown = m.offers.find(offer => offer.id === offers.find(o => o.updates === 'r-words')?.id)
  expect(shown?.note).toEqual({ path: shownNotePath(r.path), text: 'Always use pnpm, never npm, in this repo.' })
  // The pane's list tells an offer made from a note apart from one heard in a prompt.
  expect(shown?.fromNote).toBe(shownNotePath(r.path))
  expect(shown?.old?.text).toBe('Prefer pnpm.')
  expect(r.clashEvents.map(e => e.ruleId).sort()).toEqual(['r-scope', 'r-words'])

  const id = offers.find(o => o.updates === 'r-words')?.id as string
  const logged: PaneEvent[] = []
  const notes = { check: r.noteDeps } as unknown as NoteRemoveDeps
  await paneHandlers(fakeEngine(), { store: r.store, log: async e => void logged.push(e), project: 'app', notes }).onUseNote(id)
  const project = await r.store.listRules({ scope: 'project', project: 'app' }, true)
  expect(project.find(rule => rule.id === 'r-words')?.status).toBe('retired')
  const replaced = project.find(rule => rule.id === `r-${id}`)
  expect(replaced?.text).toBe('Use pnpm, not npm.')
  expect(replaced?.noteHash).toBe(sha256Hex(PNPM))
  expect((await r.store.listOffers()).some(offer => offer.id === id)).toBe(false)
  expect(logged).toEqual([{ type: 'offer_accepted', offerId: id, ruleId: `r-${id}` }])
  // A retired rule's offer is not made again, and the note's rule reads as migrated.
  await model(r)
  expect(await clashOffers(r.store)).toHaveLength(1)
  expect(notesHash(r.files)).toBe(before)
})

test('a note changed since the review makes its rule differ', async () => {
  const r = await reviewed()
  const rule = await saveFromNote(r.store, r.path, 'r-pnpm')
  const migrated = await checkNotes([rule], r.noteDeps)
  expect(migrated.get('r-pnpm')).toBe('migrated')

  r.files.set(r.path, PNPM.replace('never npm', 'or yarn'))
  const states = await checkNotes([rule], r.noteDeps)

  expect(states.get('r-pnpm')).toBe('differs')
  const offers = await clashOffers(r.store)
  expect(offers).toHaveLength(1)
  expect(offers[0]?.excerpt).toBe('Always use pnpm, or yarn, in this repo.')
  expect(offers[0]?.note).toBe(r.path)
  expect(sameAsDraft(rule, draftFor(RULE_ANSWER, 'app'))).toBe(true)
})

test('a note against a rule: one call per project, one offer and event, cached; Merge replaces the rule', async () => {
  const r = await reviewed({}, user => [{ note: idOf(user, 'pnpm'), rule: 'r-npm', other_note: null, reason: 'npm against pnpm' }])
  const before = notesHash(r.files)
  await r.store.addRule({ id: 'r-npm', scope: 'user', text: 'Always use npm.', hard: false })
  const callsBefore = r.calls.length

  const summary = await runReview('clash', DEFAULT_FLAGS, r.deps)

  expect(summary.projects).toBe(1)
  expect(r.calls.length - callsBefore).toBe(1)
  const call = r.calls[r.calls.length - 1]
  expect(call?.body.provider).toEqual({ data_collection: 'deny', zdr: true, require_parameters: true, sort: 'latency' })
  expect(call?.user).toContain('[r-npm] (user) Always use npm.')
  const offers = await clashOffers(r.store)
  expect(offers).toHaveLength(1)
  expect(offers[0]?.updates).toBe('r-npm')
  expect(offers[0]?.note).toBe(r.path)
  expect(r.clashEvents).toEqual([{ type: 'note_clash', offerId: offers[0]?.id as string, ruleId: 'r-npm' }])

  // Nothing changed: no call, no second offer.
  await runReview('clash', DEFAULT_FLAGS, r.deps)
  expect(r.calls.length - callsBefore).toBe(1)
  expect(await clashOffers(r.store)).toHaveLength(1)

  const id = offers[0]?.id as string
  const logged: PaneEvent[] = []
  const handlers = paneHandlers(fakeEngine(), { store: r.store, log: async e => void logged.push(e), project: 'app' })
  expect(await handlers.onMerge(id, '  Use pnpm here. ')).toBe(true)
  const all = [
    ...(await r.store.listRules({ scope: 'user' }, true)),
    ...(await r.store.listRules({ scope: 'project', project: 'app' }, true)),
  ]
  expect(all.find(rule => rule.id === 'r-npm')?.status).toBe('retired')
  const merged = all.find(rule => rule.id === `r-${id}`)
  expect(merged?.text).toBe('Use pnpm here.')
  expect(merged?.sourceRef).toBe(r.path)
  expect(await clashOffers(r.store)).toHaveLength(0)
  expect(logged).toEqual([{ type: 'offer_accepted', offerId: id, ruleId: `r-${id}` }])
  expect(notesHash(r.files)).toBe(before)
})

test('a settled clash: a rule whose noteHash matches the note reads as migrated, until the note changes', async () => {
  const r = await reviewed()
  const saved = await saveFromNote(r.store, r.path, 'r-merged', { text: 'Use pnpm; CI runs the rest.' })
  expect((await checkNotes([saved], { fs: r.fs, root: ROOT, now: () => NOW })).get('r-merged')).toBe('differs')

  const settled = (await r.store.updateRule({ scope: 'project', project: 'app' }, 'r-merged', {
    noteHash: sha256Hex(PNPM),
  })) as Rule
  expect((await checkNotes([settled], r.noteDeps)).get('r-merged')).toBe('migrated')
  expect(await clashOffers(r.store)).toHaveLength(0)

  r.files.set(r.path, PNPM.replace('never npm', 'or yarn'))
  expect((await checkNotes([settled], r.noteDeps)).get('r-merged')).toBe('differs')
})

test('a note against another note: the other note shows in the rule place; Keep both removes the offer', async () => {
  const r = await reviewed({ 'installs.md': NPM }, user => [
    { note: idOf(user, 'pnpm'), rule: null, other_note: idOf(user, 'with npm'), reason: 'pnpm against npm' },
  ])
  const before = notesHash(r.files)

  await runReview('clash', DEFAULT_FLAGS, r.deps)
  await runReview('clash', { ...DEFAULT_FLAGS, reprocess: true }, r.deps)

  const offers = await clashOffers(r.store)
  expect(offers).toHaveLength(1)
  expect(offers[0]?.updates).toBe(null)
  expect(r.clashEvents).toEqual([{ type: 'note_clash', offerId: offers[0]?.id as string }])
  const m = await model(r)
  const shown = m.offers.find(offer => offer.id === offers[0]?.id)
  expect(shown?.note?.text).toBe('Always use pnpm, never npm, in this repo.')
  expect(shown?.old?.text).toBe('This repo installs packages with npm.')
  expect(shown?.old?.source).toBe(shownNotePath(`${MEMORY}/installs.md`))

  const id = offers[0]?.id as string
  const logged: PaneEvent[] = []
  const rulesBefore = await r.store.listRules({ scope: 'project', project: 'app' }, true)
  await paneHandlers(fakeEngine(), { store: r.store, log: async e => void logged.push(e), project: 'app' }).onKeepBoth(id)
  expect(await clashOffers(r.store)).toHaveLength(0)
  expect(await r.store.listRules({ scope: 'project', project: 'app' }, true)).toEqual(rulesBefore)
  expect(logged).toEqual([{ type: 'offer_dismissed', offerId: id }])
  expect(notesHash(r.files)).toBe(before)
})

// 5-fix2: the Phase 5 review findings.

const FEEDBACK = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name}\ntype: feedback\n---\n${body}\n`

test('the start-up clash run needs a clash record and sees only classified rules, never fetched-only notes', async () => {
  const r = await reviewed({ 'installs.md': NPM })
  expect(await hasClashRecord(r.fs, ROOT)).toBe(false)
  // A note fetched but not yet classified.
  r.files.set(`${MEMORY}/yarn.md`, FEEDBACK('yarn', 'Fetched only: yarn note.'))
  await runReview('scan', DEFAULT_FLAGS, r.deps)
  await runReview('fetch', DEFAULT_FLAGS, r.deps)
  const callsBefore = r.calls.length

  await runReview('clash', { ...DEFAULT_FLAGS, rulesOnly: true }, r.deps)

  const user = r.calls.slice(callsBefore).map(call => call.user).join('\n')
  expect(user).toContain('Always use pnpm')
  expect(user).not.toContain('with npm')
  expect(user).not.toContain('Fetched only')
  expect(await hasClashRecord(r.fs, ROOT)).toBe(true)
})

test('reprocessing a note removes only its own offer and keeps its clash offers', async () => {
  const r = await reviewed({}, user => [{ note: idOf(user, 'pnpm'), rule: 'r-npm', other_note: null, reason: 'npm against pnpm' }])
  await r.store.addRule({ id: 'r-npm', scope: 'user', text: 'Always use npm.', hard: false })
  await runReview('clash', DEFAULT_FLAGS, r.deps)
  expect(await clashOffers(r.store)).toHaveLength(1)

  await runReview('classify', { ...DEFAULT_FLAGS, reprocess: true }, r.deps)
  await runReview('offers', { ...DEFAULT_FLAGS, reprocess: true }, r.deps)

  expect(await clashOffers(r.store)).toHaveLength(1)
  expect((await r.store.listOffers()).filter(offer => offer.kind !== 'clash')).toHaveLength(1)
})

test('one review at a time: a second press is busy, the start-up run waits in line', async () => {
  let release = () => {}
  const order: string[] = []
  const first = withReviewLock(async () => {
    await new Promise<void>(resolve => (release = resolve))
    order.push('first')
    return 1
  })
  expect(await withReviewLock(async () => 2)).toEqual({ busy: true })
  const queued = withReviewLock(async () => void order.push('start-up'), { wait: true })
  release()
  expect(await first).toEqual({ busy: false, value: 1 })
  await queued
  expect(order).toEqual(['first', 'start-up'])
  expect(await withReviewLock(async () => 3)).toEqual({ busy: false, value: 3 })
})

test('a note changed since the review goes back to scan and on through every stage', async () => {
  const r = await reviewed()
  const old = (await readManifest(r.fs, ROOT)).find(item => item.file === 'pnpm.md')
  r.files.set(r.path, PNPM.replace('never npm', 'not yarn'))
  const list = r.fs.list
  const fs: ReviewFs = {
    ...r.fs,
    list: async path => (await list(path)).map(entry => (entry.name === 'pnpm.md' ? { ...entry, mtimeMs: 2_000 } : entry)),
  }
  const deps = { ...r.deps, fs }

  await runReview('scan', DEFAULT_FLAGS, deps)
  expect((await readManifest(r.fs, ROOT)).find(item => item.file === 'pnpm.md')?.stage).toBe('scan')
  for (const stage of ['fetch', 'classify', 'offers'] as const) await runReview(stage, DEFAULT_FLAGS, deps)

  const now = (await readManifest(r.fs, ROOT)).find(item => item.file === 'pnpm.md')
  expect(now?.stage).toBe('offers')
  expect(now?.hash).not.toBe(old?.hash)
  expect(now?.mtimeMs).toBe(2_000)
})

test('after a restart the first-run card counts the notes still to review, unless declined', async () => {
  const r = await reviewed()
  r.files.set(`${MEMORY}/yarn.md`, FEEDBACK('yarn', 'Never use yarn.'))
  await runReview('scan', DEFAULT_FLAGS, r.deps)
  const dryScan = async () => {
    throw new Error('a manifest exists, so no dry scan')
  }

  expect(await firstRunOfferAtStart({ fs: r.fs, root: ROOT, dryScan })).toEqual({ notes: 1, projects: 1 })
  await writeFirstRunDecline(r.fs, ROOT, NOW.toISOString())
  expect(await firstRunOfferAtStart({ fs: r.fs, root: ROOT, dryScan })).toBe(null)
})

test('a limit picks notes round-robin by project folder', () => {
  const items = ['a', 'a', 'a', 'a', 'b', 'b', 'c'].map((dir, i) => ({ dir, i }))
  expect(spreadByDir(items, 3).map(item => item.dir)).toEqual(['a', 'b', 'c'])
  expect(spreadByDir(items, 5).map(item => item.dir)).toEqual(['a', 'b', 'c', 'a', 'b'])
})

test('clash prompt c2: same situation and opposite instructions only; the version is in the cache key', () => {
  expect(CLASH_PROMPT_VERSION).toBe('c2')
  expect(clashSystemPrompt()).toContain('same situation (the same tool, file or task)')
  expect(clashSystemPrompt()).toContain('If unsure, return no clash.')
  expect(clashKeyFor(['h1'], [{ id: 'r', text: 't' }])).toBe(sha256Hex(`${reviewModels().join(',')}\nc2\nh1\nr=t`))
})

test('a clash between two notes has no rule, so only Keep both is drawn', async () => {
  const r = await reviewed({ 'installs.md': NPM }, user => [
    { note: idOf(user, 'pnpm'), rule: null, other_note: idOf(user, 'with npm'), reason: 'pnpm against npm' },
  ])
  await runReview('clash', DEFAULT_FLAGS, r.deps)
  const offer = (await clashOffers(r.store))[0]
  const m = await model(r)
  expect(m.offers.find(item => item.id === offer?.id)?.noRule).toBe(true)
})

test('the clashes.json record is written before the clash offer is added', async () => {
  const r = await reviewed({}, user => [{ note: idOf(user, 'pnpm'), rule: 'r-npm', other_note: null, reason: 'npm against pnpm' }])
  await r.store.addRule({ id: 'r-npm', scope: 'user', text: 'Always use npm.', hard: false })
  const seen: boolean[] = []
  const store: Store = {
    ...r.store,
    addOffer: async offer => {
      seen.push((r.files.get(norm(clashesPath(ROOT))) ?? '').includes('rule|r-npm|'))
      return r.store.addOffer(offer)
    },
  }

  await runReview('clash', DEFAULT_FLAGS, { ...r.deps, store })

  expect(seen).toEqual([true])
})

test('a note past the 24k-character clash cap is recorded as skipped (too-long), not done', async () => {
  const extra: Record<string, string> = {}
  for (let i = 1; i <= 20; i++) extra[`long-${String(i).padStart(2, '0')}.md`] = FEEDBACK(`long${i}`, `Rule ${i}. ${'x'.repeat(1300)}`)
  const r = await reviewed(extra)

  const summary = await runReview('clash', DEFAULT_FLAGS, r.deps)

  expect(summary.byKind['too-long']).toBe(1)
  const state = JSON.parse(r.files.get(norm(clashStatePath(ROOT))) ?? '{}') as Record<string, { status: string; lastError: string; skipped?: Record<string, string> }>
  const entry = Object.values(state)[0]
  expect(entry?.status).toBe('skipped')
  expect(entry?.lastError).toBe('too-long')
  expect(Object.values(entry?.skipped ?? {})).toEqual(['too-long'])
})

test('the $0.50 cost cap stops a run', async () => {
  const r = await reviewed({ 'a.md': FEEDBACK('a', 'Rule a.'), 'b.md': FEEDBACK('b', 'Rule b.') })
  let calls = 0
  const fetch: ReviewFetch = async () => {
    calls++
    return {
      status: 200,
      text: async () =>
        JSON.stringify({ model: 'fake/model', choices: [{ message: { content: JSON.stringify(RULE_ANSWER) } }], usage: { cost: 0.6 } }),
    }
  }

  const summary = await runReview('classify', { ...DEFAULT_FLAGS, reprocess: true, concurrency: 1 }, { ...r.deps, fetch })

  expect(calls).toBe(1)
  expect(summary.stopped).toContain('cost cap')
})
