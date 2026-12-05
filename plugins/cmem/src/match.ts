/**
 * Local rule matching: given the rules in scope, does a prompt or a tool call
 * bring any of them into play? It is pure — no I/O, no clock — so step 3.2's
 * prompt hook and step 3.3's tool hook share it, and its tests need no fakes.
 */

import type { Rule } from '../types'

/** The tool call a rule is matched against. */
export type ToolCall = {
  tool: string
  /** The command, file path or raw input; an object is read for its command or path. */
  input?: string | Record<string, unknown>
}

/** A rule whose `when.match` is not a valid regular expression. */
export type MatchError = { rule: Rule; pattern: string }

export type MatchOptions = {
  /** Called once per rule with an invalid regex. Matching never throws. */
  onError?: (error: MatchError) => void
}

/** Compiled regexes, keyed by flags and pattern; `null` marks an invalid one. */
const regexCache = new Map<string, RegExp | null>()

/** Rules already reported for an invalid pattern, so the log gets one line each. */
const reportedInvalid = new Set<string>()

function compileRegex(pattern: string, flags: string): RegExp | null {
  const key = `${flags}:${pattern}`
  const cached = regexCache.get(key)
  if (cached !== undefined) return cached
  let compiled: RegExp | null = null
  try {
    compiled = new RegExp(pattern, flags)
  } catch {
    compiled = null
  }
  regexCache.set(key, compiled)
  return compiled
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function reportInvalid(rule: Rule, pattern: string, options?: MatchOptions): void {
  const key = `${rule.id}\u0000${pattern}`
  if (reportedInvalid.has(key)) return
  reportedInvalid.add(key)
  options?.onError?.({ rule, pattern })
}

/** True when the rule is active and applies to this project. */
function inScope(rule: Rule, projectKey: string | undefined): boolean {
  if (rule.status !== 'active') return false
  if (rule.scope === 'user') return true
  return rule.project !== undefined && rule.project === projectKey
}

/** True when `word` appears in `text` as a whole word, ignoring case. */
function wordMatches(word: string, text: string): boolean {
  const regex = compileRegex(`\\b${escapeRegex(word)}\\b`, 'i')
  return regex !== null && regex.test(text)
}

/** The text a `when.match` pattern is tested against: the command or the path. */
function inputText(input: ToolCall['input']): string | undefined {
  if (typeof input === 'string') return input
  if (input === null || typeof input !== 'object') return undefined
  const parts: string[] = []
  for (const key of ['command', 'file_path', 'path']) {
    const value = input[key]
    if (typeof value === 'string') parts.push(value)
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function toolMatches(rule: Rule, call: ToolCall, text: string | undefined, options?: MatchOptions): boolean {
  const when = rule.when
  if (!when) return false
  if (when.tools && when.tools.length > 0 && !when.tools.includes(call.tool)) return false
  if (when.match !== undefined) {
    const regex = compileRegex(when.match, '')
    if (regex === null) {
      reportInvalid(rule, when.match, options)
      return false
    }
    if (text === undefined || !regex.test(text)) return false
  }
  return true
}

/**
 * The active rules in scope that a prompt brings into play: any of
 * `when.words` found as a whole word, ignoring case, or `when.always`.
 */
export function matchPrompt(rules: Rule[], promptText: string, projectKey?: string): Rule[] {
  return rules.filter((rule) => {
    if (!inScope(rule, projectKey)) return false
    const when = rule.when
    if (!when) return false
    if (when.always === true) return true
    return (when.words ?? []).some((word) => wordMatches(word, promptText))
  })
}

/**
 * The active rules in scope that a tool call brings into play: the tool name is
 * in `when.tools` (an empty or absent list means any tool) and, when a
 * `when.match` pattern is set, it matches the command or file path. A rule
 * without `match` matches on the tool name alone.
 */
export function matchTool(
  rules: Rule[],
  call: ToolCall,
  projectKey?: string,
  options?: MatchOptions,
): Rule[] {
  const text = inputText(call.input)
  return rules.filter((rule) => inScope(rule, projectKey) && toolMatches(rule, call, text, options))
}
