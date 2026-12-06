import { expect, test } from 'claude-code/testing'

import { CLASSIFY_TIMEOUT_MS, HEDGE_AFTER_MS, OPENROUTER_URL, classify } from '../src/classify'
import type { ClassifyErrorEvent, ClassifyFetch, ClassifyResponse } from '../src/classify'
import { MODELS_CONFIG, MODEL_SETTINGS, SORTED_SCHEMA } from '../src/or-request'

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

const PRIVACY = { data_collection: 'deny', zdr: true, require_parameters: true, sort: 'latency' }

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown>; signal?: { aborted?: boolean } }

/** Every request any test sends; the privacy test checks them all. */
const ALL_SENT: Sent[] = []

function respond(status: number, text: string): ClassifyResponse {
  return { status, text: async () => text }
}

function okEnvelope(content: string, model = MODELS_CONFIG.picked.primary): string {
  return JSON.stringify({ model, choices: [{ message: { content } }] })
}

/** A fake fetch that records every call and refuses one without the privacy settings. */
function fakeFetch(answer: (body: Record<string, unknown>) => Promise<ClassifyResponse>) {
  const sent: Sent[] = []
  const fetch: ClassifyFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>
    const entry: Sent = { url, headers: init.headers, body, signal: init.signal as Sent['signal'] }
    sent.push(entry)
    ALL_SENT.push(entry)
    expect(body.provider).toEqual(PRIVACY)
    return answer(body)
  }
  return { fetch, sent }
}

const never = () => new Promise<never>(() => {})

function run(answer: (body: Record<string, unknown>) => Promise<ClassifyResponse>, sleep: (ms: number) => Promise<unknown> = never) {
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
  expect(format.json_schema.schema).toEqual(SORTED_SCHEMA)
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
  expect(sleeps).toEqual([HEDGE_AFTER_MS, CLASSIFY_TIMEOUT_MS])
})

test('a good answer returns the parsed answer and the model that answered', async () => {
  const fallback = MODELS_CONFIG.picked.fallback
  const { result, events } = run(async () => respond(200, okEnvelope(JSON.stringify(GOOD_ANSWER), fallback)))
  expect(await result).toEqual({ answer: GOOD_ANSWER, model: fallback })
  expect(events.length).toBe(0)
})

test('a 5xx answer on both models returns nothing and logs one event', async () => {
  const { result, sent, events } = run(async () => respond(503, `upstream down for ${KEY}`))
  expect(await result).toBe(undefined)
  expect(sent.length).toBe(2)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('http_503')
  expect(events[0].detail ?? '').not.toContain(KEY)
})

test('a "no endpoints" answer on both models returns nothing and logs one event', async () => {
  const text = JSON.stringify({ error: { code: 404, message: 'No endpoints found matching your data policy' } })
  const { result, sent, events } = run(async () => respond(404, text))
  expect(await result).toBe(undefined)
  expect(sent.length).toBe(2)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('no_endpoints')
})

test('bad JSON from both models returns nothing and logs one event', async () => {
  for (const content of ['not json', JSON.stringify({ is_memory: true }), JSON.stringify({ ...GOOD_ANSWER, extra: 1 })]) {
    const { result, sent, events } = run(async () => respond(200, okEnvelope(content)))
    expect(await result).toBe(undefined)
    expect(sent.length).toBe(2)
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

test("an error's detail carries OpenRouter's error.message, collapsed and capped, never the prompt", async () => {
  const message = `Rate limit   exceeded:\n try again later. ${'z'.repeat(300)}`
  const text = JSON.stringify({ error: { code: 429, message } })
  const { result, events } = run(async () => respond(429, text))
  expect(await result).toBe(undefined)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('http_429')
  const detail = events[0].detail ?? ''
  expect(detail.startsWith(`status 429, ${text.length} chars: "Rate limit exceeded: try again later. z`)).toBe(true)
  expect(detail).not.toContain('z'.repeat(200))
  expect(detail).not.toContain('run tests before you commit')
})

test("a 200 with an error object carries its message, with a key-shaped string masked", async () => {
  const fake = 'sk-or-v1-' + 'a'.repeat(40)
  const text = JSON.stringify({ error: { code: 502, message: `Provider returned error for ${fake}` } })
  const { result, events } = run(async () => respond(200, text))
  expect(await result).toBe(undefined)
  expect(events.length).toBe(1)
  const detail = events[0].detail ?? ''
  expect(detail).toContain('"Provider returned error for ')
  expect(detail).not.toContain(fake)
  expect(detail).not.toContain('run tests before you commit')
})

test('no request was sent without the privacy settings', async () => {
  // This test sends its own requests, so it does not depend on the order tests run in.
  ALL_SENT.length = 0
  await run(async () => respond(200, okEnvelope(JSON.stringify(GOOD_ANSWER)))).result
  await run(async () => respond(503, 'down')).result
  await run(never, async () => {}).result
  // One answer, then two models each for the 5xx and the timeout.
  expect(ALL_SENT.length).toBe(5)
  for (const { body } of ALL_SENT) expect(body.provider).toEqual(PRIVACY)
})

/** A clock the test moves: each sleep waits until `fire` is called with its length. */
function testClock() {
  const waits = new Map<number, () => void>()
  const sleep = (ms: number) => new Promise<void>((resolve) => waits.set(ms, resolve))
  const fire = async (ms: number) => {
    waits.get(ms)?.()
    await settle()
  }
  return { sleep, fire }
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const good = (model: string) => async () => respond(200, okEnvelope(JSON.stringify(GOOD_ANSWER), model))

test('hedge: a fast primary sends only one request', async () => {
  const clock = testClock()
  const { primary } = MODELS_CONFIG.picked
  const { result, sent, events } = run(good(primary), clock.sleep)
  expect(await result).toEqual({ answer: GOOD_ANSWER, model: primary })
  await clock.fire(HEDGE_AFTER_MS)
  expect(sent.length).toBe(1)
  expect(events.length).toBe(0)
})

test('hedge: a slow primary lets the fallback win, and the primary is aborted', async () => {
  const clock = testClock()
  const { primary, fallback } = MODELS_CONFIG.picked
  const { result, sent, events } = run((body) => (body.model === primary ? never() : good(fallback)()), clock.sleep)
  await settle()
  expect(sent.length).toBe(1)
  await clock.fire(HEDGE_AFTER_MS)
  expect(await result).toEqual({ answer: GOOD_ANSWER, model: fallback })
  expect(sent.length).toBe(2)
  expect(sent[1].body.model).toBe(fallback)
  expect(sent[1].body.models).toEqual([fallback, primary])
  if (sent[0].signal) expect(sent[0].signal.aborted).toBe(true)
  expect(events.length).toBe(0)
})

test('hedge: when both are slow, one timeout event says how long, which models and how big', async () => {
  const clock = testClock()
  const { primary, fallback } = MODELS_CONFIG.picked
  const { result, sent, events } = run(never, clock.sleep)
  await clock.fire(HEDGE_AFTER_MS)
  expect(sent.length).toBe(2)
  await clock.fire(CLASSIFY_TIMEOUT_MS)
  expect(await result).toBe(undefined)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('timeout')
  const detail = events[0].detail ?? ''
  expect(detail.startsWith(`waited 15 s; ${primary} and ${fallback} gave no answer; request `)).toBe(true)
  expect(/request \d+ (k )?chars$/.test(detail)).toBe(true)
  expect(detail).not.toContain('run tests before')
  expect(detail).not.toContain(KEY)
})

test('hedge: when the primary answers with an HTTP error, the fallback answers at once', async () => {
  const { primary, fallback } = MODELS_CONFIG.picked
  const { result, sent, events } = run((body) => (body.model === primary ? Promise.resolve(respond(503, 'down')) : good(fallback)()))
  expect(await result).toEqual({ answer: GOOD_ANSWER, model: fallback })
  expect(sent.length).toBe(2)
  expect(events.length).toBe(0)
})

test('hedge: an HTTP error beats a timeout as the reported reason', async () => {
  const clock = testClock()
  const { primary, fallback } = MODELS_CONFIG.picked
  const { result, events } = run((body) => (body.model === primary ? Promise.resolve(respond(502, 'bad gateway')) : never()), clock.sleep)
  await settle()
  await clock.fire(CLASSIFY_TIMEOUT_MS)
  expect(await result).toBe(undefined)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('http_502')
  expect(events[0].detail ?? '').toContain(`tried ${primary} and ${fallback}`)
  expect(events[0].detail ?? '').toContain(`${fallback} gave no answer`)
})

test('hedge: a refused key is not sent to the second model', async () => {
  const { result, sent, events } = run(async () => respond(401, 'no auth'))
  expect(await result).toBe(undefined)
  expect(sent.length).toBe(1)
  expect(events.length).toBe(1)
  expect(events[0].reason).toBe('http_401')
})
