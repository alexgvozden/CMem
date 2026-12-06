/**
 * A clash's suggested fix (step 8.16): Claude is asked once for the clashing
 * words in the note and in the rule, why they clash, and one rule that settles
 * it. Pure but for the cache helpers: the model call is passed in, so tests
 * use a fake and never call a real model. Nothing here saves a rule; the pane's
 * Accept suggestion goes through Merge.
 */
import { cleanAnswer, RULE_MAX_LENGTH } from './improve'
import type { ImproveComplete, ImproveReply, ImproveRequest } from './improve'
import { maskKeys } from './key'
import { join } from './paths'
import { reviewDir, sha256Hex } from './review'
import type { FileSystem } from './store'

/** The model, effort, time and size of one ask. */
export const RESOLVE_MODEL = 'opus'
export const RESOLVE_EFFORT = 'low'
export const RESOLVE_TIMEOUT_MS = 30_000
export const RESOLVE_MAX_TOKENS = 600
/** The longest "why" kept. */
export const WHY_MAX_LENGTH = 240

export const RESOLVE_SYSTEM =
  "A coding assistant's rule memory holds a rule that clashes with a memory note. " +
  'Answer with JSON only, no preamble: {"note_quote": string, "rule_quote": string, "why": string, "proposed_rule": string}. ' +
  'note_quote and rule_quote: the shortest exact words, copied from the note and from the rule, that clash. ' +
  'why: one short sentence on why they clash. ' +
  "proposed_rule: one rule that keeps what both intend and settles the clash, in the rule's own style and length."

export type ResolveComplete = ImproveComplete

/** A suggested fix: the clashing words of each side (exact slices of the masked texts), the reason and the rule. */
export type ResolveAnswer = { noteQuote?: string; ruleQuote?: string; why: string; text: string }

export type ResolveResult = ({ ok: true } & ResolveAnswer) | { ok: false; reason: string }

/** The request for one ask, keys masked in both texts. */
export function resolveRequest(note: string, rule: string): ImproveRequest {
  return {
    model: RESOLVE_MODEL,
    system: RESOLVE_SYSTEM,
    prompt: `Note:\n${maskKeys(note.trim())}\n\nRule:\n${maskKeys(rule.trim())}`,
    effort: RESOLVE_EFFORT,
    timeoutMs: RESOLVE_TIMEOUT_MS,
    maxTokens: RESOLVE_MAX_TOKENS,
  }
}

/**
 * The quote as it stands in `text`: exact first, else a case-insensitive match
 * returned as the text's own slice; `undefined` when it is not there.
 */
export function findQuote(quote: unknown, text: string): string | undefined {
  if (typeof quote !== 'string') return undefined
  const q = quote.trim()
  if (!q) return undefined
  if (text.includes(q)) return q
  const at = text.toLowerCase().indexOf(q.toLowerCase())
  if (at < 0) return undefined
  const slice = text.slice(at, at + q.length)
  return slice.toLowerCase() === q.toLowerCase() ? slice : undefined
}

/** The JSON object in an answer, code fences and stray words around it ignored. */
function parseObject(answer: string): Record<string, unknown> | undefined {
  const start = answer.indexOf('{')
  const end = answer.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(answer.slice(start, end + 1))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** Why the model gave no text, in a few words; as improve.ts says it. */
function whyNot(reply: Extract<ImproveReply, { isAnswered: false }>): string {
  if (reply.reason === 'aborted') return 'timed out'
  if (reply.reason === 'empty-reply') return 'empty answer'
  if (reply.reason === 'api-error') {
    const word = reply.error && reply.error !== 'unknown' ? reply.error.replace(/_/g, ' ') : ''
    return word || (reply.status ? `API error ${reply.status}` : 'API error')
  }
  return reply.reason || 'no answer'
}

/** Asks once and returns the suggested fix, or why there is none. It never throws. */
export async function resolveClash(options: {
  note: string
  rule: string
  complete: ResolveComplete
}): Promise<ResolveResult> {
  const { note, rule, complete } = options
  let reply: ImproveReply
  try {
    reply = await complete(resolveRequest(note, rule))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const reason = maskKeys(message).replace(/\s+/g, ' ').trim().slice(0, 80)
    return { ok: false, reason: reason || 'the call failed' }
  }
  if (!reply.isAnswered) return { ok: false, reason: whyNot(reply) }
  const parsed = parseObject(reply.text)
  if (parsed === undefined) return { ok: false, reason: 'not JSON' }
  const text = typeof parsed.proposed_rule === 'string' ? cleanAnswer(parsed.proposed_rule, RULE_MAX_LENGTH) : ''
  if (!text) return { ok: false, reason: 'empty answer' }
  const why = typeof parsed.why === 'string' ? cleanAnswer(parsed.why, WHY_MAX_LENGTH) : ''
  const result: ResolveResult = { ok: true, why, text }
  const noteQuote = findQuote(parsed.note_quote, maskKeys(note.trim()))
  if (noteQuote !== undefined) result.noteQuote = noteQuote
  const ruleQuote = findQuote(parsed.rule_quote, maskKeys(rule.trim()))
  if (ruleQuote !== undefined) result.ruleQuote = ruleQuote
  return result
}

/** One cached answer: reused only while the note's hash and the rule's text both match. */
export type ResolutionRecord = { noteHash: string; ruleText: string; answer: ResolveAnswer; created: string }

/** `<root>/review/resolutions/<offerId>.json`. */
export function resolutionPath(root: string, offerId: string): string {
  return join(reviewDir(root), 'resolutions', `${offerId.replace(/[^\w.-]/g, '_')}.json`)
}

function isAnswer(value: unknown): value is ResolveAnswer {
  if (value === null || typeof value !== 'object') return false
  const a = value as Record<string, unknown>
  return (
    typeof a.text === 'string' &&
    a.text.length > 0 &&
    typeof a.why === 'string' &&
    (a.noteQuote === undefined || typeof a.noteQuote === 'string') &&
    (a.ruleQuote === undefined || typeof a.ruleQuote === 'string')
  )
}

/** The cached answer for these texts, or `undefined` when there is none, it is stale or it cannot be read. */
export async function readResolution(
  fs: Pick<FileSystem, 'read' | 'exists'>,
  root: string,
  offerId: string,
  note: string,
  rule: string,
): Promise<ResolveAnswer | undefined> {
  try {
    const path = resolutionPath(root, offerId)
    if (!(await fs.exists(path))) return undefined
    const record = JSON.parse(await fs.read(path)) as Partial<ResolutionRecord>
    if (record?.noteHash !== sha256Hex(note) || record.ruleText !== rule || !isAnswer(record.answer)) return undefined
    return record.answer
  } catch {
    return undefined
  }
}

/** Caches an answer for these texts. */
export async function writeResolution(
  fs: Pick<FileSystem, 'write'>,
  root: string,
  offerId: string,
  note: string,
  rule: string,
  answer: ResolveAnswer,
  now: Date,
): Promise<void> {
  const record: ResolutionRecord = { noteHash: sha256Hex(note), ruleText: rule, answer, created: now.toISOString() }
  await fs.write(resolutionPath(root, offerId), `${JSON.stringify(record, null, 2)}\n`)
}
