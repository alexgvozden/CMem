import { expect, test } from 'claude-code/testing'

import type { ImproveReply, ImproveRequest } from '../src/improve'
import { KEY_MASK } from '../src/key'
import { findQuote, resolveClash, RESOLVE_SYSTEM } from '../src/resolve'

// Demo data only; the fake key is not real and no model is ever called.
const NOTE = 'Run the unit tests locally before each push.'
const RULE = 'Run tests on CI only, never locally.'
const FAKE_KEY = 'sk-or-v1-fake-resolve-0000'

function fake(reply: ImproveReply | (() => never)) {
  const seen: ImproveRequest[] = []
  const complete = async (request: ImproveRequest): Promise<ImproveReply> => {
    seen.push(request)
    return typeof reply === 'function' ? reply() : reply
  }
  return { seen, complete }
}

function answer(fields: Record<string, unknown>, fence = false): ImproveReply {
  const json = JSON.stringify(fields)
  return { isAnswered: true, text: fence ? '```json\n' + json + '\n```' : json }
}

test('the prompt holds both masked texts, with opus, low effort, 30 s and 600 tokens', async () => {
  const { seen, complete } = fake(
    answer({ note_quote: 'locally', rule_quote: 'never locally', why: 'They disagree.', proposed_rule: 'x' }),
  )
  await resolveClash({ note: `${NOTE} Key ${FAKE_KEY}`, rule: `${RULE} Key ${FAKE_KEY}`, complete })
  expect(seen).toHaveLength(1)
  const sent = seen[0]!
  expect(sent.model).toBe('opus')
  expect(sent.effort).toBe('low')
  expect(sent.timeoutMs).toBe(30_000)
  expect(sent.maxTokens).toBe(600)
  expect(sent.system).toBe(RESOLVE_SYSTEM)
  expect(sent.prompt).toContain(NOTE)
  expect(sent.prompt).toContain(RULE)
  expect(sent.prompt).toContain(KEY_MASK)
  expect(sent.prompt.includes('fake-resolve')).toBe(false)
})

test('the answer is parsed from a fenced block and cleaned', async () => {
  const { complete } = fake(
    answer(
      {
        note_quote: 'locally before each push',
        rule_quote: 'never locally',
        why: '  The note runs tests\n locally;   the rule forbids it.  ',
        proposed_rule: '"Run the unit tests locally before a push;\n  the full suite runs on CI."',
      },
      true,
    ),
  )
  expect(await resolveClash({ note: NOTE, rule: RULE, complete })).toEqual({
    ok: true,
    noteQuote: 'locally before each push',
    ruleQuote: 'never locally',
    why: 'The note runs tests locally; the rule forbids it.',
    text: 'Run the unit tests locally before a push; the full suite runs on CI.',
  })
})

test('a quote not in its text is dropped; a case-insensitive one returns the text slice', async () => {
  const { complete } = fake(
    answer({ note_quote: 'RUN THE UNIT TESTS', rule_quote: 'only on staging', why: 'w', proposed_rule: 'Lint first' }),
  )
  const r = await resolveClash({ note: NOTE, rule: RULE, complete })
  expect(r).toEqual({ ok: true, noteQuote: 'Run the unit tests', why: 'w', text: 'Lint first' })
  expect(findQuote('   ', NOTE)).toBe(undefined)
  expect(findQuote(42, NOTE)).toBe(undefined)
})

test('a failed, thrown, empty or non-JSON answer gives a reason', async () => {
  const cases: Array<[ImproveReply | (() => never), string]> = [
    [{ isAnswered: true, text: 'I think they clash.' }, 'not JSON'],
    [{ isAnswered: true, text: '{"why": "w", "proposed_rule": 3' }, 'not JSON'],
    [answer({ why: 'w', proposed_rule: ' "" ' }), 'empty answer'],
    [answer({ why: 'w' }), 'empty answer'],
    [{ isAnswered: false, reason: 'aborted' }, 'timed out'],
    [{ isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit' }, 'rate limit'],
    [{ isAnswered: false, reason: 'api-error', status: 500, error: 'unknown' }, 'API error 500'],
    [() => { throw new Error(`blocked model for ${FAKE_KEY}`) }, `blocked model for ${KEY_MASK}`],
  ]
  for (const [reply, reason] of cases) {
    const { complete } = fake(reply)
    expect(await resolveClash({ note: NOTE, rule: RULE, complete })).toEqual({ ok: false, reason })
  }
})
