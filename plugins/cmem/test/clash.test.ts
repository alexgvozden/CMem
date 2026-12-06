import { expect, mock, test } from 'claude-code/testing'

import { guardCall } from '../src/guard'
import { matchTool } from '../src/match'
import { projectRulesPath, storeRoot, userRulesPath } from '../src/paths'
import type { Offer, Rule, RuleWhen } from '../types'

const PANE = {
  plugin: 'cmem',
  component: 'Pane',
  requestId: 'cmem',
  props: {
    title: 'CMem offers',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

/** A path the host may spell with a drive letter and backslashes, as one key. */
function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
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

type OfferOptions = {
  id: string
  kind: Offer['kind']
  text: string
  scope?: 'user' | 'project'
  project?: string
  updates?: string
  when?: RuleWhen
  hard?: boolean
  instead?: string
}

function offer(options: OfferOptions): Offer {
  const draft: Offer['draft'] = { scope: options.scope ?? 'user', text: options.text }
  if (options.when !== undefined) draft.when = options.when
  if (options.hard !== undefined) draft.hard = options.hard
  if (options.instead !== undefined) draft.instead = options.instead

  const built: Offer = {
    id: options.id,
    kind: options.kind,
    draft,
    updates: options.updates ?? null,
    note: null,
    excerpt: `excerpt for ${options.id}`,
    model: 'test-model',
    created: '2026-12-06T10:00:00Z',
  }
  if (options.project !== undefined) built.project = options.project
  return built
}

type On = Parameters<typeof mock.clock>[0]

/**
 * The in-memory file system and the handlers the pane and the hooks read it
 * through, as the pane test uses them.
 */
function sandbox(on: On, files: Map<string, string>) {
  const toasts: string[] = []
  const seen: { tool?: string }[] = []
  // The pane reads the clock for its activity and error times.
  mock.clock(on)
  mock.env(on, { HOME: '/home/user' })
  on('command.register', () => ({ value: { command: 'cmem' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', (_, e) => ({ value: files.has(norm(e.path)) }))
  on('fs.read', (_, e) => {
    const text = files.get(norm(e.path))
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(norm(e.path), e.text)
    return { value: undefined }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  // The store renames through the shell; the fake moves the file in the map.
  on('process.run', (_, e) => {
    const from = e.argv[e.argv.length - 2]
    const to = e.argv[e.argv.length - 1]
    const text = from === undefined ? undefined : files.get(norm(from))
    if (from !== undefined && to !== undefined && text !== undefined) {
      files.delete(norm(from))
      files.set(norm(to), text)
    }
    return { value: { exitCode: text === undefined ? 1 : 0, stdout: '' } }
  })
  // The bottom of `tool.call`: the recorded calls run and reach here.
  on('tool.call', (_, e) => {
    seen.push(e)
    return { result: {} }
  })
  return { toasts, seen }
}

function stored(files: Map<string, string>, path: string): Rule[] {
  return JSON.parse(files.get(norm(path)) ?? '[]') as Rule[]
}

test('an update saved with Use new retires the old rule; Keep both leaves both active', async ($, on) => {
  const files = new Map<string, string>()
  const root = storeRoot('/home/user')
  const rulesPath = userRulesPath(root)
  const offersPath = `${root}/offers.json`
  sandbox(on, files)

  files.set(norm(rulesPath), JSON.stringify([rule({ id: 'r-old-1', text: 'Use npm.' }), rule({ id: 'r-old-2', text: 'Use yarn.' })]))
  files.set(
    norm(offersPath),
    JSON.stringify([
      offer({ id: 'o-rep', kind: 'update', text: 'Use pnpm.', updates: 'r-old-1' }),
      offer({ id: 'o-keep', kind: 'update', text: 'Use bun.', updates: 'r-old-2' }),
    ]),
  )

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // Use new: the old rule is retired and the new one names it.
  await ui.press({ key: 'replace-o-rep' })
  const afterReplace = stored(files, rulesPath)
  expect(afterReplace.find(item => item.id === 'r-old-1')?.status).toBe('retired')
  const replaced = afterReplace.find(item => item.text === 'Use pnpm.')
  expect(replaced?.status).toBe('active')
  expect(replaced?.supersedes).toBe('r-old-1')

  // Keep both: the old rule stays active and the new one supersedes nothing.
  await ui.press({ key: 'keep-both-o-keep' })
  const afterKeep = stored(files, rulesPath)
  expect(afterKeep.find(item => item.id === 'r-old-2')?.status).toBe('active')
  const kept = afterKeep.find(item => item.text === 'Use bun.')
  expect(kept?.status).toBe('active')
  expect(kept?.supersedes ?? null).toBeNull()
  await ui.unmount()
})

test('Block if broken shows the dry match and saves nothing until Save as blocking', async ($, on) => {
  const files = new Map<string, string>()
  const root = storeRoot('/home/user')
  const rulesPath = userRulesPath(root)
  const offersPath = `${root}/offers.json`
  sandbox(on, files)

  const when: RuleWhen = { tools: ['Bash'], match: '\\btest\\b' }
  files.set(
    norm(offersPath),
    JSON.stringify([
      offer({ id: 'o-hard', kind: 'new', text: 'Do not run tests locally.', when, instead: 'push and read CI' }),
    ]),
  )

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({ tool: 'Read', file_path: 'src/a.ts' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'hard-o-hard' })

  // The first press only previews: nothing is saved and the offer stays.
  expect(files.has(norm(rulesPath))).toBe(false)
  expect(JSON.parse(files.get(norm(offersPath)) ?? '[]')).toHaveLength(1)
  expect((await ui.find({ type: 'Text', text: /would have blocked 1 of the last 3 tool calls/ }))?.text).toBe(
    'If saved as blocking, this rule would have blocked 1 of the last 3 tool calls.',
  )
  expect((await ui.find({ type: 'Text', text: /Bash: pnpm test/ }))?.text).toContain('Bash: pnpm test')

  // Save as blocking writes the rule as hard, with the draft's `when`.
  await ui.press({ key: 'hard-save-o-hard' })
  const rules = stored(files, rulesPath)
  expect(rules).toHaveLength(1)
  expect(rules[0]?.hard).toBe(true)
  expect(rules[0]?.when).toEqual(when)
  expect(JSON.parse(files.get(norm(offersPath)) ?? '[]')).toHaveLength(0)
  await ui.unmount()
})

test('Block if broken is not offered for a draft with no tool or pattern', async ($, on) => {
  const files = new Map<string, string>()
  const root = storeRoot('/home/user')
  sandbox(on, files)

  files.set(
    norm(`${root}/offers.json`),
    JSON.stringify([
      offer({
        id: 'o-words',
        kind: 'new',
        text: 'Answer in short lines.',
        when: { tools: [], match: '', words: ['answer'], always: false },
      }),
      // Bash with a blank pattern would refuse every shell command, so it is no tool condition.
      offer({ id: 'o-blank', kind: 'new', text: 'Do not run tests locally.', when: { tools: ['Bash'], match: '' } }),
      offer({
        id: 'o-tool',
        kind: 'new',
        text: 'Do not run tests locally.',
        when: { tools: ['Bash'], match: '\\b(pnpm|npm) test\\b' },
      }),
    ]),
  )

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The pane draws one offer at a time: the first two have no Block if broken, the last does.
  expect(await ui.find({ key: 'hard-o-words' })).toBeUndefined()
  await ui.press({ key: 'offer-next' })
  expect(await ui.find({ key: 'hard-o-blank' })).toBeUndefined()
  await ui.press({ key: 'offer-next' })
  expect(await ui.find({ key: 'hard-o-tool' })).toBeDefined()
  await ui.unmount()
})

test('the dry match reads at most the last 20 tool calls', async ($, on) => {
  const files = new Map<string, string>()
  const root = storeRoot('/home/user')
  const offersPath = `${root}/offers.json`
  sandbox(on, files)

  files.set(
    norm(offersPath),
    JSON.stringify([
      offer({
        id: 'o-cap',
        kind: 'new',
        text: 'Do not run tests locally.',
        when: { tools: ['Bash'], match: '\\btest\\b' },
      }),
    ]),
  )

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  // Five matching calls fall out of the twenty-call window.
  for (let i = 0; i < 5; i++) await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  for (let i = 0; i < 20; i++) await $.tool.call({ tool: 'Bash', command: 'ls' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'hard-o-cap' })

  expect((await ui.find({ type: 'Text', text: /would have blocked 0 of the last 20 tool calls/ }))?.text).toContain(
    'would have blocked 0 of the last 20 tool calls',
  )
  expect(await ui.find({ type: 'Text', text: /Bash: pnpm test/ })).toBeUndefined()
  await ui.unmount()
})

test('a project-scope hard rule fires only in its own project', async ($, on) => {
  const files = new Map<string, string>()
  const root = storeRoot('/home/user')
  const offersPath = `${root}/offers.json`
  const projectPath = projectRulesPath(root, 'proj-a')
  sandbox(on, files)

  files.set(
    norm(offersPath),
    JSON.stringify([
      offer({
        id: 'o-proj',
        kind: 'new',
        scope: 'project',
        project: 'proj-a',
        text: 'Do not delete files.',
        when: { tools: ['Bash'], match: '\\brm -rf\\b' },
      }),
    ]),
  )

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'hard-o-proj' })

  // No calls yet: the pane says so and still offers Save as blocking.
  expect((await ui.find({ type: 'Text', text: /No tool calls yet in this session\./ }))?.text).toBe(
    'No tool calls yet in this session.',
  )
  expect(await ui.find({ key: 'hard-save-o-proj' })).toBeDefined()
  await ui.press({ key: 'hard-save-o-proj' })

  const rules = stored(files, projectPath)
  const saved = rules[0]
  if (saved === undefined) throw new Error('the project rule was not saved')
  expect(saved.hard).toBe(true)
  expect(saved.scope).toBe('project')
  expect(saved.project).toBe('proj-a')

  const call = { tool: 'Bash', input: 'rm -rf build' }
  expect(matchTool([saved], call, 'proj-a')).toHaveLength(1)
  expect(matchTool([saved], call, 'proj-b')).toHaveLength(0)
  expect(guardCall([saved], call, 'proj-a')?.deny).toBeDefined()
  expect(guardCall([saved], call, 'proj-b')).toBeUndefined()
  await ui.unmount()
})
