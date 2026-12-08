/**
 * The live classifier client: one OpenRouter call per candidate prompt, and a
 * second one on the fallback model when the first is slow (a hedged request),
 * capped at 15 s, failing open. Network, clock and log are injected, so the hook passes `$.http.fetch` and `$.clock.sleep` and the
 * tests pass fakes. The body always comes from `buildClassifyRequest`.
 */

import { maskKeys } from './key.ts'
import { MODELS_CONFIG } from './models.ts'
import type { RuleInScope } from './or-request.ts'
import { ABOUT_VALUES, CLASSIFY_SCHEMA, COVERED_VALUES, buildBody, buildClassifyRequest } from './or-request.ts'

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

/**
 * How long the classifier may take in all, in milliseconds. Live capture runs
 * after the prompt has entered, so this wait never holds the user up.
 */
export const CLASSIFY_TIMEOUT_MS = 15000

/**
 * How long the primary model gets before the fallback is sent too. Step 6.2
 * measured the primary's worst call at about 3 s; a provider that stalls goes
 * past that, and OpenRouter's own fallback only acts on errors, not on slowness.
 */
export const HEDGE_AFTER_MS = 4000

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
  /** The user's own tools as `formatOwnTools` lists them (step 8.18); '' or absent when none. */
  ownTools?: string
  /** The current repository's name (step 8.18). */
  repo?: string
  /** The clock for the "waited" part of an error's detail; `Date.now` when absent. */
  now?: () => number
}

const DETAIL_MAX = 400

/** The most of OpenRouter's own error message a detail keeps. */
const MESSAGE_MAX = 160

const TIMEOUT = Symbol('timeout')

/**
 * OpenRouter's own `error.message` from an error body, whitespace collapsed
 * and cut to 160 characters; undefined when the body is not JSON or has none.
 * It is OpenRouter's text about the failure, never the request or the prompt.
 */
function errorMessageOf(text: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const error = (parsed as { error?: unknown } | null)?.error
  const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined
  if (typeof message !== 'string') return undefined
  const flat = message.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length > MESSAGE_MAX ? `${flat.slice(0, MESSAGE_MAX - 1)}…` : flat
}

/**
 * The detail an error event carries: the HTTP status and a length and, for an
 * error body (`withMessage`), OpenRouter's own `error.message` in quotes. Never
 * the rest of the response body or the model's content; the caller masks keys.
 */
function sizeOf(text: string, status: number, withMessage = false): string {
  const size = `status ${status}, ${text.length} chars`
  const message = withMessage ? errorMessageOf(text) : undefined
  return message === undefined ? size : `${size}: "${message}"`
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

/** One request's outcome: an answer, or why it failed (never thrown). */
type Attempt =
  | { ok: true; result: ClassifyResult }
  | { ok: false; reason: ClassifyErrorReason; detail?: string }

/** Which request it was: the primary model, or the second one sent after the hedge wait. */
type Who = 'primary' | 'hedge'

/** How much a failure tells the user; the most useful one is reported when both fail. */
function rank(reason: ClassifyErrorReason): number {
  if (reason === 'no_endpoints' || reason.startsWith('http_')) return 3
  if (reason === 'bad_json') return 2
  if (reason === 'network') return 1
  return 0
}

/** A refused key or an empty account fails the same way on any model, so no second request. */
function isFinal(reason: ClassifyErrorReason): boolean {
  return reason === 'http_401' || reason === 'http_402' || reason === 'http_403'
}

/** "2.1 s" under ten seconds, "15 s" above. */
function seconds(ms: number): string {
  const s = Math.max(0, ms) / 1000
  return s < 10 ? `${(Math.round(s * 10) / 10).toFixed(1)} s` : `${Math.round(s)} s`
}

/** "14 k chars", or the exact count under a thousand. */
function chars(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)} k chars` : `${n} chars`
}

/** "a", "a and b". */
function both(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '')
}

/** Reads one OpenRouter answer into an attempt. */
function readAnswer(status: number, text: string, primary: string): Attempt {
  const fail = (reason: ClassifyErrorReason, detail?: string): Attempt => ({ ok: false, reason, detail })
  if (status < 200 || status >= 300) {
    if (isNoEndpoints(status, text)) return fail('no_endpoints', sizeOf(text, status, true))
    return fail(`http_${status}`, sizeOf(text, status, true))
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
    if (isNoEndpoints(0, errText)) return fail('no_endpoints', sizeOf(text, status, true))
    return fail('bad_json', sizeOf(text, status, true))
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
  return { ok: true, result: { answer, model } }
}

/**
 * Classifies one prompt. Sends the primary model; when it has not answered
 * after `HEDGE_AFTER_MS` (or fails in a way another model may not), also sends
 * the fallback, takes the first good answer and aborts the other. Returns the
 * answer and the model that gave it, or `undefined` after logging exactly one
 * `classify_error` event, whose detail says how long it waited, which models
 * were tried, how big the request was and, for an error body, OpenRouter's own
 * `error.message` (masked, at most 160 characters): never the request or
 * prompt text, never the key.
 */
export async function classify({ prompt, rules, key, fetch, sleep, log, instructions, ownTools, repo, now = Date.now }: ClassifyInput): Promise<ClassifyResult | undefined> {
  const { primary, fallback } = MODELS_CONFIG.picked
  const started = now()
  const bodies: Record<Who, Record<string, unknown>> = {
    primary: buildClassifyRequest({ model: primary, prompt, rules, models: [primary, fallback], instructions, ownTools, repo }),
    hedge: buildClassifyRequest({ model: fallback, prompt, rules, models: [fallback, primary], instructions, ownTools, repo }),
  }
  const modelOf: Record<Who, string> = { primary, hedge: fallback }
  const size = JSON.stringify(bodies.primary).length

  const controllers: Partial<Record<Who, { abort(): void }>> = {}
  const pending = new Map<Who, Promise<{ who: Who; attempt: Attempt }>>()
  const tried: Who[] = []
  const send = (who: Who): void => {
    tried.push(who)
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    if (controller) controllers[who] = controller
    const call = (async (): Promise<{ who: Who; attempt: Attempt }> => {
      try {
        const res = await fetch(OPENROUTER_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(bodies[who]),
          ...(controller ? { signal: controller.signal } : {}),
        })
        return { who, attempt: readAnswer(res.status, await res.text(), modelOf[who]) }
      } catch {
        return { who, attempt: { ok: false, reason: 'network' } }
      }
    })()
    pending.set(who, call)
  }
  const abortAll = (): void => {
    for (const who of pending.keys()) controllers[who]?.abort()
    pending.clear()
  }

  const HEDGE = Symbol('hedge')
  const hedgeAt = sleep(HEDGE_AFTER_MS).then(() => HEDGE)
  const cap = sleep(CLASSIFY_TIMEOUT_MS).then(() => TIMEOUT)
  const failures: { who: Who; reason: ClassifyErrorReason; detail?: string }[] = []
  let timedOut = false

  send('primary')
  for (;;) {
    // The hedge wait comes first, so a clock that fires everything at once still sends both.
    const racers: Promise<{ who: Who; attempt: Attempt } | typeof HEDGE | typeof TIMEOUT>[] = []
    if (!tried.includes('hedge')) racers.push(hedgeAt)
    racers.push(cap, ...pending.values())
    const next = await Promise.race(racers)
    if (next === TIMEOUT) {
      timedOut = true
      abortAll()
      break
    }
    if (next === HEDGE) {
      send('hedge')
      continue
    }
    pending.delete(next.who)
    if (next.attempt.ok) {
      abortAll()
      return next.attempt.result
    }
    failures.push({ who: next.who, reason: next.attempt.reason, detail: next.attempt.detail })
    if (next.who === 'primary' && !tried.includes('hedge') && !isFinal(next.attempt.reason)) send('hedge')
    if (pending.size === 0) break
  }

  // Exactly one event: the most useful reason; on a tie, the primary's.
  failures.sort((a, b) => rank(b.reason) - rank(a.reason) || (a.who === 'primary' ? -1 : 1))
  const worst = failures[0]
  const names = tried.map((who) => modelOf[who])
  const waited = seconds(timedOut ? CLASSIFY_TIMEOUT_MS : now() - started)
  let detail: string
  if (!worst || worst.reason === 'timeout') {
    detail = `waited ${waited}; ${both(names)} gave no answer; request ${chars(size)}`
  } else {
    const silent = timedOut ? tried.filter((who) => !failures.some((f) => f.who === who)).map((who) => modelOf[who]) : []
    detail = [
      worst.detail,
      `waited ${waited}`,
      `tried ${both(names)}`,
      silent.length ? `${both(silent)} gave no answer` : '',
      `request ${chars(size)}`,
    ].filter(Boolean).join('; ')
  }
  const event: ClassifyErrorEvent = {
    type: 'classify_error',
    reason: worst ? worst.reason : 'timeout',
    detail: maskKeys(detail).slice(0, DETAIL_MAX),
  }
  log(event)
  return undefined
}

/** How long the covered check (step 8.13) may take; it runs after the turn has ended. */
export const COVERED_TIMEOUT_MS = 6000

/** The most of the written file a covered check sends, in characters. */
export const COVERED_TEXT_MAX = 8000

const COVERED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['covered'],
  properties: { covered: { type: 'boolean' } },
} as const

/** What `askCovered` takes: the offer's draft rule, the written file's text, the key and the network. */
export type AskCoveredInput = {
  rule: string
  text: string
  key: string
  fetch: ClassifyFetch
  sleep: (ms: number) => Promise<unknown>
}

/**
 * Step 8.13: one call asking whether a file Claude just wrote already says a
 * rule. The picked primary model, with the fallback in OpenRouter's list and
 * the same privacy settings as every call. True or false from a clean answer;
 * undefined on a timeout, an error or a broken answer (the caller changes nothing).
 */
export async function askCovered({ rule, text, key, fetch, sleep }: AskCoveredInput): Promise<boolean | undefined> {
  const { primary, fallback } = MODELS_CONFIG.picked
  const body = buildBody({
    model: primary,
    models: [primary, fallback],
    system:
      'You check whether an instructions file already states a rule. Answer covered: true only when the file says the same rule (the same situation and the same instruction), in any wording. A related or partial statement is false. Reply with JSON only.',
    user: `Rule:\n${rule}\n\nFile:\n${text.slice(0, COVERED_TEXT_MAX)}`,
    name: 'covered',
    schema: COVERED_SCHEMA,
    maxTokens: 50,
  })
  const call = (async (): Promise<boolean | undefined> => {
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (res.status < 200 || res.status >= 300) return undefined
      const envelope = JSON.parse(await res.text()) as { choices?: { message?: { content?: unknown } }[] }
      const content = envelope?.choices?.[0]?.message?.content
      if (typeof content !== 'string') return undefined
      const answer = JSON.parse(content) as { covered?: unknown }
      return typeof answer?.covered === 'boolean' ? answer.covered : undefined
    } catch {
      return undefined
    }
  })()
  const cap = sleep(COVERED_TIMEOUT_MS).then(() => undefined)
  return Promise.race([call, cap])
}
