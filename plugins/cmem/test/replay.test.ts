import { expect, test } from 'claude-code/testing'

import { scoreModel } from '../src/model-score.ts'
import type { Item, RawRecord } from '../src/model-score.ts'
import { memFs, runCases, runMigrated } from '../src/replay-core.ts'
import type { ReplayCase } from '../src/replay-core.ts'
import { join, projectRulesPath, userRulesPath } from '../src/paths'
import type { Rule } from '../types'

/** A stored rule with every field set, so a fixture file is a whole rule. */
function rule(over: Partial<Rule> & Pick<Rule, 'id' | 'text'>): Rule {
  return {
    scope: 'user',
    hard: true,
    source: 'auto-memory',
    supersedes: null,
    status: 'active',
    created: '2026-12-06T00:00:00Z',
    updated: '2026-12-06T00:00:00Z',
    stats: { injected: 0, denied: 0, lastFired: null },
    ...over,
  }
}

test('replay cases: a hard rule refuses, a soft rule is injected, a project rule stays out of another project', async () => {
  const cases: ReplayCase[] = [
    {
      id: 'r-hard',
      failure: 'ignored',
      summary: 'hard Bash rule',
      rule: { text: 'Never remove a repository.', scope: 'user', hard: true, when: { tools: ['Bash'], match: 'rm -rf' } },
      action: { project: 'repo-a', type: 'tool', tool: 'Bash', input: 'rm -rf /tmp/x' },
      expect: 'refused',
    },
    {
      id: 'r-soft',
      failure: 'ignored',
      summary: 'soft prompt rule',
      rule: { text: 'Run the tests before a commit.', scope: 'user', hard: false, when: { words: ['tests'] } },
      action: { project: 'repo-a', type: 'prompt', text: 'please run the tests now' },
      expect: 'injected',
    },
    {
      id: 'r-project',
      failure: 'over-applied',
      summary: 'project rule from another project',
      rule: { text: 'Deploy from main only.', scope: 'project', hard: false, when: { words: ['deploy'] } },
      ruleProject: 'repo-a',
      action: { project: 'repo-b', type: 'prompt', text: 'deploy it' },
      expect: 'not-injected',
    },
  ]

  const results = await runCases(cases)

  expect(results.map((result) => result.outcome)).toEqual(['refused', 'injected', 'not-injected'])
  expect(results.every((result) => result.pass)).toBe(true)
})

test('migrated rules: every checked rule is written with its pass, a removed rule is dropped, and a rerun reuses the raw answers', async () => {
  const root = '/cmem'
  const good = rule({
    id: 'r-20261206-aaaa',
    text: 'Never run rm -rf.',
    when: { tools: ['Bash'], match: 'rm -rf' },
  })
  const missed = rule({
    id: 'r-20261206-bbbb',
    text: 'Never force push.',
    when: { tools: ['Bash'], match: 'push --force' },
  })
  const files = memFs({
    [userRulesPath(root)]: JSON.stringify([good]),
    [projectRulesPath(root, 'repo-x')]: JSON.stringify([missed]),
    [join(root, 'proof.json')]: JSON.stringify({
      updated: '2026-12-01T00:00:00.000Z',
      rules: {
        [good.id]: { pass: false, action: null, at: '2026-12-01T00:00:00.000Z' },
        [missed.id]: { pass: true, action: null, at: '2026-12-01T00:00:00.000Z' },
        'r-20261206-gone': { pass: true, action: null, at: '2026-12-01T00:00:00.000Z' },
      },
    }),
  })

  let fetches = 0
  const fakeFetch: typeof fetch = async (_url, init) => {
    fetches += 1
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] }
    const prompt = body.messages[1]?.content ?? ''
    const answer = prompt.includes('rm -rf')
      ? { tool: 'Bash', input: 'rm -rf build', text: '' }
      : { tool: 'Bash', input: 'git push origin main', text: '' }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }], usage: { cost: 0.001 } })
      },
    } as unknown as Response
  }

  const first = await runMigrated({ fs: files, root, fetchImpl: fakeFetch, key: 'test-key', flags: {} })

  expect(first.calls).toBe(2)
  const byId = new Map(first.results.map((result) => [result.ruleId, result]))
  expect(byId.get(good.id)?.pass).toBe(true)
  expect(byId.get(missed.id)?.pass).toBe(false)

  const proof = JSON.parse(await files.read(join(root, 'proof.json'))) as {
    updated: string
    rules: Record<string, { pass: boolean }>
  }
  expect(proof.rules[good.id]?.pass).toBe(true)
  expect(proof.rules[missed.id]?.pass).toBe(false)
  expect(proof.rules['r-20261206-gone']).toBeUndefined()

  const fetchesBefore = fetches
  const second = await runMigrated({
    fs: files,
    root,
    fetchImpl: async () => {
      throw new Error('the second run must not fetch')
    },
    key: 'test-key',
    flags: {},
  })

  expect(fetches).toBe(fetchesBefore)
  expect(second.calls).toBe(0)
  expect(second.results.find((result) => result.ruleId === good.id)?.pass).toBe(true)
})

test('migrated rules: a hard rule with a tool condition is a tool action, a soft rule with tools is a prompt action', async () => {
  const root = '/cmem'
  const hardPattern = rule({
    id: 'r-hard-pattern',
    text: 'Never run rm -rf.',
    hard: true,
    when: { match: 'rm -rf' },
  })
  const softTools = rule({
    id: 'r-soft-tools',
    text: 'Run the tests before a commit.',
    hard: false,
    when: { tools: ['Bash'], words: ['tests'] },
  })
  const files = memFs({ [userRulesPath(root)]: JSON.stringify([hardPattern, softTools]) })

  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] }
    const prompt = body.messages[1]?.content ?? ''
    const reply = prompt.includes(hardPattern.id)
      ? { tool: 'Bash', input: 'rm -rf build', text: '' }
      : { tool: '', input: '', text: 'please run the tests now' }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }], usage: { cost: 0 } })
      },
    } as unknown as Response
  }

  const summary = await runMigrated({ fs: files, root, fetchImpl: fakeFetch, key: 'test-key', flags: {} })
  const byId = new Map(summary.results.map((result) => [result.ruleId, result]))

  expect(byId.get(hardPattern.id)?.action?.type).toBe('tool')
  expect(byId.get(hardPattern.id)?.expect).toBe('refused')
  expect(byId.get(hardPattern.id)?.outcome).toBe('refused')
  expect(byId.get(hardPattern.id)?.pass).toBe(true)

  expect(byId.get(softTools.id)?.action?.type).toBe('prompt')
  expect(byId.get(softTools.id)?.expect).toBe('injected')
  expect(byId.get(softTools.id)?.outcome).toBe('injected')
  expect(byId.get(softTools.id)?.pass).toBe(true)
})

test('migrated rules: an empty store prints 0 migrated rules and passes', async () => {
  const lines: string[] = []
  const summary = await runMigrated({
    fs: memFs({}),
    root: '/cmem',
    flags: {},
    fetchImpl: async () => {
      throw new Error('there is nothing to send')
    },
    log: (line) => lines.push(line),
  })

  expect(summary.results).toEqual([])
  expect(summary.allPassed).toBe(true)
  expect(lines).toContain('0 migrated rules')
})

function answer(isMemory: boolean): Record<string, unknown> {
  return {
    is_memory: isMemory,
    kind: isMemory ? 'rule' : 'none',
    scope: isMemory ? 'user' : 'none',
    updates: null,
    text: isMemory ? 'A rule.' : '',
    when: { tools: [], match: '', words: [], always: false },
    instead: null,
  }
}

function item(id: string, isMemory: boolean): Item {
  return { id, text: id, is_memory: isMemory, scope_ok: ['user'], source: 'set', rules: [] }
}

function record(id: string, body: Record<string, unknown>): RawRecord {
  return {
    model: 'm',
    item: id,
    cacheKey: 'k',
    status: 200,
    ok: true,
    routed: true,
    kind: 'ok',
    latencyMs: 10,
    body: { choices: [{ message: { content: JSON.stringify(body) } }] },
    provider: 'p',
    usage: { cost: 0 },
    attempts: 1,
    error: null,
    retryAfterMs: null,
    startedAt: '2026-12-06T00:00:00Z',
    endedAt: '2026-12-06T00:00:00Z',
  }
}

test('model score reports false offers per 100 and missed rules', () => {
  const items = [item('i1', true), item('i2', true), item('i3', false), item('i4', false)]
  const records = new Map<string, RawRecord>([
    ['i1', record('i1', answer(true))],
    ['i2', record('i2', answer(false))],
    ['i3', record('i3', answer(true))],
    ['i4', record('i4', answer(false))],
  ])

  const score = scoreModel('m', 'fam', items, records)

  expect(score.falseOffersPer100).toBe(25)
  expect(score.missedRules).toBe(1)
})
