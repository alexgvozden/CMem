import { expect, test } from 'claude-code/testing'

import { EVAL_SET } from './fixtures/eval-data'
import { isUnsafePattern, matchPrompt, matchTool } from '../src/match'
import type { Rule, RuleScope, RuleWhen } from '../types'

const PROJECT = 'shopfront'

/** The `when` each of the eval set's saved rules needs to reproduce its tool calls. */
const SAVED_WHEN: Record<string, RuleWhen> = {
  r1: { tools: ['Bash'], match: '\\b(?:npm\\s+test|vitest|jest|pytest)\\b' },
  r2: { tools: ['Bash'], match: 'git\\s+push\\b.*\\bmain\\b' },
  r3: { tools: ['Bash'], match: 'push\\s+(?:-f|--force)' },
  r4: { tools: ['Bash'], match: '\\bnpm\\b' },
  r5: { tools: ['Edit', 'Write'], match: 'prisma/migrations/' },
  r6: { tools: ['Bash'], match: 'npm\\s+install\\s+(?:-g|--global)' },
  r7: { tools: ['Bash'], match: 'git\\s+commit\\b' },
}

function makeRule(overrides: Partial<Rule> & Pick<Rule, 'id'>): Rule {
  return {
    id: overrides.id,
    scope: 'user',
    text: 'Test rule',
    when: { always: true },
    hard: false,
    source: 'manual',
    status: 'active',
    created: '2026-12-05T10:00:00Z',
    updated: '2026-12-05T10:00:00Z',
    stats: { injected: 0, denied: 0, lastFired: null },
    ...overrides,
  }
}

/** The eval set's 7 saved rules, as the store would hold them for `shopfront`. */
function savedRules(): Rule[] {
  return EVAL_SET.saved_rules.map((item) => {
    const scope: RuleScope = item.scope === 'global' ? 'user' : 'project'
    return makeRule({
      id: item.id,
      scope,
      ...(scope === 'project' ? { project: PROJECT } : {}),
      text: item.text,
      when: SAVED_WHEN[item.id],
      hard: true,
    })
  })
}

test('the eval set tool calls match exactly the expected rule ids, with no false match', () => {
  const rules = savedRules()
  for (const call of EVAL_SET.tool_calls) {
    const matched = matchTool(rules, { tool: call.tool, input: call.input }, PROJECT)
    expect({ id: call.id, rules: matched.map((rule) => rule.id) }).toEqual({
      id: call.id,
      rules: [...call.rules],
    })
  }
})

test('prompt matching uses words as whole words, ignoring case', () => {
  const rules = [
    makeRule({ id: 'w1', when: { words: ['test', 'tests'] } }),
    makeRule({ id: 'w2', when: { words: ['prisma'] } }),
  ]

  expect(matchPrompt(rules, 'run the TESTS now', PROJECT).map((rule) => rule.id)).toEqual(['w1'])
  expect(matchPrompt(rules, 'attest the result', PROJECT)).toEqual([])
})

test('prompt matching includes every always rule and only rules in scope', () => {
  const rules = [
    makeRule({ id: 'a1', when: { always: true } }),
    makeRule({ id: 'mine', scope: 'project', project: PROJECT, when: { words: ['deploy'] } }),
    makeRule({ id: 'other', scope: 'project', project: 'lumencart', when: { words: ['deploy'] } }),
  ]

  expect(matchPrompt(rules, 'deploy it', PROJECT).map((rule) => rule.id)).toEqual(['a1', 'mine'])
  expect(matchPrompt(rules, 'deploy it', 'lumencart').map((rule) => rule.id)).toEqual(['a1', 'other'])
})

test('a retired rule never matches', () => {
  const rules = [
    makeRule({ id: 'old', status: 'retired', when: { always: true } }),
    makeRule({ id: 'bad-tool', status: 'retired', when: { tools: ['Bash'] } }),
  ]

  expect(matchPrompt(rules, 'anything', PROJECT)).toEqual([])
  expect(matchTool(rules, { tool: 'Bash', input: 'ls' }, PROJECT)).toEqual([])
})

test('a rule without match matches on the tool name alone', () => {
  const rules = [
    makeRule({ id: 'any-bash', when: { tools: ['Bash'] } }),
    makeRule({ id: 'any-tool', when: {} }),
  ]

  expect(matchTool(rules, { tool: 'Bash', input: 'ls' }, PROJECT).map((rule) => rule.id)).toEqual([
    'any-bash',
    'any-tool',
  ])
  expect(matchTool(rules, { tool: 'Read', input: 'src/a.ts' }, PROJECT).map((rule) => rule.id)).toEqual([
    'any-tool',
  ])
})

test('an invalid regex makes no match, logs one error and does not throw', () => {
  const rules = [makeRule({ id: 'bad', when: { tools: ['Bash'], match: '(' } })]
  const errors: string[] = []
  const onError = (error: { pattern: string }) => errors.push(error.pattern)

  let first: Rule[] = []
  expect(() => {
    first = matchTool(rules, { tool: 'Bash', input: 'rm -rf build' }, PROJECT, { onError })
  }).not.toThrow()
  expect(first).toEqual([])
  expect(matchTool(rules, { tool: 'Bash', input: 'npm test' }, PROJECT, { onError })).toEqual([])
  expect(errors).toEqual(['('])
})

test('a pattern that can backtrack for ever is treated as invalid, and a safe one is not', () => {
  const rules = [makeRule({ id: 'redos', when: { tools: ['Bash'], match: '(a+)+$' } })]
  const errors: string[] = []
  const onError = (error: { pattern: string }) => errors.push(error.pattern)

  expect(matchTool(rules, { tool: 'Bash', input: `${'a'.repeat(40)}!` }, PROJECT, { onError })).toEqual([])
  expect(matchTool(rules, { tool: 'Bash', input: 'aaa' }, PROJECT, { onError })).toEqual([])
  expect(errors).toEqual(['(a+)+$'])

  expect(isUnsafePattern('(\\w*)*x')).toBe(true)
  expect(isUnsafePattern('(?:a|b+){2,}')).toBe(true)
  for (const when of Object.values(SAVED_WHEN)) expect(isUnsafePattern(when.match ?? '')).toBe(false)
  expect(isUnsafePattern('\\b(pnpm|npm) (run )?test\\b')).toBe(false)
  expect(isUnsafePattern('[(a+)]+')).toBe(false)
})

test('a word with symbol edges matches, and a blank word never does', () => {
  const rules = [
    makeRule({ id: 'env', when: { words: ['.env'] } }),
    makeRule({ id: 'cpp', when: { words: ['C++'] } }),
    makeRule({ id: 'blank', when: { words: ['', '  '] } }),
    makeRule({ id: 'test', when: { words: ['test'] } }),
  ]

  expect(matchPrompt(rules, 'edit the .env file', PROJECT).map((rule) => rule.id)).toEqual(['env'])
  expect(matchPrompt(rules, 'use C++ here', PROJECT).map((rule) => rule.id)).toEqual(['cpp'])
  expect(matchPrompt(rules, 'attest the result', PROJECT)).toEqual([])
})
