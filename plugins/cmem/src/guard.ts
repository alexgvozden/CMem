/**
 * The hard-rule guard: given the rules in scope and one tool call, does a hard
 * rule refuse it? It is pure — no I/O, no clock — so the `tool.call` hook only
 * wires it to the store, and its tests need no fakes.
 */

import { matchTool } from './match'
import type { MatchOptions, ToolCall } from './match'
import type { Rule } from '../types'

/** A hard rule that refuses the call, with the text the model receives. */
export type GuardMatch = {
  rule: Rule
  deny: string
}

/**
 * The text a refusal carries: the rule's id and text, and its do-instead when
 * it has one.
 */
export function denyText(rule: Rule): string {
  const instead =
    typeof rule.instead === 'string' && rule.instead.length > 0 ? ` Do instead: ${rule.instead}` : ''
  return `CMem rule ${rule.id}: ${rule.text}.${instead}`
}

/**
 * The first active hard rule in scope that the call matches, with its deny
 * text, or undefined. Only `hard === true` rules are tried, so a soft rule with
 * the same `when` never refuses. Matching is `matchTool`'s: an invalid regex is
 * reported through `onError` and matches nothing.
 */
export function guardCall(
  rules: readonly Rule[],
  call: ToolCall,
  projectKey?: string,
  options?: MatchOptions,
): GuardMatch | undefined {
  const hard = rules.filter((rule) => rule.hard === true)
  const [rule] = matchTool([...hard], call, projectKey, options)
  if (rule === undefined) return undefined
  return { rule, deny: denyText(rule) }
}
