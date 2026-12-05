import { expect, mock, test } from 'claude-code/testing'

import { projectRulesPath, storeRoot, userRulesPath } from '../src/paths'
import type { Offer } from '../types'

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

function offer(id: string, kind: Offer['kind'], scope: 'user' | 'project', text: string): Offer {
  return {
    id,
    kind,
    draft: { scope, text },
    updates: kind === 'update' ? 'r-20261205-0001' : null,
    note: null,
    excerpt: `excerpt for ${id}`,
    model: 'test-model',
    created: '2026-12-06T10:00:00Z',
  }
}

test('the pane lists offers and saves or dismisses one', async ($, on) => {
  // The same in-memory file system the store tests use, reached through `$`.
  const files = new Map<string, string>()
  const home = '/home/user'
  const root = storeRoot(home)
  const offersPath = `${root}/offers.json`

  mock.env(on, { HOME: home })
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

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  // No offers: one line says so.
  const empty = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await empty.find({ type: 'Text', text: /no pending offers/i }))?.text).toBe(
    'There are no pending offers.',
  )
  await empty.unmount()

  // Two offers: both drafts and the three actions of each.
  files.set(
    norm(offersPath),
    `${JSON.stringify(
      [
        offer('o-1', 'new', 'user', 'Use pnpm, not npm.'),
        offer('o-2', 'update', 'project', 'Run the tests in CI.'),
      ],
      null,
      2,
    )}\n`,
  )

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Use pnpm, not npm/ }))?.text).toContain(
    'Use pnpm, not npm.',
  )
  expect((await ui.find({ type: 'Text', text: /Run the tests in CI/ }))?.text).toContain(
    'Run the tests in CI.',
  )
  // Three actions on the new offer; the update adds Keep both to its four.
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(7)
  expect(await ui.find({ key: 'save-o-1' })).toBeDefined()
  expect(await ui.find({ key: 'scope-o-1' })).toBeDefined()
  expect(await ui.find({ key: 'dismiss-o-1' })).toBeDefined()

  // Save writes one rule and leaves one offer.
  await ui.press({ key: 'save-o-1' })
  const rules = JSON.parse(files.get(norm(userRulesPath(root))) ?? '[]') as Array<{
    text: string
    source: string
  }>
  expect(rules).toHaveLength(1)
  expect(rules[0]?.text).toBe('Use pnpm, not npm.')
  expect(rules[0]?.source).toBe('prompt')
  const afterSave = JSON.parse(files.get(norm(offersPath)) ?? '[]') as Offer[]
  expect(afterSave).toHaveLength(1)
  expect(afterSave[0]?.id).toBe('o-2')
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(4)

  // Dismiss removes the other offer.
  await ui.press({ key: 'dismiss-o-2' })
  expect(JSON.parse(files.get(norm(offersPath)) ?? '[]')).toHaveLength(0)
  expect((await ui.find({ type: 'Text', text: /no pending offers/i }))?.text).toBe(
    'There are no pending offers.',
  )
  await ui.unmount()
})

test('Change scope then Save uses the offer project and retires the old rule where it lives', async ($, on) => {
  const files = new Map<string, string>()
  const home = '/home/user'
  const root = storeRoot(home)
  const offersPath = `${root}/offers.json`
  const oldRulesPath = projectRulesPath(root, 'proj-x')
  const toasts: string[] = []
  let invalidations = 0

  mock.env(on, { HOME: home })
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
  on('ui.invalidate', () => {
    invalidations++
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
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

  await $.session.start({ cwd: '/some/other/repo', surface: 'desktop', isInteractive: true })

  const oldRule = {
    id: 'r-old',
    scope: 'project',
    project: 'proj-x',
    text: 'Use npm.',
    hard: false,
    source: 'manual',
    supersedes: null,
    status: 'active',
    created: '2026-12-01T00:00:00Z',
    updated: '2026-12-01T00:00:00Z',
    stats: { injected: 0, denied: 0, lastFired: null },
  }
  files.set(norm(oldRulesPath), `${JSON.stringify([oldRule], null, 2)}\n`)
  const update: Offer = { ...offer('o-3', 'update', 'user', 'Use pnpm.'), updates: 'r-old', project: 'proj-x' }
  const gone: Offer = { ...offer('o-4', 'update', 'user', 'Use bun.'), updates: 'r-gone', project: 'proj-x' }
  files.set(norm(offersPath), `${JSON.stringify([update, gone], null, 2)}\n`)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // Change scope redraws, and Save reads the flipped scope afresh.
  const before = invalidations
  await ui.press({ key: 'scope-o-3' })
  expect(invalidations).toBeGreaterThan(before)
  await ui.press({ key: 'save-o-3' })

  const projectRules = JSON.parse(files.get(norm(oldRulesPath)) ?? '[]') as Array<{ id: string; status: string; text: string }>
  expect(projectRules.find(rule => rule.id === 'r-old')?.status).toBe('retired')
  expect(projectRules.find(rule => rule.text === 'Use pnpm.')?.status).toBe('active')

  // An update whose old rule is gone saves nothing, shows a toast and stays.
  await ui.press({ key: 'save-o-4' })
  expect(toasts.some(text => /gone/.test(text))).toBe(true)
  expect((JSON.parse(files.get(norm(offersPath)) ?? '[]') as Offer[]).map(o => o.id)).toEqual(['o-4'])
  expect(files.has(norm(userRulesPath(root)))).toBe(false)
  await ui.unmount()
})
