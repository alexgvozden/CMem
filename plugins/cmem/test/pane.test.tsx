import type { Atom } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { DETAIL_GUTTER, PANE_ROWS, renderPaneView, windowAround, wordRows } from '../src/pane'
import type {
  PaneActivity,
  PaneClashResult,
  PaneDetail,
  PaneHandlers,
  PaneModel,
  PaneOffer,
  PaneRule,
  PaneViewStore,
} from '../src/pane'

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
    'onBothApply',
    'onUseNote',
    'onMerge',
    'onKeepRule',
    'onClashResultDone',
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
    'onTryAgain',
    'onActivityScope',
    'onBroadUse',
    'onBroadSaveWords',
    'onBroadKeep',
  ]
  const handlers = Object.fromEntries(
    names.map(name => [name, (...args: unknown[]) => void calls.push([name, ...args])]),
  ) as unknown as PaneHandlers
  // Ask records its call too; with no fake given it answers as if no model were there.
  handlers.onImprove = async (...args: [string, string]) => {
    calls.push(['onImprove', ...args])
    return { ok: false, reason: 'no model' }
  }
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
  old: { text: 'Run tests on CI, not locally', source: 'this project · fired 4' },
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

/** Activity rows, newest first, each with its key and the lines its Details show. */
const ACTIVITY: PaneActivity[] = [
  {
    key: 'a-1',
    time: '21:22',
    verb: 'refused',
    text: 'Run tests on CI, not locally',
    details: ['2026-12-05 21:22:04', 'Rule: Run tests on CI, not locally', 'Scope: project my-app', 'Kind: blocks a tool call that breaks it', 'Fired 4'],
  },
  {
    key: 'a-2',
    time: '21:22',
    verb: 'added',
    text: '2 rules to your prompt',
    details: ['2026-12-05 21:22:01', '2 rules: Answer in British English; Run tests on CI, not locally'],
  },
  {
    key: 'a-3',
    time: '21:20',
    verb: 'offered',
    text: 'Answer in British English',
    details: ['2026-12-05 21:20:40', 'Offer: Answer in British English'],
  },
  {
    key: 'a-4',
    time: '21:18',
    verb: 'saved',
    text: 'Use pnpm, not npm, in this repo',
    details: ['2026-12-05 21:18:12', 'Offer: Use pnpm, not npm, in this repo', 'Became rule r-4'],
  },
  {
    key: 'a-5',
    time: '21:05',
    verb: 'missed',
    text: 'The classifier timed out.',
    details: ['2026-12-05 21:05:33', 'Reason: timeout'],
  },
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
  // A field's frame: the bar's column (only ▌) beside the field's rows. The bar is left out, so a field reads as before.
  if (el.type === 'Box') {
    const kids = [el.children ?? props.children].flat(Infinity)
    const isBar = (kid: unknown) => (kid as { type?: unknown })?.type === 'Box' && /^▌+$/.test(textOf(kid))
    if (kids.some(isBar)) return linesOf(kids.filter(kid => !isBar(kid)))
  }
  // A field of several rows takes them all, its text in the first ones.
  if (el.type === 'Input' && typeof props.rows === 'number' && props.rows > 1) {
    const line = textOf(node)
    const filled = Math.max(1, Math.ceil(line.length / COLS))
    return [line, ...Array.from({ length: Math.max(0, props.rows - filled) }, () => '▏')]
  }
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
  cols: number = COLS,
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
  const mounted = await $.ui.mount(cols === COLS ? MOUNT : { ...MOUNT, props: { ...MOUNT.props, bodyColumns: cols } })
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
    '[ Save ][ Edit ][ Block if broken ][ Dismiss ]',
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

test('Block if broken preview: the count, the calls and Save as blocking', async ($, on) => {
  const offer: PaneOffer = {
    ...NEW_OFFER,
    hardPreview: { total: 14, count: 1, calls: ['Bash: npm install left-pad'] },
  }
  const { ui } = await mountView($, on, { ...baseModel(), offers: [offer] })
  const drawn = await lines(ui)
  show('make hard preview', drawn)
  expect(drawn).toContain('If saved as blocking, this rule would have blocked 1 of the last 14 tool calls.')
  expect(drawn).toContain('Bash: npm install left-pad')
  expect(drawn).toContain('[ Save as blocking ]')
  expect(await ui.find({ key: 'hard-o-1' })).toBeUndefined()
  await ui.unmount()
})

test('8.20: the top line ends with the busy word while an action runs', async ($, on) => {
  const base = baseModel()
  const { ui } = await mountView($, on, { ...base, status: { ...base.status, busy: 'Saving…' }, offers: [NEW_OFFER] })
  const drawn = await lines(ui)
  show('busy', drawn)
  // At this narrow width the word wraps to its own row, as status parts do.
  expect(drawn.slice(0, 2)).toEqual(['CMem · key set · classifier on · 6 yours · 4 this project', 'Saving…'])
  await ui.unmount()
})

test('update offer: old and new with Use new, Keep both and Keep old, and the hint', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [UPDATE_OFFER] })
  const drawn = await lines(ui)
  show('update', drawn)
  expect(drawn).toContain('Update to a rule you have')
  expect(drawn).toContain('Old · yours · fired 31')
  expect(drawn).toContain('Write commit messages in the past tense')
  expect(drawn).toContain('New · heard just now')
  expect(drawn).toContain('Write commit messages in the present tense')
  expect(drawn).toContain('[ Use new ][ Keep both ][ Keep old ]')
  expect((await ui.find({ key: 'update-actions-o-3' }))?.props.columnGap).toBe(2)
  expect(drawn).toContain(
    'Use new replaces the old rule · Keep both saves the new one as well · Keep old drops this offer',
  )
  expect((await ui.find({ type: 'Text', text: /^Use new replaces the old rule/ }))?.props.dimColor).toBe(true)
  await ui.unmount()
})

test('note clash: the note, the rule, their four buttons, the hint and the Merge field', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [CLASH_OFFER] })
  const drawn = await lines(ui)
  show('note clash', drawn)
  expect(drawn).toContain('Clash: a memory note and a rule disagree')
  // Each side is its own block: label and source, then the text, a blank row between them.
  const at = drawn.indexOf('Memory note · my-app · memory/testing.md')
  expect(drawn.slice(at, at + 5)).toEqual([
    'Memory note · my-app · memory/testing.md',
    'Run the unit tests locally before each commit',
    ' ',
    'Rule · this project · fired 4',
    'Run tests on CI, not locally',
  ])
  expect(drawn).toContain('[ Both apply ][ Use the note ][ Merge ][ Keep the rule ]')
  expect((await ui.find({ key: 'clash-actions-o-4' }))?.props.columnGap).toBe(2)
  expect((await ui.find({ key: 'both-o-4' }))?.props.variant).toBe('primary')
  expect(drawn).toContain(
    'Both apply keeps both · Use the note replaces the rule · Merge edits one rule from both · Keep the rule links the note to it',
  )
  expect((await ui.find({ type: 'Text', text: /^Both apply keeps both/ }))?.props.dimColor).toBe(true)
  // Merge opens a field prefilled with the rule, says what is replaced, and turns into Cancel merge.
  // The rule's text shows once: in the field, not also in the Rule block.
  await ui.press({ plugin: OWNER, key: 'merge-o-4' })
  const merging = await lines(ui)
  show('note clash merging', merging)
  expect(merging).toContain('Merged rule · replaces the rule; the note stays as it is')
  expect(merging).toContain('Edit the rule, then Save:')
  expect((await ui.find({ key: 'merge-field-o-4' }))?.props.value).toBe('Run tests on CI, not locally')
  expect(merging.filter(line => line.includes('Run tests on CI, not locally'))).toHaveLength(1)
  expect(await ui.find({ key: 'merge-field-o-4-ask' })).toBeDefined()
  // While merging only Save and Cancel merge show; the other choices come back after.
  expect(merging).toContain('[ Save ][ Cancel merge ]')
  expect(await ui.find({ key: 'both-o-4' })).toBeUndefined()
  expect(rowsOf(merging)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'merge-o-4' })
  expect(await ui.find({ key: 'merge-field-o-4' })).toBeUndefined()
  expect(await lines(ui)).toContain('[ Both apply ][ Use the note ][ Merge ][ Keep the rule ]')
  await ui.unmount()
})

test('note clash between two notes with no rule: only Keep both', async ($, on) => {
  const offer: PaneOffer = { ...CLASH_OFFER, noRule: true }
  const { ui, calls } = await mountView($, on, { ...baseModel(), offers: [offer] })
  const drawn = await lines(ui)
  expect(drawn).toContain('[ Keep both ]')
  expect(await ui.find({ key: 'both-o-4' })).toBeUndefined()
  expect(await ui.find({ key: 'merge-o-4' })).toBeUndefined()
  await ui.press({ plugin: OWNER, key: 'keep-both-o-4' })
  expect(calls).toEqual([['onKeepBoth', 'o-4']])
  await ui.unmount()
})

// Step 8.16: Claude's reading of a clash. Demo texts only.
const LONG_NOTE =
  'Testing notes for this repo. The full suite is slow on this laptop, so keep runs short. ' +
  'Run the unit tests locally before each commit, then push. Integration tests need the database.'
const NOTE_QUOTE = 'Run the unit tests locally before each commit'
const SUGGESTED = 'Run the unit tests locally before each commit; run the integration tests on CI only.'
const SUGGESTED_CLASH: PaneOffer = {
  ...CLASH_OFFER,
  note: { ...CLASH_OFFER.note!, text: LONG_NOTE },
  resolution: {
    state: 'ready',
    noteQuote: NOTE_QUOTE,
    ruleQuote: 'not locally',
    why: 'The note runs unit tests on this machine; the rule keeps every test off it.',
    text: SUGGESTED,
  },
}

test('note clash with a suggestion: whole texts, clashing words marked, Accept saves it', async ($, on) => {
  const { ui, calls } = await mountView($, on, { ...baseModel(), offers: [SUGGESTED_CLASH] })
  const drawn = await lines(ui)
  show('note clash suggested', drawn)
  // The note's clashing sentence and the whole rule are in view.
  expect(drawn.some(line => line.includes(NOTE_QUOTE))).toBe(true)
  expect(drawn).toContain('Run tests on CI, not locally')
  // The clashing words are their own Text, bold in the accent.
  for (const words of [NOTE_QUOTE, 'not locally']) {
    const marked = await ui.find({ type: 'Text', text: new RegExp(`^${words}$`) })
    expect(marked?.props.bold).toBe(true)
    expect(marked?.props.color).toBe('warning')
  }
  expect(drawn).toContain('Why: The note runs unit tests on this machine; the rule keeps every test off it.')
  expect(drawn).toContain('Suggested rule · Claude wrote it; it replaces the rule')
  expect(drawn).toContain(SUGGESTED)
  expect(drawn).toContain('[ Accept suggestion ][ Edit ]')
  expect(drawn).toContain('[ Both apply ][ Use the note ][ Keep the rule ]')
  expect((await ui.find({ key: 'accept-o-4' }))?.props.variant).toBe('primary')
  expect((await ui.find({ key: 'both-o-4' }))?.props.variant).toBeUndefined()
  expect(await ui.find({ key: 'merge-o-4' })).toBeUndefined()
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'accept-o-4' })
  expect(calls).toEqual([['onMerge', 'o-4', SUGGESTED]])
  await ui.unmount()
})

test("note clash suggestion's Edit opens the merge field holding it", async ($, on) => {
  const { ui, calls } = await mountView($, on, { ...baseModel(), offers: [SUGGESTED_CLASH] })
  await ui.press({ plugin: OWNER, key: 'edit-suggestion-o-4' })
  const merging = await lines(ui)
  show('note clash suggestion edit', merging)
  expect((await ui.find({ key: 'merge-field-o-4' }))?.props.value).toBe(SUGGESTED)
  expect(merging).toContain('[ Save ][ Cancel merge ]')
  expect(rowsOf(merging)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'merge-save-o-4' })
  expect(calls).toEqual([['onMerge', 'o-4', SUGGESTED]])
  await ui.unmount()
})

test('note clash while Claude reads it: one dim line, the four buttons as before', async ($, on) => {
  const offer: PaneOffer = { ...CLASH_OFFER, resolution: { state: 'loading' } }
  const { ui } = await mountView($, on, { ...baseModel(), offers: [offer] })
  const drawn = await lines(ui)
  expect(drawn).toContain('Claude is reading this clash to suggest one rule…')
  expect((await ui.find({ type: 'Text', text: /^Claude is reading this clash/ }))?.props.dimColor).toBe(true)
  expect(drawn).toContain('[ Both apply ][ Use the note ][ Merge ][ Keep the rule ]')
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('note clash whose suggestion failed: one dim line with the reason, the four buttons as before', async ($, on) => {
  const offer: PaneOffer = { ...CLASH_OFFER, resolution: { state: 'failed', reason: 'timed out' } }
  const { ui } = await mountView($, on, { ...baseModel(), offers: [offer] })
  const drawn = await lines(ui)
  expect(drawn).toContain('No suggestion from Claude (timed out). /cmem asks again.')
  expect((await ui.find({ type: 'Text', text: /^No suggestion from Claude/ }))?.props.dimColor).toBe(true)
  expect(drawn).toContain('[ Both apply ][ Use the note ][ Merge ][ Keep the rule ]')
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('a long note is shown around its clashing words', async () => {
  const shown = windowAround(LONG_NOTE, NOTE_QUOTE, 80)
  expect(shown.length).toBeLessThanOrEqual(80)
  expect(shown.startsWith('…')).toBe(true)
  expect(shown).toContain(NOTE_QUOTE)
  // Without the quote, or when it fits, the text starts at its beginning.
  expect(windowAround(LONG_NOTE, undefined, 80).startsWith('Testing notes')).toBe(true)
  expect(windowAround('Short note', NOTE_QUOTE, 80)).toBe('Short note')
})

test('rows are counted as the terminal wraps them, by words', async () => {
  expect(wordRows('', 10)).toBe(1)
  expect(wordRows('aaaa bbbb', 9)).toBe(1)
  expect(wordRows('aaaa bbbb cccc dd', 10)).toBe(2)
  // 20 characters: two rows by characters, but three by words.
  expect(wordRows('aaaaaa bbbbbb cccccc', 10)).toBe(3)
  // A word longer than the width is broken across rows.
  expect(wordRows('aaaaaaaaaaaaaaa', 10)).toBe(2)
  expect(wordRows('x aaaaaaaaaaaaaaa y', 10)).toBe(3)
})

const CLASH_RESULT_TEXT = 'Run the unit tests locally before each commit'

test('clash result: each choice says what happened, shows the rule, Edit and Done', async ($, on) => {
  const words: Array<[NonNullable<PaneClashResult>['choice'], string]> = [
    ['both', 'Saved: both rules apply'],
    ['note', "The note's rule replaced the rule"],
    ['merge', 'Merged rule saved'],
    ['keep', 'Kept the rule; note linked'],
  ]
  // One mount per test: the model changes between the choices.
  const { ui, calls, box } = await mountView($, on, baseModel())
  for (const [choice, head] of words) {
    const clashResult: PaneClashResult = { choice, ruleId: 'r-o-4', text: CLASH_RESULT_TEXT }
    box.model = { ...baseModel(), clashResult }
    calls.length = 0
    await ui.redraw()
    const drawn = await lines(ui)
    if (choice === 'both') show('clash result', drawn)
    // The Offers tab opens on it, with no "no offers" hint under it.
    expect(below(drawn)[0]).toBe('Offers 0 · Rules 0 · Activity')
    const at = drawn.indexOf(head)
    expect(at).toBeGreaterThan(0)
    expect(drawn.slice(at, at + 3)).toEqual([head, CLASH_RESULT_TEXT, '[ Edit ][ Done ]'])
    const headText = await ui.find({ type: 'Text', text: new RegExp(`^${head}$`) })
    expect(headText?.props.bold).toBe(true)
    expect(headText?.props.color).toBeDefined()
    expect((await ui.find({ key: 'clash-result-actions' }))?.props.columnGap).toBe(2)
    expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
    await ui.press({ plugin: OWNER, key: 'clash-result-done' })
    expect(calls).toEqual([['onClashResultDone']])
  }
  await ui.unmount()
})

test('clash result editing: Edit opens the rule field, Save edits that rule and clears the result', async ($, on) => {
  const clashResult: PaneClashResult = { choice: 'both', ruleId: 'r-o-4', text: CLASH_RESULT_TEXT }
  const { ui, calls, values } = await mountView($, on, { ...baseModel(), clashResult })
  await ui.press({ plugin: OWNER, key: 'clash-result-edit' })
  expect(values.get('paneEdit')).toEqual({ kind: 'rule', id: 'r-o-4' })
  const drawn = await lines(ui)
  show('clash result editing', drawn)
  expect((await ui.find({ key: 'clash-result-edit-field' }))?.props.value).toBe(CLASH_RESULT_TEXT)
  // While editing only Save and Cancel edit show; Done comes back after.
  expect(drawn).toContain('[ Save ][ Cancel edit ]')
  expect(await ui.find({ key: 'clash-result-done' })).toBeUndefined()
  // The field holds the text; it is not drawn a second time above it.
  expect(drawn.filter(line => line === CLASH_RESULT_TEXT)).toEqual([])
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.input({ plugin: OWNER, key: 'clash-result-edit-field', text: 'Run the unit tests before each push', kind: 'submit' })
  expect(calls).toEqual([['onRuleEdit', 'r-o-4', 'Run the unit tests before each push'], ['onClashResultDone']])
  expect(values.get('paneEdit')).toBe(null)
  expect(await ui.find({ key: 'clash-result-edit-field' })).toBeUndefined()
  await ui.unmount()
})

test('clash result: a failed edit keeps the field and the result; Cancel edit closes the field', async ($, on) => {
  const clashResult: PaneClashResult = { choice: 'merge', ruleId: 'r-3', text: 'Run tests on CI, not locally' }
  const { ui, calls } = await mountView($, on, { ...baseModel(), clashResult }, {
    onRuleEdit: async () => false,
  })
  await ui.press({ plugin: OWNER, key: 'clash-result-edit' })
  await ui.input({ plugin: OWNER, key: 'clash-result-edit-field', text: '', kind: 'submit' })
  expect(await ui.find({ key: 'clash-result-edit-field' })).toBeDefined()
  expect(calls).toEqual([])
  await ui.press({ plugin: OWNER, key: 'clash-result-edit' })
  expect(await ui.find({ key: 'clash-result-edit-field' })).toBeUndefined()
  expect(await lines(ui)).toContain('[ Edit ][ Done ]')
  await ui.unmount()
})

test('clash result: moving to another offer clears it', async ($, on) => {
  const clashResult: PaneClashResult = { choice: 'keep', ruleId: 'r-3', text: 'Run tests on CI, not locally' }
  const { ui, calls, values } = await mountView($, on, { ...baseModel(), offers: [NEW_OFFER, SECOND_OFFER], clashResult })
  const drawn = await lines(ui)
  // The result sits above the offer card, a blank row between them.
  const at = drawn.indexOf('Kept the rule; note linked')
  expect(drawn.slice(at, at + 5)).toEqual([
    'Kept the rule; note linked',
    'Run tests on CI, not locally',
    '[ Edit ][ Done ]',
    ' ',
    'Offer 1 of 2 ‹ ›',
  ])
  await ui.press({ plugin: OWNER, key: 'offer-next' })
  expect(calls).toEqual([['onClashResultDone']])
  expect(values.get('offerIndex')).toBe(1)
  await ui.unmount()
})

test('a shadow pane draws no clash result', async ($, on) => {
  const model = baseModel()
  model.status = { ...model.status, shadow: true }
  const clashResult: PaneClashResult = { choice: 'both', ruleId: 'r-o-4', text: CLASH_RESULT_TEXT }
  const { ui } = await mountView($, on, { ...model, clashResult })
  expect(await ui.find({ type: 'Text', text: /^Saved: both rules apply$/ })).toBeUndefined()
  expect(await ui.find({ key: 'clash-result-done' })).toBeUndefined()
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
  expect(drawn).toContain('● blocks  Run tests on CI, not locally   fired 4')
  expect(drawn).toContain('○  Write commit messages in the past tense   fired 31')
  expect(drawn).toContain('○  Keep answers short   fired 0  [proven]')
  expect(drawn).toContain('○  Use tabs in Go files   note removed 20 Dec · [ Restore ]')
  expect(drawn).toContain('[ Remove all proven (1) ]')
  expect(drawn).toContain('Selected: [ Edit ][ Block if broken ][ Retire ]')
  await ui.unmount()
})

test('cmem-only on: the status part, the trial notice on day 7, Keep and no Restore button', async ($, on) => {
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
  expect(drawn).toContain('Trial ends today: open the stats, then Keep, or /cmem-only off')
  expect(drawn).toContain('CMem-only: [ Keep ]')
  expect(drawn.some(l => l.includes('Restore'))).toBe(false)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'cmem-only-keep' })
  expect(calls).toEqual([['onCmemOnlyKeep']])

  // Kept: no CMem-only row at all.
  box.model = { ...model, status: { ...baseModel().status, cmemOnly: { since: '30 Nov', day: 7, trialDays: 7, kept: true } } }
  await ui.redraw()
  const kept = await lines(ui)
  expect(kept.some(l => l.includes('[ Keep ]'))).toBe(false)
  expect(kept.some(l => l.startsWith('Trial '))).toBe(false)

  // After `/cmem-only off` in a terminal: auto memory on, and Turn on again.
  box.model = { ...model, status: { ...baseModel().status, cmemOnly: null } }
  await ui.redraw()
  const after = await lines(ui)
  expect(header(after)).toBe('CMem · key set · classifier on · auto memory on · 6 yours · 4 this project')
  expect(after).toContain('[ Turn on CMem-only ]')
  await ui.unmount()
})

test('cmem-only after the trial: the end date, Keep or /cmem-only off; a failed restore in the status part', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    status: { ...baseModel().status, cmemOnly: { since: '30 Nov', day: 9, trialDays: 7, kept: false, ended: '6 Dec' } },
    rules: RULES,
    cmemOnly: { confirm: null, notice: null },
  }
  const { ui, box } = await mountView($, on, model)
  const drawn = await lines(ui)
  expect(header(drawn)).toBe('CMem · key set · classifier on · CMem-only: on since 30 Nov, trial ended · 6 yours · 4 this project')
  expect(drawn).toContain('Trial ended on 6 Dec: Keep, or /cmem-only off')
  expect(drawn).toContain('CMem-only: [ Keep ]')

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
  expect(drawn).toContain('● blocks  Run tests on CI, not locally   fired 4  [clash]')
  // The selected rule blocks here, so the row offers Stop blocking.
  await ui.press({ plugin: OWNER, key: 'rule-r-9' })
  expect(await lines(ui)).toContain('Selected: [ Edit ][ Stop blocking ][ Retire ]')
  await ui.unmount()
})

test('activity: newest first, refused in the accent, missed dim', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    activity: ACTIVITY,
  }
  const { ui, values } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  expect(values.get('paneTab')).toBe('activity')
  const drawn = await lines(ui)
  show('activity', drawn)
  expect(below(drawn)[1]).toBe('  21:22  refused  Run tests on CI, not locally')
  expect(below(drawn)[2]).toBe('  21:22  added    2 rules to your prompt')
  expect(drawn.includes('Details')).toBe(false)
  // At 60 columns the reason is cut, never the words that say nothing was blocked.
  const missedLine = drawn.find(line => line.startsWith('  21:05  missed   The classifier'))
  expect(missedLine?.endsWith(' Nothing was blocked.')).toBe(true)
  expect((missedLine ?? '').length).toBeLessThanOrEqual(COLS)
  const refused = await ui.find({ type: 'Text', text: /^refused/ })
  expect(refused?.props.color).toBe('warning')
  const missed = await ui.find({ type: 'Text', text: /^missed/ })
  expect(missed?.props.dimColor).toBe(true)
  expect(missed?.props.color).toBeUndefined()
  await ui.unmount()
})

test('activity details: a press shows the row details, a second press hides them', async ($, on) => {
  const model: PaneModel = { ...baseModel(), rules: RULES, activity: ACTIVITY }
  const { ui, values } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  await ui.press({ plugin: OWNER, key: 'activity-row-a-1' })
  expect(values.get('selectedActivity')).toBe('a-1')
  const drawn = await lines(ui)
  show('activity details', drawn)
  expect(below(drawn)[1]).toBe('› 21:22  refused  Run tests on CI, not locally')
  expect(below(drawn)[2]).toBe('  21:22  added    2 rules to your prompt')
  const at = drawn.indexOf('Details')
  expect(at).toBeGreaterThan(0)
  expect(drawn.slice(at + 1, at + 4)).toEqual([
    '2026-12-05 21:22:04',
    'Rule: Run tests on CI, not locally',
    'Scope: project my-app',
  ])
  expect((await ui.find({ type: 'Text', text: /^Details$/ }))?.props.bold).toBe(true)
  expect((await ui.find({ key: 'activity-detail-0' }))?.props.paddingLeft).toBe(2)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  // Another row moves the selection; the selected row again clears it.
  await ui.press({ plugin: OWNER, key: 'activity-row-a-2' })
  const moved = await lines(ui)
  expect(below(moved)[2]).toBe('› 21:22  added    2 rules to your prompt')
  // A detail line wider than the pane wraps, whole, and its rows are counted.
  expect(moved.includes('2 rules: Answer in British English; Run tests on CI, not locally')).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^2 rules: Answer/ }))?.props.wrap).toBeUndefined()
  expect(rowsOf(moved)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'activity-row-a-2' })
  expect(values.get('selectedActivity')).toBe(null)
  const closed = await lines(ui)
  expect(closed.includes('Details')).toBe(false)
  expect(below(closed)[2]).toBe('  21:22  added    2 rules to your prompt')
  await ui.unmount()
})

test('activity details trigger: a refused row names the tool and command, an added row the words', async ($, on) => {
  const activity: PaneActivity[] = ACTIVITY.map(row =>
    row.key === 'a-1'
      ? { ...row, details: [row.details[0], 'Tool: Bash', 'Command: npm test -- --watch=false', ...row.details.slice(1)] }
      : row.key === 'a-2'
        ? { ...row, details: [row.details[0], 'Matched: tests, CI', ...row.details.slice(1)] }
        : row,
  )
  const { ui } = await mountView($, on, { ...baseModel(), rules: RULES, activity })
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  await ui.press({ plugin: OWNER, key: 'activity-row-a-1' })
  const drawn = await lines(ui)
  show('activity details trigger', drawn)
  const at = drawn.indexOf('Details')
  expect(drawn.slice(at + 1, at + 5)).toEqual([
    '2026-12-05 21:22:04',
    'Tool: Bash',
    'Command: npm test -- --watch=false',
    'Rule: Run tests on CI, not locally',
  ])
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'activity-row-a-2' })
  const added = await lines(ui)
  show('activity details matched', added)
  const from = added.indexOf('Details')
  expect(added.slice(from + 1, from + 3)).toEqual(['2026-12-05 21:22:01', 'Matched: tests, CI'])
  expect(rowsOf(added)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

const LABELLED: PaneDetail[] = [
  { label: 'When', text: '2026-12-05 21:22:04 · this chat' },
  { label: 'Trigger', text: "Claude's tool call: Bash" },
  { label: 'CMem did', text: 'refused the call' },
  { text: '' },
  { label: 'Rule', text: 'Run tests on CI, not locally', tone: 'bold' },
  { label: '', text: 'yours, every project · fired 3 times', tone: 'dim' },
]

/** Opens row a-1 with labelled details at `cols` columns and checks what is drawn. */
async function checkLabelled(
  $: Parameters<Parameters<typeof test>[1]>[0],
  on: Parameters<Parameters<typeof test>[1]>[1],
  cols: number,
): Promise<void> {
  const activity: PaneActivity[] = ACTIVITY.map(row => (row.key === 'a-1' ? { ...row, details: LABELLED } : row))
  const { ui } = await mountView($, on, { ...baseModel(), rules: RULES, activity }, {}, cols)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  await ui.press({ plugin: OWNER, key: 'activity-row-a-1' })
  const drawn = await lines(ui)
  show(`activity details labelled ${cols}`, drawn)
  const at = drawn.indexOf('Details')
  // In a gutter the label and its text are separate boxes, so they read joined here; inline, a space parts them.
  const gap = cols >= 40 ? '' : ' '
  expect(drawn.slice(at + 1, at + 7)).toEqual([
    `When${gap}2026-12-05 21:22:04 · this chat`,
    `Trigger${gap}Claude's tool call: Bash`,
    `CMem did${gap}refused the call`,
    ' ',
    `Rule${gap}Run tests on CI, not locally`,
    'yours, every project · fired 3 times',
  ])
  // The label is dim, the rule's text bold, its facts dim.
  const label = await ui.find({ type: 'Text', text: /^Trigger ?$/ })
  expect(label?.props.dimColor).toBe(true)
  const rule = await ui.find({ type: 'Text', text: /Run tests on CI, not locally$/ })
  expect(rule?.props.bold).toBe(true)
  const facts = await ui.find({ type: 'Text', text: /^yours, every project/ })
  expect(facts?.props.dimColor).toBe(true)
  // At 40+ columns each labelled line has a gutter of its own width; below, none.
  const boxes = await ui.findAll({ type: 'Box' })
  expect(boxes.filter(box => box.props.width === DETAIL_GUTTER).length).toBe(cols >= 40 ? 5 : 0)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
}

test('activity details with labels: a dim label column beside the text, blank rows kept (step 8.21)', async ($, on) => {
  await checkLabelled($, on, COLS)
})

test('activity details with labels below 40 columns: the label goes in front of its text (step 8.21)', async ($, on) => {
  await checkLabelled($, on, 36)
})

test('activity: an opened row stays in the list when its long details leave room for fewer rows (step 8.21)', async ($, on) => {
  const long: PaneDetail[] = Array.from({ length: 16 }, (_, n) => ({ label: n === 0 ? 'When' : '', text: `detail line ${n + 1}` }))
  const activity: PaneActivity[] = ACTIVITY.map(row => (row.key === 'a-4' ? { ...row, details: long } : row))
  const { ui } = await mountView($, on, { ...baseModel(), rules: RULES, activity })
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  await ui.press({ plugin: OWNER, key: 'activity-row-a-4' })
  const drawn = await lines(ui)
  show('activity opened row kept', drawn)
  expect(drawn.some(line => line.startsWith('› 21:18  saved'))).toBe(true)
  expect(drawn.some(line => /and \d+ more/.test(line))).toBe(true)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

const CHATS: PaneActivity[] = ACTIVITY.map((row, index) => ({
  ...row,
  chat: index < 2 ? { label: 'this chat', current: true } : { label: 'my-app 20:40', current: false },
}))

test('activity scope: Show This chat · All chats, the chosen one marked, a press calls the handler', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    activity: CHATS.slice(0, 2),
    activityScope: { scope: 'this', thisChat: 2, allChats: 5 },
  }
  const { ui, calls } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  const drawn = await lines(ui)
  show('activity scope this', drawn)
  expect(below(drawn)[1]).toBe('Show: This chat · All chats')
  const chosen = await ui.find({ type: 'Text', text: /^This chat$/ })
  expect(chosen?.props.bold).toBe(true)
  expect(chosen?.props.underline).toBe(true)
  expect(chosen?.props.color).toBe('warning')
  const other = await ui.find({ type: 'Text', text: /^All chats$/ })
  expect(other?.props.bold).toBeFalsy()
  expect(other?.props.color).toBeUndefined()
  // In This chat no row carries a chat tag.
  expect(below(drawn)[2]).toBe('  21:22  refused  Run tests on CI, not locally')
  await ui.press({ plugin: OWNER, key: 'activity-scope-all' })
  expect(calls.some(call => call[0] === 'onActivityScope' && call[1] === 'all')).toBe(true)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('activity scope: All chats tags rows from other chats, dim, and not those of this chat', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    activity: CHATS,
    activityScope: { scope: 'all', thisChat: 2, allChats: 5 },
  }
  const { ui } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  const drawn = await lines(ui)
  show('activity scope all', drawn)
  expect((await ui.find({ type: 'Text', text: /^All chats$/ }))?.props.bold).toBe(true)
  expect(below(drawn)[2]).toBe('  21:22  refused  Run tests on CI, not locally')
  const offered = drawn.find(line => line.startsWith('  21:20  offered'))
  expect(offered?.startsWith('  21:20  offered  my-app 20:40 · Answer in British')).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^my-app 20:40 · $/ }))?.props.dimColor).toBe(true)
  for (const line of drawn) expect(line.length).toBeLessThanOrEqual(COLS)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  // The details name the chat after the time.
  await ui.press({ plugin: OWNER, key: 'activity-row-a-3' })
  const opened = await lines(ui)
  show('activity details chat', opened)
  const at = opened.indexOf('Details')
  expect(opened.slice(at + 1, at + 4)).toEqual(['2026-12-05 21:20:40', 'Chat: my-app 20:40', 'Offer: Answer in British English'])
  expect(rowsOf(opened)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('activity scope: an empty This chat points to All chats', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    activity: [],
    activityScope: { scope: 'this', thisChat: 0, allChats: 3 },
  }
  const { ui } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  const drawn = await lines(ui)
  show('activity scope empty', drawn)
  expect(below(drawn).slice(1, 3)).toEqual(['Show: This chat · All chats', 'Nothing in this chat yet. All chats shows the others.'])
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

/** A model with a classifier error whose Activity row carries the guidance. */
function errorModel(): PaneModel {
  const model = baseModel()
  model.status = {
    ...model.status,
    classifier: 'error',
    lastError: { text: 'both models were slow to answer', time: '21:05', key: 'a-5' },
  }
  model.rules = RULES
  model.activity = ACTIVITY.map(row =>
    row.key === 'a-5'
      ? {
          ...row,
          help: [
            'What happened: waited 15.0 s; tried 2 models; request 1.2 kB',
            'Cause: both models were slow to answer.',
            'What to do: nothing to fix on your side; use Try again.',
          ],
        }
      : row,
  )
  return model
}

test('error: a press on the header error opens Activity with its row and the guidance', async ($, on) => {
  const { ui, values } = await mountView($, on, errorModel())
  await ui.press({ plugin: OWNER, key: 'status-error' })
  expect(values.get('paneTab')).toBe('activity')
  expect(values.get('selectedActivity')).toBe('a-5')
  const drawn = await lines(ui)
  show('error opened', drawn)
  expect(drawn).toContain('Details')
  expect(drawn).toContain('Cause: both models were slow to answer.')
  expect(drawn).toContain('What to do: nothing to fix on your side; use Try again.')
  // No prompt is held, so there is nothing to try again.
  expect(await ui.find({ key: 'try-again' })).toBeUndefined()
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  // The notice's first line opens the same row.
  values.set('selectedActivity', null)
  values.set('paneTab', 'rules')
  await ui.redraw()
  await ui.press({ plugin: OWNER, key: 'notice-error' })
  expect(values.get('paneTab')).toBe('activity')
  expect(values.get('selectedActivity')).toBe('a-5')
  await ui.unmount()
})

test('error: Try again shows for the missed prompt and calls its handler', async ($, on) => {
  const { ui, values, calls } = await mountView($, on, errorModel())
  values.set('missedPrompt', 'always use pnpm here')
  await ui.redraw()
  await ui.press({ plugin: OWNER, key: 'status-error' })
  const drawn = await lines(ui)
  show('error try again', drawn)
  expect(drawn).toContain('[ Try again ]')
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'try-again' })
  expect(calls).toEqual([['onTryAgain']])
  // Another row has no Try again.
  await ui.press({ plugin: OWNER, key: 'activity-row-a-1' })
  expect(await ui.find({ key: 'try-again' })).toBeUndefined()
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
    activity: [{ key: 'a-k', time: '21:00', verb: 'saved', text: `Key ${key}`, details: [`Offer: Key ${key}`] }],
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

test('an offer against CLAUDE.md asks Save anyway for Save, Save as blocking and an edit', async ($, on) => {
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

  // Save as blocking: the question first, then onSaveAsHard.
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

test('update and clash handlers: use new, keep both, keep old, both apply, use the note, keep the rule, merge', async ($, on) => {
  const model = { ...baseModel(), offers: [UPDATE_OFFER, CLASH_OFFER] }
  const { ui, calls } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'replace-o-3' })
  await ui.press({ plugin: OWNER, key: 'keep-both-o-3' })
  await ui.press({ plugin: OWNER, key: 'keep-old-o-3' })
  await ui.press({ plugin: OWNER, key: 'offer-next' })
  await ui.press({ plugin: OWNER, key: 'both-o-4' })
  await ui.press({ plugin: OWNER, key: 'use-note-o-4' })
  await ui.press({ plugin: OWNER, key: 'keep-rule-o-4' })
  await ui.press({ plugin: OWNER, key: 'merge-o-4' })
  await ui.input({ plugin: OWNER, key: 'merge-field-o-4', text: 'Run unit tests locally', kind: 'submit' })
  expect(calls).toEqual([
    ['onReplace', 'o-3'],
    ['onKeepBoth', 'o-3'],
    ['onKeepOld', 'o-3'],
    ['onBothApply', 'o-4'],
    ['onUseNote', 'o-4'],
    ['onKeepRule', 'o-4'],
    ['onMerge', 'o-4', 'Run unit tests locally'],
  ])
  // A merge that saves closes the field.
  expect(await ui.find({ key: 'merge-field-o-4' })).toBeUndefined()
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

test('note clash in shadow mode: its buttons are drawn dim and do nothing', async ($, on) => {
  const model = baseModel()
  model.status = { ...model.status, shadow: true }
  model.offers = [CLASH_OFFER]
  const { ui, calls } = await mountView($, on, model)
  for (const name of ['both', 'use-note', 'merge', 'keep-rule']) {
    const key = `${name}-${CLASH_OFFER.id}`
    expect((await ui.find({ key }))?.props.dimColor).toBe(true)
    await ui.press({ plugin: OWNER, key })
  }
  expect(calls).toEqual([])
  expect(await ui.find({ key: `merge-field-${CLASH_OFFER.id}` })).toBeUndefined()
  await ui.unmount()
})

test('a missed line from the model keeps "Nothing was blocked." when cut', async ($, on) => {
  const model: PaneModel = {
    ...baseModel(),
    rules: RULES,
    // The model's text, which leaves the tail to the view.
    activity: [
      { key: 'a-m', time: '21:26', verb: 'missed', text: 'OpenRouter sent an answer that could not be read.', details: [] },
    ],
  }
  const { ui } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'tab-activity' })
  const line = (await lines(ui)).find(item => item.startsWith('  21:26  missed'))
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

// Step 8.15: Ask Claude to change a rule while editing. Demo data only; no model is called.
const LINT = 'Run the linter before every commit'
const LINT_SHORT = 'Lint before each commit'
const LINT_OFFER: PaneOffer = { ...NEW_OFFER, id: 'o-9', text: LINT, when: undefined }

/** A fake Ask that answers when the test says so, and records what it was asked. */
function deferredImprove() {
  const asked: Array<[string, string]> = []
  let answer: (result: { ok: true; text: string } | { ok: false; reason: string }) => void = () => undefined
  const onImprove = (text: string, ask: string) => {
    asked.push([text, ask])
    return new Promise<{ ok: true; text: string } | { ok: false; reason: string }>(resolve => {
      answer = resolve
    })
  }
  return { asked, onImprove, answer: (r: Parameters<typeof answer>[0]) => answer(r) }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

test('offer edit: the text shows once, in the field, with Ask Claude to change it below', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  const drawn = await lines(ui)
  show('edit offer', drawn)
  expect(drawn).toContain('Edit the rule, then Save:')
  expect(drawn.filter(line => line.includes(LINT))).toHaveLength(1)
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.value).toBe(LINT)
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.rows).toBe(3)
  // Each part on its own lines: the label, the three-row field, a blank line, Ask's
  // own label, its three-row field with the hint in it once, a blank line, then Scope.
  const ask = await ui.find({ key: 'edit-field-o-9-ask' })
  expect(ask?.props.label).toBeUndefined()
  expect(ask?.props.submitLabel).toBe('Ask')
  expect(ask?.props.rows).toBe(3)
  expect(ask?.props.placeholder).toMatch(/make it shorter/)
  const at = drawn.indexOf('Edit the rule, then Save:')
  const asked = drawn.indexOf('Ask Claude to change it:')
  expect(drawn.slice(at + 1, at + 5)).toEqual([`▏${LINT}`, '▏', '▏', ' '])
  expect(asked).toBe(at + 5)
  expect(drawn[asked + 1]).toBe(`▏${ask?.props.placeholder}`)
  expect(drawn.filter(line => line.includes('make it shorter'))).toHaveLength(1)
  const scope = drawn.findIndex(line => line.startsWith('Scope:'))
  expect(drawn[scope - 1]).toBe(' ')
  expect(rowsOf(drawn.slice(asked + 1, scope - 1))).toBe(3)
  // While editing only Save and Cancel edit show, after a blank line.
  expect(drawn.slice(scope + 1)).toEqual([' ', '[ Save ][ Cancel edit ]'])
  expect(await ui.find({ key: 'hard-o-9' })).toBeUndefined()
  expect(await ui.find({ key: 'dismiss-o-9' })).toBeUndefined()
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('Ask: waiting, then Claude\'s version fills the field; nothing is saved until Save', async ($, on) => {
  const fake = deferredImprove()
  const { ui, calls } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] }, { onImprove: fake.onImprove })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  const sent = ui.input({ plugin: OWNER, key: 'edit-field-o-9-ask', text: 'make it shorter', kind: 'submit' })
  await settle()
  await ui.redraw()
  const waiting = await lines(ui)
  show('edit asking', waiting)
  expect(waiting).toContain('Asking Claude…')
  expect(fake.asked).toEqual([[LINT, 'make it shorter']])
  // A second Ask while waiting asks nothing.
  const again = ui.input({ plugin: OWNER, key: 'edit-field-o-9-ask', text: 'make it shorter', kind: 'submit' })
  await settle()
  expect(fake.asked).toHaveLength(1)

  fake.answer({ ok: true, text: LINT_SHORT })
  await sent
  await again
  await ui.redraw()
  const proposed = await lines(ui)
  show('edit proposed', proposed)
  expect(proposed).not.toContain('Asking Claude…')
  expect((await ui.find({ key: 'edit-field-o-9-v1' }))?.props.value).toBe(LINT_SHORT)
  expect(proposed).toContain(`Was: ${LINT}`)
  expect(proposed).toContain("Claude's version, not saved yet: Save, change it, or ask again.")
  // The request stays in Ask's field, so it can be changed and asked again.
  expect((await ui.find({ key: 'edit-field-o-9-ask' }))?.props.value).toBe('make it shorter')
  expect(proposed).toContain('▏make it shorter')
  // A blank line before the state lines and one between them and Scope.
  const state = proposed.indexOf("Claude's version, not saved yet: Save, change it, or ask again.")
  expect(proposed[state - 1]).toBe(' ')
  expect(proposed.slice(state + 1, state + 4)).toEqual([`Was: ${LINT}`, ' ', 'Scope: this project (my-app) · change'])
  expect(rowsOf(proposed)).toBeLessThanOrEqual(PANE_ROWS)
  // Asking saved nothing; Save saves the field's text.
  expect(calls.filter(call => call[0] !== 'onImprove')).toEqual([])
  await ui.input({ plugin: OWNER, key: 'edit-field-o-9-v1', text: LINT_SHORT, kind: 'submit' })
  expect(calls).toEqual([['onEdit', 'o-9', LINT_SHORT]])
  await ui.unmount()
})

test('Ask: a typed change is what Claude is asked about; a failure leaves the rule unchanged', async ($, on) => {
  const fake = deferredImprove()
  const { ui, calls, values } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] }, { onImprove: fake.onImprove })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-9', text: `${LINT} and test`, kind: 'change' })
  const sent = ui.input({ plugin: OWNER, key: 'edit-field-o-9-ask', text: 'make it shorter', kind: 'submit' })
  await settle()
  expect(fake.asked).toEqual([[`${LINT} and test`, 'make it shorter']])
  fake.answer({ ok: false, reason: 'timed out' })
  await sent
  await ui.redraw()
  const failed = await lines(ui)
  show('edit failed', failed)
  expect(failed).toContain('Claude could not answer (timed out). The rule is unchanged.')
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.value).toBe(`${LINT} and test`)
  expect(calls).toEqual([])
  // Cancel edit drops the typed text and the failure.
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  expect(values.get('editDraft')).toBe(null)
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.value).toBe(LINT)
  expect(await lines(ui)).not.toContain('Claude could not answer (timed out). The rule is unchanged.')
  await ui.unmount()
})

test('Ask with no model fails softly and the rule is unchanged', async ($, on) => {
  const { ui, calls } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-9-ask', text: 'make it shorter', kind: 'submit' })
  expect(await lines(ui)).toContain('Claude could not answer (no model). The rule is unchanged.')
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.value).toBe(LINT)
  expect(calls).toEqual([['onImprove', LINT, 'make it shorter']])
  await ui.unmount()
})

test('Ask that throws fails softly', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] }, {
    onImprove: async () => {
      throw new Error('boom')
    },
  })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-9-ask', text: 'make it shorter', kind: 'submit' })
  expect(await lines(ui)).toContain('Claude could not answer (the call failed). The rule is unchanged.')
  await ui.unmount()
})

test('an answer that comes after Cancel edit is dropped', async ($, on) => {
  const fake = deferredImprove()
  const { ui, values } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] }, { onImprove: fake.onImprove })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  const sent = ui.input({ plugin: OWNER, key: 'edit-field-o-9-ask', text: 'make it shorter', kind: 'submit' })
  await settle()
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  fake.answer({ ok: true, text: LINT_SHORT })
  await sent
  expect(values.get('editDraft')).toBe(null)
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.value).toBe(LINT)
  await ui.unmount()
})

test("rules tab edit: the same edit block; Claude's version saves only on Save", async ($, on) => {
  const rules = [rule('r-7', 'project', LINT, { fired: 3 }), ...RULES]
  const fake = deferredImprove()
  const { ui, calls } = await mountView($, on, { ...baseModel(), rules }, { onImprove: fake.onImprove })
  await ui.press({ plugin: OWNER, key: 'rule-r-7' })
  await ui.press({ plugin: OWNER, key: 'rule-edit' })
  const editing = await lines(ui)
  show('rules edit', editing)
  expect(editing).toContain('Edit the rule, then Save:')
  expect((await ui.find({ key: 'rule-edit-field' }))?.props.value).toBe(LINT)
  expect(await ui.find({ key: 'rule-edit-field-ask' })).toBeDefined()
  expect(rowsOf(editing)).toBeLessThanOrEqual(PANE_ROWS)
  const sent = ui.input({ plugin: OWNER, key: 'rule-edit-field-ask', text: 'make it shorter', kind: 'submit' })
  await settle()
  fake.answer({ ok: true, text: LINT_SHORT })
  await sent
  await ui.redraw()
  expect((await ui.find({ key: 'rule-edit-field-v1' }))?.props.value).toBe(LINT_SHORT)
  expect(calls.filter(call => call[0] !== 'onImprove')).toEqual([])
  await ui.input({ plugin: OWNER, key: 'rule-edit-field-v1', text: LINT_SHORT, kind: 'submit' })
  expect(calls.filter(call => call[0] !== 'onImprove')).toEqual([['onRuleEdit', 'r-7', LINT_SHORT]])
  await ui.unmount()
})

test('merge: the same edit block, the rule once', async ($, on) => {
  const clash: PaneOffer = {
    ...CLASH_OFFER,
    id: 'o-8',
    text: LINT,
    old: { text: LINT, source: 'this project · fired 3' },
    note: { path: 'my-app · memory/lint.md', text: 'Run the linter only in CI' },
  }
  const { ui } = await mountView($, on, { ...baseModel(), offers: [clash] })
  await ui.press({ plugin: OWNER, key: 'merge-o-8' })
  const merging = await lines(ui)
  show('merge edit', merging)
  expect(merging).toContain('Merged rule · replaces the rule; the note stays as it is')
  expect(merging.filter(line => line.includes(LINT))).toHaveLength(1)
  expect((await ui.find({ key: 'merge-field-o-8' }))?.props.value).toBe(LINT)
  expect(await ui.find({ key: 'merge-field-o-8-ask' })).toBeDefined()
  expect(rowsOf(merging)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('a long rule gets a field three rows tall, so its end stays in sight', async ($, on) => {
  const long = `${LINT}, and run the unit tests and the type check before every push to the main branch`
  const { ui } = await mountView($, on, { ...baseModel(), offers: [{ ...LINT_OFFER, text: long }] })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.rows).toBe(3)
  expect(rowsOf(await lines(ui))).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('a much longer rule gets up to five rows, only as far as the pane has room', async ($, on) => {
  const long = `${LINT}, ${'and run the unit tests, the type check and the lint before every push to the main branch, '.repeat(3)}`
  const { ui } = await mountView($, on, { ...baseModel(), offers: [{ ...LINT_OFFER, text: long }] })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  const rows = (await ui.find({ key: 'edit-field-o-9' }))?.props.rows
  expect(rows).toBeGreaterThan(3)
  expect(rows).toBeLessThanOrEqual(5)
  const drawn = await lines(ui)
  expect(drawn[drawn.length - 1]).toBe('[ Save ][ Cancel edit ]')
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})

test('a short rule still gets a three-row field, so there is room to type', async ($, on) => {
  const { ui } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  expect((await ui.find({ key: 'edit-field-o-9' }))?.props.rows).toBe(3)
  await ui.unmount()
})

test("the row's Save on an offer saves what the field holds", async ($, on) => {
  const { ui, calls, values } = await mountView($, on, { ...baseModel(), offers: [LINT_OFFER] })
  await ui.press({ plugin: OWNER, key: 'edit-o-9' })
  await ui.input({ plugin: OWNER, key: 'edit-field-o-9', text: LINT_SHORT, kind: 'change' })
  await ui.press({ plugin: OWNER, key: 'save-o-9' })
  expect(calls).toEqual([['onEdit', 'o-9', LINT_SHORT]])
  expect(values.get('paneEdit')).toBe(null)
  await ui.unmount()
})

test("the row's Save on a rule saves what the field holds", async ($, on) => {
  const rules = [rule('r-7', 'project', LINT, { fired: 3 }), ...RULES]
  const { ui, calls } = await mountView($, on, { ...baseModel(), rules })
  await ui.press({ plugin: OWNER, key: 'rule-r-7' })
  await ui.press({ plugin: OWNER, key: 'rule-edit' })
  expect(await ui.find({ key: 'rule-retire' })).toBeUndefined()
  await ui.input({ plugin: OWNER, key: 'rule-edit-field', text: LINT_SHORT, kind: 'change' })
  await ui.press({ plugin: OWNER, key: 'rule-save' })
  expect(calls).toEqual([['onRuleEdit', 'r-7', LINT_SHORT]])
  await ui.unmount()
})

test("the row's Save while merging saves what the field holds", async ($, on) => {
  const { ui, calls } = await mountView($, on, { ...baseModel(), offers: [CLASH_OFFER] })
  await ui.press({ plugin: OWNER, key: 'merge-o-4' })
  await ui.input({ plugin: OWNER, key: 'merge-field-o-4', text: 'Run tests locally and on CI', kind: 'change' })
  await ui.press({ plugin: OWNER, key: 'merge-save-o-4' })
  expect(calls).toEqual([['onMerge', 'o-4', 'Run tests locally and on CI']])
  await ui.unmount()
})

test('clash result editing has the pane to itself; the offer comes back after', async ($, on) => {
  const clashResult: PaneClashResult = { choice: 'both', ruleId: 'r-o-4', text: CLASH_RESULT_TEXT }
  const { ui } = await mountView($, on, { ...baseModel(), clashResult, offers: [LINT_OFFER, CLASH_OFFER] })
  const card = (drawn: string[]) => drawn.some(line => line.startsWith('Offer 1 of 2'))
  expect(card(await lines(ui))).toBe(true)
  await ui.press({ plugin: OWNER, key: 'clash-result-edit' })
  const drawn = await lines(ui)
  expect(card(drawn)).toBe(false)
  expect(drawn[drawn.length - 1]).toBe('[ Save ][ Cancel edit ]')
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'clash-result-edit' })
  expect(card(await lines(ui))).toBe(true)
  await ui.unmount()
})

/** Rules that listen for common words (step 8.24), demo data only. */
const BROAD: NonNullable<PaneModel['broad']> = [
  {
    id: 'r-1',
    text: 'Write commit messages in the past tense',
    words: ['write', 'commit', 'message'],
    broad: ['write'],
    suggestions: [
      { label: 'commit message', words: ['commit message'] },
      { label: 'commit, message', words: ['commit', 'message'] },
    ],
  },
  {
    id: 'r-4',
    text: 'Use pnpm, not npm, in this repo',
    words: ['use', 'npm', 'install'],
    broad: ['use', 'install'],
    suggestions: [{ label: 'npm', words: ['npm'] }],
  },
  { id: 'r-2', text: 'Answer in British English', words: ['answer', 'english'], broad: ['answer'], suggestions: [] },
]

test('common words: a Review line above the filter, then one rule at a time with a count', async ($, on) => {
  const { ui, calls, box } = await mountView($, on, { ...baseModel(), rules: RULES, broad: BROAD })
  const list = await lines(ui)
  show('common words line', list)
  const at = list.indexOf('3 rules listen for common words [ Review ]')
  expect(at).toBeGreaterThan(0)
  expect(list[at + 1]).toBe('Filter: ▏type to filter')
  expect(rowsOf(list)).toBeLessThanOrEqual(PANE_ROWS)

  await ui.press({ plugin: OWNER, key: 'broad-review' })
  const open = await lines(ui)
  show('common words review', open)
  expect(below(open).slice(1)).toEqual([
    'Common trigger words · 1 of 3[ Back to list ]',
    '"Write commit messages in the past tense"',
    'Listens for: write, commit, message',
    'Try instead:[ commit message ][ commit, message ]',
    '[ Edit words ][ Keep ][ Next ]',
    'Marked words are common. A suggestion or Edit words tightens it · Keep stops asking · Next skips',
  ])
  // The common word is marked; the others are not. The first suggestion leads.
  const marked = await ui.find({ type: 'Text', text: /^write$/ })
  expect(marked?.props.bold).toBe(true)
  expect(marked?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /^commit$/ })).toBeUndefined()
  expect((await ui.find({ key: 'broad-use-0' }))?.props.variant).toBe('primary')
  expect(await ui.find({ key: 'rules-filter' })).toBeUndefined()
  expect(rowsOf(open)).toBeLessThanOrEqual(PANE_ROWS)

  // Next goes round; a rule with no suggestion says so.
  await ui.press({ plugin: OWNER, key: 'broad-next' })
  const second = await lines(ui)
  expect(second).toContain('Common trigger words · 2 of 3[ Back to list ]')
  expect(second).toContain('Listens for: use, npm, install')
  await ui.press({ plugin: OWNER, key: 'broad-next' })
  const third = await lines(ui)
  expect(third).toContain('No tighter words found; Edit words to pick your own.')
  expect(third.some(line => line.startsWith('Try instead:'))).toBe(false)
  await ui.press({ plugin: OWNER, key: 'broad-next' })
  expect(await lines(ui)).toContain('Common trigger words · 1 of 3[ Back to list ]')

  // A rule that leaves the list shows the next one; the count follows.
  box.model = { ...box.model, broad: BROAD.slice(1) }
  await ui.redraw()
  expect(await lines(ui)).toContain('Common trigger words · 1 of 2[ Back to list ]')

  // Back to the list; with one rule left the line says so and there is no Next.
  await ui.press({ plugin: OWNER, key: 'broad-back' })
  expect(await ui.find({ key: 'rules-filter' })).toBeDefined()
  box.model = { ...box.model, broad: BROAD.slice(2) }
  await ui.redraw()
  expect(await lines(ui)).toContain('1 rule listens for common words [ Review ]')
  await ui.press({ plugin: OWNER, key: 'broad-review' })
  expect(await ui.find({ key: 'broad-next' })).toBeUndefined()

  // With no rule left the review is gone and the list is back.
  box.model = { ...box.model, broad: undefined }
  await ui.redraw()
  const done = await lines(ui)
  expect(done.some(line => line.includes('common words'))).toBe(false)
  expect(done).toContain('Filter: ▏type to filter')
  // Opening, moving and going back change nothing.
  expect(calls).toEqual([])
  await ui.unmount()
})

test('common words: a suggestion, Keep, and Edit words with Save and Cancel', async ($, on) => {
  const { ui, calls } = await mountView($, on, { ...baseModel(), rules: RULES, broad: BROAD })
  await ui.press({ plugin: OWNER, key: 'broad-review' })
  await ui.press({ plugin: OWNER, key: 'broad-use-1' })
  expect(calls).toEqual([['onBroadUse', 'r-1', ['commit', 'message']]])

  // Keep stops asking about each of the rule's common words.
  calls.length = 0
  await ui.press({ plugin: OWNER, key: 'broad-next' })
  await ui.press({ plugin: OWNER, key: 'broad-keep' })
  expect(calls).toEqual([
    ['onBroadKeep', 'r-4', 'use'],
    ['onBroadKeep', 'r-4', 'install'],
  ])

  // Edit words: the words in one field; Cancel closes it with no call.
  calls.length = 0
  await ui.press({ plugin: OWNER, key: 'broad-edit' })
  const editing = await lines(ui)
  show('common words edit', editing)
  expect(editing).toContain('Words, comma-separated:')
  expect(editing).toContain('▏use, npm, install')
  expect(editing[editing.length - 1]).toBe('[ Save ][ Cancel ]')
  expect(await ui.find({ key: 'broad-keep' })).toBeUndefined()
  expect(rowsOf(editing)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'broad-words-cancel' })
  expect(await ui.find({ key: 'broad-words-r-4' })).toBeUndefined()
  expect(calls).toEqual([])

  // Typed words, then the row's Save: saved, and the field closes.
  await ui.press({ plugin: OWNER, key: 'broad-edit' })
  await ui.input({ plugin: OWNER, key: 'broad-words-r-4', text: 'npm, pnpm', kind: 'change' })
  await ui.press({ plugin: OWNER, key: 'broad-words-save' })
  expect(calls).toEqual([['onBroadSaveWords', 'r-4', 'npm, pnpm']])
  expect(await ui.find({ key: 'broad-words-r-4' })).toBeUndefined()
  await ui.unmount()
})

test('common words: a refused save keeps the field open with what was typed', async ($, on) => {
  const saves: string[] = []
  const { ui } = await mountView(
    $,
    on,
    { ...baseModel(), rules: RULES, broad: BROAD },
    {
      onBroadSaveWords: (_id: string, text: string) => {
        saves.push(text)
        return false
      },
    },
  )
  await ui.press({ plugin: OWNER, key: 'broad-review' })
  await ui.press({ plugin: OWNER, key: 'broad-edit' })
  await ui.input({ plugin: OWNER, key: 'broad-words-r-1', text: ' , ', kind: 'submit' })
  expect(saves).toEqual([' , '])
  expect(await ui.find({ key: 'broad-words-r-1' })).toBeDefined()
  await ui.unmount()
})

test('common words: a long rule and long suggestions fit the pane, one suggestion per row', async ($, on) => {
  const long = 'Before you write any release notes, read the last three tags and the changelog, and keep the wording plain'
  const broad: NonNullable<PaneModel['broad']> = [
    {
      id: 'r-9',
      text: `${long}. ${long}.`,
      words: ['write', 'notes', 'release', 'changelog', 'tags', 'wording', 'plain', 'read', 'keep', 'last'],
      broad: ['write', 'read', 'keep'],
      suggestions: [
        { label: 'write release notes', words: ['write release notes'] },
        { label: 'release notes, changelog, tags, wording', words: ['release notes', 'changelog', 'tags', 'wording'] },
        { label: 'notes, release, changelog, tags', words: ['notes', 'release', 'changelog', 'tags'] },
      ],
    },
  ]
  const model: PaneModel = {
    ...baseModel(),
    status: { ...baseModel().status, cmemOnly: null },
    rules: RULES,
    broad,
    cmemOnly: { confirm: null, notice: null },
  }
  const { ui } = await mountView($, on, model)
  await ui.press({ plugin: OWNER, key: 'broad-review' })
  const drawn = await lines(ui)
  show('common words long', drawn)
  expect(drawn).toContain('Try instead:')
  // With one rule there is no Next, so the hint leaves it out.
  expect(drawn).toContain('Marked words are common. A suggestion or Edit words tightens it · Keep stops asking')
  expect(drawn.filter(line => /^\[ .*notes.* \]$/.test(line)).length).toBe(3)
  const ruleLine = drawn.find(line => line.startsWith('"Before'))!
  expect(ruleLine.endsWith('…"')).toBe(true)
  expect(wordRows(ruleLine, COLS)).toBeLessThanOrEqual(3)
  expect(rowsOf(drawn)).toBeLessThanOrEqual(PANE_ROWS)
  await ui.press({ plugin: OWNER, key: 'broad-edit' })
  expect(rowsOf(await lines(ui))).toBeLessThanOrEqual(PANE_ROWS)
  await ui.unmount()
})
