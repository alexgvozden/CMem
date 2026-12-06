import { expect, test } from 'claude-code/testing'

import {
  cleanAnswer,
  improveRule,
  IMPROVE_SYSTEM,
  RULE_MAX_LENGTH,
  type ImproveReply,
  type ImproveRequest,
} from '../src/improve'
import { KEY_MASK } from '../src/key'

// Demo data only; the fake key is not real and no model is ever called.
const RULE = 'Run the linter before every commit'
const FAKE_KEY = 'sk-or-v1-fake-improve-0000'

function fake(reply: ImproveReply | (() => never)) {
  const seen: ImproveRequest[] = []
  const complete = async (request: ImproveRequest): Promise<ImproveReply> => {
    seen.push(request)
    return typeof reply === 'function' ? reply() : reply
  }
  return { seen, complete }
}

test('the prompt holds the masked rule and the request, with sonnet, low effort, 30 s and 400 tokens', async () => {
  const { seen, complete } = fake({ isAnswered: true, text: 'Lint before each commit' })
  const r = await improveRule({ text: `${RULE} with ${FAKE_KEY}`, ask: `make it shorter, key ${FAKE_KEY}`, complete })
  expect(r).toEqual({ ok: true, text: 'Lint before each commit' })
  expect(seen).toHaveLength(1)
  const sent = seen[0]!
  expect(sent.model).toBe('sonnet')
  expect(sent.effort).toBe('low')
  expect(sent.timeoutMs).toBe(30_000)
  expect(sent.maxTokens).toBe(400)
  expect(sent.system).toBe(IMPROVE_SYSTEM)
  expect(sent.prompt).toContain(RULE)
  expect(sent.prompt).toContain('make it shorter')
  expect(sent.prompt).toContain(KEY_MASK)
  expect(sent.prompt.includes('fake-improve')).toBe(false)
})

test('the answer is cleaned: quotes and backticks stripped, whitespace collapsed, capped', async () => {
  expect(cleanAnswer('"Lint before\n  each   commit."')).toBe('Lint before each commit.')
  expect(cleanAnswer('```\nLint before each commit\n```')).toBe('Lint before each commit')
  expect(cleanAnswer('“Lint first”')).toBe('Lint first')
  expect(cleanAnswer(`Use ${FAKE_KEY} never`)).toBe(`Use ${KEY_MASK} never`)
  expect(cleanAnswer('word '.repeat(200))).toHaveLength(RULE_MAX_LENGTH - 1)
  expect(cleanAnswer('abcdefghij', 4)).toBe('abcd')

  const { complete } = fake({ isAnswered: true, text: "  'Lint   before each commit'  " })
  expect(await improveRule({ text: RULE, ask: 'shorter', complete })).toEqual({ ok: true, text: 'Lint before each commit' })
})

test('an empty, failed or thrown answer leaves the rule unchanged with a reason', async () => {
  const cases: Array<[ImproveReply | (() => never), string]> = [
    [{ isAnswered: true, text: ' "" ' }, 'empty answer'],
    [{ isAnswered: false, reason: 'empty-reply' }, 'empty answer'],
    [{ isAnswered: false, reason: 'aborted' }, 'timed out'],
    [{ isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit' }, 'rate limit'],
    [{ isAnswered: false, reason: 'api-error', status: 500, error: 'unknown' }, 'API error 500'],
    [() => { throw new Error(`blocked model for ${FAKE_KEY}`) }, `blocked model for ${KEY_MASK}`],
  ]
  for (const [reply, reason] of cases) {
    const { complete } = fake(reply)
    expect(await improveRule({ text: RULE, ask: 'make it shorter', complete })).toEqual({ ok: false, reason })
  }
})

test('an empty request asks nothing', async () => {
  const { seen, complete } = fake({ isAnswered: true, text: 'x' })
  expect(await improveRule({ text: RULE, ask: '   ', complete })).toEqual({ ok: false, reason: 'no request' })
  expect(seen).toHaveLength(0)
})
