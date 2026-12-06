/**
 * Local rule matching: given the rules in scope, does a prompt or a tool call
 * bring any of them into play? It is pure — no I/O, no clock — so step 3.2's
 * prompt hook and step 3.3's tool hook share it, and its tests need no fakes.
 */

import type { Rule, RuleWhen } from '../types'

/** The tool call a rule is matched against. */
export type ToolCall = {
  tool: string
  /** The command, file path or raw input; an object is read for its command or path. */
  input?: string | Record<string, unknown>
}

/** A rule whose `when.match` is not a valid regular expression, or is unsafe (`isUnsafePattern`). */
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

/**
 * True when `word` appears in `text` as a whole word, ignoring case. The edges
 * are "no word character next to it" rather than `\b`, so a word that starts or
 * ends with a symbol (`.env`, `C++`) still matches; a blank word never does.
 */
function wordMatches(word: unknown, text: string): boolean {
  if (typeof word !== 'string') return false
  const trimmed = word.trim()
  if (trimmed === '') return false
  const regex = compileRegex(`(?<!\\w)${escapeRegex(trimmed)}(?!\\w)`, 'i')
  return regex !== null && regex.test(text)
}

/**
 * True when a pattern repeats a group that itself holds `*`, `+` or `{n,}`,
 * such as `(a+)+` or `(\w*)*`: the shape that can backtrack for ever on a long
 * command. Such a pattern is treated as invalid. Escapes and `[...]` classes
 * are skipped; a group's own `(?:`, `(?=`, `(?<name>` prefix is not a quantifier.
 */
export function isUnsafePattern(pattern: string): boolean {
  // One flag per open group: does it hold a quantifier? The first is the top level.
  const groups: boolean[] = [false]
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]
    if (char === '\\') {
      i++
      continue
    }
    if (char === '[') {
      i++
      while (i < pattern.length && pattern[i] !== ']') {
        if (pattern[i] === '\\') i++
        i++
      }
      continue
    }
    if (char === '(') {
      groups.push(false)
      const prefix = /^\?(?:<[=!]|<[^>]*>|[:=!])/.exec(pattern.slice(i + 1))
      if (prefix) i += prefix[0].length
      continue
    }
    if (char === ')') {
      const inner = groups.length > 1 ? groups.pop() === true : false
      const next = pattern[i + 1]
      if (inner && (next === '*' || next === '+' || next === '{')) return true
      if (inner) groups[groups.length - 1] = true
      continue
    }
    if (char === '*' || char === '+' || char === '{') groups[groups.length - 1] = true
  }
  return false
}

/** True when `match` holds a pattern; a blank string is no pattern. */
function hasPattern(when: RuleWhen | undefined): boolean {
  return typeof when?.match === 'string' && when.match.trim().length > 0
}

/**
 * Tools no session can work without. A hard rule on one of them needs a
 * pattern: without one it would refuse every call of the tool.
 */
const CORE_TOOLS = ['Bash', 'Edit', 'Write', 'Read']

/**
 * True when a `when` can be hard: it has a pattern, or it names only tools a
 * session can do without (WebFetch, say). A rule without a pattern on Bash,
 * Edit, Write or Read, or without any tool or pattern, would refuse every such
 * call, so it must never be hard.
 */
export function hasToolCondition(when: RuleWhen | undefined): boolean {
  if (hasPattern(when)) return true
  const tools = when?.tools ?? []
  return tools.length > 0 && !tools.some((tool) => CORE_TOOLS.includes(tool))
}

/**
 * A pattern on a command built from a rule's words, for a draft on Bash the
 * classifier gave no pattern: each word as a whole token, so `git push --force`
 * does not match `git push --force-with-lease`. Undefined when no word is left.
 */
export function patternFromWords(words: readonly unknown[] | undefined): string | undefined {
  const parts = (words ?? [])
    .filter((word): word is string => typeof word === 'string' && word.trim() !== '')
    .map((word) => escapeRegex(word.trim()).replace(/\s+/g, '\\s+'))
  if (parts.length === 0) return undefined
  return `(?<![\\w-])(?:${parts.join('|')})(?![\\w-])`
}

/**
 * The `when` a draft is saved with: a blank `match` is dropped, and a Bash
 * draft without a pattern gets one from its words, so Make hard refuses the
 * command the rule names and not every Bash call. A draft with a pattern and
 * words is about that command, not every request, so it is never `always`:
 * prompts that name its words still bring it in.
 */
export function draftWhen(when: RuleWhen | undefined): RuleWhen | undefined {
  if (when === undefined) return undefined
  const { match, ...rest } = when
  if (typeof match === 'string' && match.trim() !== '') {
    const hasWords = (rest.words ?? []).some((word) => typeof word === 'string' && word.trim() !== '')
    return rest.always === true && hasWords ? { ...rest, always: false, match } : { ...rest, match }
  }
  if (!(rest.tools ?? []).includes('Bash')) return rest
  const fromWords = patternFromWords(rest.words)
  return fromWords === undefined ? rest : { ...rest, match: fromWords }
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
  if (hasPattern(when) && when.match !== undefined) {
    const regex = isUnsafePattern(when.match) ? null : compileRegex(when.match, '')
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
 * The rules' own `when.words` that a prompt matched, trimmed, without
 * repeats (ignoring case) and at most `max`. A rule brought in by `always`
 * alone adds nothing. Only rule words, never other prompt text.
 */
export function matchedWords(rules: readonly Rule[], promptText: string, max = 10): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rule of rules) {
    for (const word of rule.when?.words ?? []) {
      if (out.length >= max) return out
      if (!wordMatches(word, promptText)) continue
      const trimmed = (word as string).trim()
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(trimmed)
    }
  }
  return out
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
