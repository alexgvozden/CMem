/**
 * The soft-rule context block a prompt carries. Pure — no I/O, no clock — so
 * the prompt hook only wires it to the store and the tests need no fakes.
 */

import type { Rule } from '../types'

/** At most this many rules go in one block. */
export const MAX_RULES = 8

/** At most this many characters, heading included, go in one block. */
export const MAX_CHARS = 2000

/** The block's first line; the Activity tab names it (step 8.21). */
export const HEADING = 'CMem rules for this request'

export type RuleBlock = {
  /** The text attached as one context block. */
  block: string
  /** The ids of the rules the block holds, in order. */
  ruleIds: string[]
}

export type RuleBlockOptions = {
  maxRules?: number
  maxChars?: number
}

/** One line per rule: its text, and its do-instead when it has one. */
function lineFor(rule: Rule): string {
  const instead = typeof rule.instead === 'string' && rule.instead.length > 0 ? ` Do instead: ${rule.instead}` : ''
  return `- ${rule.text}${instead}`
}

/**
 * Builds the context block from the matched rules, taking them in order until
 * the next would pass `maxRules` rules or `maxChars` characters for the whole
 * block. Returns nothing when no rule fits.
 */
export function buildRuleBlock(rules: readonly Rule[], options: RuleBlockOptions = {}): RuleBlock | undefined {
  const maxRules = options.maxRules ?? MAX_RULES
  const maxChars = options.maxChars ?? MAX_CHARS
  const ruleIds: string[] = []
  let block = HEADING

  for (const rule of rules) {
    if (ruleIds.length >= maxRules) break
    const next = `${block}\n${lineFor(rule)}`
    if (next.length > maxChars) break
    block = next
    ruleIds.push(rule.id)
  }

  if (ruleIds.length === 0) return undefined
  return { block, ruleIds }
}

/** The openings of a message the engine or a tool wrote, not the person (step 8.22). */
const AUTOMATIC_OPENINGS = ['<task-notification>', '<local-command', '<command-'] as const

/**
 * True for a message nobody typed: one the engine marks `isMeta`, or one that,
 * leading whitespace left out, opens as a task notification or a command's
 * output. Such a message gets no rule block.
 */
export function isAutomatic(text: string, isMeta: boolean): boolean {
  if (isMeta) return true
  const start = text.trimStart()
  return AUTOMATIC_OPENINGS.some(opening => start.startsWith(opening))
}

/**
 * The key a rule is kept under once it is in the context (step 8.23): its id,
 * text and do-instead, so a rule edited mid-chat is added again in its new words.
 */
export function ruleKey(rule: Rule): string {
  return `${rule.id}\u0000${rule.text}\u0000${rule.instead ?? ''}`
}

/** The matched rules not yet in the context, in order. */
export function notYetAdded(rules: readonly Rule[], kept: ReadonlySet<string>): Rule[] {
  return rules.filter(rule => !kept.has(ruleKey(rule)))
}
