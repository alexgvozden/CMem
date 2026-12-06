import { expect, mock, test } from 'claude-code/testing'

import { guardCall } from '../src/guard'
import { draftWhen } from '../src/match'
import type { Rule } from '../types'

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'r1',
    scope: 'user',
    text: 'Run tests on CI',
    hard: true,
    instead: 'push and read the CI result',
    when: { tools: ['Bash'], match: '\\b(pnpm|npm) (run )?test\\b' },
    source: 'manual',
    supersedes: null,
    status: 'active',
    created: '2026-12-01T00:00:00Z',
    updated: '2026-12-01T00:00:00Z',
    stats: { injected: 0, denied: 0, lastFired: null },
    ...over,
  }
}

test('guardCall returns a matching hard rule and its exact deny text', () => {
  const match = guardCall([rule()], { tool: 'Bash', input: { command: 'pnpm test' } })

  expect(match?.rule.id).toBe('r1')
  expect(match?.deny).toBe(
    'CMem rule r1: Run tests on CI. Do instead: push and read the CI result',
  )
})

test('a soft rule with the same when never refuses a call', () => {
  expect(guardCall([rule({ hard: false })], { tool: 'Bash', input: { command: 'npm test' } })).toBeUndefined()
})

test('a hard rule with no tool or pattern never refuses a call', () => {
  const call = { tool: 'Bash', input: { command: 'pnpm test' } }
  expect(guardCall([rule({ when: { words: ['test'] } })], call)).toBeUndefined()
  expect(guardCall([rule({ when: { tools: [], match: '', words: ['test'], always: false } })], call)).toBeUndefined()
  expect(guardCall([rule({ when: { always: true } })], call)).toBeUndefined()
})

test('a hard rule on Bash with a blank pattern never refuses a call, and one with its words\' pattern refuses only that command', () => {
  const blank = rule({ when: { tools: ['Bash'], match: '', words: ['rm -rf'], always: false } })
  expect(guardCall([blank], { tool: 'Bash', input: { command: 'ls build' } })).toBeUndefined()
  expect(guardCall([blank], { tool: 'Bash', input: { command: 'rm -rf build' } })).toBeUndefined()

  const drafted = rule({ when: draftWhen({ tools: ['Bash'], match: '', words: ['rm -rf'], always: false }) })
  expect(guardCall([drafted], { tool: 'Bash', input: { command: 'rm -rf build' } })?.rule.id).toBe('r1')
  expect(guardCall([drafted], { tool: 'Bash', input: { command: 'ls build' } })).toBeUndefined()
})

test('the deny text never doubles the rule text\'s own full stop', () => {
  const match = guardCall([rule({ text: 'Run tests on CI.' })], { tool: 'Bash', input: { command: 'pnpm test' } })
  expect(match?.deny).toBe('CMem rule r1: Run tests on CI. Do instead: push and read the CI result')
})

test('guardCall gives undefined when no rule matches', () => {
  expect(guardCall([rule()], { tool: 'Bash', input: { command: 'ls' } })).toBeUndefined()
  expect(guardCall([rule()], { tool: 'Edit', input: { file_path: 'a.ts' } })).toBeUndefined()
  expect(guardCall([], { tool: 'Bash', input: { command: 'pnpm test' } })).toBeUndefined()
})

/** The mod runtime hands the fake Windows-style paths; the map holds `/` ones. */
function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

const HOME_ROOT = '/tmp/cmem-test-home/.claude/cmem'
const CWD = '/tmp/cmem-guard-test'
const USER_FILE = `${HOME_ROOT}/rules/user.json`
const EVENTS_FILE = `${HOME_ROOT}/events.jsonl`

/** The fake store files, the bottom hook's view and everything the test wires. */
function sandbox(
  on: Parameters<typeof mock.clock>[0],
  files: Map<string, string>,
  failRead?: (path: string) => boolean,
) {
  const seen: { tool?: string; command?: string }[] = []
  const toasts: string[] = []
  mock.env(on, { HOME: '/tmp/cmem-test-home' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name, description: e.description ?? '' } }))
  on('fs.exists', (_, e) => ({ value: files.has(norm(e.path)) }))
  on('fs.read', (_, e) => {
    const path = norm(e.path)
    if (failRead?.(path)) throw new Error('read failed')
    return { value: files.get(path) ?? '' }
  })
  on('fs.write', (_, e) => {
    files.set(norm(e.path), e.text)
    return { value: undefined }
  })
  // The store renames through the shell; the fake moves the file in the map.
  on('process.run', (_, e) => {
    const argv = e.argv
    const move = argv[0] === 'mv' || argv.some(part => part.includes('Move-Item'))
    if (move && argv.length >= 2) {
      const from = norm(argv[argv.length - 2] ?? '')
      const to = norm(argv[argv.length - 1] ?? '')
      const text = files.get(from)
      if (text !== undefined) {
        files.delete(from)
        files.set(to, text)
      }
      return { value: { exitCode: 0, stdout: '' } }
    }
    return { value: { exitCode: 1, stdout: '', stderr: 'not found' } }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('tool.call', (_, e) => {
    seen.push(e)
    return { result: {} }
  })
  return { seen, toasts }
}

function seeded(): Map<string, string> {
  const files = new Map<string, string>()
  files.set(USER_FILE, JSON.stringify([rule()]))
  return files
}

type GuardEvent = { type: string; ruleId?: string; reason?: string; tool?: string; command?: string }

function events(files: Map<string, string>): GuardEvent[] {
  return (files.get(EVENTS_FILE) ?? '')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as GuardEvent)
}

test('a matching hard rule refuses the call with a toast and one event', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const { seen, toasts } = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  for (let i = 0; i < 40 && events(files).every(event => event.type !== 'rule_denied'); i++) {
    await clock.settle()
  }

  expect(result.deny).toBe(
    'CMem rule r1: Run tests on CI. Do instead: push and read the CI result',
  )
  // The call never reached the bottom hook.
  expect(seen).toHaveLength(0)
  expect(toasts).toContain('CMem refused: Run tests on CI')

  // The rule's stats show the refusal, in its own scope.
  const stored = JSON.parse(files.get(USER_FILE) ?? '[]') as Rule[]
  expect(stored[0]?.stats.denied).toBe(1)
  expect(typeof stored[0]?.stats.lastFired).toBe('string')

  // One event names the rule id, the tool and the command, never the rule's text.
  const denied = events(files).filter(event => event.type === 'rule_denied')
  expect(denied).toHaveLength(1)
  expect(denied[0]?.ruleId).toBe('r1')
  expect(denied[0]?.tool).toBe('Bash')
  expect(denied[0]?.command).toBe('pnpm test')
  expect(JSON.stringify(denied[0])).not.toContain('Run tests on CI')
})

test('a refused command is kept masked and cut to 120 characters', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  sandbox(on, files)
  const fake = 'sk-or-v1-' + 'a'.repeat(40)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const command = `KEY=${fake} pnpm test ${'x'.repeat(300)}`
  await $.tool.call({ tool: 'Bash', command })
  for (let i = 0; i < 40 && events(files).every(event => event.type !== 'rule_denied'); i++) {
    await clock.settle()
  }

  const denied = events(files).filter(event => event.type === 'rule_denied')
  expect(denied).toHaveLength(1)
  expect(denied[0]?.tool).toBe('Bash')
  const kept = denied[0]?.command ?? ''
  expect(kept.length).toBeLessThanOrEqual(120)
  expect(kept.startsWith('KEY=')).toBe(true)
  expect(kept).toContain('pnpm test')
  expect(files.get(EVENTS_FILE) ?? '').not.toContain(fake)
})

test('a call that matches no hard rule runs', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const { seen } = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'pnpm lint' })
  for (let i = 0; i < 10; i++) await clock.settle()

  expect(result.deny).toBeUndefined()
  expect(seen).toHaveLength(1)
  expect(seen[0]?.tool).toBe('Bash')
  expect(events(files).some(event => event.type === 'rule_denied')).toBe(false)
})

test('a guard whose store read throws lets the call run and logs an error event', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const { seen } = sandbox(on, files, path => path === USER_FILE)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  for (let i = 0; i < 40 && events(files).every(event => event.type !== 'guard_error'); i++) {
    await clock.settle()
  }

  expect(result.deny).toBeUndefined()
  expect(seen).toHaveLength(1)
  const errors = events(files).filter(event => event.type === 'guard_error')
  expect(errors).toHaveLength(1)
  expect(typeof errors[0]?.reason).toBe('string')
  expect(JSON.stringify(errors[0])).not.toContain('pnpm test')
})

test('a hard rule with a bad pattern lets the call run and logs its id once', async ($, on) => {
  const clock = mock.clock(on)
  const files = new Map<string, string>()
  files.set(USER_FILE, JSON.stringify([rule({ id: 'r-bad-hook', when: { tools: ['Bash'], match: '(' } })]))
  const { seen } = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  for (let i = 0; i < 40 && events(files).every(event => event.type !== 'guard_error'); i++) {
    await clock.settle()
  }

  expect(result.deny).toBeUndefined()
  expect(seen).toHaveLength(2)
  const errors = events(files).filter(event => event.type === 'guard_error')
  expect(errors).toHaveLength(1)
  expect(errors[0]?.reason).toBe('invalid_regex')
  expect(errors[0]?.ruleId).toBe('r-bad-hook')
  expect(JSON.stringify(errors[0])).not.toContain('pnpm test')
})
