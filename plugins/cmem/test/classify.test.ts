import { expect, test } from 'claude-code/testing'

import { CLASSIFY_TIMEOUT_MS, OPENROUTER_URL, classify } from '../src/classify'
import type { ClassifyErrorEvent, ClassifyFetch, ClassifyResponse } from '../src/classify'
import { CLASSIFY_SCHEMA, MODELS_CONFIG, MODEL_SETTINGS } from '../src/or-request'

const KEY = 'sk-or-test'
const RULES = [{ id: 'r1', scope: 'project', text: 'Use pnpm, never npm.' }]

const GOOD_ANSWER = {
  is_memory: true,
  kind: 'rule',
  scope: 'project',
  updates: null,
  text: 'Run tests before every commit.',
  when: { tools: ['Bash'], match: 'git commit', words: ['commit'], always: false },
  instead: 'Run the tests first.',
}

const PRIVACY = { data_collection: 'deny', zdr: true, require_parameters: true }

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> }

/** Every request any test sends; the privacy test checks them all. */
const ALL_SENT: Sent[] = []

function respond(status: number, text: string): ClassifyResponse {
  return { status, text: async () => text }
}

function okEnvelope(content: string, model = MODELS_CONFIG.picked.primary): string {
  return JSON.stringify({ model, choices: [{ message: { content } }] })
}

/** A fake fetch that records every call and refuses one without the privacy settings. */
function fakeFetch(answer: () => Promise<ClassifyResponse>) {
  const sent: Sent[] = []
  const fetch: ClassifyFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>
    const entry = { url, headers: init.headers, body }
    sent.push(entry)
    ALL_SENT.push(entry)
    expect(body.provider).toEqual(PRIVACY)
    return answer()
  }
  return { fetch, sent }
}

const never = () => new Promise<never>(() => {})

function run(answer: () => Promise<ClassifyResponse>, sleep: (ms: number) => Promise<unknown> = never) {
  const { fetch, sent } = fakeFetch(answer)
  const events: ClassifyErrorEvent[] = []
  const sleeps: number[] = []
  const result = classify({
    prompt: 'from now on always run tests before you commit',
    rules: RULES,
    key: KEY,
    fetch,
    sleep: (ms) => {
      sleeps.push(ms)
      return sleep(ms)
    },
    log: (e) => events.push(e),
  })
  return { result, sent, events, sleeps }
}

test('the body comes from the request builder with privacy, schema, limits and the picked models', async () => {
  const { result, sent, sleeps } = run(async () => respond(200, okEnvelope(JSON.stringify(GOOD_ANSWER))))
  await result
  expect(sent.length).toBe(1)
  const { url, headers, body } = sent[0]
  expect(url).toBe(OPENROUTER_URL)
  expect(headers.Authorization).toBe(`Bearer ${KEY}`)
  expect(body.provider).toEqual(PRIVACY)
  const format = body.response_format as { type: string; json_schema: { strict: boolean; schema: unknown } }
  expect(format.type).toBe('json_schema')
  expect(format.json_schema.strict).toBe(true)
  expect(format.json_schema.schema).toEqual(CLASSIFY_SCHEMA)
  expect(body.max_tokens).toBe(300)
  const { primary, fallback } = MODELS_CONFIG.picked
  expect(body.model).toBe(primary)
  expect(body.models).toEqual([primary, fallback])
  const dropsTemp = [primary, fallback].some((id) => MODEL_SETTINGS[id]?.dropTemperature === true)
  if (dropsTemp) expect('temperature' in body).toBe(false)
  else expect(body.temperature).toBe(0)
  const pSet = MODEL_SETTINGS[primary] ?? {}
  const fSet = MODEL_SETTINGS[fallback] ?? {}
  if (JSON.stringify(pSet.reasoning) === JSON.stringify(fSet.reasoning) && pSet.reasoning !== undefined) {
    expect(body.reasoning).toEqual(pSet.reasoning)
  }
  expect(sleeps).toEqual([CLASSIFY_TIMEOUT_MS])
})

test('a good answer returns the parsed answer and the model that answered', async () => {
  const fallback = MODELS_CONFIG.picked.fallback
  const { result, events } = run(async () => respond(200, okEnvelope(JSON.stringify(GOOD_ANSWER), fallback)))
  expect(await result).toEqual({ answer: GOOD_ANSWER, model: fallback })
  expect(events.length).toBe(0)
})

test('a timeout returns nothing, logs one event and does not retry', async () => {
  const { result, sent, events } = run(never, async () => {})
  expect(await result).toBe(undefined)
  expect(sent.length).toBe(1)
  expect(events).toEqual([{ type: 'classify_error', reason: 'timeout' }])
})

test('a 5xx answer returns nothing, logs one event and does not retry', async () => {
  const { result, sent, events } = run(async () => respond(503, `upstream down for ${KEY}`))
  expect(await result).toBe(undefined)
  expect(sent.length).toBe(1)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('http_503')
  expect(events[0].detail ?? '').not.toContain(KEY)
})

test('a "no endpoints" answer returns nothing, logs one event and does not retry', async () => {
  const text = JSON.stringify({ error: { code: 404, message: 'No endpoints found matching your data policy' } })
  const { result, sent, events } = run(async () => respond(404, text))
  expect(await result).toBe(undefined)
  expect(sent.length).toBe(1)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('no_endpoints')
})

test('bad JSON returns nothing, logs one event and does not retry', async () => {
  for (const content of ['not json', JSON.stringify({ is_memory: true }), JSON.stringify({ ...GOOD_ANSWER, extra: 1 })]) {
    const { result, sent, events } = run(async () => respond(200, okEnvelope(content)))
    expect(await result).toBe(undefined)
    expect(sent.length).toBe(1)
    expect(events.length).toBe(1)
    expect(events[0].reason).toBe('bad_json')
  }
})

test('error events carry only the reason, status and length, never the body or content', async () => {
  const body = 'secret upstream body text'
  const content = 'model said something private'
  for (const [answer, reason] of [
    [async () => respond(500, body), 'http_500'],
    [async () => respond(200, okEnvelope(content)), 'bad_json'],
  ] as const) {
    const { result, events } = run(answer)
    expect(await result).toBe(undefined)
    expect(events.length).toBe(1)
    expect(events[0].reason).toBe(reason)
    expect(events[0].detail ?? '').not.toContain('secret')
    expect(events[0].detail ?? '').not.toContain('private')
  }
})

test('no request was sent without the privacy settings', async () => {
  // This test sends its own requests, so it does not depend on the order tests run in.
  ALL_SENT.length = 0
  await run(async () => respond(200, okEnvelope(JSON.stringify(GOOD_ANSWER)))).result
  await run(async () => respond(503, 'down')).result
  await run(never, async () => {}).result
  expect(ALL_SENT.length).toBe(3)
  for (const { body } of ALL_SENT) expect(body.provider).toEqual(PRIVACY)
})
