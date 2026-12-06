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
