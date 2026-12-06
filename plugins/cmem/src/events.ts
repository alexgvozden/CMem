/**
 * The event log: one JSON line per event in `<root>/events.jsonl`. The shapes
 * here are the plan's line 150 plus the error types the hooks already write.
 * An event never holds the key or a prompt's text. It may keep, locally, a
 * refused command (masked, at most 120 characters), the words that matched a
 * prompt and OpenRouter's own error message; every string is masked for an
 * `sk-or-…` shape before it is written or read.
 */

import { maskKeys } from './key'
import type { FileSystem } from './store'

/** Every event `events.jsonl` holds. `ts` is added by the hook that writes it. */
export type CMemEvent =
  | {
      type: 'offer_shown'
      offerId?: string
      model?: string
      /** An offer made while the listener runs in shadow mode: not shown to anyone. */
      shadow?: boolean
      /** On a shadow event: the offer kind and the rule id it names, never text. */
      kind?: string
      updates?: string | null
    }
  | { type: 'offer_accepted'; offerId: string; ruleId?: string }
  | { type: 'offer_dismissed'; offerId: string }
  | { type: 'offer_not_rule'; offerId: string }
  /** `words`: the rules' own words that matched the prompt, masked, at most 10. */
  | { type: 'rule_injected'; ruleIds: string[]; words?: string[] }
  /** `tool` and `command`: the refused call, the command masked and at most 120 characters. */
  | { type: 'rule_denied'; ruleId: string; tool?: string; command?: string }
  | { type: 'rule_repeated'; ruleId: string }
  /** A Rules-tab change (step 8.7): never the rule's text. */
  | { type: 'rule_edited'; ruleId: string; change: 'text' | 'hard' | 'soft' }
  | { type: 'rule_retired'; ruleId: string }
  /** `detail`: how long it waited, the models tried and the request's size; never prompt text. */
  | { type: 'classify_timeout'; detail?: string }
  | { type: 'classify_error'; reason?: string; detail?: string }
  | { type: 'guard_error'; reason: string; ruleId?: string }
  | { type: 'inject_error'; reason: string }
  | { type: 'note_clash'; offerId: string; ruleId?: string }
  | { type: 'note_removed'; offerId?: string; path?: string; ruleId?: string }
  | { type: 'note_restored'; offerId?: string; path?: string; ruleId?: string }
  | { type: 'cmem_only_on' }
  | { type: 'cmem_only_off' }
  | { type: 'cmem_only_kept' }
  | {
      type: 'review_batch'
      stage: string
      batch: number
      done: number
      skipped: number
      failed: number
      stopped?: string
    }

/** One line of the log: an event with the time the hook added. */
export type EventLine = CMemEvent & { ts?: string }

/** Masks every string in the value, nested arrays and objects included. */
export function maskEvent<T>(value: T): T {
  return maskStrings(value) as T
}

function maskStrings(value: unknown): unknown {
  if (typeof value === 'string') return maskKeys(value)
  if (Array.isArray(value)) return value.map(item => maskStrings(item))
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = maskStrings(item)
    return out
  }
  return value
}

/**
 * The log's lines, oldest first. A blank line, a line that is not JSON, and a
 * JSON value that is not an object with a string `type` are all skipped; the
 * rest still read. Every string is masked again on the way out.
 */
export function parseEvents(text: string): EventLine[] {
  const events: EventLine[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const event = maskEvent(parsed) as EventLine
      if (typeof event.type !== 'string') continue
      events.push(event)
    } catch {
      // A corrupt line is skipped; the rest still read.
    }
  }
  return events
}

/** Every line of `events.jsonl`, oldest first; a missing file is no events. */
export async function readEvents(fs: FileSystem, root: string): Promise<EventLine[]> {
  const path = `${root}/events.jsonl`
  try {
    if (!(await fs.exists(path))) return []
    return parseEvents(await fs.read(path))
  } catch {
    return []
  }
}
