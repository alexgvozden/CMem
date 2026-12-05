import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { draftFor } from '../src/capture'
import type { ClassifyAnswer } from '../src/classify'
import { checkNotes, sameAsDraft, shownNotePath } from '../src/note-check'
import type { NoteCheckDeps } from '../src/note-check'
import { buildPaneModel, paneHandlers } from '../src/pane-actions'
import type { PaneEvent } from '../src/pane-actions'
import { storeRoot } from '../src/paths'
import { DEFAULT_FLAGS, REVIEW_TIMEOUT_MS, readManifest, runReview, sha256Hex } from '../src/review'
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

test('differs: another wording or scope gets one clash offer, never twice; Retire the rule retires it', async () => {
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
  expect(shown?.old?.text).toBe('Prefer pnpm.')
  expect(r.clashEvents.map(e => e.ruleId).sort()).toEqual(['r-scope', 'r-words'])

  const id = offers.find(o => o.updates === 'r-words')?.id as string
  const logged: PaneEvent[] = []
  await paneHandlers(fakeEngine(), { store: r.store, log: async e => void logged.push(e), project: 'app' }).onRetireRule(id)
  const retired = (await r.store.listRules({ scope: 'project', project: 'app' }, true)).find(rule => rule.id === 'r-words')
  expect(retired?.status).toBe('retired')
  expect((await r.store.listOffers()).some(offer => offer.id === id)).toBe(false)
  expect(logged).toEqual([{ type: 'offer_accepted', offerId: id, ruleId: 'r-words' }])
  // A retired rule's offer is not made again.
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

test('a note against a rule: one call per project, one offer and event, cached; Edit the rule changes its text', async () => {
  const r = await reviewed({}, user => [{ note: idOf(user, 'pnpm'), rule: 'r-npm', other_note: null, reason: 'npm against pnpm' }])
  const before = notesHash(r.files)
  await r.store.addRule({ id: 'r-npm', scope: 'user', text: 'Always use npm.', hard: false })
  const callsBefore = r.calls.length

  const summary = await runReview('clash', DEFAULT_FLAGS, r.deps)

  expect(summary.projects).toBe(1)
  expect(r.calls.length - callsBefore).toBe(1)
  const call = r.calls[r.calls.length - 1]
  expect(call?.body.provider).toEqual({ data_collection: 'deny', zdr: true, require_parameters: true })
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
  expect(await handlers.onEditRule(id, '  Use pnpm here. ')).toBe(true)
  const edited = (await r.store.listRules({ scope: 'user' }, true)).find(rule => rule.id === 'r-npm')
  expect(edited?.text).toBe('Use pnpm here.')
  expect(edited?.status).not.toBe('retired')
  expect(await clashOffers(r.store)).toHaveLength(0)
  expect(logged).toEqual([{ type: 'offer_accepted', offerId: id, ruleId: 'r-npm' }])
  expect(notesHash(r.files)).toBe(before)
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
