import type { Atom } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { PANE_ROWS, renderPaneView } from '../src/pane'
import type { PaneHandlers, PaneModel, PaneOffer, PaneRule, PaneViewStore } from '../src/pane'

const VIEW = 'cmem-view'
/**
 * The pane's width. The test runner has no environment, so to print the states at another width
 * (110, say) change this for a local run only. Every check holds at 60 and up.
 */
const COLS = 60
/** The drawing is the test's own hook's, so its Buttons and Inputs are pressed as the test's. */
const OWNER = 'test'

const MOUNT = {
  plugin: 'cmem',
  component: 'Pane',
  requestId: VIEW,
  props: {
    title: 'CMem',
    isFocused: false,
    bodyColumns: COLS,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
  surface: 'terminal',
} as const

type Call = [string, ...unknown[]]

/** Handlers that record each call as `[name, ...args]`. */
function recorder(): { calls: Call[]; handlers: PaneHandlers } {
  const calls: Call[] = []
  const names: Array<keyof PaneHandlers> = [
    'onSave',
    'onEdit',
    'onChangeScope',
    'onMakeHard',
    'onSaveAsHard',
    'onDismiss',
    'onReplace',
    'onKeepBoth',
    'onKeepOld',
    'onEditRule',
    'onRetireRule',
    'onRuleEdit',
    'onRuleSetHard',
    'onRuleRetire',
    'onRestore',
    'onRemoveAllProven',
    'onRemoveNote',
    'onRemoveNoteCancel',
    'onReview',
    'onNotNow',
    'onCmemOnlyAsk',
    'onCmemOnlyOn',
    'onCmemOnlyCancel',
    'onCmemOnlyKeep',
    'onCmemOnlyRestore',
  ]
  const handlers = Object.fromEntries(
    names.map(name => [name, (...args: unknown[]) => void calls.push([name, ...args])]),
  ) as unknown as PaneHandlers
  return { calls, handlers }
}

function baseModel(): PaneModel {
  return {
    status: {
      keySet: true,
      classifier: 'on',
      shadow: false,
      yours: 6,
      thisProject: 4,
      projectName: 'my-app',
      review: null,
      lastError: null,
    },
    offers: [],
    rules: [],
    activity: [],
    firstRun: null,
  }
}

const NEW_OFFER: PaneOffer = {
  id: 'o-1',
  kind: 'new',
  text: 'Use pnpm, not npm, in this repo',
  scope: 'project',
  project: 'my-app',
  when: 'Bash commands that mention npm',
  canBeHard: true,
}

const SECOND_OFFER: PaneOffer = {
  id: 'o-2',
  kind: 'new',
  text: 'Answer in British English',
  scope: 'user',
  canBeHard: false,
}

const UPDATE_OFFER: PaneOffer = {
  id: 'o-3',
  kind: 'update',
  text: 'Write commit messages in the present tense',
  scope: 'user',
  canBeHard: false,
  old: { text: 'Write commit messages in the past tense', source: 'yours · fired 31' },
}

const CLASH_OFFER: PaneOffer = {
  id: 'o-4',
  kind: 'clash',
  text: 'Run tests on CI, not locally',
  scope: 'project',
  canBeHard: false,
  old: { text: 'Run tests on CI, not locally', source: 'hard · this project · fired 4' },
  note: { path: 'my-app · memory/testing.md', text: 'Run the unit tests locally before each commit' },
}

function rule(id: string, group: PaneRule['group'], text: string, extra: Partial<PaneRule> = {}): PaneRule {
  return { id, group, hard: false, text, fired: 0, ...extra }
}

const RULES: PaneRule[] = [
  rule('r-1', 'user', 'Write commit messages in the past tense', { fired: 31 }),
  rule('r-2', 'user', 'Answer in British English', { fired: 12 }),
  rule('r-3', 'project', 'Run tests on CI, not locally', { hard: true, fired: 4 }),
  rule('r-4', 'project', 'Use pnpm, not npm, in this repo', { fired: 9 }),
]

/** Text from a drawn element: strings joined, Buttons as `[ label ]` unless plain. */
function textOf(node: unknown): string {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown }
  const props = el.props ?? {}
  const kids = el.children ?? props.children
  if (el.type === 'Button') {
    const label = typeof props.label === 'string' ? props.label : textOf(kids)
    return props.plain ? label : `[ ${label} ]`
  }
  if (el.type === 'Input') {
    const label = typeof props.label === 'string' ? `${props.label} ` : ''
    const value = typeof props.value === 'string' && props.value ? props.value : String(props.placeholder ?? '')
    return `${label}▏${value}`
  }
  return textOf(kids)
}

/** The drawn tree as lines: a column's children are lines, a row is one line. */
function linesOf(node: unknown): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (Array.isArray(node)) return node.flatMap(linesOf)
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown }
  const props = el.props ?? {}
  if (el.type === 'Box' && props.flexDirection !== 'row') return linesOf(el.children ?? props.children)
  return [textOf(node)]
}

function rowsOf(lines: string[]): number {
  return lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / COLS)), 0)
}

/** The status line's lines, above the first blank line, joined back into one line. */
function header(drawn: string[]): string {
  const end = drawn.indexOf(' ')
  return drawn.slice(0, end < 0 ? drawn.length : end).join(' · ')
}

/** The lines below the status line, blank lines left out: the tabs first. */
function below(drawn: string[]): string[] {
  const end = drawn.indexOf(' ')
  return drawn.slice(end < 0 ? drawn.length : end).filter(line => line.trim() !== '')
}

/** An offer's row in the list, by the start of its text; its tags sit at the right edge. */
function offerRow(drawn: string[], text: string): string | undefined {
  return drawn.find(line => line.startsWith(text) && line.length === COLS)
}

type Mounted = Awaited<ReturnType<Parameters<Parameters<typeof test>[1]>[0]['ui']['mount']>>

async function lines(ui: Mounted): Promise<string[]> {
  return linesOf(await ui.drawn())
}

/** Mounts the view with a model the test may change between draws. */
async function mountView(
  $: Parameters<Parameters<typeof test>[1]>[0],
  on: Parameters<Parameters<typeof test>[1]>[1],
  model: PaneModel,
  over: Partial<PaneHandlers> = {},
) {
  const recorded = recorder()
  const calls = recorded.calls
  const handlers = { ...recorded.handlers, ...over }
  const box = { model }
  // A test's own hooks hold no plugin state, so the view's state is kept here.
  const values = new Map<string, unknown>()
  const view: PaneViewStore = {
    read: async <T,>(item: Atom<T>) => (values.has(item.ref.key) ? (values.get(item.ref.key) as T) : item.initial),
    update: async <T,>(item: Atom<T>, fn: (value: T) => T) => {
      const now = values.has(item.ref.key) ? (values.get(item.ref.key) as T) : item.initial
      values.set(item.ref.key, fn(now))
    },
  }
  on('ui.render', { component: 'Pane', requestId: VIEW }, ($, e) => renderPaneView($, e, box.model, handlers, view))
  const mounted = await $.ui.mount(MOUNT)
  // An atom write redraws its readers; the stand-in store does not, so each
  // press or input is followed by a redraw, as the engine would do.
  const ui = {
    drawn: () => mounted.drawn(),
    find: (query: Parameters<typeof mounted.find>[0]) => mounted.find(query),
    findAll: (query: Parameters<typeof mounted.findAll>[0]) => mounted.findAll(query),
    redraw: () => mounted.redraw(),
    unmount: () => mounted.unmount(),
    press: async (target: Parameters<typeof mounted.press>[0]) => {
      await mounted.press(target)
      await mounted.redraw()
    },
    input: async (target: Parameters<typeof mounted.input>[0]) => {
      await mounted.input(target)
      await mounted.redraw()
    },
  }
  return { ui, calls, box, values }
}

const printed = new Set<string>()
/** Prints a state's lines once, to check them against the design's copy. */
function show(state: string, drawn: string[]): void {
  if (printed.has(state)) return
  printed.add(state)
  console.log(`--- ${state}\n${drawn.join('\n')}`)
}

test('new offer: heading, quoted rule, scope, when, buttons and the other offers', async ($, on) => {
  const model = { ...baseModel(), offers: [NEW_OFFER, SECOND_OFFER] }
  const { ui } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('new offer', drawn)
  // One blank line between the header, the tabs, the card, its actions and the list.
  expect(drawn.slice(0, -1)).toEqual([
    'CMem · key set · classifier on · 6 yours · 4 this project',
    ' ',
    'Offers 2 · Rules 0 · Activity',
    ' ',
    'Offer 1 of 2 ‹ ›',
    '"Use pnpm, not npm, in this repo"',
    'Scope: this project (my-app) · change',
    'When: Bash commands that mention npm',
    ' ',
    '[ Save ][ Edit ][ Make hard ][ Dismiss ]',
    ' ',
    'Up next: 1 offer',
  ])
  expect(drawn[drawn.length - 1]).toMatch(/^Answer in British English +yours$/)
  // The list names no "Offer N of M" per row; each row fits the pane.
  expect(drawn.filter(line => /^Offer \d+ of \d+:/.test(line))).toEqual([])
  expect((offerRow(drawn, 'Answer in British English') ?? '').length).toBeLessThanOrEqual(COLS)
  const save = await ui.find({ key: 'save-o-1' })
  expect(save?.props.variant).toBe('primary')
  await ui.unmount()
})

test('dismiss question replaces the buttons and answers with a reason', async ($, on) => {
  const model = { ...baseModel(), offers: [NEW_OFFER] }
  const { ui, calls } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'dismiss-o-1' })
  const drawn = await lines(ui)
  show('dismiss question', drawn)
  expect(drawn).toContain('Why dismiss? [ Not a rule ][ Not now ]')
  expect(await ui.find({ key: 'save-o-1' })).toBeUndefined()
  await ui.press({ plugin: OWNER, key: 'not-rule-o-1' })
  expect(calls).toEqual([['onDismiss', 'o-1', 'not_rule']])
  // The question closes once answered.
  expect(await ui.find({ key: 'not-rule-o-1' })).toBeUndefined()
  await ui.press({ plugin: OWNER, key: 'dismiss-o-1' })
  await ui.press({ plugin: OWNER, key: 'not-now-o-1' })
  expect(calls[1]).toEqual(['onDismiss', 'o-1', 'not_now'])
  await ui.unmount()
})

test('Make hard preview: the count, the calls and Save as hard', async ($, on) => {
  const offer: PaneOffer = {
    ...NEW_OFFER,
    hardPreview: { total: 14, count: 1, calls: ['Bash: npm install left-pad'] },
  }
  const { ui } = await mountView($, on, { ...baseModel(), offers: [offer] })
  const drawn = await lines(ui)
  show('make hard preview', drawn)
  expect(drawn).toContain('This rule would refuse 1 of the last 14 tool calls.')
  expect(drawn).toContain('Bash: npm install left-pad')
  expect(drawn).toContain('[ Save as hard ]')
  expect(await ui.find({ key: 'hard-o-1' })).toBeUndefined()
  await ui.unmount()
})

test('update offer: old and new with Replace, Keep both and Keep old', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [UPDATE_OFFER] })
  const drawn = await lines(ui)
  show('update', drawn)
  expect(drawn).toContain('Update to a rule you have')
  expect(drawn).toContain('Old: Write commit messages in the past tense')
  expect(drawn).toContain('yours · fired 31')
  expect(drawn).toContain('New: Write commit messages in the present tense')
  expect(drawn).toContain('heard just now')
  expect(drawn).toContain('[ Replace ][ Keep both ][ Keep old ]')
  await ui.unmount()
})

test('note clash: the note, the rule and their three buttons', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [CLASH_OFFER] })
  const drawn = await lines(ui)
  show('note clash', drawn)
  expect(drawn).toContain('Clash: a memory note and a rule disagree')
  expect(drawn).toContain('Note: Run the unit tests locally before each commit')
  expect(drawn).toContain('my-app · memory/testing.md')
  expect(drawn).toContain('Rule: Run tests on CI, not locally')
  expect(drawn).toContain('hard · this project · fired 4')
  expect(drawn).toContain('[ Edit the rule ][ Keep both ][ Retire the rule ]')
  await ui.unmount()
})

test('rules: filter, two groups, marks, the action row and the note tags', async ($, on) => {
  const rules: PaneRule[] = [
    ...RULES,
    rule('r-5', 'user', 'Keep answers short', { note: { state: 'proven' } }),
    rule('r-6', 'user', 'Use tabs in Go files', { note: { state: 'removed', removed: '20 Dec' } }),
  ]
  const { ui } = await mountView($, on, { ...baseModel(), rules })
  const drawn = await lines(ui)
  show('rules', drawn)
  expect(below(drawn)[0]).toBe('Offers 0 · Rules 6 · Activity')
  expect(drawn).toContain('Filter: ▏type to filter')
  expect(drawn).toContain('Yours (4)')
  expect(drawn).toContain('This project · my-app (2)')
  expect(drawn).toContain('● hard  Run tests on CI, not locally   fired 4')
  expect(drawn).toContain('○  Write commit messages in the past tense   fired 31')
  expect(drawn).toContain('○  Keep answers short   fired 0  [proven]')
  expect(drawn).toContain('○  Use tabs in Go files   note removed 20 Dec · [ Restore ]')
  expect(drawn).toContain('[ Remove all proven (1) ]')
  expect(drawn).toContain('Selected: [ Edit ][ Make hard ][ Retire ]')
  await ui.unmount()
})

test('cmem-only on: the status part, the trial notice on day 7, Keep and Restore', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    status: { ...baseModel().status, cmemOnly: { since: '30 Nov', day: 7, trialDays: 7, kept: false } },
    rules: RULES,
    cmemOnly: { confirm: null, notice: null },
  }
  const { ui, calls, box } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('cmem-only on', drawn)
  expect(header(drawn)).toBe('CMem · key set · classifier on · CMem-only: on since 30 Nov, day 7 of 7 · 6 yours · 4 this project')
  // Too long for 60 columns: wrapped between parts, never cut, the counts kept on one line.
  const head = drawn.slice(0, drawn.indexOf(' '))
  if (COLS < 100) expect(head.length).toBeGreaterThan(1)
  expect(head.every(line => line.length <= COLS && !line.includes('…'))).toBe(true)
  expect(head.some(line => line.includes('6 yours · 4 this project'))).toBe(true)
  expect(drawn).toContain('Trial ends today: open the stats, then Keep or Restore')
  expect(drawn).toContain('CMem-only: [ Keep ][ Restore ]')
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'cmem-only-restore' })
  await ui.press({ plugin: OWNER, key: 'cmem-only-keep' })
  expect(calls).toEqual([['onCmemOnlyRestore'], ['onCmemOnlyKeep']])

  // After Restore: auto memory on, and the command that works outside the pane.
  box.model = {
    ...model,
    status: { ...baseModel().status, cmemOnly: null },
    cmemOnly: {
      confirm: null,
      notice: {
        text: 'Auto memory is back on in new sessions. The same from a terminal:',
        command: 'node ~/.claude/cmem/backup/20261130-090000/restore.mjs off',
      },
    },
  }
  await ui.redraw()
  const after = await lines(ui)
  expect(header(after)).toBe('CMem · key set · classifier on · auto memory on · 6 yours · 4 this project')
  expect(after).toContain('node ~/.claude/cmem/backup/20261130-090000/restore.mjs off')
  expect(after).toContain('[ Turn on CMem-only ]')
  await ui.unmount()
})

test('cmem-only after the trial: the end date to keep or restore; a failed restore in the status part', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    status: { ...baseModel().status, cmemOnly: { since: '30 Nov', day: 9, trialDays: 7, kept: false, ended: '6 Dec' } },
    rules: RULES,
    cmemOnly: { confirm: null, notice: null },
  }
  const { ui, box } = await mountView($, on, model)
  const drawn = await lines(ui)
  expect(header(drawn)).toBe('CMem · key set · classifier on · CMem-only: on since 30 Nov, trial ended · 6 yours · 4 this project')
  expect(drawn).toContain('Trial ended on 6 Dec: keep or restore')
  expect(drawn).toContain('CMem-only: [ Keep ][ Restore ]')

  box.model = { ...model, status: { ...baseModel().status, cmemOnly: { since: '30 Nov', day: 2, trialDays: 7, kept: false, failed: 2 } } }
  await ui.redraw()
  const failed = await lines(ui)
  expect(header(failed)).toBe('CMem · key set · classifier on · Restore failed: 2 files, see /cmem-only status · 6 yours · 4 this project')
  expect(failed.some(l => l.startsWith('Trial ')))
    .toBe(false)
  await ui.unmount()
})

test('cmem-only confirm: counts, folder and new sessions, then Turn on or Cancel', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    status: { ...baseModel().status, cmemOnly: null },
    rules: RULES,
    cmemOnly: { confirm: { notes: 12, projects: 3, folder: '~/.claude/cmem/backup' }, notice: null },
  }
  const { ui, calls } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('cmem-only confirm', drawn)
  expect(drawn).toContain(
    'Back up 12 notes from 3 projects to ~/.claude/cmem/backup. Applies to new sessions. [ Turn on ][ Cancel ]',
  )
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'cmem-only-on' })
  await ui.press({ plugin: OWNER, key: 'cmem-only-cancel' })
  expect(calls).toEqual([['onCmemOnlyOn'], ['onCmemOnlyCancel']])
  await ui.unmount()
})

test('cmem-only failed: the reason shows under the notices on every tab', async ($, on) => {
  const failed = "CMem-only failed: projects/p1/memory/a.md: the copy's SHA-256 does not match the original; nothing was switched"
  const model: PaneModel = {
    ...baseModel(),
    status: { ...baseModel().status, cmemOnly: null },
    offers: [NEW_OFFER],
    cmemOnly: { confirm: null, notice: { text: failed } },
  }
  const { ui } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('cmem-only failed', drawn)
  expect(below(drawn)[1]).toBe(failed)
  await ui.unmount()
})

test('rules from notes: migrated, differs and clash tags', async ($, on) => {
  const rules: PaneRule[] = [
    rule('r-7', 'project', 'Use pnpm, not npm, in this repo', { note: { state: 'migrated' } }),
    rule('r-8', 'project', 'Run the linter before commits', { note: { state: 'differs' } }),
    rule('r-9', 'project', 'Run tests on CI, not locally', { hard: true, fired: 4, note: { state: 'clash' } }),
  ]
  const { ui } = await mountView($, on, { ...baseModel(), rules })
  const drawn = await lines(ui)
  show('rules from notes', drawn)
  expect(drawn).toContain('○  Use pnpm, not npm, in this repo   fired 0  [migrated]')
  expect(drawn).toContain('○  Run the linter before commits   fired 0  [differs]')
  expect(drawn).toContain('● hard  Run tests on CI, not locally   fired 4  [clash]')
  // The selected rule is hard here, so the row offers Make soft.
  await ui.press({ plugin: OWNER, key: 'rule-r-9' })
  expect(await lines(ui)).toContain('Selected: [ Edit ][ Make soft ][ Retire ]')
  await ui.unmount()
})

test('activity: newest first, refused in the accent, missed dim', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    activity: [
      { time: '21:22', verb: 'refused', text: 'Run tests on CI, not locally' },
      { time: '21:22', verb: 'added', text: '2 rules to your prompt' },
      { time: '21:20', verb: 'offered', text: 'Answer in British English' },
      { time: '21:18', verb: 'saved', text: 'Use pnpm, not npm, in this repo' },
      { time: '21:05', verb: 'missed', text: 'The classifier timed out after 1.5 s.' },
    ],
  }
  const { ui, values } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  expect(values.get('paneTab')).toBe('activity')
  const drawn = await lines(ui)
  show('activity', drawn)
  expect(below(drawn)[1]).toBe('21:22  refused  Run tests on CI, not locally')
  expect(below(drawn)[2]).toBe('21:22  added    2 rules to your prompt')
  // At 60 columns the reason is cut, never the words that say nothing was blocked.
  const missedLine = drawn.find(line => line.startsWith('21:05  missed   The classifier'))
  expect(missedLine?.endsWith(' Nothing was blocked.')).toBe(true)
  expect((missedLine ?? '').length).toBeLessThanOrEqual(COLS)
  const refused = await ui.find({ type: 'Text', text: /^refused/ })
  expect(refused?.props.color).toBe('warning')
  const missed = await ui.find({ type: 'Text', text: /^missed/ })
  expect(missed?.props.dimColor).toBe(true)
  expect(missed?.props.color).toBeUndefined()
  await ui.unmount()
})

test('empty: no offers and no rules', async ($, on) => {
  const { ui } = await mountView($, on, baseModel())
  const drawn = await lines(ui)
  show('empty', drawn)
  // With nothing waiting, the pane opens on Rules.
  expect(drawn).toContain('No rules yet.')
  expect(drawn).toContain('When you correct Claude, or say "always" or "never", CMem offers to save it here.')
  await ui.press({ plugin: OWNER, key: 'tab-offers' })
  expect(await lines(ui)).toContain(
    'When you correct Claude, or say "always" or "never", CMem offers to save it here.',
  )
  await ui.unmount()
})

test('no key: the status line and the notice', async ($, on) => {
  const model = baseModel()
  model.status = { ...model.status, keySet: false }
  model.rules = RULES
  const { ui } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('no key', drawn)
  expect(header(drawn)).toBe('CMem · key not set · capture off · 6 yours · 4 this project')
  expect((await ui.find({ type: 'Text', text: /key not set/ }))?.props.color).toBe('warning')
  expect(drawn).toContain('Capture is off: no OpenRouter key.')
  expect(drawn).toContain('Run this in your own terminal, not in the chat:')
  expect(drawn).toContain('pwsh -File <plugin>/scripts/cmem-key.ps1 set')
  expect(drawn).toContain('Your saved rules still apply.')
  await ui.unmount()
})

test('classifying: the status line says listening', async ($, on) => {
  const model = baseModel()
  model.status = { ...model.status, classifier: 'listening' }
  model.rules = RULES
  const { ui } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('classifying', drawn)
  expect(header(drawn)).toBe('CMem · key set · listening… · 6 yours · 4 this project')
  await ui.unmount()
})

test('error: the status line and the notice', async ($, on) => {
  const model = baseModel()
  model.status = {
    ...model.status,
    classifier: 'error',
    lastError: { text: 'openrouter.ai did not answer', time: '21:05' },
  }
  model.rules = RULES
  const { ui } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('error', drawn)
  expect(header(drawn)).toBe('CMem · key set · classifier error · 6 yours · 4 this project')
  expect((await ui.find({ type: 'Text', text: /classifier error/ }))?.props.color).toBe('warning')
  expect(drawn).toContain('The classifier could not be reached at 21:05: openrouter.ai did not answer.')
  expect(drawn).toContain('Nothing was blocked. Your saved rules still apply.')
  expect(drawn).toContain('CMem tries again with your next prompt.')
  await ui.unmount()
})

test('first run: the review offer, then its progress', async ($, on) => {
  const model = { ...baseModel(), firstRun: { notes: 37, projects: 5 } }
  const { ui, box } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('first run', drawn)
  expect(drawn).toContain('Review 37 memory notes from 5 projects?')
  expect(drawn).toContain(
    'Each note goes to OpenRouter (no training, no retention) and comes back here as an offer.',
  )
  expect(drawn).toContain('No note is changed or deleted.')
  expect(drawn).toContain('[ Review ][ Not now ]')

  box.model = {
    ...baseModel(),
    status: { ...baseModel().status, review: { batch: 2, batches: 4, done: 18, total: 37, offers: 11 } },
  }
  await ui.press({ plugin: OWNER, key: 'tab-offers' })
  const progress = await lines(ui)
  show('review progress', progress)
  expect(progress).toContain('Review: batch 2 of 4 · 18 of 37 notes · 11 offers')
  await ui.unmount()
})

test('shadow: banner, heading, and only Dismiss is live', async ($, on) => {
  const model = baseModel()
  model.status = { ...model.status, shadow: true }
  model.offers = [NEW_OFFER]
  const { ui, calls } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('shadow', drawn)
  expect(header(drawn)).toBe('CMem · key set · shadow mode · 6 yours · 4 this project')
  expect(drawn).toContain('Shadow mode: CMem lists what it would have offered. Nothing can be saved.')
  expect(drawn).toContain('Would have offered')
  for (const key of ['save-o-1', 'edit-o-1', 'hard-o-1']) {
    expect((await ui.find({ key }))?.props.dimColor).toBe(true)
    await ui.press({ plugin: OWNER, key })
  }
  expect(calls).toEqual([])
  expect(await ui.find({ key: 'edit-field-o-1' })).toBeUndefined()
  await ui.press({ plugin: OWNER, key: 'dismiss-o-1' })
  await ui.press({ plugin: OWNER, key: 'not-now-o-1' })
  expect(calls).toEqual([['onDismiss', 'o-1', 'not_now']])
  await ui.unmount()
})

test('30 rules and 5 offers stay within 24 rows', async ($, on) => {
  const rules = Array.from({ length: 30 }, (_, at) =>
    rule(`r-${at}`, at % 3 === 0 ? 'project' : 'user', `Rule number ${at} about something worth keeping`),
  )
  const offers = Array.from({ length: 5 }, (_, at) => ({
    ...NEW_OFFER,
    id: `o-${at}`,
    text: `Offer ${at}: ${'a long rule text that wraps over more than one row '.repeat(3)}`,
    hardPreview: { total: 40, count: 12, calls: Array.from({ length: 12 }, (_, n) => `Bash: npm run task-${n}`) },
  }))
  const { ui } = await mountView($, on, { ...baseModel(), rules, offers })
  const offerLines = await lines(ui)
  expect(rowsOf(offerLines)).toBeLessThanOrEqual(24)
  expect(offerLines.some(line => /^and \d+ more$/.test(line))).toBe(true)

  await ui.press({ plugin: OWNER, key: 'tab-rules' })
  const ruleLines = await lines(ui)
  show('30 rules', ruleLines)
  expect(rowsOf(ruleLines)).toBeLessThanOrEqual(24)
  expect(ruleLines.filter(line => /^and \d+ more$/.test(line)).length).toBeGreaterThan(0)

  // The filter narrows the rows as typed.
  await ui.input({ plugin: OWNER, key: 'rules-filter', text: 'number 2', kind: 'change' })
  const filtered = await lines(ui)
  const rows = filtered.filter(line => line.startsWith('○'))
  expect(rows.length).toBe(11)
  expect(rows.every(line => line.includes('number 2'))).toBe(true)
  expect(rowsOf(filtered)).toBeLessThanOrEqual(24)
  await ui.unmount()
})

test('99 offers, most from memory notes: a header that wraps, one count line, tagged rows, within 24 rows', async ($, on) => {
  const texts = [
    'Answer in British English, with no American spellings in docs or comments',
    'Run the unit tests locally before each commit',
    'Never push to main without asking first',
    'Keep pull request descriptions under ten lines',
    'Use pnpm, not npm, in this repo',
  ]
  const offers: PaneOffer[] = Array.from({ length: 99 }, (_, at) => ({
    id: `o-${at}`,
    kind: at === 3 ? 'update' : 'new',
    text: `${texts[at % texts.length]} (${at + 1})`,
    scope: at % 3 === 0 ? 'project' : 'user',
    canBeHard: false,
    ...(at % 5 === 4 ? {} : { fromNote: `my-app/memory/note-${at + 1}.md` }),
    ...(at === 3 ? { old: { text: 'Keep pull request descriptions short', source: 'yours · fired 2' } } : {}),
  }))
  const model: PaneModel = { ...baseModel(), status: { ...baseModel().status, cmemOnly: null, yours: 0, thisProject: 0 }, offers }
  const { ui } = await mountView($, on, model)
  const drawn = await lines(ui)
  show('99 offers', drawn)
  // The header is whole, never cut, and its counts stay readable on one line.
  expect(header(drawn)).toBe('CMem · key set · classifier on · auto memory on · 0 yours · 0 this project')
  expect(drawn.slice(0, drawn.indexOf(' ')).some(line => line.includes('0 yours · 0 this project'))).toBe(true)
  // The card says where the offer came from; the list has one count line and no "Offer N of 99:" rows.
  expect(drawn).toContain('From memory note: my-app/memory/note-1.md')
  expect(drawn).toContain('Up next: 98 offers · 79 from memory notes')
  expect(drawn.filter(line => /^Offer \d+ of 99:/.test(line))).toEqual([])
  expect(offerRow(drawn, 'Run the unit tests locally')).toMatch(/  yours · note$/)
  expect(offerRow(drawn, 'Keep pull request descriptions')).toMatch(/  project · update · note$/)
  expect(offerRow(drawn, 'Use pnpm, not npm, in this repo (5)')).toMatch(/  yours$/)
  const list = drawn.slice(drawn.indexOf('Up next: 98 offers · 79 from memory notes'))
  expect(list.every(line => line.length <= COLS)).toBe(true)
  expect(list[list.length - 1]).toMatch(/^and \d+ more$/)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('a key-like text is masked in every place it is drawn', async ($, on) => {
  const key = 'sk-or-v1-' + 'a'.repeat(40)
  const model: PaneModel = {
    ...baseModel(),
    offers: [{ ...NEW_OFFER, text: `Use the key ${key} for calls` }],
    rules: [rule('r-k', 'user', `Never print ${key}`)],
    activity: [{ time: '21:00', verb: 'saved', text: `Key ${key}` }],
  }
  const { ui } = await mountView($, on, model)
  for (const tab of ['tab-offers', 'tab-rules', 'tab-activity']) {
    await ui.press({ plugin: OWNER, key: tab })
    const drawn = (await lines(ui)).join('\n')
    expect(drawn.includes(key)).toBe(false)
    expect(drawn.includes('a'.repeat(20))).toBe(false)
  }
  await ui.press({ plugin: OWNER, key: 'tab-offers' })
  await ui.press({ plugin: OWNER, key: 'edit-o-1' })
  const field = await ui.find({ key: 'edit-field-o-1' })
  expect(String(field?.props.value).includes(key)).toBe(false)
  await ui.unmount()
})

test('offer handlers: save, edit, scope, make hard, save as hard and paging', async ($, on) => {
  const model = { ...baseModel(), offers: [NEW_OFFER, SECOND_OFFER] }
  const { ui, calls, box } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'save-o-1' })
  await ui.press({ plugin: OWNER, key: 'scope-o-1' })
  await ui.press({ plugin: OWNER, key: 'hard-o-1' })
  await ui.press({ plugin: OWNER, key: 'edit-o-1' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-1', text: 'Use pnpm here', kind: 'submit' })
  expect(calls).toEqual([
    ['onSave', 'o-1'],
    ['onChangeScope', 'o-1', 'user'],
    ['onMakeHard', 'o-1'],
    ['onEdit', 'o-1', 'Use pnpm here'],
  ])
  expect(await ui.find({ key: 'edit-field-o-1' })).toBeUndefined()

  box.model = { ...model, offers: [{ ...NEW_OFFER, hardPreview: { total: 0, count: 0, calls: [] } }, SECOND_OFFER] }
  await ui.press({ plugin: OWNER, key: 'offer-next' })
  expect(await lines(ui)).toContain('Offer 2 of 2 ‹ ›')
  await ui.press({ plugin: OWNER, key: 'offer-prev' })
  expect(await lines(ui)).toContain('No tool calls yet in this session.')
  await ui.press({ plugin: OWNER, key: 'hard-save-o-1' })
  expect(calls[4]).toEqual(['onSaveAsHard', 'o-1'])
  await ui.unmount()
})

test('an offer against CLAUDE.md asks Save anyway for Save, Save as hard and an edit', async ($, on) => {
  const offer: PaneOffer = { ...NEW_OFFER, contradicts: true }
  const model = { ...baseModel(), offers: [offer] }
  const { ui, calls, box } = await mountView($, on, model)

  // Plain Save: nothing is saved until Save anyway.
  await ui.press({ plugin: OWNER, key: 'save-o-1' })
  expect(calls).toEqual([])
  expect(await ui.find({ key: 'save-anyway-o-1' })).toBeDefined()
  await ui.press({ plugin: OWNER, key: 'save-cancel-o-1' })
  expect(calls).toEqual([])
  await ui.press({ plugin: OWNER, key: 'save-o-1' })
  await ui.press({ plugin: OWNER, key: 'save-anyway-o-1' })
  expect(calls).toEqual([['onSave', 'o-1']])

  // An edit: the question first, then the edited text on Save anyway.
  await ui.press({ plugin: OWNER, key: 'edit-o-1' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-1', text: 'Use npm here', kind: 'submit' })
  expect(calls).toHaveLength(1)
  await ui.press({ plugin: OWNER, key: 'save-cancel-o-1' })
  expect(calls).toHaveLength(1)
  await ui.press({ plugin: OWNER, key: 'edit-o-1' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-1', text: 'Use npm here', kind: 'submit' })
  await ui.press({ plugin: OWNER, key: 'save-anyway-o-1' })
  expect(calls[1]).toEqual(['onEdit', 'o-1', 'Use npm here'])

  // Save as hard: the question first, then onSaveAsHard.
  box.model = { ...model, offers: [{ ...offer, hardPreview: { total: 0, count: 0, calls: [] } }] }
  await ui.redraw()
  await ui.press({ plugin: OWNER, key: 'hard-save-o-1' })
  expect(calls).toHaveLength(2)
  await ui.press({ plugin: OWNER, key: 'save-cancel-o-1' })
  expect(calls).toHaveLength(2)
  await ui.press({ plugin: OWNER, key: 'hard-save-o-1' })
  await ui.press({ plugin: OWNER, key: 'save-anyway-o-1' })
  expect(calls[2]).toEqual(['onSaveAsHard', 'o-1'])
  expect(calls).toHaveLength(3)
  await ui.unmount()
})

test('update and clash handlers: replace, keep both, keep old, edit and retire the rule', async ($, on) => {
  const model = { ...baseModel(), offers: [UPDATE_OFFER, CLASH_OFFER] }
  const { ui, calls } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'replace-o-3' })
  await ui.press({ plugin: OWNER, key: 'keep-both-o-3' })
  await ui.press({ plugin: OWNER, key: 'keep-old-o-3' })
  await ui.press({ plugin: OWNER, key: 'offer-next' })
  await ui.press({ plugin: OWNER, key: 'keep-both-o-4' })
  await ui.press({ plugin: OWNER, key: 'retire-rule-o-4' })
  await ui.press({ plugin: OWNER, key: 'edit-rule-o-4' })
  await ui.input({ plugin: OWNER, key: 'edit-rule-field-o-4', text: 'Run unit tests locally', kind: 'submit' })
  expect(calls).toEqual([
    ['onReplace', 'o-3'],
    ['onKeepBoth', 'o-3'],
    ['onKeepOld', 'o-3'],
    ['onKeepBoth', 'o-4'],
    ['onRetireRule', 'o-4'],
    ['onEditRule', 'o-4', 'Run unit tests locally'],
  ])
  await ui.unmount()
})

test('rules handlers: select, edit, make hard or soft, retire, restore and remove proven', async ($, on) => {
  const rules: PaneRule[] = [
    ...RULES,
    rule('r-5', 'user', 'Keep answers short', { note: { state: 'proven' } }),
    rule('r-6', 'user', 'Use tabs in Go files', { note: { state: 'removed', removed: '20 Dec' } }),
  ]
  const { ui, calls } = await mountView($, on, { ...baseModel(), rules })
  // The first rule shown is selected until another is picked.
  await ui.press({ plugin: OWNER, key: 'rule-hard' })
  await ui.press({ plugin: OWNER, key: 'rule-r-3' })
  await ui.press({ plugin: OWNER, key: 'rule-hard' })
  await ui.press({ plugin: OWNER, key: 'rule-retire' })
  await ui.press({ plugin: OWNER, key: 'rule-edit' })
  await ui.input({ plugin: OWNER, key: 'rule-edit-field', text: 'Run tests on CI only', kind: 'submit' })
  await ui.press({ plugin: OWNER, key: 'restore-r-6' })
  await ui.press({ plugin: OWNER, key: 'remove-proven' })
  expect(calls).toEqual([
    ['onRuleSetHard', 'r-1', true],
    ['onRuleSetHard', 'r-3', false],
    ['onRuleRetire', 'r-3'],
    ['onRuleEdit', 'r-3', 'Run tests on CI only'],
    ['onRestore', 'r-6'],
    ['onRemoveAllProven'],
  ])
  await ui.unmount()
})

test('first-run handlers: review and not now', async ($, on) => {
  const { ui, calls } = await mountView($, on, { ...baseModel(), firstRun: { notes: 1, projects: 1 } })
  expect(await lines(ui)).toContain('Review 1 memory note from 1 project?')
  await ui.press({ plugin: OWNER, key: 'review' })
  await ui.press({ plugin: OWNER, key: 'review-not-now' })
  expect(calls).toEqual([['onReview'], ['onNotNow']])
  await ui.unmount()
})

test('note clash in shadow mode: Keep both is drawn dim and does nothing', async ($, on) => {
  const model = baseModel()
  model.status = { ...model.status, shadow: true }
  model.offers = [CLASH_OFFER]
  const { ui, calls } = await mountView($, on, model)
  const keepBoth = await ui.find({ key: `keep-both-${CLASH_OFFER.id}` })
  expect(keepBoth?.props.dimColor).toBe(true)
  await ui.press({ plugin: OWNER, key: `keep-both-${CLASH_OFFER.id}` })
  expect(calls).toEqual([])
  await ui.unmount()
})

test('a missed line from the model keeps "Nothing was blocked." when cut', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    // The model's text, which leaves the tail to the view.
    activity: [{ time: '21:26', verb: 'missed', text: 'OpenRouter sent an answer that could not be read.' }],
  }
  const { ui } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  const line = (await lines(ui)).find(item => item.startsWith('21:26  missed'))
  expect(line?.endsWith(' Nothing was blocked.')).toBe(true)
  expect((line ?? '').length).toBeLessThanOrEqual(COLS)
  await ui.unmount()
})

test('an edit that fails keeps its field open; one that works closes it', async ($, on) => {
  let ok = false
  const model = { ...baseModel(), offers: [NEW_OFFER] }
  const { ui } = await mountView($, on, model, { onEdit: async () => ok })
  await ui.press({ plugin: OWNER, key: 'edit-o-1' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-1', text: '', kind: 'submit' })
  expect(await ui.find({ key: 'edit-field-o-1' })).toBeDefined()
  ok = true
  await ui.input({ plugin: OWNER, key: 'edit-field-o-1', text: 'Use pnpm here', kind: 'submit' })
  expect(await ui.find({ key: 'edit-field-o-1' })).toBeUndefined()
  await ui.unmount()
})
