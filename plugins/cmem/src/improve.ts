/**
 * Ask Claude to change a rule while it is being edited (step 8.15). Pure: the
 * model call is passed in, so tests use a fake and never call a real model.
 * Nothing here saves; the pane puts the answer into the edit field, unsaved.
 */
import { maskKeys } from './key'

/** The longest rule text an answer is cut to. The store sets no limit; this is the pane's. */
export const RULE_MAX_LENGTH = 500

/** The model, effort, time and size of one ask. */
export const IMPROVE_MODEL = 'sonnet'
export const IMPROVE_EFFORT = 'low'
export const IMPROVE_TIMEOUT_MS = 30_000
export const IMPROVE_MAX_TOKENS = 400

export const IMPROVE_SYSTEM =
  "Rewrite one rule for a coding assistant's rule memory. Apply the user's request. " +
  "Answer with the rule's new text only, plain, no quotes or preamble."

/** What one ask sends: the fields of `$.model.complete`'s request this uses. */
export type ImproveRequest = {
  model: string
  system: string
  prompt: string
  effort: 'low'
  timeoutMs: number
  maxTokens: number
}

/** What `$.model.complete` resolves to, as far as this reads it. */
export type ImproveReply =
  | { isAnswered: true; text: string }
  | { isAnswered: false; reason: string; status?: number | null; error?: string }

export type ImproveComplete = (request: ImproveRequest) => Promise<ImproveReply>

export type ImproveResult = { ok: true; text: string } | { ok: false; reason: string }

/** The request for one ask, keys masked in both the rule and the request. */
export function improveRequest(text: string, ask: string): ImproveRequest {
  return {
    model: IMPROVE_MODEL,
    system: IMPROVE_SYSTEM,
    prompt: `Rule:\n${maskKeys(text.trim())}\n\nRequest:\n${maskKeys(ask.trim())}`,
    effort: IMPROVE_EFFORT,
    timeoutMs: IMPROVE_TIMEOUT_MS,
    maxTokens: IMPROVE_MAX_TOKENS,
  }
}

const EDGE_QUOTES = /^[\s"'`“”‘’]+|[\s"'`“”‘’]+$/g

/** The answer as a rule: quotes and backticks at its ends stripped, whitespace collapsed, keys masked, capped. */
export function cleanAnswer(answer: string, maxLen = RULE_MAX_LENGTH): string {
  const plain = maskKeys(answer).replace(/\s+/g, ' ').replace(EDGE_QUOTES, '')
  return plain.length <= maxLen ? plain : plain.slice(0, maxLen).trimEnd()
}

/** Why the model gave no text, in a few words for the pane. */
function whyNot(reply: Extract<ImproveReply, { isAnswered: false }>): string {
  if (reply.reason === 'aborted') return 'timed out'
  if (reply.reason === 'empty-reply') return 'empty answer'
  if (reply.reason === 'api-error') {
    const word = reply.error && reply.error !== 'unknown' ? reply.error.replace(/_/g, ' ') : ''
    return word || (reply.status ? `API error ${reply.status}` : 'API error')
  }
  return reply.reason || 'no answer'
}

/**
 * Asks once and returns the cleaned new text, or why there is none. A refused
 * or thrown call fails too; it never throws.
 */
export async function improveRule(options: {
  text: string
  ask: string
  complete: ImproveComplete
  maxLen?: number
}): Promise<ImproveResult> {
  const { text, ask, complete, maxLen = RULE_MAX_LENGTH } = options
  if (!ask.trim()) return { ok: false, reason: 'no request' }
  let reply: ImproveReply
  try {
    reply = await complete(improveRequest(text, ask))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const reason = maskKeys(message).replace(/\s+/g, ' ').trim().slice(0, 80)
    return { ok: false, reason: reason || 'the call failed' }
  }
  if (!reply.isAnswered) return { ok: false, reason: whyNot(reply) }
  const clean = cleanAnswer(reply.text, maxLen)
  return clean ? { ok: true, text: clean } : { ok: false, reason: 'empty answer' }
}
