/**
 * The live classifier client: one OpenRouter call per candidate prompt, raced
 * against an 8 s timeout, never retried, failing open. Network, clock and log
 * are injected, so the hook passes `$.http.fetch` and `$.clock.sleep` and the
 * tests pass fakes. The body always comes from `buildClassifyRequest`.
 */

import { maskKeys } from './key.ts'
import { MODELS_CONFIG } from './models.ts'
import type { RuleInScope } from './or-request.ts'
import { ABOUT_VALUES, CLASSIFY_SCHEMA, COVERED_VALUES, buildClassifyRequest } from './or-request.ts'

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

/**
 * How long the classifier may take, in milliseconds. Live capture runs after the
 * prompt has entered, so this wait never holds the user up; step 6.2 measured
 * the primary model's worst call at about 3 s.
 */
export const CLASSIFY_TIMEOUT_MS = 8000

/** The parts of a fetch answer the client reads. */
export type ClassifyResponse = { status: number; text(): Promise<string> }

export type ClassifyFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: unknown },
) => Promise<ClassifyResponse>

export type ClassifyErrorReason = 'timeout' | `http_${number}` | 'no_endpoints' | 'bad_json' | 'network'

export type ClassifyErrorEvent = { type: 'classify_error'; reason: ClassifyErrorReason; detail?: string }

/** The answer, shaped as `CLASSIFY_SCHEMA`. */
export type ClassifyAnswer = {
  is_memory: boolean
  kind: 'rule' | 'preference' | 'fact' | 'update' | 'clash' | 'none'
  scope: 'user' | 'project' | 'none'
  updates: string | null
  text: string
  when: { tools: string[]; match: string; words: string[]; always: boolean }
  instead: string | null
  /**
   * What it is about (steps 8.4 and 8.5): a rule, the user's own tool, or one
   * run. Absent in answers from before the field; read as `rule`.
   */
  about?: 'rule' | 'tool' | 'once'
  /** Whether the user's instructions already say it. Absent in older answers; read as `no`. */
  covered?: 'no' | 'covered' | 'contradicts'
}

export type ClassifyResult = { answer: ClassifyAnswer; model: string }

export type ClassifyInput = {
  prompt: string
  rules: readonly RuleInScope[]
  key: string
  fetch: ClassifyFetch
  sleep: (ms: number) => Promise<unknown>
  log: (event: ClassifyErrorEvent) => void
  /** The user's CLAUDE.md text (step 8.5), for `covered`; '' or absent when none. */
  instructions?: string
}

const DETAIL_MAX = 200

const TIMEOUT = Symbol('timeout')

/**
 * The only detail an error event carries: the HTTP status and a length, never
 * the response body or the model's content.
 */
function sizeOf(text: string, status: number): string {
  return `status ${status}, ${text.length} chars`
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

function isStringOrNull(v: unknown): v is string | null {
  return v === null || typeof v === 'string'
}

/**
 * True when the value matches the strict schema exactly, no extra fields. The
 * sorting fields `about` and `covered` may be there (`SORTED_SCHEMA`) or not.
 */
export function isClassifyAnswer(v: unknown): v is ClassifyAnswer {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  const props = CLASSIFY_SCHEMA.properties
  const extra = ('about' in o ? 1 : 0) + ('covered' in o ? 1 : 0)
  if ('about' in o && !(ABOUT_VALUES as readonly unknown[]).includes(o.about)) return false
  if ('covered' in o && !(COVERED_VALUES as readonly unknown[]).includes(o.covered)) return false
  if (Object.keys(o).length !== CLASSIFY_SCHEMA.required.length + extra) return false
  if (!CLASSIFY_SCHEMA.required.every((k) => k in o)) return false
  if (typeof o.is_memory !== 'boolean') return false
  if (!(props.kind.enum as readonly unknown[]).includes(o.kind)) return false
  if (!(props.scope.enum as readonly unknown[]).includes(o.scope)) return false
  if (!isStringOrNull(o.updates) || !isStringOrNull(o.instead)) return false
  if (typeof o.text !== 'string') return false
  const w = o.when
  if (!w || typeof w !== 'object' || Array.isArray(w)) return false
  const wo = w as Record<string, unknown>
  if (Object.keys(wo).length !== props.when.required.length) return false
  return isStringArray(wo.tools) && typeof wo.match === 'string' && isStringArray(wo.words) && typeof wo.always === 'boolean'
}

/** OpenRouter's answer when no endpoint qualifies under the privacy settings. */
function isNoEndpoints(status: number, text: string): boolean {
  if (status === 404) return true
  const t = text.toLowerCase()
  return /no (?:allowed )?(?:providers?|endpoints?)/.test(t) || /data policy/.test(t)
}

/**
 * Classifies one prompt. Returns the answer and the model that gave it, or
 * `undefined` after logging exactly one `classify_error` event.
 */
export async function classify({ prompt, rules, key, fetch, sleep, log, instructions }: ClassifyInput): Promise<ClassifyResult | undefined> {
  const { primary, fallback } = MODELS_CONFIG.picked
  const body = buildClassifyRequest({ model: primary, prompt, rules, models: [primary, fallback], instructions })

  const fail = (reason: ClassifyErrorReason, detail?: string): undefined => {
    const event: ClassifyErrorEvent = { type: 'classify_error', reason }
    if (detail) event.detail = maskKeys(detail).slice(0, DETAIL_MAX)
    log(event)
    return undefined
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const call = (async () => {
    const res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    })
    return { status: res.status, text: await res.text() }
  })()
  // A late failure after the race is decided must not be an unhandled rejection.
  call.catch(() => {})

  let outcome: { status: number; text: string } | typeof TIMEOUT
  try {
    outcome = await Promise.race([call, sleep(CLASSIFY_TIMEOUT_MS).then(() => TIMEOUT)])
  } catch {
    controller?.abort()
    return fail('network')
  }
  if (outcome === TIMEOUT) {
    controller?.abort()
    return fail('timeout')
  }

  const { status, text } = outcome
  if (status < 200 || status >= 300) {
    if (isNoEndpoints(status, text)) return fail('no_endpoints', sizeOf(text, status))
    return fail(`http_${status}`, sizeOf(text, status))
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('bad_json', sizeOf(text, status))
  }
  const envelope = parsed as { model?: unknown; choices?: { message?: { content?: unknown } }[]; error?: unknown }
  // OpenRouter may answer 200 with an error object when routing fails.
  if (envelope && typeof envelope === 'object' && envelope.error !== undefined && !envelope.choices) {
    const errText = JSON.stringify(envelope.error)
    if (isNoEndpoints(0, errText)) return fail('no_endpoints', sizeOf(text, status))
    return fail('bad_json', sizeOf(text, status))
  }
  const content = Array.isArray(envelope?.choices) ? envelope.choices[0]?.message?.content : undefined
  if (typeof content !== 'string') return fail('bad_json', 'no message content')
  let answer: unknown
  try {
    answer = JSON.parse(content)
  } catch {
    return fail('bad_json', sizeOf(content, status))
  }
  if (!isClassifyAnswer(answer)) return fail('bad_json', sizeOf(content, status))

  const model = typeof envelope.model === 'string' && envelope.model ? envelope.model : primary
  return { answer, model }
}
