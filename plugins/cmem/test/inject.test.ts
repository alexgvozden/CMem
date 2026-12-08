import { expect, mock, test } from 'claude-code/testing'

import { MAX_CHARS, MAX_RULES, buildRuleBlock, isAutomatic, notYetAdded, ruleKey } from '../src/inject'
import { slug } from '../src/paths'
import type { Rule } from '../types'

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'r1',
    scope: 'user',
    text: 'Use pnpm.',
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

test('buildRuleBlock holds only the rules it is given, with their do-instead', () => {
  const built = buildRuleBlock([
    rule({ id: 'r-a', text: 'Deploy only from main.' }),
    rule({ id: 'r-b', text: 'Never deploy untested code.', instead: 'Run the tests first.' }),
  ])

  expect(built).toBeDefined()
  expect(built?.ruleIds).toEqual(['r-a', 'r-b'])
  expect(built?.block.startsWith('CMem rules for this request\n')).toBe(true)
  expect(built?.block).toContain('- Deploy only from main.')
  expect(built?.block).toContain('- Never deploy untested code. Do instead: Run the tests first.')
  expect(built?.block).not.toContain('lint')
})

test('buildRuleBlock takes at most 8 rules', () => {
  const rules = Array.from({ length: MAX_RULES + 3 }, (_, i) => rule({ id: `r-${i}`, text: `Rule ${i}.` }))
  const built = buildRuleBlock(rules)

  expect(built?.ruleIds).toHaveLength(MAX_RULES)
  expect(built?.ruleIds).toEqual(rules.slice(0, MAX_RULES).map(r => r.id))
  expect(built?.block.split('\n')).toHaveLength(MAX_RULES + 1)
})

test('buildRuleBlock stops before the block passes 2,000 characters', () => {
  const long = 'x'.repeat(900)
  const rules = Array.from({ length: 3 }, (_, i) => rule({ id: `r-${i}`, text: `${i}-${long}` }))
  const built = buildRuleBlock(rules)

  expect(built).toBeDefined()
  expect(built?.ruleIds).toEqual(['r-0', 'r-1'])
  expect((built?.block.length ?? 0) <= MAX_CHARS).toBe(true)
  expect(built?.block).not.toContain('2-')
})

test('buildRuleBlock gives undefined when no rule fits', () => {
  expect(buildRuleBlock([])).toBeUndefined()
  expect(buildRuleBlock([rule({ text: 'x'.repeat(MAX_CHARS) })])).toBeUndefined()
})

/** The mod runtime hands the fake Windows-style paths; the map holds `/` ones. */
function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

/** The fake store files, the bottom hook's view and everything the test wires. */
function sandbox(on: Parameters<typeof mock.clock>[0], files: Map<string, string>) {
  const seen: { text?: string; context?: readonly string[]; command?: string }[] = []
  // The hook module resolves the home once for the whole test process, and
  // capture.test.ts runs first, so this test uses the same home it does.
  mock.env(on, { HOME: '/tmp/cmem-test-home' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    seen.push({ text: e.text, context: e.context, command: e.command })
    return { text: e.text }
  })
  on('session.compact', (_, e) => ({ messages: e.messages }))
  on('command.register', (_, e) => ({ value: { command: e.name, description: e.description ?? '' } }))
  on('fs.exists', (_, e) => ({ value: files.has(norm(e.path)) }))
  on('fs.read', (_, e) => ({ value: files.get(norm(e.path)) ?? '' }))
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
  on('http.fetch', () => ({ value: { status: 500, ok: false, headers: {}, text: '' } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  return seen
}

const HOME_ROOT = '/tmp/cmem-test-home/.claude/cmem'
const CWD = '/tmp/cmem-inject-test'
const PROJECT = slug(CWD)
const USER_FILE = `${HOME_ROOT}/rules/user.json`
const PROJECT_FILE = `${HOME_ROOT}/rules/projects/${PROJECT}.json`
const EVENTS_FILE = `${HOME_ROOT}/events.jsonl`

function seeded(): Map<string, string> {
  const files = new Map<string, string>()
  files.set(
    USER_FILE,
    JSON.stringify([
      rule({ id: 'r-deploy', text: 'Deploy only from main.', when: { words: ['deploy'] } }),
      rule({ id: 'r-lint', text: 'Lint before commit.', when: { words: ['lint'] } }),
    ]),
  )
  files.set(
    PROJECT_FILE,
    JSON.stringify([
      rule({
        id: 'r-tests',
        scope: 'project',
        project: PROJECT,
        text: 'Never deploy untested code.',
        instead: 'Run the tests first.',
        when: { words: ['deploy'] },
      }),
    ]),
  )
  return files
}

function events(files: Map<string, string>): { type: string; ruleIds?: string[]; words?: string[] }[] {
  return (files.get(EVENTS_FILE) ?? '')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as { type: string; ruleIds?: string[]; words?: string[] })
}

test('a matching prompt carries one block with only the matched rules', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const seen = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await $.prompt.submit({ text: 'please deploy the site' })
  for (let i = 0; i < 40 && events(files).every(event => event.type !== 'rule_injected'); i++) {
    await clock.settle()
  }

  // The bottom hook saw one added block, holding the two matched rules only.
  expect(seen).toHaveLength(1)
  expect(seen[0]?.text).toBe('please deploy the site')
  expect(seen[0]?.context).toHaveLength(1)
  const block = seen[0]?.context?.[0] ?? ''
  expect(block.startsWith('CMem rules for this request\n')).toBe(true)
  expect(block).toContain('Deploy only from main.')
  expect(block).toContain('Never deploy untested code. Do instead: Run the tests first.')
  expect(block).not.toContain('Lint before commit.')
  expect(result.text).toBe('please deploy the site')

  // Each injected rule's count went up and its lastFired is set.
  const userRules = JSON.parse(files.get(USER_FILE) ?? '[]') as Rule[]
  const projectRules = JSON.parse(files.get(PROJECT_FILE) ?? '[]') as Rule[]
  const deploy = userRules.find(item => item.id === 'r-deploy')
  const tests = projectRules.find(item => item.id === 'r-tests')
  const lint = userRules.find(item => item.id === 'r-lint')
  expect(deploy?.stats.injected).toBe(1)
  expect(tests?.stats.injected).toBe(1)
  expect(lint?.stats.injected).toBe(0)
  expect(typeof deploy?.stats.lastFired).toBe('string')
  expect(Number.isNaN(Date.parse(String(deploy?.stats.lastFired)))).toBe(false)

  // One event names the ids, never the text.
  const injected = events(files).filter(event => event.type === 'rule_injected')
  expect(injected).toHaveLength(1)
  expect(injected[0]?.ruleIds).toEqual(['r-deploy', 'r-tests'])
  expect(JSON.stringify(injected[0])).not.toContain('Deploy only from main.')
  // The words that matched, once each; the prompt itself only in its own field (step 8.21).
  expect(injected[0]?.words).toEqual(['deploy'])
  expect(injected[0]?.prompt).toBe('please deploy the site')
  const { prompt: _prompt, ...rest } = injected[0] ?? { type: '' }
  expect(JSON.stringify(rest)).not.toContain('please')
})

test('the event keeps a short prompt excerpt with keys masked (step 8.21)', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  sandbox(on, files)
  const fake = 'sk-or-v1-' + 'a'.repeat(40)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const text = `please   deploy\n\nwith key ${fake} ` +'and then a lot more words '.repeat(10)
  await $.prompt.submit({ text })
  for (let i = 0; i < 40 && events(files).every(event => event.type !== 'rule_injected'); i++) {
    await clock.settle()
  }

  const injected = events(files).filter(event => event.type === 'rule_injected')
  expect(injected).toHaveLength(1)
  const prompt = injected[0]?.prompt ?? ''
  expect(prompt.startsWith('please deploy with key ')).toBe(true)
  expect(prompt.length).toBeLessThanOrEqual(100)
  expect(prompt.endsWith('…')).toBe(true)
  expect(prompt).not.toContain('\n')
  expect(files.get(EVENTS_FILE) ?? '').not.toContain(fake)
  expect(files.get(EVENTS_FILE) ?? '').not.toContain('aaaaaaaaaaaaaaaaaaaa')
})

test('a prompt that matches nothing carries no added context', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const seen = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await $.prompt.submit({ text: 'hello there' })
  for (let i = 0; i < 10; i++) await clock.settle()

  expect(seen).toHaveLength(1)
  expect(seen[0]?.context ?? []).toHaveLength(0)
  expect(result.text).toBe('hello there')
  expect(events(files).some(event => event.type === 'rule_injected')).toBe(false)

  const userRules = JSON.parse(files.get(USER_FILE) ?? '[]') as Rule[]
  expect(userRules.every(item => item.stats.injected === 0)).toBe(true)
})

test('isAutomatic: the three openings, with or without leading whitespace, and isMeta (step 8.22)', () => {
  for (const opening of ['<task-notification>', '<local-command-stdout>', '<command-name>']) {
    expect(isAutomatic(`${opening}x`, false)).toBe(true)
    expect(isAutomatic(`  \n\t${opening}x`, false)).toBe(true)
  }
  expect(isAutomatic('please deploy the site', true)).toBe(true)
  expect(isAutomatic('please deploy the site', false)).toBe(false)
  expect(isAutomatic('why did <task-notification> come in? deploy it', false)).toBe(false)
})

test('notYetAdded leaves out kept rules; an edited rule is new again (step 8.23)', () => {
  const first = rule({ id: 'r-a', text: 'Old words.' })
  const kept = new Set([ruleKey(first)])
  expect(notYetAdded([first], kept)).toEqual([])
  const edited = rule({ id: 'r-a', text: 'New words.' })
  expect(notYetAdded([edited], kept)).toEqual([edited])
  const withInstead = rule({ id: 'r-a', text: 'Old words.', instead: 'Do this.' })
  expect(notYetAdded([withInstead], kept)).toEqual([withInstead])
})

const SUMMARY = [{ role: 'user' as const, text: 'summary', toolUses: [] }]

async function settle(clock: { settle: () => Promise<unknown> }): Promise<void> {
  for (let i = 0; i < 40; i++) await clock.settle()
}

function injectedEvents(files: Map<string, string>) {
  return events(files).filter(event => event.type === 'rule_injected')
}

test('an automatic message gets no block and no event (step 8.22)', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const seen = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: '<task-notification>deploy finished</task-notification>' })
  await $.prompt.submit({ text: '\n  <local-command-stdout>deploy</local-command-stdout>' })
  await $.prompt.submit({ text: '<command-name>deploy</command-name>' })
  await settle(clock)

  expect(seen).toHaveLength(3)
  for (const item of seen) expect(item.context ?? []).toHaveLength(0)
  expect(injectedEvents(files)).toHaveLength(0)

  // A typed prompt that names a notification later in its text still gets its block.
  await $.prompt.submit({ text: 'about that <task-notification>: deploy again' })
  await settle(clock)
  expect(seen[3]?.context).toHaveLength(1)
  expect(injectedEvents(files)).toHaveLength(1)
})

test('a rule matched by two prompts is added once per context (step 8.23)', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const seen = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'please deploy the site' })
  await settle(clock)
  await $.prompt.submit({ text: 'deploy it again, and lint' })
  await settle(clock)

  expect(seen[0]?.context).toHaveLength(1)
  // Only the rule not yet added rides with the second prompt.
  expect(seen[1]?.context).toHaveLength(1)
  expect(seen[1]?.context?.[0]).toContain('Lint before commit.')
  expect(seen[1]?.context?.[0]).not.toContain('Deploy only from main.')
  const injected = injectedEvents(files)
  expect(injected).toHaveLength(2)
  expect(injected[1]?.ruleIds).toEqual(['r-lint'])

  // Nothing new: no block and no event.
  await $.prompt.submit({ text: 'deploy, deploy, lint' })
  await settle(clock)
  expect(seen[2]?.context ?? []).toHaveLength(0)
  expect(injectedEvents(files)).toHaveLength(2)

  // A new session start clears the kept keys.
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'please deploy the site' })
  await settle(clock)
  expect(seen[3]?.context).toHaveLength(1)
  expect(injectedEvents(files)).toHaveLength(3)
})

test('a main compaction clears the kept keys; a subagent one and a precompute do not (step 8.23)', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const seen = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'please deploy the site' })
  await settle(clock)
  expect(seen[0]?.context).toHaveLength(1)

  await $.session.compact({ trigger: 'auto', agentId: 'agent-1', messages: SUMMARY })
  await $.session.compact({ trigger: 'precompute', messages: SUMMARY })
  await $.prompt.submit({ text: 'please deploy the site' })
  await settle(clock)
  expect(seen[1]?.context ?? []).toHaveLength(0)

  await $.session.compact({ trigger: 'manual', messages: SUMMARY })
  await $.prompt.submit({ text: 'please deploy the site' })
  await settle(clock)
  expect(seen[2]?.context).toHaveLength(1)
  expect(injectedEvents(files)).toHaveLength(2)
})

test('a rule edited mid-chat is added again in its new words (step 8.23)', async ($, on) => {
  const clock = mock.clock(on)
  const files = seeded()
  const seen = sandbox(on, files)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.prompt.submit({ text: 'please lint' })
  await settle(clock)
  expect(seen[0]?.context?.[0]).toContain('Lint before commit.')

  const userRules = JSON.parse(files.get(USER_FILE) ?? '[]') as Rule[]
  files.set(
    USER_FILE,
    JSON.stringify(userRules.map(item => (item.id === 'r-lint' ? { ...item, text: 'Lint and format before commit.' } : item))),
  )
  await $.prompt.submit({ text: 'please lint' })
  await settle(clock)
  expect(seen[1]?.context?.[0]).toContain('Lint and format before commit.')
})
