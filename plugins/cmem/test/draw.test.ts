import { expect, test } from 'claude-code/testing'

import { register } from '../hooks/register'
import { DrawCache } from '../src/draw-fs'
import { PANE_ID } from '../src/pane-actions'
import { sha256Hex } from '../src/review'

// Step 8.19: the pane's draw counted in `$.fs` calls, against an in-memory store
// holding 50 rules from auto-memory notes. Nothing touches a real disk.

/** A path's key in the fake: what follows its last `/.claude/`, so the host's home folder does not matter. */
function keyOf(path: string): string {
  const posix = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const at = posix.lastIndexOf('/.claude/')
  return at < 0 ? posix : posix.slice(at + '/.claude/'.length)
}

type Entry = { text: string; mtimeMs: number }

/** The fake `$.fs`: every call counted, with read, write, exists, stat and list. */
function fakeFs(files: Map<string, Entry>) {
  const calls: string[] = []
  let clock = 1_000
  const childrenOf = (dir: string) => {
    const prefix = `${keyOf(dir)}/`
    const seen = new Map<string, { kind: 'file' | 'directory'; size: number; mtimeMs: number }>()
    for (const [key, entry] of files) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash < 0) seen.set(rest, { kind: 'file', size: entry.text.length, mtimeMs: entry.mtimeMs })
      else if (!seen.has(rest.slice(0, slash))) seen.set(rest.slice(0, slash), { kind: 'directory', size: 0, mtimeMs: 0 })
    }
    return seen
  }
  const fs = {
    read: async (path: string) => {
      calls.push(`read ${keyOf(path)}`)
      const entry = files.get(keyOf(path))
      if (entry === undefined) throw new Error(`ENOENT: ${path}`)
      return entry.text
    },
    write: async (path: string, text: string) => {
      calls.push(`write ${keyOf(path)}`)
      files.set(keyOf(path), { text, mtimeMs: clock++ })
    },
    exists: async (path: string) => {
      calls.push(`exists ${keyOf(path)}`)
      return files.has(keyOf(path)) || childrenOf(path).size > 0
    },
    stat: async (path: string) => {
      calls.push(`stat ${keyOf(path)}`)
      const entry = files.get(keyOf(path))
      if (entry !== undefined) return { kind: 'file', size: entry.text.length, mtimeMs: entry.mtimeMs, isLink: false }
      if (childrenOf(path).size > 0) return { kind: 'directory', size: 0, mtimeMs: 0, isLink: false }
      throw new Error(`ENOENT: ${path}`)
    },
    list: async (path: string) => {
      calls.push(`list ${keyOf(path)}`)
      const seen = childrenOf(path)
      if (seen.size === 0) throw new Error(`ENOENT: ${path}`)
      return [...seen].map(([name, item]) => ({ name, ...item, isLink: false }))
    },
  }
  return { fs, calls, touch: (key: string, text: string) => files.set(key, { text, mtimeMs: clock++ }) }
}

/** 50 rules saved from 50 notes the review classified, every one migrated. */
function fiftyNoteRules(): Map<string, Entry> {
  const files = new Map<string, Entry>()
  const rules: unknown[] = []
  const manifest: string[] = []
  const time = '2026-12-01T10:00:00.000Z'
  for (let i = 0; i < 50; i++) {
    const dir = `p${i % 5}`
    const notePath = `/home/.claude/projects/${dir}/memory/n${i}.md`
    const note = `---\nname: n${i}\ntype: feedback\n---\nRule number ${i} for the test.\n`
    files.set(keyOf(notePath), { text: note, mtimeMs: 500 })
    const text = `Rule number ${i} for the test.`
    const cacheKey = `k${i}`
    files.set(`cmem/review/cache/${cacheKey}.json`, {
      text: JSON.stringify({
        answer: { is_memory: true, kind: 'rule', scope: 'user', updates: null, text, when: { tools: [], match: '', words: [`w${i}`], always: false }, instead: null },
        model: 'test-model',
      }),
      mtimeMs: 500,
    })
    manifest.push(
      JSON.stringify({
        key: `${dir}/n${i}.md`,
        path: notePath,
        dir,
        file: `n${i}.md`,
        stage: 'offers',
        status: 'done',
        attempts: 1,
        lastError: null,
        hash: sha256Hex(note),
        noteType: 'feedback',
        cacheKey,
        created: time,
        updated: time,
      }),
    )
    rules.push({
      id: `r-20261201-${String(i).padStart(4, '0')}`,
      scope: 'user',
      text,
      hard: false,
      source: 'auto-memory',
      sourceRef: notePath,
      supersedes: null,
      status: 'active',
      created: time,
      updated: time,
      stats: { injected: 0, denied: 0, lastFired: null },
    })
  }
  files.set('cmem/rules/user.json', { text: `${JSON.stringify(rules, null, 2)}\n`, mtimeMs: 600 })
  files.set('cmem/review/manifest.jsonl', { text: `${manifest.join('\n')}\n`, mtimeMs: 600 })
  files.set('cmem/offers.json', { text: '[]\n', mtimeMs: 600 })
  files.set('cmem/settings.json', { text: '{"classifier":"on"}\n', mtimeMs: 600 })
  files.set('cmem/events.jsonl', {
    text: `${JSON.stringify({ ts: time, type: 'rule_injected', ruleIds: ['r-20261201-0001'] })}\n`,
    mtimeMs: 600,
  })
  return files
}

type Handler = ($: unknown, e: unknown, next: (e: unknown) => unknown) => Promise<unknown>

/** The hooks registered against a fake host holding `files`; ` is the test host the rest falls back to. */
async function setup($: unknown, files: Map<string, Entry>) {
  const handlers: { event: string; options?: Record<string, unknown>; handler: Handler }[] = []
  const on = (event: string, first: unknown, second?: unknown): Promise<void> => {
    const options = typeof first === 'function' ? undefined : (first as Record<string, unknown>)
    const handler = (typeof first === 'function' ? first : second) as Handler
    handlers.push({ event, ...(options === undefined ? {} : { options }), handler })
    return Promise.resolve()
  }
  register(on as never)
  const draw = handlers.find(h => h.event === 'ui.render' && h.options?.requestId === PANE_ID)!.handler
  const start = handlers.find(h => h.event === 'session.start')!.handler

  const { fs, calls, touch } = fakeFs(files)
  const logs: string[] = []
  const over: Record<string, unknown> = {
    fs,
    process: { run: async () => ({ exitCode: 1, stdout: '', stderr: '' }) },
    env: { get: async (name: string) => (name === 'HOME' ? '/home' : undefined) },
    plugin: { root: '/plugin' },
    session: { id: async () => 'S1' },
    command: { register: async () => {} },
    state: { get: async () => ({ value: undefined, version: 0 }), set: async () => ({ isSet: true, version: 1 }) },
    clock: { now: async () => Date.now(), after: () => {}, sleep: async () => {} },
    model: { complete: async () => ({ isAnswered: false, reason: 'test' }) },
    ui: new Proxy({}, {
      get: (_, prop) => {
        if (prop === 'invalidate') return async () => {}
        // The view is built but never mounted: only the draw's file reads are counted here.
        if (prop === 'resolve') return () => ({ Box: () => null, Text: () => null, Button: () => null, Input: () => null })
        if (prop === 'log') return (text: string, options?: { to?: string }) => logs.push(`${options?.to ?? 'transcript'}: ${text}`)
        const target = ($ as { ui: object }).ui
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }),
  }
  const $$ = new Proxy({}, {
    get: (_, prop) => {
      if (typeof prop === 'string' && prop in over) return over[prop]
      const target = $ as object
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  const host = { draw: () => draw($$, { component: 'Pane', requestId: PANE_ID, props: {} }, e => e) }
  await start($$, { cwd: '/work/app', isInteractive: false }, e => e)
  return { ...host, calls, touch, logs }
}

test('a redraw with nothing changed makes at most 5 $.fs calls and reads no note', async $ => {
  const host = await setup($, fiftyNoteRules())
  await host.draw()
  const first = host.calls.length
  host.calls.length = 0
  await host.draw()
  const redraw = [...host.calls]
  // Step 8.19's count: before the cache, this redraw made 270 calls.
  console.log(`first draw: ${first} $.fs calls; redraw: ${redraw.length} $.fs calls`)
  expect(redraw.length).toBeLessThanOrEqual(5)
  expect(redraw.some(call => call.includes('/memory/'))).toBe(false)
})

test('each draw writes its time and fs calls to the debug log only', async $ => {
  const host = await setup($, fiftyNoteRules())
  await host.draw()
  await host.draw()
  const lines = host.logs.filter(line => line.includes('cmem pane draw:'))
  expect(lines).toHaveLength(2)
  expect(lines.every(line => line.startsWith('debug: '))).toBe(true)
  expect(lines[1]).toMatch(/cmem pane draw: \d+ ms, [0-5] fs calls$/)
})

test('a file another session changed is read again on the next draw', async $ => {
  const files = fiftyNoteRules()
  const host = await setup($, files)
  await host.draw()
  host.calls.length = 0
  host.touch('cmem/offers.json', '[ ]\n')
  await host.draw()
  expect(host.calls).toContain('read cmem/offers.json')
  // Rules and answers unchanged: the note check is not run again.
  expect(host.calls.some(call => call.includes('/memory/'))).toBe(false)
})

test('the note check runs again when a note rule or the review answers change', async $ => {
  const files = fiftyNoteRules()
  const host = await setup($, files)
  await host.draw()

  host.calls.length = 0
  const rules = JSON.parse(files.get('cmem/rules/user.json')!.text) as { status: string }[]
  rules[3]!.status = 'retired'
  host.touch('cmem/rules/user.json', `${JSON.stringify(rules, null, 2)}\n`)
  await host.draw()
  expect(host.calls).toContain('read cmem/rules/user.json')
  expect(host.calls.some(call => call.includes('/memory/'))).toBe(true)

  host.calls.length = 0
  await host.draw()
  expect(host.calls.some(call => call.includes('/memory/'))).toBe(false)

  host.calls.length = 0
  // The review answered one note again: its manifest item is patched, as the classify stage does.
  const items = files.get('cmem/review/manifest.jsonl')!.text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  items[0] = { ...items[0], updated: '2026-12-02T10:00:00.000Z' }
  host.touch('cmem/review/manifest.jsonl', `${items.map(item => JSON.stringify(item)).join('\n')}\n`)
  await host.draw()
  expect(host.calls.some(call => call.includes('/memory/'))).toBe(true)
})

test('a write CMem makes shows on the next draw even when size and time stay the same', async () => {
  // A file system with coarse times: the write leaves size and modified time as they were.
  const disk = new Map<string, string>([['/s/a.json', 'one']])
  let reads = 0
  const base = {
    read: async (path: string) => (reads++, disk.get(path) ?? ''),
    write: async (path: string, text: string) => void disk.set(path, text),
    exists: async (path: string) => disk.has(path),
    rename: async () => {},
  }
  const list = async () => [...disk.keys()].map(path => ({ name: path.slice(3), kind: 'file', size: 3, mtimeMs: 7 }))
  const cache = new DrawCache()
  cache.setScopes(['/s'])
  const fs = cache.wrap(base, list)

  cache.begin()
  expect(await fs.read('/s/a.json')).toBe('one')
  cache.end()
  cache.begin()
  expect(await fs.read('/s/a.json')).toBe('one')
  expect(reads).toBe(1)
  await fs.write('/s/a.json', 'two')
  cache.end()
  cache.begin()
  expect(await fs.read('/s/a.json')).toBe('two')
  cache.end()
  // Outside a draw every read goes to disk.
  expect(await fs.read('/s/a.json')).toBe('two')
  expect(reads).toBe(3)
})
