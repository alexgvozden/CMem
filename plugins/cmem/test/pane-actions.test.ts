import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { buildPaneModel, paneHandlers, readPaneState, setFirstRunOffer } from '../src/pane-actions'
import type { PaneActionDeps, PaneActionStore, PaneEvent, PaneEventLine } from '../src/pane-actions'
import { firstRunPath, manifestPath, readFirstRunDecline } from '../src/review'
import type { ReviewSummary } from '../src/review'
import { offersPath, projectRulesPath, storeRoot, userRulesPath } from '../src/paths'
import { openStore } from '../src/store'
import type { FileSystem, RuleQuery } from '../src/store'
import type { Offer, Rule } from '../types'

const HOME = '/home/user'
const ROOT = storeRoot(HOME)
const NOW = new Date('2026-12-06T21:22:00')

/** A path the host may spell with a drive letter, as one key. */
function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

/** The store's file system over an in-memory map, with an atomic rename. */
function memFs(files: Map<string, string>): FileSystem {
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
  }
}

function readJson<T>(files: Map<string, string>, path: string): T {
  return JSON.parse(files.get(norm(path)) ?? '[]') as T
}

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'r-old',
    scope: 'user',
    text: 'Use npm.',
    hard: false,
    source: 'manual',
    supersedes: null,
    status: 'active',
    created: '2026-12-01T00:00:00Z',
    updated: '2026-12-01T00:00:00Z',
    stats: { injected: 0, denied: 0, lastFired: null },
    ...over,
  }
}

function offer(over: Partial<Offer> & Pick<Offer, 'id'>): Offer {
  const draft: Offer['draft'] = { scope: over.draft?.scope ?? 'user', text: over.draft?.text ?? `text of ${over.id}` }
  if (over.draft?.when !== undefined) draft.when = over.draft.when
  if (over.draft?.hard !== undefined) draft.hard = over.draft.hard
  if (over.draft?.instead !== undefined) draft.instead = over.draft.instead
  const built: Offer = {
    id: over.id,
    kind: over.kind ?? 'new',
    draft,
    updates: over.updates ?? null,
    note: over.note ?? null,
    excerpt: `excerpt for ${over.id}`,
    model: 'test-model',
    created: '2026-12-06T10:00:00Z',
  }
  if (over.project !== undefined) built.project = over.project
  return built
}

/** One collection of the events a handler logs. */
function collect(): { events: PaneEvent[]; log: (event: PaneEvent) => Promise<void> } {
  const events: PaneEvent[] = []
  return {
    events,
    log: async event => {
      events.push(event)
    },
  }
}

/** The store the model tests read, over fixed lists. */
function lists(offers: Offer[], user: Rule[], project: Rule[] = []) {
  return {
    listOffers: async () => offers,
    listRules: async (query: RuleQuery) => (query.scope === 'user' ? user : project),
  }
}

/**
 * An engine holding only what the handlers touch: the `$.state` map the
 * `read`/`update` library calls go through, a toast and a redraw counter.
 */
function fakeEngine(): { engine: EngineInterface; toasts: string[]; invalidated: () => number } {
  const values = new Map<string, unknown>()
  const toasts: string[] = []
  let invalidations = 0
  let version = 0
  const idOf = (ref: { plugin: string; key: string }): string => `${ref.plugin}/${ref.key}`
  const state = {
    get: async (ref: { plugin: string; key: string }) => ({ value: values.get(idOf(ref)), version }),
    set: async (ref: { plugin: string; key: string }, value: unknown) => {
      values.set(idOf(ref), value)
      version += 1
      return { isSet: true }
    },
  }
  const ui = {
    toast: async (text: string) => {
      toasts.push(text)
    },
    invalidate: async () => {
      invalidations += 1
    },
  }
  return { engine: { state, ui } as unknown as EngineInterface, toasts, invalidated: () => invalidations }
}

const SETTINGS = { shadow: false, classifier: 'on' as const }
const NOT_SET = { status: 'not set' as const }

// The model: data with no engine, no store lock and no key value.

test('the model holds no key value, only whether the key is set', async () => {
  const key = 'sk-or-v1-' + 'a'.repeat(40)
  const model = await buildPaneModel({
    store: lists([], []),
    settings: SETTINGS,
    key: { status: 'set', source: 'env', key },
    events: [],
    now: NOW,
  })

  expect(model.status.keySet).toBe(true)
  expect(JSON.stringify(model)).not.toContain(key)
  expect(JSON.stringify(model)).not.toContain('a'.repeat(40))
})

test('status: listening while a capture runs, and the newest classifier error in words', async () => {
  const running = await buildPaneModel({
    store: lists([], []),
    settings: SETTINGS,
    key: { status: 'set', source: 'env', key: 'k' },
    events: [],
    captureRunning: true,
    now: NOW,
  })
  expect(running.status.classifier).toBe('listening')

  const events: PaneEventLine[] = [
    { ts: '2026-12-06T21:05:00', type: 'offer_shown', offerId: 'o-1' },
    { ts: '2026-12-06T21:07:00', type: 'classify_error', reason: 'network' },
  ]
  const failed = await buildPaneModel({
    store: lists([], []),
    settings: SETTINGS,
    key: { status: 'set', source: 'env', key: 'k' },
    events,
    now: NOW,
  })
  expect(failed.status.classifier).toBe('error')
  expect(failed.status.lastError).toEqual({ text: 'openrouter.ai did not answer.', time: '21:07' })

  const off = await buildPaneModel({
    store: lists([], []),
    settings: { shadow: false, classifier: 'off' },
    key: { status: 'set', source: 'env', key: 'k' },
    events,
    now: NOW,
  })
  expect(off.status.classifier).toBe('off')
})

test('offers carry the scope override, when in words, can be hard and the old rule line', async () => {
  const old = rule({ id: 'r-old', text: 'Write in the past tense', stats: { injected: 30, denied: 1, lastFired: null } })
  const model = await buildPaneModel({
    store: lists(
      [
        offer({
          id: 'o-1',
          kind: 'update',
          updates: 'r-old',
          draft: { text: 'Write in the imperative', when: { tools: ['Bash'], match: 'npm' } },
        }),
      ],
      [old],
    ),
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    now: NOW,
    scopeOverrides: { 'o-1': 'project' },
    hardPreviews: { 'o-1': { total: 3, count: 1, calls: ['Bash: npm i'] } },
  })

  const item = model.offers[0]!
  expect(item.scope).toBe('project')
  expect(item.when).toBe('Bash commands that mention npm')
  expect(item.canBeHard).toBe(true)
  expect(item.hardPreview).toEqual({ total: 3, count: 1, calls: ['Bash: npm i'] })
  expect(item.old).toEqual({ text: 'Write in the past tense', source: 'yours · fired 31' })
  // Heard in a prompt, not made from an auto-memory note.
  expect(item.fromNote).toBeUndefined()
  expect(model.status.keySet).toBe(false)
})

test('rules list active ones only, with fired = injected + denied', async () => {
  const model = await buildPaneModel({
    store: lists(
      [],
      [rule({ id: 'r-1', stats: { injected: 5, denied: 1, lastFired: null } }), rule({ id: 'r-2', status: 'retired' })],
      [rule({ id: 'r-3', scope: 'project', project: 'proj-a', hard: true })],
    ),
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    project: 'proj-a',
    projectName: 'my-app',
    now: NOW,
  })

  expect(model.rules.map(item => [item.id, item.fired])).toEqual([
    ['r-1', 6],
    ['r-3', 0],
  ])
  expect(model.status.yours).toBe(1)
  expect(model.status.thisProject).toBe(1)
  expect(model.status.projectName).toBe('my-app')
})

test('activity maps events to verbs, newest first, and skips a missing rule', async () => {
  const events: PaneEventLine[] = [
    { ts: '2026-12-06T21:18:00', type: 'offer_accepted', offerId: 'o-1', ruleId: 'r-1' },
    { ts: '2026-12-06T21:20:00', type: 'offer_shown', offerId: 'o-1' },
    { ts: '2026-12-06T21:21:00', type: 'rule_denied', ruleId: 'r-gone' },
    { ts: '2026-12-06T21:22:00', type: 'rule_denied', ruleId: 'r-1' },
    { ts: '2026-12-06T21:23:00', type: 'rule_injected', ruleIds: ['r-1', 'r-2'] },
    { ts: '2026-12-06T21:24:00', type: 'classify_timeout' },
    { ts: '2026-12-06T21:25:00', type: 'guard_error', reason: 'invalid_regex', ruleId: 'r-1' },
    { ts: '2026-12-06T21:26:00', type: 'classify_error', reason: 'bad_json' },
  ]
  const model = await buildPaneModel({
    store: lists([offer({ id: 'o-1', draft: { text: 'Use pnpm.' } })], [rule({ id: 'r-1', text: 'Run tests on CI' })]),
    settings: SETTINGS,
    key: NOT_SET,
    events,
    now: NOW,
  })

  expect(model.activity.map(line => `${line.time} ${line.verb} ${line.text}`)).toEqual([
    // The view adds "Nothing was blocked.", so a narrow pane cuts the reason, not those words.
    '21:26 missed OpenRouter sent an answer that could not be read.',
    '21:25 missed The guard could not check a call.',
    '21:24 missed The classifier timed out.',
    '21:23 added 2 rules to your prompt',
    '21:22 refused Run tests on CI',
    '21:20 offered Use pnpm.',
    '21:18 saved Run tests on CI',
  ])
})

// The handlers: one store change and one event per button.

test('Save writes one rule, removes the offer and logs offer_accepted', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1', draft: { text: 'Use pnpm, not npm.' } })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine, invalidated } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onSave('o-1')

  const rules = readJson<Rule[]>(files, userRulesPath(ROOT))
  expect(rules).toHaveLength(1)
  expect(rules[0]?.text).toBe('Use pnpm, not npm.')
  expect(rules[0]?.source).toBe('prompt')
  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(0)
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-1', ruleId: rules[0]?.id }])
  expect(invalidated()).toBeGreaterThan(0)
})

test('Save as hard writes the rule as hard with its when', async () => {
  const files = new Map<string, string>()
  const when = { tools: ['Bash'], match: '\\btest\\b' }
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1', draft: { text: 'Do not run tests.', when } })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onSaveAsHard('o-1')

  const rules = readJson<Rule[]>(files, userRulesPath(ROOT))
  expect(rules[0]?.hard).toBe(true)
  expect(rules[0]?.when).toEqual(when)
  expect(log.events[0]?.type).toBe('offer_accepted')
})

test('Edit saves the edited text instead of the draft', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1', draft: { text: 'Use npm.' } })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onEdit('o-1', 'Use pnpm.')

  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.text).toBe('Use pnpm.')
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-1', ruleId: expect.any(String) }])
})

test('Replace retires the old rule; Keep both leaves both active', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-old-1' }), rule({ id: 'r-old-2', text: 'Use yarn.' })]))
  files.set(
    norm(offersPath(ROOT)),
    JSON.stringify([
      offer({ id: 'o-rep', kind: 'update', updates: 'r-old-1', draft: { text: 'Use pnpm.' } }),
      offer({ id: 'o-keep', kind: 'update', updates: 'r-old-2', draft: { text: 'Use bun.' } }),
    ]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onReplace('o-rep')
  await handlers.onKeepBoth('o-keep')

  const rules = readJson<Rule[]>(files, userRulesPath(ROOT))
  expect(rules.find(item => item.id === 'r-old-1')?.status).toBe('retired')
  expect(rules.find(item => item.id === 'r-old-2')?.status).toBe('active')
  expect(rules.find(item => item.text === 'Use pnpm.')?.supersedes).toBe('r-old-1')
  expect(rules.find(item => item.text === 'Use bun.')?.supersedes ?? null).toBeNull()
  expect(log.events.map(event => event.type)).toEqual(['offer_accepted', 'offer_accepted'])
})

test('Replace on a clash retires the rule it clashes with', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-clash' })]))
  files.set(
    norm(offersPath(ROOT)),
    JSON.stringify([offer({ id: 'o-clash', kind: 'clash', updates: 'r-clash', draft: { text: 'Use npm, not pnpm.' } })]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  await paneHandlers(engine, { store, log: log.log }).onReplace('o-clash')

  const rules = readJson<Rule[]>(files, userRulesPath(ROOT))
  expect(rules.find(item => item.id === 'r-clash')?.status).toBe('retired')
  expect(rules.find(item => item.text === 'Use npm, not pnpm.')?.supersedes).toBe('r-clash')
  expect(log.events.map(event => event.type)).toEqual(['offer_accepted'])
})

test('Keep old removes the offer and logs offer_dismissed', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-old' })]))
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1', kind: 'update', updates: 'r-old' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onKeepOld('o-1')

  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(0)
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.status).toBe('active')
  expect(log.events).toEqual([{ type: 'offer_dismissed', offerId: 'o-1' }])
})

test('Not a rule logs offer_not_rule; Not now logs offer_dismissed', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1' }), offer({ id: 'o-2' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onDismiss('o-1', 'not_rule')
  await handlers.onDismiss('o-2', 'not_now')

  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(0)
  expect(log.events).toEqual([
    { type: 'offer_not_rule', offerId: 'o-1' },
    { type: 'offer_dismissed', offerId: 'o-2' },
  ])
})

test('Change scope then Save uses the offer project and retires the old rule where it lives', async () => {
  const files = new Map<string, string>()
  const oldPath = projectRulesPath(ROOT, 'proj-x')
  files.set(norm(oldPath), JSON.stringify([rule({ id: 'r-old', scope: 'project', project: 'proj-x' })]))
  files.set(
    norm(offersPath(ROOT)),
    JSON.stringify([offer({ id: 'o-1', kind: 'update', updates: 'r-old', project: 'proj-x', draft: { text: 'Use pnpm.' } })]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onChangeScope('o-1', 'project')
  await handlers.onSave('o-1')

  const rules = readJson<Rule[]>(files, oldPath)
  expect(rules.find(item => item.id === 'r-old')?.status).toBe('retired')
  expect(rules.find(item => item.text === 'Use pnpm.')?.scope).toBe('project')
  expect(rules.find(item => item.text === 'Use pnpm.')?.project).toBe('proj-x')
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-1', ruleId: expect.any(String) }])
})

test('an update whose old rule is gone saves nothing, shows a toast and stays', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1', kind: 'update', updates: 'r-gone' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine, toasts } = fakeEngine()

  const handlers = paneHandlers(engine, { store, log: log.log })
  await handlers.onSave('o-1')

  expect(toasts.some(text => /gone/.test(text))).toBe(true)
  expect(readJson<Offer[]>(files, offersPath(ROOT)).map(item => item.id)).toEqual(['o-1'])
  expect(files.has(norm(userRulesPath(ROOT)))).toBe(false)
  expect(log.events).toHaveLength(0)
})

test('Make hard previews the dry match and saves nothing until Save as hard', async () => {
  const files = new Map<string, string>()
  files.set(
    norm(offersPath(ROOT)),
    JSON.stringify([
      offer({ id: 'o-1', draft: { text: 'Do not run tests.', when: { tools: ['Bash'], match: '\\btest\\b' } } }),
    ]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()
  const calls = [
    { tool: 'Bash', input: 'pnpm test' },
    { tool: 'Bash', input: 'ls' },
    { tool: 'Read', input: 'src/a.ts' },
  ]

  const handlers = paneHandlers(engine, { store, log: log.log, recentCalls: () => calls })
  await handlers.onMakeHard('o-1')

  expect(files.has(norm(userRulesPath(ROOT)))).toBe(false)
  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(1)
  expect(log.events).toHaveLength(0)

  // The preview lives in the pane's own atom, which the model reads.
  const state = await readPaneState(engine)
  expect(state.hardPreviews['o-1']).toEqual({ total: 3, count: 1, calls: ['Bash: pnpm test'] })
})

test('a second Save while the first runs does nothing', async () => {
  let release = (): void => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let writes = 0
  const store: PaneActionStore = {
    listOffers: async () => [offer({ id: 'o-1' })],
    addRule: async () => {
      writes += 1
      await gate
      return rule({ id: 'r-new' })
    },
    removeOffer: async () => true,
    listRules: async () => [],
    updateRule: async () => undefined,
    retireRule: async () => undefined,
  }
  const log = collect()
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: log.log })

  const first = handlers.onSave('o-1')
  const second = handlers.onSave('o-1')
  release()
  await Promise.all([first, second])

  expect(writes).toBe(1)
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-1', ruleId: 'r-o-1' }])
})

test('rules: Edit updates the text, Make hard refuses a rule with no tool condition, Retire retires', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-1', text: 'Use npm.' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine, toasts } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: log.log })

  await handlers.onRuleEdit('r-1', 'Use pnpm.')
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.text).toBe('Use pnpm.')

  await handlers.onRuleSetHard('r-1', true)
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.hard).toBe(false)
  expect(toasts.some(text => /no tool condition/.test(text))).toBe(true)

  await handlers.onRuleRetire('r-1')
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.status).toBe('retired')
  // Step 8.7: the edit and the retirement are logged; the refused Make hard is not.
  expect(log.events).toEqual([
    { type: 'rule_edited', ruleId: 'r-1', change: 'text' },
    { type: 'rule_retired', ruleId: 'r-1' },
  ])
})

// Step 8.7: Rules-tab changes are logged, by id and never with the text.

test('8.7: Edit, Make hard, Make soft and Retire each log their event once', async () => {
  const files = new Map<string, string>()
  files.set(
    norm(userRulesPath(ROOT)),
    JSON.stringify([rule({ id: 'r-1', text: 'Do not run tests.', when: { tools: ['Bash'], match: 'test' } })]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: log.log })

  await handlers.onRuleEdit('r-1', 'Never run tests.')
  expect(log.events).toEqual([{ type: 'rule_edited', ruleId: 'r-1', change: 'text' }])
  await handlers.onRuleSetHard('r-1', true)
  expect(log.events.slice(1)).toEqual([{ type: 'rule_edited', ruleId: 'r-1', change: 'hard' }])
  await handlers.onRuleSetHard('r-1', false)
  expect(log.events.slice(2)).toEqual([{ type: 'rule_edited', ruleId: 'r-1', change: 'soft' }])
  await handlers.onRuleRetire('r-1')
  expect(log.events.slice(3)).toEqual([{ type: 'rule_retired', ruleId: 'r-1' }])
  expect(log.events).toHaveLength(4)
  expect(JSON.stringify(log.events)).not.toMatch(/tests/)
})

test('8.7: a failed save logs nothing', async () => {
  const files = new Map<string, string>()
  files.set(
    norm(userRulesPath(ROOT)),
    JSON.stringify([rule({ id: 'r-1', text: 'Do not run tests.', when: { tools: ['Bash'], match: 'test' } })]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()
  const rejecting = paneHandlers(engine, {
    store: {
      ...store,
      updateRule: async () => Promise.reject(new Error('locked')),
      retireRule: async () => Promise.reject(new Error('locked')),
    },
    log: log.log,
  })
  expect(await rejecting.onRuleEdit('r-1', 'Use bun.')).toBe(false)
  await rejecting.onRuleSetHard('r-1', true)
  await rejecting.onRuleRetire('r-1')

  // The store found no such rule: nothing changed, so nothing is logged.
  const missing = paneHandlers(engine, {
    store: { ...store, updateRule: async () => undefined, retireRule: async () => undefined },
    log: log.log,
  })
  expect(await missing.onRuleEdit('r-1', 'Use bun.')).toBe(false)
  await missing.onRuleSetHard('r-1', true)
  await missing.onRuleRetire('r-1')

  expect(log.events).toHaveLength(0)
})

test('8.7: activity shows edited and retired lines with the rule text from the store', async () => {
  const events: PaneEventLine[] = [
    { ts: '2026-12-06T21:18:00', type: 'rule_edited', ruleId: 'r-1', change: 'text' },
    { ts: '2026-12-06T21:19:00', type: 'rule_retired', ruleId: 'r-2' },
    { ts: '2026-12-06T21:20:00', type: 'rule_edited', ruleId: 'r-gone', change: 'hard' },
  ]
  const model = await buildPaneModel({
    store: lists([], [rule({ id: 'r-1', text: 'Use pnpm.' }), rule({ id: 'r-2', text: 'Use tabs.', status: 'retired' })]),
    settings: SETTINGS,
    key: NOT_SET,
    events,
    now: NOW,
  })

  expect(model.activity.map(line => `${line.time} ${line.verb} ${line.text}`)).toEqual([
    '21:19 retired Use tabs.',
    '21:18 edited Use pnpm.',
  ])
})

test('Make hard on a rule with a tool condition sets it hard', async () => {
  const files = new Map<string, string>()
  files.set(
    norm(userRulesPath(ROOT)),
    JSON.stringify([rule({ id: 'r-1', text: 'Do not run tests.', when: { tools: ['Bash'], match: 'test' } })]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: async () => {} })

  await handlers.onRuleSetHard('r-1', true)
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.hard).toBe(true)

  await handlers.onRuleSetHard('r-1', false)
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.hard).toBe(false)
})

test('without first-run deps or a clash offer, these handlers draw nothing', async () => {
  const deps: PaneActionDeps = {
    store: {
      listOffers: async () => [],
      addRule: async () => rule(),
      removeOffer: async () => true,
      listRules: async () => [],
      updateRule: async () => undefined,
      retireRule: async () => undefined,
    },
    log: async () => {},
  }
  const { engine, invalidated } = fakeEngine()
  const handlers = paneHandlers(engine, deps)

  await handlers.onEditRule('o-1', 'text')
  await handlers.onRetireRule('o-1')
  await handlers.onRestore('r-1')
  await handlers.onRemoveAllProven()
  await handlers.onReview()
  await handlers.onNotNow()

  expect(invalidated()).toBe(0)
})

// Review findings.

/** A store whose addRule waits on a gate, to hold an action open. */
function gatedStore(): { store: PaneActionStore; release: () => void; writes: () => number; removed: () => number } {
  let release = (): void => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let writes = 0
  let removed = 0
  const store: PaneActionStore = {
    listOffers: async () => [offer({ id: 'o-1' })],
    addRule: async () => {
      writes += 1
      await gate
      return rule({ id: 'r-o-1' })
    },
    removeOffer: async () => {
      removed += 1
      return true
    },
    listRules: async () => [],
    updateRule: async () => undefined,
    retireRule: async () => undefined,
  }
  return { store, release: () => release(), writes: () => writes, removed: () => removed }
}

test('1: the in-flight guard outlives a redraw and covers Dismiss and Keep old', async () => {
  const gated = gatedStore()
  const log = collect()
  const { engine } = fakeEngine()

  const first = paneHandlers(engine, { store: gated.store, log: log.log }).onSave('o-1')
  // A redraw makes the handlers afresh; the guard still holds.
  const again = paneHandlers(engine, { store: gated.store, log: log.log })
  const second = again.onSave('o-1')
  const dismissed = again.onDismiss('o-1', 'not_now')
  const keptOld = again.onKeepOld('o-1')
  gated.release()
  await Promise.all([first, second, dismissed, keptOld])

  expect(gated.writes()).toBe(1)
  expect(gated.removed()).toBe(1)
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-1', ruleId: 'r-o-1' }])
})

test('2: a retried Save after a failed offer removal adds no second rule', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1', draft: { text: 'Use pnpm.' } })]))
  const real = openStore({ fs: memFs(files), root: ROOT })
  let failRemove = true
  const store: PaneActionStore = {
    ...real,
    removeOffer: async id => {
      if (failRemove) {
        failRemove = false
        throw new Error('disk busy')
      }
      return real.removeOffer(id)
    },
  }
  const { engine, toasts } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: async () => {} })

  expect(await handlers.onSave('o-1')).toBe(false)
  expect(await handlers.onSave('o-1')).toBe(true)

  const rules = readJson<Rule[]>(files, userRulesPath(ROOT))
  expect(rules.map(item => item.id)).toEqual(['r-o-1'])
  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(0)
  expect(toasts).toHaveLength(1)
})

test('2: a log or redraw failure after a save that worked shows no error toast', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const { engine, toasts } = fakeEngine()
  ;(engine as unknown as { ui: { invalidate: () => Promise<void> } }).ui.invalidate = async () => {
    throw new Error('no pane')
  }
  const handlers = paneHandlers(engine, {
    store,
    log: async () => {
      throw new Error('log failed')
    },
  })

  expect(await handlers.onSave('o-1')).toBe(true)
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))).toHaveLength(1)
  expect(toasts).toEqual([])
})

test('4: an error older than the last classifier answer no longer shows', async () => {
  const events: PaneEventLine[] = [{ ts: '2026-12-06T21:07:00Z', type: 'classify_error', reason: 'network' }]
  const base = { store: lists([], []), settings: SETTINGS, key: NOT_SET, events, now: NOW }

  const after = await buildPaneModel({ ...base, lastClassifyOk: Date.parse('2026-12-06T21:08:00Z') })
  expect(after.status.classifier).toBe('on')
  expect(after.status.lastError).toBeNull()

  const before = await buildPaneModel({ ...base, lastClassifyOk: Date.parse('2026-12-06T21:06:00Z') })
  expect(before.status.classifier).toBe('error')
})

test('6: Keep both on a note clash removes the offer and keeps the rule', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-ci' })]))
  files.set(
    norm(offersPath(ROOT)),
    JSON.stringify([offer({ id: 'o-note', kind: 'clash', updates: 'r-ci', note: 'memory/testing.md' })]),
  )
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  await paneHandlers(engine, { store, log: log.log }).onKeepBoth('o-note')

  expect(readJson<Rule[]>(files, userRulesPath(ROOT)).map(item => item.id)).toEqual(['r-ci'])
  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(0)
  expect(log.events).toEqual([{ type: 'offer_dismissed', offerId: 'o-note' }])
})

test('8: an empty Edit is refused with a toast and writes nothing', async () => {
  const files = new Map<string, string>()
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-1' })]))
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-1', text: 'Use npm.' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine, toasts } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: log.log })

  expect(await handlers.onEdit('o-1', '   ')).toBe(false)
  expect(await handlers.onRuleEdit('r-1', '')).toBe(false)

  expect(toasts).toEqual(['A rule needs some text.', 'A rule needs some text.'])
  expect(readJson<Rule[]>(files, userRulesPath(ROOT)).map(item => item.text)).toEqual(['Use npm.'])
  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(1)
  expect(log.events).toHaveLength(0)
})

test('9: the edit handlers say whether they worked', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-1' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: async () => {} })

  expect(await handlers.onRuleEdit('r-1', 'Use pnpm.')).toBe(true)
  const failing = paneHandlers(engine, {
    store: { ...store, updateRule: async () => Promise.reject(new Error('locked')) },
    log: async () => {},
  })
  expect(await failing.onRuleEdit('r-1', 'Use bun.')).toBe(false)
})

// The first-run offer (step 5.2).

test('10: the model shows the first-run offer from the counts it is passed', async () => {
  const base = { store: lists([], []), settings: SETTINGS, key: NOT_SET, events: [], now: NOW }
  const counting = await buildPaneModel({ ...base, firstRun: { notes: 12, projects: 3 } })
  expect(counting.firstRun).toEqual({ notes: 12, projects: 3 })

  const none = await buildPaneModel({ ...base, firstRun: null })
  expect(none.firstRun).toBeNull()
  const absent = await buildPaneModel(base)
  expect(absent.firstRun).toBeNull()
})

test('11: Not now writes review/first-run.json and takes the card away', async () => {
  const files = new Map<string, string>()
  const fs = memFs(files)
  const { engine, invalidated } = fakeEngine()
  await setFirstRunOffer(engine, { notes: 3, projects: 1 })
  const handlers = paneHandlers(engine, {
    store: lists([], []),
    log: async () => {},
    firstRun: {
      review: async () => ({}) as ReviewSummary,
      fs,
      root: ROOT,
      now: () => Date.parse('2026-12-06T21:22:00Z'),
    },
  })

  await handlers.onNotNow()

  const saved = JSON.parse(files.get(norm(firstRunPath(ROOT))) ?? '{}') as { declined?: string }
  expect(saved).toEqual({ declined: '2026-12-06T21:22:00.000Z' })
  expect(await readFirstRunDecline(fs, ROOT)).toBe(true)
  expect((await readPaneState(engine)).firstRun).toBeNull()
  expect(invalidated()).toBeGreaterThan(0)
})

test('12: Review runs batch 0 in order, classify limited to 25, then asks for the rest', async () => {
  const files = new Map<string, string>()
  const fs = memFs(files)
  const calls: { stage: string; limit?: number }[] = []
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, {
    store: lists([], []),
    log: async () => {},
    firstRun: {
      review: async (stage, flags) => {
        calls.push({ stage, limit: flags.limit })
        if (stage === 'classify') {
          const done = Array.from({ length: 25 }, (_, i) => ({
            key: `done-${i}/n.md`,
            dir: `done-${i}`,
            file: 'n.md',
            stage: 'classify',
            status: 'done',
            attempts: 1,
            lastError: null,
            created: 't',
            updated: 't',
          }))
          const left = Array.from({ length: 5 }, (_, i) => ({
            key: `left-${i % 2}/m${i}.md`,
            dir: `left-${i % 2}`,
            file: `m${i}.md`,
            stage: 'scan',
            status: 'done',
            attempts: 1,
            lastError: null,
            created: 't',
            updated: 't',
          }))
          await fs.write(manifestPath(ROOT), [...done, ...left].map(item => JSON.stringify(item)).join('\n') + '\n')
        }
        return {} as ReviewSummary
      },
      fs,
      root: ROOT,
      now: () => NOW.getTime(),
    },
  })

  await handlers.onReview()

  expect(calls.map(call => call.stage)).toEqual(['scan', 'fetch', 'classify', 'offers'])
  expect(calls[2]?.limit).toBe(25)
  expect(calls[0]?.limit).toBeUndefined()
  expect((await readPaneState(engine)).firstRun).toEqual({ notes: 5, projects: 2 })
})

// CMem-only (step 7.1): the script runs only through the injected runner.

const ONLY_PATH = `${ROOT}/cmem-only.json`

/** A runner that records its args and answers with what `answer` gives. */
function fakeRunner(answer: (args: string[]) => { exitCode: number; stdout: string; stderr?: string }) {
  const calls: string[][] = []
  return { calls, run: async (args: string[]) => (calls.push(args), answer(args)) }
}

async function onlyModel(fs: FileSystem, over: Record<string, unknown> = {}) {
  return buildPaneModel({
    store: lists([], []),
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    now: NOW,
    cmemOnlyFile: { fs, root: ROOT },
    ...over,
  })
}

test('13: the CMem-only status part: auto memory on, on since its day, day 7, a bad file', async () => {
  const fs = memFs(new Map())
  expect((await onlyModel(fs)).status.cmemOnly).toBeNull()

  await fs.write(ONLY_PATH, JSON.stringify({ state: 'on', backup: 't1', started: '2026-12-06T09:00:00', outcome: null }))
  expect((await onlyModel(fs)).status.cmemOnly).toEqual({ since: '6 Dec', day: 1, trialDays: 7, kept: false })

  await fs.write(ONLY_PATH, JSON.stringify({ state: 'on', backup: 't1', started: '2026-11-30T23:50:00', outcome: null }))
  expect((await onlyModel(fs)).status.cmemOnly).toEqual({ since: '30 Nov', day: 7, trialDays: 7, kept: false })

  await fs.write(ONLY_PATH, JSON.stringify({ state: 'off', backup: 't1', started: '2026-11-30T09:00:00', outcome: 'restored' }))
  expect((await onlyModel(fs)).status.cmemOnly).toBeNull()

  await fs.write(ONLY_PATH, '{ not json')
  expect((await onlyModel(fs)).status.cmemOnly).toBeNull()

  // Without the file's deps the pane has no CMem-only part or line.
  const without = await buildPaneModel({ store: lists([], []), settings: SETTINGS, key: NOT_SET, events: [], now: NOW })
  expect(without.status.cmemOnly).toBeUndefined()
  expect(without.cmemOnly).toBeUndefined()
})

test('14: Turn on CMem-only asks with the counts, then Turn on runs the script with on', async () => {
  const fs = memFs(new Map())
  const { engine, toasts } = fakeEngine()
  const runner = fakeRunner(args =>
    args[0] === 'status'
      ? {
          exitCode: 0,
          stdout: `CMem-only: off (never turned on)\nnotes counted: 12\nprojects counted: 3\nbackups go to: ${ROOT}/backup\n`,
        }
      : { exitCode: 0, stdout: 'Backed up 12 files from 3 projects\n' },
  )
  const handlers = paneHandlers(engine, { store: lists([], []), log: async () => {}, cmemOnly: { run: runner.run, fs, root: ROOT } })

  await handlers.onCmemOnlyAsk()
  const asked = await readPaneState(engine)
  expect(asked.cmemOnlyAsk).toEqual({ notes: 12, projects: 3, folder: `${ROOT}/backup` })
  expect((await onlyModel(fs, asked)).cmemOnly?.confirm).toEqual({ notes: 12, projects: 3, folder: `${ROOT}/backup` })
  expect(runner.calls).toEqual([['status']])

  await handlers.onCmemOnlyOn()
  expect(runner.calls).toEqual([['status'], ['on']])
  expect((await readPaneState(engine)).cmemOnlyAsk).toBeNull()
  expect(toasts).toContain('CMem-only is on. It applies to new sessions.')

  // Cancel closes the question and runs nothing.
  await handlers.onCmemOnlyAsk()
  await handlers.onCmemOnlyCancel()
  expect((await readPaneState(engine)).cmemOnlyAsk).toBeNull()
  expect(runner.calls).toEqual([['status'], ['on'], ['status']])
})

test('15: a failed on shows the file and reason until the next try', async () => {
  const fs = memFs(new Map())
  const { engine } = fakeEngine()
  let fail = true
  const runner = fakeRunner(() =>
    fail
      ? {
          exitCode: 1,
          stdout: "Backing up...\nCMem-only failed: projects/p1/memory/a.md: the copy's SHA-256 does not match the original. Nothing was switched.\n",
        }
      : { exitCode: 0, stdout: 'ok\n' },
  )
  const handlers = paneHandlers(engine, { store: lists([], []), log: async () => {}, cmemOnly: { run: runner.run, fs, root: ROOT } })

  await handlers.onCmemOnlyOn()
  const failed = 'CMem-only failed: projects/p1/memory/a.md: the copy\'s SHA-256 does not match the original; nothing was switched'
  expect((await readPaneState(engine)).cmemOnlyNotice).toEqual({ text: failed })
  expect((await onlyModel(fs, await readPaneState(engine))).cmemOnly?.notice).toEqual({ text: failed })

  fail = false
  await handlers.onCmemOnlyOn()
  expect((await readPaneState(engine)).cmemOnlyNotice).toBeNull()
})

test('16: Restore runs off and shows the command that works outside the pane', async () => {
  const fs = memFs(new Map())
  await fs.write(ONLY_PATH, JSON.stringify({ state: 'on', backup: '20261206-090000', started: '2026-12-06T09:00:00', outcome: null }))
  const { engine } = fakeEngine()
  const runner = fakeRunner(() => ({ exitCode: 0, stdout: 'Restored 12 files\n' }))
  const handlers = paneHandlers(engine, { store: lists([], []), log: async () => {}, cmemOnly: { run: runner.run, fs, root: ROOT } })

  await handlers.onCmemOnlyRestore()

  expect(runner.calls).toEqual([['off']])
  expect((await readPaneState(engine)).cmemOnlyNotice).toEqual({
    text: 'Auto memory is back on in new sessions. The same from a terminal:',
    command: `node "${ROOT}/backup/20261206-090000/restore.mjs" off`,
  })

  await handlers.onCmemOnlyKeep()
  expect(runner.calls).toEqual([['off'], ['keep']])
})
