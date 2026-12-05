import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import type { ClassifyAnswer } from '../src/classify'
import { MODELS_CONFIG } from '../src/models'
import { buildPaneModel, paneHandlers } from '../src/pane-actions'
import { offersPath, storeRoot, userRulesPath } from '../src/paths'
import {
  REVIEW_TIMEOUT_MS,
  cacheKeyFor,
  decodeProjectDir,
  formatReviewSummary,
  manifestPath,
  noteTypeOf,
  parseReviewArgs,
  rawPath,
  readManifest,
  runReview,
  sha256Hex,
} from '../src/review'
import type { ReviewDeps, ReviewEvent, ReviewFetch, ReviewFlags, ReviewFs, Stage } from '../src/review'
import { DEFAULT_FLAGS } from '../src/review'
import { openStore } from '../src/store'
import type { Offer, Rule } from '../types'

const HOME = '/home/user'
const ROOT = storeRoot(HOME)
const PROJECTS = `${HOME}/.claude/projects`
const DIR = '-home-user-app'
const MEMORY = `${PROJECTS}/${DIR}/memory`

function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

/** An in-memory file system with a listing built from the paths it holds. */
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

const FEEDBACK = '---\nname: pnpm\ndescription: use pnpm\ntype: feedback\n---\nAlways use pnpm, never npm, in this repo.\n'
const USER = '---\nname: role\ndescription: who\ntype: user\n---\nThe person is a backend developer.\n'
const REFERENCE = '---\nname: docs\ndescription: where docs live\ntype: reference\n---\nThe docs live in the wiki.\n'

function notes(): Map<string, string> {
  const files = new Map<string, string>()
  files.set(`${MEMORY}/MEMORY.md`, '- [pnpm](pnpm.md)\n')
  files.set(`${MEMORY}/pnpm.md`, FEEDBACK)
  files.set(`${MEMORY}/role.md`, USER)
  files.set(`${MEMORY}/docs.md`, REFERENCE)
  return files
}

function answer(over: Partial<ClassifyAnswer> = {}): ClassifyAnswer {
  return {
    is_memory: false,
    kind: 'none',
    scope: 'none',
    updates: null,
    text: '',
    when: { tools: [], match: '', words: [], always: false },
    instead: null,
    ...over,
  }
}

const RULE_ANSWER = answer({
  is_memory: true,
  kind: 'rule',
  scope: 'project',
  text: 'Use pnpm, not npm.',
  when: { tools: ['Bash'], match: '\\bnpm\\b', words: ['npm', 'install', 'package'], always: false },
  instead: 'Run pnpm.',
})

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> }

/** A fake OpenRouter: a feedback note is a rule, anything else is not. */
function fakeFetch(
  plan: (call: Call, n: number) => { status: number; headers?: Record<string, string>; body?: unknown } | undefined = () =>
    undefined,
): { fetch: ReviewFetch; calls: Call[] } {
  const calls: Call[] = []
  const fetch: ReviewFetch = async (url, init) => {
    const call = { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> }
    calls.push(call)
    const planned = plan(call, calls.length)
    if (planned) {
      return { status: planned.status, headers: planned.headers ?? {}, text: async () => JSON.stringify(planned.body ?? {}) }
    }
    const messages = call.body.messages as { role: string; content: string }[]
    const content = messages[1]?.content ?? ''
    const a = content.includes('type: feedback') ? RULE_ANSWER : answer()
    return {
      status: 200,
      text: async () =>
        JSON.stringify({ model: 'qwen/qwen4-35b-a3b', choices: [{ message: { content: JSON.stringify(a) } }], usage: { cost: 0.0001 } }),
    }
  }
  return { fetch, calls }
}

/** Every sleep is instant except the 10 s timeout, which never fires. */
function sleeper(): { sleep: (ms: number) => Promise<unknown>; slept: number[] } {
  const slept: number[] = []
  return {
    slept,
    sleep: ms => {
      if (ms === REVIEW_TIMEOUT_MS) return new Promise(() => {})
      slept.push(ms)
      return Promise.resolve()
    },
  }
}

function setup(files: Map<string, string>, over: Partial<ReviewDeps> = {}) {
  const fs = memFs(files)
  const store = openStore({ fs, root: ROOT })
  const events: ReviewEvent[] = []
  const { fetch, calls } = fakeFetch()
  const deps: ReviewDeps = {
    fs,
    projectsDir: PROJECTS,
    root: ROOT,
    key: 'sk-or-v1-' + 'a'.repeat(40),
    fetch,
    store,
    resolveProject: async () => 'app',
    now: () => Date.parse('2026-12-06T10:00:00Z'),
    sleep: sleeper().sleep,
    random: () => 0,
    log: event => {
      events.push(event)
    },
    ...over,
  }
  return { deps, store, events, calls }
}

function flags(over: Partial<ReviewFlags> = {}): ReviewFlags {
  return { ...DEFAULT_FLAGS, ...over }
}

async function runAll(deps: ReviewDeps, stages: Stage[] = ['scan', 'fetch', 'classify', 'offers']) {
  const out = []
  for (const stage of stages) out.push(await runReview(stage, flags(), deps))
  return out
}

/** Every path under the projects folder with its hash. */
function snapshot(files: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [path, text] of files) if (path.startsWith(`${PROJECTS}/`)) out[path] = sha256Hex(text)
  return out
}

test('sha256Hex matches known digests', () => {
  expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('scan lists every note but MEMORY.md, and writes nothing under the projects folder', async () => {
  const files = notes()
  const before = snapshot(files)
  const { deps, events } = setup(files)
  const summary = await runReview('scan', flags(), deps)

  expect(summary.selected).toBe(3)
  const items = await readManifest(deps.fs, ROOT)
  expect(items.map(item => item.file).sort()).toEqual(['docs.md', 'pnpm.md', 'role.md'])
  expect(items.every(item => item.project === 'app' && item.stage === 'scan')).toBe(true)
  expect(snapshot(files)).toEqual(before)
  expect(events).toHaveLength(1)
})

test('a dry scan writes no manifest and counts the notes and their projects', async () => {
  const files = notes()
  files.set(`${PROJECTS}/-home-user-two/memory/other.md`, USER)
  const { deps } = setup(files)
  const dry = await runReview('scan', flags({ dryRun: true }), deps)

  expect(dry.selected).toBe(4)
  expect(dry.notes).toBe(4)
  expect(dry.projects).toBe(2)
  expect(files.has(norm(manifestPath(ROOT)))).toBe(false)
})

test('a second scan adds only the new note and leaves the manifest entries as they were', async () => {
  const files = notes()
  const { deps } = setup(files)
  await runReview('scan', flags(), deps)
  const first = await readManifest(deps.fs, ROOT)
  const before = new Map(first.map(item => [item.key, JSON.stringify(item)]))

  files.set(`${MEMORY}/new.md`, USER)
  const again = await runReview('scan', flags(), deps)
  expect(again.selected).toBe(1)
  expect(again.notes).toBe(1)

  const after = await readManifest(deps.fs, ROOT)
  expect(after).toHaveLength(4)
  for (const [key, json] of before) {
    expect(JSON.stringify(after.find(item => item.key === key))).toBe(json)
  }
  // The new one waits for fetch and classify; the ones already there stay as they were.
  expect(after.find(item => item.file === 'new.md')?.stage).toBe('scan')
})

test('fetch keeps raw copies byte-equal; all four stages leave every note unchanged', async () => {
  const files = notes()
  const before = snapshot(files)
  const { deps } = setup(files)
  await runAll(deps)

  for (const file of ['pnpm.md', 'role.md', 'docs.md']) {
    expect(files.get(norm(rawPath(ROOT, { dir: DIR, file })))).toBe(files.get(`${MEMORY}/${file}`))
  }
  expect(snapshot(files)).toEqual(before)
  const items = await readManifest(deps.fs, ROOT)
  expect(items.find(item => item.file === 'pnpm.md')?.hash).toBe(sha256Hex(FEEDBACK))
  expect(items.find(item => item.file === 'pnpm.md')?.noteType).toBe('feedback')
})

test('a write under the projects folder is refused', async () => {
  const files = notes()
  const { deps } = setup(files, { root: `${PROJECTS}/cmem` })
  await expect(runReview('scan', flags(), deps)).rejects.toThrow('never writes under the projects folder')
})

test('classify sends the review prompt with the picked models and the privacy settings', async () => {
  const files = notes()
  const { deps, calls } = setup(files)
  await runAll(deps, ['scan', 'fetch', 'classify'])

  expect(calls).toHaveLength(3)
  const body = calls[0]!.body
  expect(body.model).toBe(MODELS_CONFIG.picked.primary)
  expect(body.models).toEqual([MODELS_CONFIG.picked.primary, MODELS_CONFIG.picked.fallback])
  expect(body.provider).toEqual({ data_collection: 'deny', zdr: true, require_parameters: true })
  const system = (body.messages as { content: string }[])[0]!.content
  expect(system).toContain('auto-memory note')
})

test('classify uses the cache on a second run, and --reprocess ignores it', async () => {
  const files = notes()
  const { deps, calls } = setup(files)
  await runAll(deps, ['scan', 'fetch', 'classify'])
  expect(calls).toHaveLength(3)

  // A fresh manifest: the notes are classified again, from the cache.
  files.delete(norm(manifestPath(ROOT)))
  await runAll(deps, ['scan', 'fetch'])
  const cached = await runReview('classify', flags(), deps)
  expect(calls).toHaveLength(3)
  expect(cached.cached).toBe(3)

  const again = await runReview('classify', flags({ reprocess: true }), deps)
  expect(again.selected).toBe(3)
  expect(calls).toHaveLength(6)
  const item = (await readManifest(deps.fs, ROOT))[0]!
  expect(item.cacheKey).toBe(cacheKeyFor(item.hash!))
})

test('--only-failed redoes only the notes that failed', async () => {
  const files = notes()
  let broken = true
  const { fetch, calls } = fakeFetch(call => {
    const content = (call.body.messages as { content: string }[])[1]!.content
    return broken && content.includes('type: user') ? { status: 500 } : undefined
  })
  const { deps } = setup(files, { fetch })
  await runAll(deps, ['scan', 'fetch'])
  const first = await runReview('classify', flags(), deps)
  expect(first.failed).toBe(1)
  // 3 good calls plus 1 + 3 retries on the failing one.
  expect(calls).toHaveLength(6)

  broken = false
  const redo = await runReview('classify', flags({ onlyFailed: true }), deps)
  expect(redo.selected).toBe(1)
  expect(redo.done).toBe(1)
  expect(calls).toHaveLength(7)
  const items = await readManifest(deps.fs, ROOT)
  expect(items.every(item => item.stage === 'classify' && item.status === 'done')).toBe(true)
})

test('a 429 is retried after Retry-After, and a 401 stops the job', async () => {
  const files = notes()
  const { slept, sleep } = sleeper()
  const retried = fakeFetch((_, n) => (n === 1 ? { status: 429, headers: { 'retry-after': '7' } } : undefined))
  const a = setup(files, { fetch: retried.fetch, sleep })
  await runAll(a.deps, ['scan', 'fetch'])
  const ok = await runReview('classify', flags({ concurrency: 1 }), a.deps)
  expect(ok.done).toBe(3)
  expect(slept).toContain(7000)

  const files2 = notes()
  const denied = fakeFetch(() => ({ status: 401 }))
  const b = setup(files2, { fetch: denied.fetch })
  await runAll(b.deps, ['scan', 'fetch'])
  const stopped = await runReview('classify', flags({ concurrency: 1 }), b.deps)
  expect(stopped.stopped).toContain('401')
  expect(denied.calls).toHaveLength(1)
})

test('the job stops when a batch fails more than 10%', async () => {
  const files = notes()
  const { fetch } = fakeFetch(call => {
    const content = (call.body.messages as { content: string }[])[1]!.content
    return content.includes('type: user') ? { status: 400 } : undefined
  })
  const { deps, events } = setup(files, { fetch })
  await runAll(deps, ['scan', 'fetch'])
  const summary = await runReview('classify', flags({ batchSize: 1, concurrency: 1 }), deps)
  // docs.md, then pnpm.md, then role.md fails and stops the job at batch 3.
  expect(summary.stopped).toContain('10%')
  expect(summary.batches).toBe(3)
  expect(events.at(-1)?.stopped).toBeDefined()
})

test('offers carry the note and save no rule; Save makes an auto-memory rule with its source', async () => {
  const files = notes()
  const { deps, store } = setup(files)
  const [, , , offers] = await runAll(deps)

  expect(offers!.done).toBe(1)
  expect(offers!.skipped).toBe(2)
  const list = JSON.parse(files.get(norm(offersPath(ROOT))) ?? '[]') as Offer[]
  expect(list).toHaveLength(1)
  expect(list[0]!.note).toBe(`${MEMORY}/pnpm.md`)
  expect(list[0]!.excerpt).toBe('Always use pnpm, never npm, in this repo.')
  expect(list[0]!.draft.scope).toBe('project')
  expect(files.has(norm(userRulesPath(ROOT)))).toBe(false)
  expect(await store.listRules({ scope: 'project', project: 'app' })).toHaveLength(0)

  // Running offers again adds nothing: the stage is done.
  await runReview('offers', flags(), deps)
  expect((JSON.parse(files.get(norm(offersPath(ROOT))) ?? '[]') as Offer[]).length).toBe(1)

  const engine = {
    state: { get: async () => ({ value: undefined, version: 0 }), set: async () => ({ isSet: true }) },
    ui: { toast: async () => {}, invalidate: async () => {} },
  } as unknown as EngineInterface
  await paneHandlers(engine, { store, log: async () => {} }).onSave(list[0]!.id)
  const saved = await store.listRules({ scope: 'project', project: 'app' })
  expect(saved).toHaveLength(1)
  expect(saved[0]!.source).toBe('auto-memory')
  expect(saved[0]!.sourceRef).toBe(`${MEMORY}/pnpm.md`)
})

test('dry run counts only; the summary and events hold no key', async () => {
  const files = notes()
  const { deps, calls, events } = setup(files)
  const dry = await runReview('scan', flags({ dryRun: true }), deps)
  expect(dry.selected).toBe(3)
  expect(files.has(norm(manifestPath(ROOT)))).toBe(false)

  const results = await runAll(deps)
  expect(calls.length).toBe(3)
  const text = results.map(formatReviewSummary).join('\n') + JSON.stringify(events) + [...files.values()].join('\n')
  expect(text).not.toContain('a'.repeat(40))
})

test('parseReviewArgs reads the stage and flags', () => {
  const parsed = parseReviewArgs('classify --limit 5 --batch-size=10 --only-failed --ids a.md,b.md --dry-run')
  expect('error' in parsed).toBe(false)
  if ('error' in parsed) return
  expect(parsed.stage).toBe('classify')
  expect(parsed.flags).toMatchObject({ limit: 5, batchSize: 10, onlyFailed: true, ids: ['a.md', 'b.md'], dryRun: true })
  expect('error' in parseReviewArgs('')).toBe(true)
  expect('error' in parseReviewArgs('scan --bogus')).toBe(true)
})

test('decodeProjectDir finds the folder behind an encoded name', async () => {
  const real = new Set(['C:/Users', 'C:/Users/me', 'C:/Users/me/Code', 'C:/Users/me/Code/my-app'])
  const found = await decodeProjectDir('C--Users-me-Code-my-app', async path => real.has(path))
  expect(found).toBe('C:/Users/me/Code/my-app')
  expect(await decodeProjectDir('C--nowhere-x', async () => false)).toBeUndefined()
})

test('the activity shows a review batch with its counts', async () => {
  const model = await buildPaneModel({
    store: { listOffers: async () => [], listRules: async () => [] as Rule[] },
    settings: { shadow: false, classifier: 'on' },
    key: { status: 'not set' },
    events: [{ type: 'review_batch', stage: 'classify', batch: 2, done: 20, skipped: 0, failed: 1, ts: '2026-12-06T10:00:00Z' }],
    now: new Date('2026-12-06T10:05:00Z'),
  })
  expect(JSON.stringify(model.activity)).toContain('batch 2: 20 done, 0 skipped, 1 failed')
})

test('noteTypeOf reads a top-level type and one nested under metadata', () => {
  expect(noteTypeOf('---\nname: a\ntype: feedback\n---\nbody')).toBe('feedback')
  expect(noteTypeOf('---\nname: a\nmetadata:\n  type: reference\n---\nbody')).toBe('reference')
  expect(noteTypeOf('no front matter\ntype: user')).toBe(undefined)
})
