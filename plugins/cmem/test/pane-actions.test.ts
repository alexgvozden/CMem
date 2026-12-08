import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { buildPaneModel, EMPTY_WORDS_TOAST, errorHelp, paneHandlers, readPaneState, retryClashFixes, setFirstRunOffer, whenWords } from '../src/pane-actions'
import { broadKeptPath } from '../src/broad'
import { patternFromWords } from '../src/match'
import type { NoteRemoveDeps, PaneActionDeps, PaneActionStore, PaneEvent, PaneEventLine } from '../src/pane-actions'
import { firstRunPath, manifestPath, readFirstRunDecline, sha256Hex } from '../src/review'
import type { ReviewSummary } from '../src/review'
import { offersPath, projectRulesPath, storeRoot, userRulesPath } from '../src/paths'
import { openStore } from '../src/store'
import type { FileSystem, RuleQuery } from '../src/store'
import type { Offer, Rule } from '../types'
import { maskKeys } from '../src/key'
import type { PaneDetail } from '../src/pane'

/** A detail line as one string: `Label: text`, the text alone without a label, '' for a blank row. */
function flat(line: string | PaneDetail): string {
  if (typeof line === 'string') return line
  return line.label ? `${line.label}: ${line.text}` : line.text
}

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
  // The key is the error's Activity row, which a press on the header opens.
  expect(failed.status.lastError).toEqual({
    text: 'openrouter.ai did not answer.',
    time: '21:07',
    key: '2026-12-06T21:07:00-1',
  })

  const off = await buildPaneModel({
    store: lists([], []),
    settings: { shadow: false, classifier: 'off' },
    key: { status: 'set', source: 'env', key: 'k' },
    events,
    now: NOW,
  })
  expect(off.status.classifier).toBe('off')
})

test('an error row shows what happened, the cause and what to do, and stays when older than the newest twenty', async () => {
  const detail = 'waited 15 s; a/one and b/two gave no answer; request 3 k chars'
  const events: PaneEventLine[] = [
    { ts: '2026-12-06T21:07:00', type: 'classify_timeout', detail },
    ...Array.from({ length: 25 }, (_, i): PaneEventLine => ({
      ts: `2026-12-06T21:${String(10 + i).padStart(2, '0')}:00`,
      type: 'rule_injected',
      ruleIds: [],
    })),
  ]
  const model = await buildPaneModel({
    store: lists([], []),
    settings: SETTINGS,
    key: { status: 'set', source: 'env', key: 'k' },
    events,
    now: NOW,
    pluginRoot: String.raw`C:\plugins\cmem`,
  })
  expect(model.status.lastError?.key).toBe('2026-12-06T21:07:00-0')
  expect(model.activity).toHaveLength(21)
  const row = model.activity.find(line => line.key === model.status.lastError?.key)!
  expect(row.verb).toBe('missed')
  expect(row.help).toEqual([
    `What happened: ${detail}`,
    'Cause: both models were slow to answer.',
    'What to do: nothing to fix on your side; use Try again.',
  ])

  expect(errorHelp('http_401', String.raw`C:\plugins\cmem`)).toEqual([
    'Cause: OpenRouter refused the key.',
    'What to do: set it again: run powershell -NoProfile -ExecutionPolicy Bypass -File C:/plugins/cmem/scripts/cmem-key.ps1 set in your own terminal, not in the chat (pwsh -File on macOS or Linux), then Try again.',
  ])
  expect(errorHelp('http_402')[1]).toBe('What to do: add credit at openrouter.ai/settings/credits, then Try again.')
  expect(errorHelp('http_429')[1]).toBe('What to do: nothing; CMem tries again with your next prompt.')
  expect(errorHelp('no_endpoints')[0]).toBe("Cause: no provider meets CMem's privacy settings for this model right now.")
  expect(errorHelp('network')[1]).toBe('What to do: check the connection, then Try again.')
  expect(errorHelp('bad_json')).toEqual(['Cause: the model answered in a broken form.', 'What to do: Try again.'])
  expect(errorHelp('no_key')[1]).toContain('What to do: run powershell -NoProfile -ExecutionPolicy Bypass -File <plugin root>/scripts/cmem-key.ps1 set')
  // The help never carries the key.
  expect(JSON.stringify(model)).not.toContain('"k"')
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

  // Each row has a key of its time and place in the log, and detail lines for the Details block.
  const refused = model.activity.find(line => line.verb === 'refused')!
  expect(refused.key).toBe('2026-12-06T21:22:00-3')
  // Step 8.21: labelled lines, the rule in a block of its own after a blank row.
  expect(refused.details.map(flat)).toEqual([
    'When: 2026-12-06 21:22:00 · earlier chat',
    "Trigger: Claude's tool call",
    'CMem did: refused the call',
    'Told Claude: CMem rule r-1: Run tests on CI.',
    '',
    'Rule: Run tests on CI',
    'yours, every project · added to your prompt when it applies · fired 0 times',
  ])
  const saved = model.activity.find(line => line.verb === 'saved')!
  expect(saved.key).toBe('2026-12-06T21:18:00-0')
  expect(saved.details.map(flat)).toEqual([
    'When: 2026-12-06 21:18:00 · earlier chat',
    'Trigger: your prompt',
    'Heard in: "excerpt for o-1"',
    'Offer: Use pnpm.',
    'CMem did: saved it as rule r-1',
    '',
    'Rule: Run tests on CI',
    'yours, every project · added to your prompt when it applies · fired 0 times',
  ])
  expect(new Set(model.activity.map(line => line.key)).size).toBe(model.activity.length)
  // Older events hold no tool, command, words or prompt, so no such lines.
  const added = model.activity.find(line => line.verb === 'added')!
  expect(added.details.map(flat).some(line => line.startsWith('Matched:') || line.startsWith('Prompt:'))).toBe(false)
  expect(refused.details.map(flat).some(line => line.startsWith('Command:'))).toBe(false)
})

test('activity details show what triggered a row: Heard in, Tool, Command and Matched', async () => {
  const fake = 'sk-or-v1-' + 'a'.repeat(40)
  const events: PaneEventLine[] = [
    { ts: '2026-12-06T21:20:00', type: 'offer_shown', offerId: 'o-1' },
    { ts: '2026-12-06T21:22:00', type: 'rule_denied', ruleId: 'r-1', tool: 'Bash', command: `pnpm test --token ${fake}` },
    { ts: '2026-12-06T21:23:00', type: 'rule_injected', ruleIds: ['r-1'], words: ['deploy', 'tests'] },
  ]
  const model = await buildPaneModel({
    store: lists([offer({ id: 'o-1', draft: { text: 'Use pnpm.' } })], [rule({ id: 'r-1', text: 'Run tests on CI' })]),
    settings: SETTINGS,
    key: NOT_SET,
    events,
    now: NOW,
  })

  const offered = model.activity.find(line => line.verb === 'offered')!
  expect(offered.details.map(flat)).toEqual([
    'When: 2026-12-06 21:20:00 · earlier chat',
    'Trigger: your prompt',
    'Heard in: "excerpt for o-1"',
    'CMem did: offered to save a rule',
    'Offer: Use pnpm.',
  ])
  const refused = model.activity.find(line => line.verb === 'refused')!
  expect(refused.details.map(flat)[1]).toBe("Trigger: Claude's tool call: Bash")
  expect(refused.details.map(flat)[2]?.startsWith('Command: pnpm test --token ')).toBe(true)
  expect(JSON.stringify(refused.details)).not.toContain(fake)
  const added = model.activity.find(line => line.verb === 'added')!
  expect(added.details.map(flat).slice(1, 4)).toEqual([
    'Trigger: your prompt',
    'Matched: deploy, tests',
    'CMem did: added 1 rule to your prompt under "CMem rules for this request"',
  ])
})

test('an added row with a prompt excerpt shows it quoted and masked, then one block per rule (step 8.21)', async () => {
  const fake = 'sk-or-v1-' + 'b'.repeat(40)
  const model = await buildPaneModel({
    store: lists(
      [],
      [
        rule({ id: 'r-push', text: 'Run the demo tests before a push.', instead: 'Run pnpm test first.', when: { words: ['push'] } }),
        rule({ id: 'r-hard', text: 'Never push to the demo main branch.', hard: true, when: { words: ['push'] } }),
      ],
    ),
    settings: SETTINGS,
    key: NOT_SET,
    events: [
      {
        ts: '2026-12-06T21:20:00',
        type: 'rule_injected',
        ruleIds: ['r-push', 'r-hard'],
        words: ['push'],
        prompt: `please   push the demo app with ${fake}`,
      },
    ],
    now: NOW,
  })
  const [row] = model.activity
  expect(row?.details.map(flat)).toEqual([
    'When: 2026-12-06 21:20:00 · earlier chat',
    'Trigger: your prompt',
    `Prompt: "please push the demo app with ${maskKeys(fake)}"`,
    'Matched: push',
    'CMem did: added 2 rules to your prompt under "CMem rules for this request"',
    '',
    'Rule 1: Run the demo tests before a push.',
    'Do instead: Run pnpm test first.',
    'matched push · yours, every project · added to your prompt when it applies · fired 0 times',
    'Listens for: Prompts that mention push',
    '',
    'Rule 2: Never push to the demo main branch.',
    'matched push · yours, every project · blocks a tool call that breaks it · fired 0 times',
    'Listens for: Prompts that mention push',
  ])
  expect(JSON.stringify(row?.details)).not.toContain(fake)
  // The rule's text is bold, the facts under it dim, the blank rows unlabelled.
  const details = (row?.details ?? []) as PaneDetail[]
  expect(details.find(line => line.label === 'Rule 1')?.tone).toBe('bold')
  expect(details.filter(line => line.tone === 'dim')).toHaveLength(4)
  expect(details.filter(line => line.text === '').every(line => line.label === undefined)).toBe(true)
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

test('Save as blocking writes the rule as hard with its when', async () => {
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

test('Block if broken previews the dry match and saves nothing until Save as blocking', async () => {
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

test('8.20: the top line says Saving… while a Save runs and nothing once it ends', async () => {
  let release = (): void => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const store: PaneActionStore = {
    listOffers: async () => [offer({ id: 'o-1' })],
    addRule: async () => {
      await gate
      return rule({ id: 'r-new' })
    },
    removeOffer: async () => true,
    listRules: async () => [],
    updateRule: async () => undefined,
    retireRule: async () => undefined,
  }
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: collect().log })

  const saving = handlers.onSave('o-1')
  await Promise.resolve()
  await Promise.resolve()
  const during = await readPaneState(engine)
  expect(during.busy).toBe('Saving…')
  const model = await buildPaneModel({ store, settings: SETTINGS, key: NOT_SET, events: [], now: NOW, busy: during.busy })
  expect(model.status.busy).toBe('Saving…')

  release()
  await saving
  expect((await readPaneState(engine)).busy).toBeNull()
})

test('8.20: the busy word goes also when the action fails', async () => {
  const store: PaneActionStore = {
    listOffers: async () => [offer({ id: 'o-1' })],
    addRule: async () => {
      throw new Error('disk full')
    },
    removeOffer: async () => true,
    listRules: async () => [],
    updateRule: async () => undefined,
    retireRule: async () => undefined,
  }
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store, log: collect().log })

  await handlers.onSave('o-1')
  await handlers.onDismiss('o-1', 'not_rule')
  expect((await readPaneState(engine)).busy).toBeNull()
})

test('rules: Edit updates the text, Block if broken refuses a rule with no tool condition, Retire retires', async () => {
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
  // Step 8.7: the edit and the retirement are logged; the refused Block if broken is not.
  expect(log.events).toEqual([
    { type: 'rule_edited', ruleId: 'r-1', change: 'text' },
    { type: 'rule_retired', ruleId: 'r-1' },
  ])
})

// Step 8.7: Rules-tab changes are logged, by id and never with the text.

test('8.7: Edit, Block if broken, Stop blocking and Retire each log their event once', async () => {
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

test('Block if broken on a rule with a tool condition sets it hard', async () => {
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

  await handlers.onKeepRule('o-1')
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

test('6: Keep both on a note clash that names no rule removes the offer and changes no rule', async () => {
  const files = new Map<string, string>()
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-ci' })]))
  files.set(norm(offersPath(ROOT)), JSON.stringify([offer({ id: 'o-note', kind: 'clash', note: 'memory/testing.md' })]))
  const store = openStore({ fs: memFs(files), root: ROOT })
  const log = collect()
  const { engine } = fakeEngine()

  await paneHandlers(engine, { store, log: log.log }).onKeepBoth('o-note')

  expect(readJson<Rule[]>(files, userRulesPath(ROOT)).map(item => item.id)).toEqual(['r-ci'])
  expect(readJson<Offer[]>(files, offersPath(ROOT))).toHaveLength(0)
  expect(log.events).toEqual([{ type: 'offer_dismissed', offerId: 'o-note' }])
})

// The four note-clash buttons: Both apply, Use the note, Merge, Keep the rule.

const NOTE = '/home/user/.claude/projects/my-app/memory/testing.md'
const NOTE_TEXT = 'Run unit tests locally before a push.'

/** A rule, a note on disk and a clash offer between them, with the note deps the handlers read. */
function noteClash(old: Partial<Rule> = {}) {
  const files = new Map<string, string>()
  files.set(norm(NOTE), NOTE_TEXT)
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([rule({ id: 'r-ci', text: 'Run tests on CI, not locally', ...old })]))
  files.set(
    norm(offersPath(ROOT)),
    JSON.stringify([
      offer({ id: 'o-4', kind: 'clash', updates: 'r-ci', note: NOTE, draft: { text: 'Run unit tests locally' } }),
    ]),
  )
  const fs = memFs(files)
  const store = openStore({ fs, root: ROOT })
  const log = collect()
  const { engine, toasts } = fakeEngine()
  const notes = {
    check: { fs, root: ROOT, now: () => NOW },
    fs,
    root: ROOT,
    onlyRoot: ROOT,
    readEvents: async () => [],
    now: () => NOW,
  } as unknown as NoteRemoveDeps
  const handlers = paneHandlers(engine, { store, log: log.log, notes })
  const rules = (): Rule[] => readJson<Rule[]>(files, userRulesPath(ROOT))
  const offers = (): Offer[] => readJson<Offer[]>(files, offersPath(ROOT))
  return { handlers, rules, offers, log, toasts, store, engine }
}

/** The clash result the pane draws now, from its state and the rule files. */
async function clashResultNow(clash: ReturnType<typeof noteClash>) {
  const state = await readPaneState(clash.engine)
  const model = await buildPaneModel({
    store: clash.store,
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    now: NOW,
    clashResult: state.clashResult,
  })
  return { state: state.clashResult, shown: model.clashResult }
}

test('8.14: each clash choice leaves its rule for the pane to show with Edit', async () => {
  const both = noteClash()
  await both.handlers.onBothApply('o-4')
  expect((await clashResultNow(both)).shown).toEqual({ choice: 'both', ruleId: 'r-o-4', text: 'Run unit tests locally' })

  const note = noteClash()
  await note.handlers.onUseNote('o-4')
  expect((await clashResultNow(note)).shown).toEqual({ choice: 'note', ruleId: 'r-o-4', text: 'Run unit tests locally' })

  const merge = noteClash()
  await merge.handlers.onMerge('o-4', 'Run unit tests locally; the full suite runs on CI')
  expect((await clashResultNow(merge)).shown).toEqual({
    choice: 'merge',
    ruleId: 'r-o-4',
    text: 'Run unit tests locally; the full suite runs on CI',
  })

  const keep = noteClash()
  await keep.handlers.onKeepRule('o-4')
  expect((await clashResultNow(keep)).shown).toEqual({ choice: 'keep', ruleId: 'r-ci', text: 'Run tests on CI, not locally' })
})

test('8.14: an edit from the clash result changes that rule; Done clears the result', async () => {
  const clash = noteClash()
  await clash.handlers.onBothApply('o-4')
  expect(await clash.handlers.onRuleEdit('r-o-4', 'Run unit tests locally before each push')).toBe(true)
  expect(clash.rules().find(item => item.id === 'r-o-4')?.text).toBe('Run unit tests locally before each push')
  expect(clash.rules().find(item => item.id === 'r-ci')?.text).toBe('Run tests on CI, not locally')
  expect((await clashResultNow(clash)).shown?.text).toBe('Run unit tests locally before each push')

  expect(await clash.handlers.onClashResultDone()).toBe(true)
  const done = await clashResultNow(clash)
  expect(done.state).toBeNull()
  expect(done.shown).toBeUndefined()
})

test('8.14: a refused choice and a Keep the rule that only drops the offer leave no result', async () => {
  const merge = noteClash()
  await merge.handlers.onMerge('o-4', '   ')
  expect((await clashResultNow(merge)).state).toBeNull()

  const linked = noteClash({ source: 'auto-memory', sourceRef: '/home/user/.claude/projects/my-app/memory/ci.md' })
  await linked.handlers.onKeepRule('o-4')
  expect((await clashResultNow(linked)).state).toBeNull()
})

test('Both apply keeps the old rule and adds the note rule with the note hash', async () => {
  const { handlers, rules, offers, log } = noteClash()
  expect(await handlers.onBothApply('o-4')).toBe(true)

  const list = rules()
  expect(list.map(item => [item.id, item.status])).toEqual([
    ['r-ci', 'active'],
    ['r-o-4', 'active'],
  ])
  expect(list[1]?.text).toBe('Run unit tests locally')
  expect(list[1]?.sourceRef).toBe(NOTE)
  expect(list[1]?.noteHash).toBe(sha256Hex(NOTE_TEXT))
  expect(offers()).toHaveLength(0)
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-4', ruleId: 'r-o-4' }])
})

test('Both apply marks an old rule from the same note as settled too', async () => {
  const { handlers, rules } = noteClash({ source: 'auto-memory', sourceRef: NOTE })
  await handlers.onBothApply('o-4')
  expect(rules()[0]?.noteHash).toBe(sha256Hex(NOTE_TEXT))
  expect(rules()[0]?.status).toBe('active')
})

test('Use the note replaces the rule with the note rule and its hash', async () => {
  const { handlers, rules, offers } = noteClash()
  expect(await handlers.onUseNote('o-4')).toBe(true)

  const list = rules()
  expect(list.map(item => [item.id, item.status])).toEqual([
    ['r-ci', 'retired'],
    ['r-o-4', 'active'],
  ])
  expect(list[1]?.supersedes).toBe('r-ci')
  expect(list[1]?.noteHash).toBe(sha256Hex(NOTE_TEXT))
  expect(offers()).toHaveLength(0)
})

test('Merge replaces the rule with the merged text; an empty merge is refused', async () => {
  const { handlers, rules, offers, toasts } = noteClash()
  expect(await handlers.onMerge('o-4', '   ')).toBe(false)
  expect(toasts).toEqual(['A rule needs some text.'])
  expect(rules()).toHaveLength(1)

  expect(await handlers.onMerge('o-4', ' Run unit tests locally; the full suite runs on CI ')).toBe(true)
  const list = rules()
  expect(list[0]?.status).toBe('retired')
  expect(list[1]?.text).toBe('Run unit tests locally; the full suite runs on CI')
  expect(list[1]?.noteHash).toBe(sha256Hex(NOTE_TEXT))
  expect(offers()).toHaveLength(0)
})

test('Keep the rule links the note to the rule and leaves its text', async () => {
  const { handlers, rules, offers, log } = noteClash()
  expect(await handlers.onKeepRule('o-4')).toBe(true)

  const list = rules()
  expect(list).toHaveLength(1)
  expect(list[0]?.text).toBe('Run tests on CI, not locally')
  expect(list[0]?.source).toBe('auto-memory')
  expect(list[0]?.sourceRef).toBe(NOTE)
  expect(list[0]?.noteHash).toBe(sha256Hex(NOTE_TEXT))
  expect(offers()).toHaveLength(0)
  expect(log.events).toEqual([{ type: 'offer_accepted', offerId: 'o-4', ruleId: 'r-ci' }])
})

test('Keep the rule on a rule linked to another note keeps that link and drops the offer', async () => {
  const other = '/home/user/.claude/projects/my-app/memory/ci.md'
  const { handlers, rules, offers, log, toasts } = noteClash({ source: 'auto-memory', sourceRef: other })
  expect(await handlers.onKeepRule('o-4')).toBe(true)

  expect(toasts).toEqual(['This rule is already linked to another note; the note stays as it is.'])
  expect(rules()[0]?.sourceRef).toBe(other)
  expect(rules()[0]?.noteHash).toBeUndefined()
  expect(offers()).toHaveLength(0)
  expect(log.events).toEqual([{ type: 'offer_dismissed', offerId: 'o-4' }])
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


// 8.16: a clash's suggested fix, asked once in the background and cached.

const CLASH_NOTE = '/home/user/.claude/projects/demo/memory/build.md'
const CLASH_BODY = 'Build with the fast profile.\n\nIt saves a minute on each run.'

/** A note clash with a rule, the note on disk, and the model deps; `id` keeps each test's session state apart. */
function resolveSetup(id: string, ruleText = 'Build with the full profile') {
  const files = new Map<string, string>()
  files.set(norm(CLASH_NOTE), `---\nname: build\ntype: feedback\n---\n${CLASH_BODY}\n`)
  const fs = memFs(files)
  const offers = [offer({ id, kind: 'clash', updates: 'r-build', note: CLASH_NOTE, draft: { text: 'Build fast' } })]
  const store = lists(offers, [rule({ id: 'r-build', text: ruleText })])
  return { files, fs, store }
}

function fakeResolver(reply: () => Promise<{ isAnswered: true; text: string } | { isAnswered: false; reason: string }>) {
  let calls = 0
  let redraws = 0
  let wake: () => void = () => {}
  const redrawn = new Promise<void>(resolve => (wake = resolve))
  const resolve = {
    complete: async () => {
      calls += 1
      return reply()
    },
    onResolved: () => {
      redraws += 1
      wake()
    },
  }
  return {
    resolve,
    calls: () => calls,
    redraws: () => redraws,
    redrawn: () => redrawn,
  }
}

const RESOLVED_ANSWER = JSON.stringify({
  note_quote: 'fast profile',
  rule_quote: 'full profile',
  why: 'The note and the rule pick different profiles.',
  proposed_rule: 'Build with the fast profile locally and the full profile on CI',
})

async function clashModel(setup: ReturnType<typeof resolveSetup>, resolve?: ReturnType<typeof fakeResolver>['resolve']) {
  const model = await buildPaneModel({
    store: setup.store,
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    now: NOW,
    notes: { fs: setup.fs, root: ROOT, now: () => NOW },
    ...(resolve === undefined ? {} : { resolve }),
  })
  return model.offers[0]!
}

test('8.16: a clash with a rule is loading, then ready once Claude answers; the answer is cached', async () => {
  const setup = resolveSetup('o-res-1')
  let answer: (text: string) => void = () => {}
  const fake = fakeResolver(() => new Promise(resolve => (answer = text => resolve({ isAnswered: true, text }))))

  const first = await clashModel(setup, fake.resolve)
  expect(first.note?.text).toBe(CLASH_BODY)
  expect(first.resolution).toEqual({ state: 'loading' })
  // A redraw while it is asked does not ask again.
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual({ state: 'loading' })
  expect(fake.calls()).toBe(1)

  answer(RESOLVED_ANSWER)
  await fake.redrawn()
  expect(fake.redraws()).toBe(1)
  const ready = {
    state: 'ready',
    noteQuote: 'fast profile',
    ruleQuote: 'full profile',
    why: 'The note and the rule pick different profiles.',
    text: 'Build with the fast profile locally and the full profile on CI',
  }
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual(ready)
  const cached = readJson<{ noteHash: string; ruleText: string }>(setup.files, `${ROOT}/review/resolutions/o-res-1.json`)
  expect(cached.noteHash).toBe(sha256Hex(CLASH_BODY))
  expect(cached.ruleText).toBe('Build with the full profile')
  expect(fake.calls()).toBe(1)
})

test('8.16: a cached answer is used without asking; a changed rule text asks again', async () => {
  const setup = resolveSetup('o-res-2')
  setup.files.set(
    norm(`${ROOT}/review/resolutions/o-res-2.json`),
    JSON.stringify({
      noteHash: sha256Hex(CLASH_BODY),
      ruleText: 'Build with the full profile',
      answer: { why: 'Cached why.', text: 'Cached rule' },
      created: '2026-12-06T10:00:00Z',
    }),
  )
  const fake = fakeResolver(async () => ({ isAnswered: true, text: RESOLVED_ANSWER }))
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual({ state: 'ready', why: 'Cached why.', text: 'Cached rule' })
  expect(fake.calls()).toBe(0)
  // Without the model deps the cached answer still shows.
  expect((await clashModel(setup)).resolution).toEqual({ state: 'ready', why: 'Cached why.', text: 'Cached rule' })

  const changed = resolveSetup('o-res-2', 'Build with the full profile, always')
  changed.files.set(norm(`${ROOT}/review/resolutions/o-res-2.json`), setup.files.get(norm(`${ROOT}/review/resolutions/o-res-2.json`))!)
  expect((await clashModel(changed, fake.resolve)).resolution).toEqual({ state: 'loading' })
  await fake.redrawn()
  expect(fake.calls()).toBe(1)
})

test('8.16: a timed-out ask is tried once more, then shows failed with its reason and is not asked again', async () => {
  const setup = resolveSetup('o-res-3')
  const fake = fakeResolver(async () => ({ isAnswered: false, reason: 'aborted' }))
  expect((await clashModel(setup)).resolution).toBe(undefined)
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual({ state: 'loading' })
  await fake.redrawn()
  expect(fake.redraws()).toBe(1)
  expect(fake.calls()).toBe(2)
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual({ state: 'failed', reason: 'timed out' })
  expect(fake.calls()).toBe(2)
  expect(setup.files.has(norm(`${ROOT}/review/resolutions/o-res-3.json`))).toBe(false)
})

test('8.16: another failure is asked once; /cmem (retryClashFixes) asks it again', async () => {
  const setup = resolveSetup('o-res-5')
  let reply: { isAnswered: true; text: string } | { isAnswered: false; reason: string } = { isAnswered: false, reason: 'empty-reply' }
  const fake = fakeResolver(async () => reply)
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual({ state: 'loading' })
  await fake.redrawn()
  expect(fake.calls()).toBe(1)
  expect((await clashModel(setup, fake.resolve)).resolution).toEqual({ state: 'failed', reason: 'empty answer' })

  retryClashFixes()
  reply = { isAnswered: true, text: RESOLVED_ANSWER }
  const again = fakeResolver(async () => reply)
  expect((await clashModel(setup, again.resolve)).resolution).toEqual({ state: 'loading' })
  await again.redrawn()
  expect(again.calls()).toBe(1)
  expect((await clashModel(setup, again.resolve)).resolution?.state).toBe('ready')
})

test('8.16: clash asks run through the background runner, one at a time', async () => {
  const files = new Map<string, string>()
  files.set(norm(CLASH_NOTE), `---\nname: build\ntype: feedback\n---\n${CLASH_BODY}\n`)
  const fs = memFs(files)
  const store = lists(
    [
      offer({ id: 'o-res-6', kind: 'clash', updates: 'r-a', note: CLASH_NOTE, draft: { text: 'Build fast' } }),
      offer({ id: 'o-res-7', kind: 'clash', updates: 'r-b', note: CLASH_NOTE, draft: { text: 'Build fast' } }),
    ],
    [rule({ id: 'r-a', text: 'Build with the full profile' }), rule({ id: 'r-b', text: 'Build with the slow profile' })],
  )
  const runs: Array<() => Promise<void>> = []
  let inFlight = 0
  let most = 0
  const answers: Array<() => void> = []
  const resolve = {
    complete: async () => {
      inFlight += 1
      most = Math.max(most, inFlight)
      await new Promise<void>(r => answers.push(r))
      inFlight -= 1
      return { isAnswered: true as const, text: RESOLVED_ANSWER }
    },
    onResolved: () => {},
    background: (job: () => Promise<void>) => {
      runs.push(job)
    },
  }
  const model = await buildPaneModel({
    store,
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    now: NOW,
    notes: { fs, root: ROOT, now: () => NOW },
    resolve,
  })
  expect(model.offers.map(o => o.resolution)).toEqual([{ state: 'loading' }, { state: 'loading' }])
  // Nothing is asked inside the draw; one runner drains both asks.
  expect(answers.length).toBe(0)
  expect(runs.length).toBe(1)
  const drained = runs[0]!()
  for (let i = 0; i < 2; i++) {
    for (let t = 0; t < 50 && answers.length <= i; t++) await Promise.resolve()
    expect(answers.length).toBe(i + 1)
    answers[i]!()
  }
  await drained
  expect(most).toBe(1)
})

test('8.16: a two-note clash gets no fix; an unreadable note shows its excerpt', async () => {
  const files = new Map<string, string>()
  const fs = memFs(files)
  const store = lists([offer({ id: 'o-res-4', kind: 'clash', note: CLASH_NOTE })], [])
  const fake = fakeResolver(async () => ({ isAnswered: true, text: RESOLVED_ANSWER }))
  const model = await buildPaneModel({
    store,
    settings: SETTINGS,
    key: NOT_SET,
    events: [],
    now: NOW,
    notes: { fs, root: ROOT, now: () => NOW },
    resolve: fake.resolve,
  })
  const item = model.offers[0]!
  expect(item.noRule).toBe(true)
  expect(item.note?.text).toBe('excerpt for o-res-4')
  expect(item.resolution).toBe(undefined)
  expect(fake.calls()).toBe(0)
})

// Step 8.17: which chat, which rule and why.

test('whenWords lists both the words and the tools, and Every prompt for an always rule', () => {
  expect(whenWords({ words: ['push', 'deploy'] })).toBe('Prompts that mention push, deploy')
  expect(whenWords({ words: ['push', 'deploy'], tools: ['Bash'], match: 'git push' })).toBe(
    'Prompts that mention push, deploy; Bash commands that mention git push',
  )
  expect(whenWords({ tools: ['Bash'], match: 'rm -rf' })).toBe('Bash commands that mention rm -rf')
  expect(whenWords({ always: true })).toBe('Every prompt')
  expect(whenWords({ always: true, tools: ['Edit', 'Write'] })).toBe('Every prompt; Edit and Write calls')
  expect(whenWords({})).toBeUndefined()
})

/** Two chats in one demo project and one line from before sessions were kept. */
const CHAT_EVENTS: PaneEventLine[] = [
  { ts: '2026-12-06T08:00:00', type: 'rule_denied', ruleId: 'r-1' },
  { ts: '2026-12-06T09:14:00', session: 's-other', project: 'demo-app', type: 'rule_denied', ruleId: 'r-1' },
  { ts: '2026-12-06T10:00:00', session: 's-this', project: 'demo-app', type: 'rule_denied', ruleId: 'r-1' },
  { ts: '2026-12-06T10:05:00', session: 's-other', project: 'demo-app', type: 'rule_denied', ruleId: 'r-1' },
  { ts: '2026-12-06T10:06:00', session: 's-this', project: 'demo-app', type: 'rule_denied', ruleId: 'r-1' },
]

test('each Activity row names its chat: this chat, folder and first time, or earlier chat', async () => {
  const model = await buildPaneModel({
    store: lists([], [rule({ id: 'r-1', text: 'Run the demo tests first.' })]),
    settings: SETTINGS,
    key: NOT_SET,
    events: CHAT_EVENTS,
    sessionId: 's-this',
    activityScope: 'all',
    now: NOW,
  })
  expect(model.activity.map(row => `${row.time} ${row.chat?.label} ${row.chat?.current}`)).toEqual([
    '10:06 this chat true',
    '10:05 demo-app 09:14 false',
    '10:00 this chat true',
    '09:14 demo-app 09:14 false',
    '08:00 earlier chat false',
  ])
  expect(model.activityScope).toEqual({ scope: 'all', thisChat: 2, allChats: 5 })
})

test('This chat shows only the current session, the default; All chats shows every chat', async () => {
  const build = (activityScope?: 'this' | 'all') =>
    buildPaneModel({
      store: lists([], [rule({ id: 'r-1', text: 'Run the demo tests first.' })]),
      settings: SETTINGS,
      key: NOT_SET,
      events: CHAT_EVENTS,
      sessionId: 's-this',
      ...(activityScope === undefined ? {} : { activityScope }),
      now: NOW,
    })
  const mine = await build()
  expect(mine.activity.map(row => row.time)).toEqual(['10:06', '10:00'])
  expect(mine.activityScope).toEqual({ scope: 'this', thisChat: 2, allChats: 5 })
  expect((await build('all')).activity).toHaveLength(5)

  // The newest twenty after the filter: this chat's older rows are not pushed out by another chat's.
  const busy: PaneEventLine[] = [
    { ts: '2026-12-06T07:00:00', session: 's-this', project: 'demo-app', type: 'rule_denied', ruleId: 'r-1' },
    ...Array.from({ length: 25 }, (_, i): PaneEventLine => ({
      ts: `2026-12-06T08:${String(i).padStart(2, '0')}:00`,
      session: 's-other',
      project: 'demo-app',
      type: 'rule_denied',
      ruleId: 'r-1',
    })),
  ]
  const filtered = await buildPaneModel({
    store: lists([], [rule({ id: 'r-1' })]),
    settings: SETTINGS,
    key: NOT_SET,
    events: busy,
    sessionId: 's-this',
    now: NOW,
  })
  expect(filtered.activity.map(row => row.time)).toEqual(['07:00'])
  const all = await buildPaneModel({
    store: lists([], [rule({ id: 'r-1' })]),
    settings: SETTINGS,
    key: NOT_SET,
    events: busy,
    sessionId: 's-this',
    activityScope: 'all',
    now: NOW,
  })
  expect(all.activity).toHaveLength(20)
})

test('the switch is kept in the session state and redraws the pane', async () => {
  const { engine, invalidated } = fakeEngine()
  expect((await readPaneState(engine)).activityScope).toBe('this')
  const handlers = paneHandlers(engine, { store: lists([], []) as unknown as PaneActionStore, log: async () => {} })
  await handlers.onActivityScope('all')
  expect((await readPaneState(engine)).activityScope).toBe('all')
  expect(invalidated()).toBeGreaterThan(0)
  await handlers.onActivityScope('this')
  expect((await readPaneState(engine)).activityScope).toBe('this')
})

test('an added row names the matched words, or every prompt, and each rule with the word that brought it in', async () => {
  const rules = [
    rule({ id: 'r-push', text: 'Run the demo tests before a push.', when: { words: ['push'] } }),
    rule({ id: 'r-deploy', text: 'Ask before a deploy to the demo server.', when: { words: ['deploy', 'release'] } }),
    rule({ id: 'r-always', text: 'Answer in short lines.', when: { always: true } }),
  ]
  const model = await buildPaneModel({
    store: lists([], rules),
    settings: SETTINGS,
    key: NOT_SET,
    events: [
      { ts: '2026-12-06T21:10:00', type: 'rule_injected', ruleIds: ['r-always'] },
      { ts: '2026-12-06T21:20:00', type: 'rule_injected', ruleIds: ['r-push', 'r-deploy'], words: ['push', 'deploy'] },
    ],
    now: NOW,
  })
  expect(model.activity.map(row => `${row.verb} ${row.text}`)).toEqual([
    'added 2 rules · matched: push, deploy',
    'added 1 rule · every prompt',
  ])
  const [words, always] = model.activity
  const lines = words!.details.map(flat)
  const push = lines.indexOf('Rule 1: Run the demo tests before a push.')
  expect(push).toBeGreaterThan(0)
  expect(lines[push + 1]?.startsWith('matched push · ')).toBe(true)
  const deploy = lines.indexOf('Rule 2: Ask before a deploy to the demo server.')
  expect(deploy).toBeGreaterThan(push)
  expect(lines[deploy + 1]?.startsWith('matched deploy · ')).toBe(true)
  const one = always!.details.map(flat)
  expect(one).toContain('Matched: every prompt')
  expect(one).toContain('Rule: Answer in short lines.')
  expect(one[one.indexOf('Rule: Answer in short lines.') + 1]?.startsWith('on every prompt · ')).toBe(true)
  expect(one).toContain('Listens for: Every prompt')
})

// Step 8.24: rules with a broad trigger word, and Use, Save words and Keep. Demo rules only.

const BROAD_RULE = rule({
  id: 'r-b',
  text: 'Write the release plan in a table.',
  when: { words: ['plan', 'table'] },
})

test('8.24: the model lists a rule with a broad word and its suggestions; a kept word hides it', async () => {
  const files = new Map<string, string>()
  const fs = memFs(files)
  const deps = {
    store: lists([], [BROAD_RULE, rule({ id: 'r-q', text: 'Keep lint quiet.', when: { words: ['lint'] } })]),
    settings: SETTINGS,
    key: NOT_SET,
    events: [] as PaneEventLine[],
    now: NOW,
    broadKept: { fs, root: ROOT },
  }
  const model = await buildPaneModel(deps)
  expect(model.broad).toEqual([
    {
      id: 'r-b',
      text: 'Write the release plan in a table.',
      words: ['plan', 'table'],
      broad: ['plan'],
      suggestions: [{ label: 'release plan', words: ['release plan', 'table'] }],
    },
  ])

  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store: openStore({ fs, root: ROOT }), log: collect().log, broadKept: { fs, root: ROOT } })
  await handlers.onBroadKeep('r-b', 'plan')
  expect(readJson(files, broadKeptPath(ROOT))).toEqual({ 'r-b': ['plan'] })
  expect((await buildPaneModel(deps)).broad).toBeUndefined()
})

test('8.24: Use writes the picked words and the pattern made from them, and logs the change', async () => {
  const files = new Map<string, string>()
  const old = { ...BROAD_RULE, when: { tools: ['Bash'], words: ['plan', 'table'], match: patternFromWords(['plan', 'table']) } }
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([old]))
  const log = collect()
  const { engine, invalidated } = fakeEngine()
  const handlers = paneHandlers(engine, { store: openStore({ fs: memFs(files), root: ROOT }), log: log.log })

  await handlers.onBroadUse('r-b', ['release plan', 'table'])
  const [saved] = readJson<Rule[]>(files, userRulesPath(ROOT))
  expect(saved?.when).toEqual({ tools: ['Bash'], words: ['release plan', 'table'], match: patternFromWords(['release plan', 'table']) })
  expect(log.events).toEqual([{ type: 'rule_edited', ruleId: 'r-b', change: 'words' }])
  expect(JSON.stringify(log.events)).not.toMatch(/release/)
  expect(invalidated()).toBeGreaterThan(0)
})

test('8.24: Save words takes a comma list and keeps a pattern not made from the words', async () => {
  const files = new Map<string, string>()
  const old = { ...BROAD_RULE, when: { tools: ['Bash'], words: ['plan'], match: 'demo-plan' } }
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([old]))
  const log = collect()
  const { engine } = fakeEngine()
  const handlers = paneHandlers(engine, { store: openStore({ fs: memFs(files), root: ROOT }), log: log.log })

  await handlers.onBroadSaveWords('r-b', ' release plan , roadmap,, Roadmap ')
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.when).toEqual({
    tools: ['Bash'],
    words: ['release plan', 'roadmap'],
    match: 'demo-plan',
  })
  // Its own pattern still fires it, so no words at all is allowed here.
  await handlers.onBroadSaveWords('r-b', ' ')
  expect(readJson<Rule[]>(files, userRulesPath(ROOT))[0]?.when).toEqual({ tools: ['Bash'], match: 'demo-plan' })
  expect(log.events).toEqual([
    { type: 'rule_edited', ruleId: 'r-b', change: 'words' },
    { type: 'rule_edited', ruleId: 'r-b', change: 'words' },
  ])
})

test('8.24: an empty word list is refused when nothing else would fire the rule', async () => {
  const files = new Map<string, string>()
  const fromWords = { ...BROAD_RULE, id: 'r-m', when: { tools: ['Bash'], words: ['plan'], match: patternFromWords(['plan']) } }
  files.set(norm(userRulesPath(ROOT)), JSON.stringify([BROAD_RULE, fromWords]))
  const before = files.get(norm(userRulesPath(ROOT)))
  const log = collect()
  const { engine, toasts } = fakeEngine()
  const handlers = paneHandlers(engine, { store: openStore({ fs: memFs(files), root: ROOT }), log: log.log })

  await handlers.onBroadSaveWords('r-b', ' , ')
  await handlers.onBroadUse('r-b', [])
  // The pattern was made from the words, so it would go with them.
  await handlers.onBroadSaveWords('r-m', '')
  expect(toasts).toEqual([EMPTY_WORDS_TOAST, EMPTY_WORDS_TOAST, EMPTY_WORDS_TOAST])
  expect(EMPTY_WORDS_TOAST).toBe('A rule needs at least one trigger word.')
  expect(files.get(norm(userRulesPath(ROOT)))).toBe(before)
  expect(log.events).toEqual([])
})

test('8.24: Keep falls back to the notes files and does nothing without any', async () => {
  const files = new Map<string, string>()
  const { engine } = fakeEngine()
  const store = openStore({ fs: memFs(files), root: ROOT })
  await paneHandlers(engine, { store, log: collect().log }).onBroadKeep('r-b', 'plan')
  expect(files.has(norm(broadKeptPath(ROOT)))).toBe(false)

  const notes = { fs: memFs(files), root: ROOT } as unknown as NoteRemoveDeps
  await paneHandlers(engine, { store, log: collect().log, notes }).onBroadKeep('r-b', 'Plan')
  expect(readJson(files, broadKeptPath(ROOT))).toEqual({ 'r-b': ['plan'] })
})
