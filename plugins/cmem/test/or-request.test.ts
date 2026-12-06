import { expect, test } from 'claude-code/testing'

import {
  CANDIDATE_IDS,
  CLASSIFY_SCHEMA,
  MODEL_SETTINGS,
  NOT_A_RULE_LINE,
  PROMPT_MAX_CHARS,
  PROMPT_VERSION,
  SORTED_SCHEMA,
  buildClassifyRequest,
  classifySystemPrompt,
} from '../src/or-request'

const RULES = [
  { id: 'q1', scope: 'project', text: 'Run the linter with make lint before opening a PR.' },
  { id: 'q2', scope: 'user', text: 'Keep commit messages to one line.' },
]

function build(model: string, prompt = 'always use pnpm here, never npm') {
  return buildClassifyRequest({ model, prompt, rules: RULES, models: [model, model] })
}

for (const model of CANDIDATE_IDS) {
  test(`the request for ${model} carries the privacy settings, strict schema and limits`, () => {
    const body = build(model)
    const provider = body.provider as Record<string, unknown>

    expect(provider).toEqual({ data_collection: 'deny', zdr: true, require_parameters: true, sort: 'latency' })
    expect('order' in provider).toBe(false)
    expect('only' in provider).toBe(false)
    // Latency first among the endpoints that pass the privacy settings; no fixed order.
    expect(provider.sort).toBe('latency')

    expect(body.max_tokens).toBe(300)
    const settings = MODEL_SETTINGS[model] ?? {}
    if (settings.dropTemperature === true) {
      expect('temperature' in body).toBe(false)
    } else {
      expect(body.temperature).toBe(0)
    }

    const format = body.response_format as {
      type: string
      json_schema: { name: string; strict: boolean; schema: unknown }
    }
    expect(format.type).toBe('json_schema')
    expect(format.json_schema.name).toBe('memory')
    expect(format.json_schema.strict).toBe(true)
    // From prompt v4 (step 8.5) capture asks for `about` and `covered` too.
    expect(format.json_schema.schema).toEqual(SORTED_SCHEMA)

    // The model's own settings may add reasoning, never widen the request.
    if (settings.reasoning !== undefined) {
      expect(body.reasoning).toEqual(settings.reasoning)
    }
  })
}

test('the schema is strict at every level and requires every field', () => {
  const nodes: Array<Record<string, unknown>> = [CLASSIFY_SCHEMA as unknown as Record<string, unknown>]
  while (nodes.length > 0) {
    const node = nodes.pop()!
    expect(node.type).toBe('object')
    expect(node.additionalProperties).toBe(false)
    const properties = node.properties as Record<string, Record<string, unknown>>
    expect([...(node.required as string[])].sort()).toEqual(Object.keys(properties).sort())
    for (const child of Object.values(properties)) {
      if (child.type === 'object') nodes.push(child)
    }
  }
})

test('a model setting applies only when every model in the list agrees', () => {
  const differing = buildClassifyRequest({
    model: 'google/gemini-3.5-flash-lite',
    prompt: 'always use pnpm here',
    rules: RULES,
    models: ['google/gemini-3.5-flash-lite', 'qwen/qwen4-35b-a3b'],
  })
  // The two reason differently, so neither setting may shape the request.
  expect('reasoning' in differing).toBe(false)
  // One model rejects temperature, so the whole list drops it.
  expect('temperature' in differing).toBe(false)

  const matching = buildClassifyRequest({
    model: 'openai/gpt-oss-20b',
    prompt: 'always use pnpm here',
    rules: RULES,
    models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
  })
  expect(matching.reasoning).toEqual({ effort: 'low' })
  expect(matching.temperature).toBe(0)

  const equalObjects = buildClassifyRequest({
    model: 'google/gemini-3.1-flash-lite',
    prompt: 'always use pnpm here',
    rules: RULES,
    models: ['google/gemini-3.1-flash-lite', 'google/gemini-3.5-flash-lite'],
  })
  expect(equalObjects.reasoning).toEqual({ effort: 'minimal' })
  expect('temperature' in equalObjects).toBe(false)
})

test('the user prompt is cut to 2,000 characters and the rules appear in the system prompt', () => {
  const body = build('google/gemini-3.5-flash-lite', 'x'.repeat(5000))
  const messages = body.messages as Array<{ role: string; content: string }>
  expect(messages[0].role).toBe('system')
  expect(messages[0].content).toContain('[q1] (project) Run the linter with make lint before opening a PR.')
  expect(messages[0].content).toContain('[q2] (user) Keep commit messages to one line.')
  expect(messages[1].content.length).toBe(PROMPT_MAX_CHARS)

  const short = buildClassifyRequest({ model: 'qwen/qwen4-35b-a3b', prompt: '  always be brief  ', rules: [] })
  const shortMessages = short.messages as Array<{ role: string; content: string }>
  expect(shortMessages[0].content).toContain('(no saved rules)')
  expect(shortMessages[1].content).toBe('  always be brief  ')
  expect('models' in short).toBe(false)
})

test('classifySystemPrompt lists [id] (scope) text', () => {
  expect(classifySystemPrompt(RULES)).toContain('[q1] (project) Run the linter with make lint before opening a PR.\n[q2] (user) Keep commit messages to one line.')
})

test('the live prompt says a bug report is no rule and names the repository (step 8.18)', () => {
  expect(PROMPT_VERSION).toBe('5')
  expect(NOT_A_RULE_LINE).toContain('A bug report, a feature request, or a request to fix or change something now')
  expect(NOT_A_RULE_LINE).toContain('broke a rule the user already gave still is a rule')
  const body = buildClassifyRequest({ model: 'm', prompt: 'x', rules: [], repo: 'demo-repo' })
  const system = (body.messages as Array<{ content: string }>)[0].content
  expect(system).toContain(NOT_A_RULE_LINE)
  expect(system).toContain('Current repository: demo-repo')
  expect(classifySystemPrompt([])).toContain('Current repository: (unknown)')
})
