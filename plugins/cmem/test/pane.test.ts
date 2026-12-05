import { expect, mock, test } from 'claude-code/testing'

import { storeRoot, userRulesPath } from '../src/paths'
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
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(6)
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
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(3)

  // Dismiss removes the other offer.
  await ui.press({ key: 'dismiss-o-2' })
  expect(JSON.parse(files.get(norm(offersPath)) ?? '[]')).toHaveLength(0)
  expect((await ui.find({ type: 'Text', text: /no pending offers/i }))?.text).toBe(
    'There are no pending offers.',
  )
  await ui.unmount()
})
