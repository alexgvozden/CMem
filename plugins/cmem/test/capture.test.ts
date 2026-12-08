import { expect, mock, test } from 'claude-code/testing'

import type { CaptureClassifyInput, CaptureDeps, CaptureEvent, CMemSettings, CoverageDeps } from '../src/capture'
import {
  CHECKING_STATUS,
  DEFAULT_SETTINGS,
  HEARD_TOAST,
  capturePrompt,
  checkCoverage,
  coveredKindOf,
  hearsSession,
  missedToast,
  turnWriteOf,
  wordOverlap,
} from '../src/capture'
import type { ClassifyAnswer, ClassifyErrorEvent } from '../src/classify'
import type { KeyState } from '../src/key'
import type { AddOfferInput } from '../src/store'
import type { Offer, OfferCoveredBy, Rule } from '../types'

const KEY_SET: KeyState = { status: 'set', source: 'env', key: 'sk-or-test' }
const NO_KEY: KeyState = { status: 'not set' }

function activeRule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'r1',
    scope: 'user',
    text: 'Use pnpm, never npm.',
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

function answer(over: Partial<ClassifyAnswer> = {}): ClassifyAnswer {
  return {
    is_memory: true,
    kind: 'rule',
    scope: 'user',
    updates: null,
    text: 'Run the tests before every commit.',
    when: { tools: [], match: '', words: [], always: false },
    instead: null,
    ...over,
  }
}

type HarnessOptions = {
  rules?: Rule[]
  project?: string
  settings?: Partial<CMemSettings>
  key?: KeyState
  reply?: ClassifyAnswer | null
  error?: ClassifyErrorEvent
}

function harness(options: HarnessOptions = {}) {
  const events: CaptureEvent[] = []
  const toasts: string[] = []
  const statuses: (string | undefined)[] = []
  const offers: AddOfferInput[] = []
  const classifyCalls: CaptureClassifyInput[] = []
  const rules = options.rules ?? []
  let keyCalls = 0

  const store: CaptureDeps['store'] = {
    async listRules(query) {
      return rules.filter(rule =>
        query.scope === 'user'
          ? rule.scope === 'user'
          : rule.scope === 'project' && rule.project === query.project,
      )
    },
    async addOffer(input) {
      offers.push(input)
      return {
        id: 'o-test',
        kind: input.kind,
        draft: input.draft,
        updates: input.updates ?? null,
        note: null,
        excerpt: input.excerpt ?? '',
        model: input.model ?? '',
        created: '2026-12-06T00:00:00Z',
      }
    },
  }

  const deps: CaptureDeps = {
    store,
    project: options.project,
    settings: { ...DEFAULT_SETTINGS, ...options.settings },
    async key() {
      keyCalls++
      return options.key ?? KEY_SET
    },
    async classify(input) {
      classifyCalls.push(input)
      if (options.error) {
        input.log(options.error)
        return undefined
      }
      if (options.reply === null) return undefined
      return { answer: options.reply ?? answer(), model: 'test/model' }
    },
    log(event) {
      events.push(event)
    },
    toast(text) {
      toasts.push(text)
    },
    status(text) {
      statuses.push(text)
    },
  }

  return { deps, events, toasts, statuses, offers, classifyCalls, keyCalls: () => keyCalls }
}

const PROMPT = 'from now on always run the tests before you commit'

test('a prompt without rule words is skipped before the key or the classifier', async () => {
  const run = harness()
  await capturePrompt({ text: 'the cats are on the windowsill' }, run.deps)

  expect(run.keyCalls()).toBe(0)
  expect(run.classifyCalls).toHaveLength(0)
  expect(run.offers).toHaveLength(0)
  expect(run.events).toEqual([])
})

test('with the classifier off nothing is sent', async () => {
  const run = harness({ settings: { classifier: 'off' } })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.keyCalls()).toBe(0)
  expect(run.classifyCalls).toHaveLength(0)
  expect(run.offers).toHaveLength(0)
})

test('is_memory: true adds one offer of each kind and raises a toast', async () => {
  const cases: [string, ClassifyAnswer][] = [
    ['new', answer()],
    ['update', answer({ kind: 'update', updates: 'r1', text: 'Use yarn, not pnpm.' })],
    ['clash', answer({ kind: 'clash', updates: 'r1', text: 'Use npm in legacy repos.' })],
  ]

  for (const [kind, reply] of cases) {
    const run = harness({ rules: [activeRule()], reply })
    await capturePrompt({ text: PROMPT }, run.deps)

    expect(run.offers).toHaveLength(1)
    expect(run.offers[0]?.kind).toBe(kind)
    expect(run.toasts).toHaveLength(1)
    expect(run.events).toEqual([{ type: 'offer_shown', offerId: 'o-test', model: 'test/model' }])
  }
})

test('an answer with is_memory: false adds nothing', async () => {
  const run = harness({ reply: answer({ is_memory: false }) })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.classifyCalls).toHaveLength(1)
  expect(run.offers).toHaveLength(0)
  expect(run.toasts).toHaveLength(0)
  expect(run.events).toEqual([])
})

test('a restatement of an active rule logs rule_repeated and makes no offer', async () => {
  for (const reply of [
    // The prompt asks for the rule's id in `updates` when the message only restates it.
    answer({ kind: 'rule', updates: 'r1', text: 'Use pnpm, never npm.' }),
    answer({ kind: 'update', updates: 'r1', text: 'use pnpm, never npm.' }),
    // Without the id, the same text after trimming and case still counts.
    answer({ kind: 'rule', updates: null, text: '  use PNPM, never npm. ' }),
  ]) {
    const run = harness({ rules: [activeRule()], reply })
    await capturePrompt({ text: PROMPT }, run.deps)

    expect(run.events).toEqual([{ type: 'rule_repeated', ruleId: 'r1' }])
    expect(run.offers).toHaveLength(0)
    expect(run.toasts).toHaveLength(0)
  }
})

test('an updates id that names no active rule gives a new offer with updates null', async () => {
  const run = harness({ rules: [activeRule()], reply: answer({ kind: 'update', updates: 'r-gone', text: 'Use yarn.' }) })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.offers).toHaveLength(1)
  expect(run.offers[0]?.kind).toBe('new')
  expect(run.offers[0]?.updates).toBe(null)
})

test('the offer keeps the capture-time project, also for a user-scope draft', async () => {
  const run = harness({ project: 'proj-1', reply: answer({ scope: 'user' }) })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.offers[0]?.draft.scope).toBe('user')
  expect(run.offers[0]?.project).toBe('proj-1')
})

test('an answer with empty text adds nothing', async () => {
  const run = harness({ reply: answer({ text: '   ' }) })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.offers).toHaveLength(0)
  expect(run.toasts).toHaveLength(0)
  expect(run.events).toEqual([])
})

test('with no key nothing is sent and the status reads no key', async () => {
  const run = harness({ key: NO_KEY })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.keyCalls()).toBe(1)
  expect(run.classifyCalls).toHaveLength(0)
  expect(run.offers).toHaveLength(0)
  expect(run.statuses).toEqual(['no key'])
})

test('with shadow: true the offer is only logged as would have offered', async () => {
  const run = harness({ settings: { shadow: true } })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.offers).toHaveLength(0)
  expect(run.toasts).toHaveLength(0)
  expect(run.events).toEqual([{ type: 'offer_shown', model: 'test/model', shadow: true, kind: 'new', updates: null }])

  const update = harness({
    settings: { shadow: true },
    rules: [activeRule()],
    reply: answer({ kind: 'update', updates: 'r1', text: 'Use yarn, not pnpm.' }),
  })
  await capturePrompt({ text: PROMPT }, update.deps)
  expect(update.events).toEqual([
    { type: 'offer_shown', model: 'test/model', shadow: true, kind: 'update', updates: 'r1' },
  ])
})

test('a classifier timeout logs one classify_timeout event and adds nothing', async () => {
  const run = harness({ error: { type: 'classify_error', reason: 'timeout' } })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.events).toEqual([{ type: 'classify_timeout' }])
  expect(run.offers).toHaveLength(0)
})

test('another classifier error logs one classify_error event', async () => {
  const run = harness({ error: { type: 'classify_error', reason: 'bad_json' } })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.events).toEqual([{ type: 'classify_error', reason: 'bad_json', detail: undefined }])
  expect(run.offers).toHaveLength(0)
})

/** A harness that also records the missed prompt and each clean check. */
function watched(options: HarnessOptions = {}) {
  const run = harness(options)
  const missed: string[] = []
  let checked = 0
  run.deps.onMissed = text => {
    missed.push(text)
  }
  run.deps.onChecked = () => {
    checked++
  }
  return { ...run, missed, checked: () => checked }
}

test('the status reads checking while the classifier is asked; an offer toasts that CMem heard a rule', async () => {
  const run = watched()
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.statuses).toEqual([CHECKING_STATUS, undefined])
  expect(run.toasts).toEqual([HEARD_TOAST])
  expect(HEARD_TOAST).toBe('CMem heard a rule. Save it in the CMem pane.')
  expect(run.checked()).toBe(1)
  expect(run.missed).toEqual([])
})

test('not a rule clears the status with no toast; a prompt the prefilter drops shows neither', async () => {
  const run = watched({ reply: answer({ is_memory: false }) })
  await capturePrompt({ text: PROMPT }, run.deps)
  expect(run.statuses).toEqual([CHECKING_STATUS, undefined])
  expect(run.toasts).toEqual([])
  expect(run.checked()).toBe(1)

  const dropped = watched()
  await capturePrompt({ text: 'the cats are on the windowsill' }, dropped.deps)
  expect(dropped.statuses).toEqual([])
  expect(dropped.toasts).toEqual([])
})

test('an error clears the status, toasts the short reason and holds the prompt for Try again', async () => {
  const detail = 'waited 15 s; a and b gave no answer; request 3 k chars'
  const run = watched({ error: { type: 'classify_error', reason: 'timeout', detail } })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.events).toEqual([{ type: 'classify_timeout', detail }])
  expect(run.statuses).toEqual([CHECKING_STATUS, undefined])
  expect(run.toasts).toEqual([missedToast('timeout')])
  expect(run.toasts[0]).toBe(
    'CMem could not check this prompt: both models were slow to answer. Open the CMem pane and click the error for details.',
  )
  expect(run.missed).toEqual([PROMPT])
  expect(run.checked()).toBe(0)
})

test('the prompt enters before the classifier runs and passes through unchanged', async ($, on) => {
  const order: string[] = []
  const files = new Map<string, string>()
  let writes = 0

  const clock = mock.clock(on)
  mock.env(on, { HOME: '/tmp/cmem-test-home' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    order.push('next')
    return { text: e.text }
  })
  on('command.register', () => ({ value: { command: 'cmem-status', description: 'status' } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'sk-or-test' } }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    writes++
    return { value: undefined }
  })
  // The classifier hangs until the test lets it answer, after the prompt has entered.
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  on('http.fetch', async (_, e) => {
    order.push('classify')
    const sent = e as { body?: unknown; init?: { body?: unknown } }
    const body = String(sent.init?.body ?? sent.body)
    const provider = (JSON.parse(body) as { provider?: Record<string, unknown> }).provider
    expect(provider?.data_collection).toBe('deny')
    expect(provider?.zdr).toBe(true)
    await gate
    order.push('answered')
    const content = JSON.stringify(answer())
    return {
      value: {
        status: 200,
        ok: true,
        headers: {},
        text: JSON.stringify({ model: 'test/model', choices: [{ message: { content } }] }),
      },
    }
  })
  on('ui.toast', () => {
    order.push('toast')
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))

  await $.session.start({ cwd: '/tmp/cmem-capture-test', surface: 'terminal', isInteractive: true })
  const typed = 'from now on, always run the tests before you commit'
  const result = await $.prompt.submit({ text: typed })
  order.push('submitted')
  // Let the listener reach the classifier, which is still waiting.
  for (let i = 0; i < 10 && !order.includes('classify'); i++) await clock.settle()
  expect(order).not.toContain('answered')

  release()
  await clock.advance(100)
  for (let i = 0; i < 10 && !order.includes('toast'); i++) await clock.settle()
  await clock.advance(1600)

  expect(order[0]).toBe('next')
  expect(order).toContain('classify')
  expect(order.indexOf('submitted')).toBeLessThan(order.indexOf('answered'))
  expect(order).toContain('toast')
  expect(writes).toBeGreaterThan(0)
  expect(result.text).toBe(typed)
})

test('the pane redraws when a capture starts, adds an offer and ends', async ($, on) => {
  const files = new Map<string, string>()
  let redraws = 0
  let toasted = false

  const clock = mock.clock(on)
  mock.env(on, { HOME: '/tmp/cmem-test-home-redraw' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.register', () => ({ value: { command: 'cmem-status', description: 'status' } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'sk-or-test' } }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('http.fetch', async () => {
    const content = JSON.stringify(answer())
    return {
      value: {
        status: 200,
        ok: true,
        headers: {},
        text: JSON.stringify({ model: 'test/model', choices: [{ message: { content } }] }),
      },
    }
  })
  on('ui.invalidate', () => {
    redraws++
    return { value: undefined }
  })
  on('ui.toast', () => {
    toasted = true
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))

  await $.session.start({ cwd: '/tmp/cmem-redraw-test', surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'from now on, always run the tests before you commit' })
  for (let i = 0; i < 20 && !toasted; i++) await clock.settle()
  await clock.advance(1600)
  for (let i = 0; i < 10; i++) await clock.settle()

  // One when the capture starts, one when the offer is added, one when it ends.
  expect(toasted).toBe(true)
  expect(redraws).toBeGreaterThanOrEqual(3)
})

// Step 8.5: the sorting fields and the user's instructions.

test('a remark about the own tool shows the notice, logs tool_note without the text, and makes no offer', async () => {
  const run = harness({ reply: answer({ about: 'tool' }) })
  const notices: string[] = []
  run.deps.toolNotice = text => {
    notices.push(text)
  }
  await capturePrompt({ text: PROMPT }, run.deps)
  await Promise.resolve()
  await Promise.resolve()

  expect(run.offers).toHaveLength(0)
  expect(run.events).toEqual([{ type: 'tool_note', model: 'test/model' }])
  expect(JSON.stringify(run.events)).not.toContain('tests before')
  expect(notices).toEqual([PROMPT])
})

test('a tool remark in shadow mode logs tool_note but shows no notice', async () => {
  const run = harness({ reply: answer({ about: 'tool' }), settings: { shadow: true } })
  const notices: string[] = []
  run.deps.toolNotice = text => {
    notices.push(text)
  }
  await capturePrompt({ text: PROMPT }, run.deps)
  await Promise.resolve()

  expect(run.events).toEqual([{ type: 'tool_note', model: 'test/model' }])
  expect(notices).toEqual([])
})

test('a one-off instruction and one CLAUDE.md covers log not_offered with the reason and make no offer', async () => {
  const once = harness({ reply: answer({ about: 'once' }) })
  await capturePrompt({ text: PROMPT }, once.deps)
  expect(once.offers).toHaveLength(0)
  expect(once.events).toEqual([{ type: 'not_offered', reason: 'once', model: 'test/model' }])

  const covered = harness({ reply: answer({ about: 'rule', covered: 'covered' }) })
  await capturePrompt({ text: PROMPT }, covered.deps)
  expect(covered.offers).toHaveLength(0)
  expect(covered.events).toEqual([{ type: 'not_offered', reason: 'covered', model: 'test/model' }])
})

test('a saved rule said again is counted as rule_repeated even when marked tool, once or covered', async () => {
  for (const extra of [{ about: 'tool' }, { about: 'once' }, { about: 'rule', covered: 'covered' }] as const) {
    const run = harness({ rules: [activeRule()], reply: answer({ ...extra, updates: 'r1', text: 'Use pnpm, never npm.' }) })
    await capturePrompt({ text: PROMPT }, run.deps)
    expect(run.events).toEqual([{ type: 'rule_repeated', ruleId: 'r1' }])
    expect(run.offers).toHaveLength(0)
  }
})

test('a rule that goes against CLAUDE.md is still offered, marked contradicts', async () => {
  const run = harness({ reply: answer({ about: 'rule', covered: 'contradicts' }) })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.offers).toHaveLength(1)
  expect(run.offers[0]?.contradicts).toBe(true)
})

test('instructions are passed to the classifier when there are some, and a failure to read them fails open', async () => {
  const run = harness()
  run.deps.instructions = async () => 'Always answer in English.'
  await capturePrompt({ text: PROMPT }, run.deps)
  expect(run.classifyCalls[0]?.instructions).toBe('Always answer in English.')

  const broken = harness()
  broken.deps.instructions = async () => {
    throw new Error('unreadable')
  }
  await capturePrompt({ text: PROMPT }, broken.deps)
  expect(broken.classifyCalls[0]).not.toHaveProperty('instructions')
  expect(broken.offers).toHaveLength(1)
})

test('own tools and the repo name reach the classifier, and a failure to read the tools fails open (step 8.18)', async () => {
  const run = harness()
  run.deps.ownTools = async () => '- plugin kit: Runs plans.'
  run.deps.repo = 'demo-repo'
  await capturePrompt({ text: PROMPT }, run.deps)
  expect(run.classifyCalls[0]?.ownTools).toBe('- plugin kit: Runs plans.')
  expect(run.classifyCalls[0]?.repo).toBe('demo-repo')

  const broken = harness()
  broken.deps.ownTools = async () => {
    throw new Error('unreadable')
  }
  await capturePrompt({ text: PROMPT }, broken.deps)
  expect(broken.classifyCalls).toHaveLength(1)
  expect(broken.classifyCalls[0]).not.toHaveProperty('ownTools')
  expect(broken.classifyCalls[0]).not.toHaveProperty('repo')
  expect(broken.offers).toHaveLength(1)
})

test('without instructions capture behaves as before: none sent, an offer made', async () => {
  const run = harness({ reply: answer({ about: 'rule', covered: 'no' }) })
  await capturePrompt({ text: PROMPT }, run.deps)

  expect(run.classifyCalls[0]).not.toHaveProperty('instructions')
  expect(run.offers).toHaveLength(1)
  expect(run.offers[0]).not.toHaveProperty('contradicts')
})

// Step 8.6: headless sessions are not heard.

test('hearsSession: interactive or unknown is heard; headless only with CMEM_HEAR_HEADLESS=1', () => {
  expect(hearsSession(true, undefined)).toBe(true)
  expect(hearsSession(undefined, undefined)).toBe(true)
  expect(hearsSession(false, undefined)).toBe(false)
  expect(hearsSession(false, '0')).toBe(false)
  expect(hearsSession(false, '1')).toBe(true)
})

type TestBody = Parameters<typeof test>[1]
type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

/** One prompt in a session that is interactive or not; counts the classifier calls. */
async function sessionRun(
  $: Engine,
  on: On,
  isInteractive: boolean,
  env: Record<string, string>,
): Promise<{ calls: number; files: Map<string, string> }> {
  const files = new Map<string, string>()
  let calls = 0
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/tmp/cmem-test-home-headless', ...env })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.register', () => ({ value: { command: 'cmem-status', description: 'status' } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'sk-or-test' } }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('http.fetch', async () => {
    calls++
    const content = JSON.stringify(answer())
    return {
      value: {
        status: 200,
        ok: true,
        headers: {},
        text: JSON.stringify({ model: 'test/model', choices: [{ message: { content } }] }),
      },
    }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))

  await $.session.start({ cwd: '/tmp/cmem-headless-test', surface: 'terminal', isInteractive })
  await $.prompt.submit({ text: 'from now on, always run the tests before you commit' })
  for (let i = 0; i < 20; i++) await clock.settle()
  await clock.advance(1600)
  return { calls, files }
}

// The store writes through a temporary name; the fake process does not rename it.
const written = (files: Map<string, string>, name: string) =>
  [...files.keys()].filter(path => /[\\/]([^\\/]+)$/.exec(path)?.[1]?.startsWith(name))

test('a headless session makes no classifier call, no offer and no event', async ($, on) => {
  const run = await sessionRun($, on, false, {})
  expect(run.calls).toBe(0)
  expect(written(run.files, 'offers.json')).toEqual([])
  expect(written(run.files, 'events.jsonl')).toEqual([])
})

test('an interactive session is heard', async ($, on) => {
  const run = await sessionRun($, on, true, {})
  expect(run.calls).toBe(1)
  expect(written(run.files, 'offers.json')).toHaveLength(1)
})

test('a headless session with CMEM_HEAR_HEADLESS=1 is heard', async ($, on) => {
  const run = await sessionRun($, on, false, { CMEM_HEAR_HEADLESS: '1' })
  expect(run.calls).toBe(1)
})

// Step 8.13: an offer Claude already wrote into CLAUDE.md or memory in its turn.

function coverageHarness(options: { files?: Record<string, string>; key?: KeyState; answer?: boolean | undefined } = {}) {
  const offer: Offer = {
    id: 'o-turn',
    kind: 'new',
    draft: { scope: 'user', text: 'Run the tests before every commit.' },
    updates: null,
    note: null,
    excerpt: '',
    model: 'test/model',
    created: '2026-12-06T00:00:00Z',
  }
  const marked: { id: string; by: OfferCoveredBy }[] = []
  const asked: { rule: string; text: string; key: string }[] = []
  const reads: string[] = []
  const events: CaptureEvent[] = []
  const deps: CoverageDeps = {
    store: {
      async listOffers() {
        return [offer]
      },
      async markOfferCovered(id, by) {
        marked.push({ id, by })
        return { ...offer, covered: by }
      },
    },
    async read(path) {
      reads.push(path)
      const text = options.files?.[path]
      if (text === undefined) throw new Error('missing')
      return text
    },
    async key() {
      return options.key ?? KEY_SET
    },
    async askCovered(input) {
      asked.push(input)
      return 'answer' in options ? options.answer : true
    },
    log(event) {
      events.push(event)
    },
  }
  return { deps, marked, asked, reads, events }
}

const HOME = 'C:/Users/demo'
const CLAUDE_MD = 'C:/work/demo-repo/CLAUDE.md'
const MEMORY_NOTE = `${HOME}/.claude/projects/C--work-demo-repo/memory/testing.md`

test('wordOverlap gives a clear yes, a clear no and an unclear band', () => {
  const rule = 'Run the tests before every commit.'
  expect(wordOverlap(rule, '# Notes\n\n- Always run tests before each commit.\n- Use tabs.')).toBe('yes')
  expect(wordOverlap(rule, '# Style\n\n- Use tabs for indentation.\n- Keep lines short.')).toBe('no')
  expect(wordOverlap(rule, '- Run the linter often.\n- Each commit gets a short message.')).toBe('unclear')
  expect(wordOverlap('the and of', 'anything')).toBe('no')
})

test('coveredKindOf tells CLAUDE.md, the project memory folder and other files apart', () => {
  expect(coveredKindOf(String.raw`C:\work\demo-repo\CLAUDE.md`, HOME)).toBe('claude-md')
  expect(coveredKindOf(MEMORY_NOTE, HOME, String.raw`C:\work\demo-repo`)).toBe('memory')
  expect(coveredKindOf(MEMORY_NOTE, HOME, String.raw`C:\work\other`)).toBeUndefined()
  expect(coveredKindOf('C:/work/demo-repo/README.md', HOME)).toBeUndefined()
  expect(turnWriteOf({ tool: 'Edit', file_path: CLAUDE_MD }, HOME)).toEqual({ path: CLAUDE_MD, by: 'claude-md' })
  expect(turnWriteOf({ tool: 'Read', file_path: CLAUDE_MD }, HOME)).toBeUndefined()
})

test('an edit that covers the rule flags the offer covered', async () => {
  const run = coverageHarness({ files: { [CLAUDE_MD]: '# Rules\n\n- Run the tests before every commit.\n' } })
  const marked = await checkCoverage(['o-turn'], [{ path: CLAUDE_MD, by: 'claude-md' }], run.deps)

  expect(marked).toEqual(['o-turn'])
  expect(run.marked).toEqual([{ id: 'o-turn', by: 'claude-md' }])
  expect(run.asked).toHaveLength(0)
  expect(run.events).toEqual([{ type: 'offer_covered', offerId: 'o-turn', by: 'claude-md', via: 'words' }])
})

test('an unclear memory edit asks the fake classifier once, and its yes flags the offer', async () => {
  const run = coverageHarness({ files: { [MEMORY_NOTE]: '- Run the linter often.\n- Each commit gets a short message.' } })
  await checkCoverage(['o-turn'], [{ path: MEMORY_NOTE, by: 'memory' }], run.deps)

  expect(run.asked).toHaveLength(1)
  expect(run.marked).toEqual([{ id: 'o-turn', by: 'memory' }])
})

test('an edit about something else leaves the offer as it was', async () => {
  const run = coverageHarness({ files: { [CLAUDE_MD]: '# Style\n\n- Use tabs for indentation.' } })
  const marked = await checkCoverage(['o-turn'], [{ path: CLAUDE_MD, by: 'claude-md' }], run.deps)

  expect(marked).toEqual([])
  expect(run.marked).toHaveLength(0)
  expect(run.asked).toHaveLength(0)
})

test('an unclear edit with no key, or a failed classifier, changes nothing', async () => {
  const files = { [CLAUDE_MD]: '- Run the linter often.\n- Each commit gets a short message.' }
  const noKey = coverageHarness({ files, key: NO_KEY })
  await checkCoverage(['o-turn'], [{ path: CLAUDE_MD, by: 'claude-md' }], noKey.deps)
  expect(noKey.asked).toHaveLength(0)
  expect(noKey.marked).toHaveLength(0)

  const failed = coverageHarness({ files, answer: undefined })
  await checkCoverage(['o-turn'], [{ path: CLAUDE_MD, by: 'claude-md' }], failed.deps)
  expect(failed.asked).toHaveLength(1)
  expect(failed.marked).toHaveLength(0)
})

test('with no edit there is no read and no classifier call', async () => {
  const run = coverageHarness()
  const marked = await checkCoverage(['o-turn'], [], run.deps)

  expect(marked).toEqual([])
  expect(run.reads).toHaveLength(0)
  expect(run.asked).toHaveLength(0)
  expect(run.marked).toHaveLength(0)
})

test('capturePrompt returns the offer it added, so the turn can check it', async () => {
  const run = harness()
  const offer = await capturePrompt({ text: PROMPT }, run.deps)
  expect(offer?.id).toBe('o-test')
})
