import { expect, test } from 'claude-code/testing'

import { parseEvents, stampEvent } from '../src/events'

test('a new event carries the session id and the project folder, and keeps the session as it is', () => {
  const line = stampEvent(
    { type: 'rule_injected', ruleIds: ['r-1'], words: ['push'] },
    { ts: '2026-12-06T10:00:00.000Z', session: '0b7c2f4e-1a2b-4c3d-9e8f-123456789abc', project: 'demo-app' },
  )
  expect(line).toEqual({
    ts: '2026-12-06T10:00:00.000Z',
    session: '0b7c2f4e-1a2b-4c3d-9e8f-123456789abc',
    project: 'demo-app',
    type: 'rule_injected',
    ruleIds: ['r-1'],
    words: ['push'],
  })
  // Written and read back, the fields stay.
  const [read] = parseEvents(`${JSON.stringify(line)}\n`)
  expect(read?.session).toBe('0b7c2f4e-1a2b-4c3d-9e8f-123456789abc')
  expect(read?.project).toBe('demo-app')
})

test('a failed session lookup or an unknown folder gives no field', () => {
  const line = stampEvent({ type: 'cmem_only_on' }, { ts: '2026-12-06T10:00:00.000Z', session: '', project: undefined })
  expect(line).toEqual({ ts: '2026-12-06T10:00:00.000Z', type: 'cmem_only_on' })
  expect('session' in line).toBe(false)
  expect('project' in line).toBe(false)
})

test('older lines without a session or project still parse', () => {
  const text = [
    JSON.stringify({ ts: '2026-12-01T09:00:00Z', type: 'rule_injected', ruleIds: ['r-1'] }),
    JSON.stringify({ ts: '2026-12-06T10:00:00Z', session: 's-demo', project: 'demo-app', type: 'rule_denied', ruleId: 'r-2' }),
    '',
  ].join('\n')
  const events = parseEvents(text)
  expect(events.map(event => event.type)).toEqual(['rule_injected', 'rule_denied'])
  expect(events[0]?.session).toBeUndefined()
  expect(events[0]?.project).toBeUndefined()
  expect(events[1]?.session).toBe('s-demo')
})
