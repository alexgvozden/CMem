/**
 * Step 8.24: rules that listen for a common word. A trigger word is broad when
 * it is one word and either is on a fixed list or set off many prompts lately.
 * For each such rule this works out tighter triggers locally, from the rule's
 * own text and do-instead (question Q20, answer A: no model call). Nothing here
 * changes a rule; the pane's buttons do, one rule at a time.
 *
 * Pure except for the kept file's read and write, which go through the
 * injected file system.
 */

import { join } from './paths'

import type { FileSystem } from './store'
import type { BroadRule, BroadSuggestion, Rule } from '../types'

/** Single words that set off far too many prompts to be a trigger alone. */
export const BROAD_WORDS: readonly string[] = [
  'run',
  'test',
  'tests',
  'prompt',
  'design',
  'ui',
  'notification',
  'report',
  'key',
  'link',
  'chat',
  'verify',
  'decision',
  'spec',
  'research',
  'planning',
  'plan',
  'build',
  'check',
  'fix',
  'file',
  'page',
  'review',
]

/** How many `rule_injected` events in the window make a word broad. */
export const BROAD_EVENT_COUNT = 10

/** The window those events are counted in. */
export const BROAD_WINDOW_DAYS = 14

/** At most this many suggestions per rule. */
export const MAX_SUGGESTIONS = 3

/** Words that never make the other half of a two-word phrase. */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'so', 'yet', 'if', 'then', 'than', 'else',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'into', 'onto', 'over', 'under',
  'as', 'about', 'via', 'per', 'up', 'out', 'off', 'down',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'do', 'does', 'did', 'done', "don't", "doesn't", 'not', 'no', 'never', 'always',
  'have', 'has', 'had', 'will', 'would', 'shall', 'should', 'must', 'can', 'could', 'may', 'might',
  'it', 'its', 'this', 'that', 'these', 'those', 'there', 'here',
  'i', 'me', 'my', 'we', 'us', 'our', 'you', 'your', 'he', 'she', 'they', 'them', 'their',
  'any', 'all', 'each', 'every', 'some', 'one', 'only', 'also', 'just', 'too', 'very',
  'before', 'after', 'when', 'while', 'where', 'what', 'which', 'who', 'how', 'why',
  'use', 'using', 'instead', 'please', 'first', 'again', 'new', 'own',
])

/** One line of the event log, as far as this module reads it. */
export type BroadEvent = { type?: string; ts?: string; words?: unknown }

/** Words kept on purpose, by rule id, lower case: `<root>/broad-kept.json`. */
export type BroadKept = Record<string, string[]>

/** `<root>/broad-kept.json`. */
export function broadKeptPath(root: string): string {
  return join(root, 'broad-kept.json')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The kept words; a missing, corrupt or odd file keeps nothing. */
export async function readBroadKept(fs: Pick<FileSystem, 'read' | 'exists'>, root: string): Promise<BroadKept> {
  try {
    const path = broadKeptPath(root)
    if (!(await fs.exists(path))) return {}
    const parsed: unknown = JSON.parse(await fs.read(path))
    if (!isObject(parsed)) return {}
    const kept: BroadKept = {}
    for (const [id, words] of Object.entries(parsed)) {
      if (!Array.isArray(words)) continue
      const clean = words.filter((word): word is string => typeof word === 'string' && word.trim() !== '')
      if (clean.length > 0) kept[id] = clean.map(word => word.trim().toLowerCase())
    }
    return kept
  } catch {
    return {}
  }
}

/**
 * Keeps one broad word on one rule, so it is not shown again. Written through
 * a temporary name and renamed into place when the file system can rename.
 */
export async function keepBroadWord(
  fs: Pick<FileSystem, 'read' | 'write' | 'exists'> & Partial<Pick<FileSystem, 'rename'>>,
  root: string,
  ruleId: string,
  word: string,
): Promise<BroadKept> {
  const key = word.trim().toLowerCase()
  const kept = await readBroadKept(fs, root)
  if (key === '') return kept
  const words = kept[ruleId] ?? []
  if (!words.includes(key)) kept[ruleId] = [...words, key]
  const path = broadKeptPath(root)
  const text = `${JSON.stringify(kept, null, 2)}\n`
  if (typeof fs.rename === 'function') {
    const tmp = `${path}.tmp-${Date.now()}`
    await fs.write(tmp, text)
    await fs.rename(tmp, path)
  } else {
    await fs.write(path, text)
  }
  return kept
}

/** True when a trigger is one word: no space inside once trimmed. */
function isOneWord(word: string): boolean {
  const trimmed = word.trim()
  return trimmed !== '' && !/\s/.test(trimmed)
}

/**
 * How many `rule_injected` events in the last fourteen days each word set
 * off, by lower-case word. An event counts once per word; an event without a
 * time or outside the window does not count.
 */
export function injectedCounts(events: readonly BroadEvent[], now: Date): Map<string, number> {
  const end = now.getTime()
  const start = end - BROAD_WINDOW_DAYS * 24 * 60 * 60 * 1000
  const counts = new Map<string, number>()
  for (const event of events) {
    if (event?.type !== 'rule_injected' || !Array.isArray(event.words)) continue
    const at = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN
    if (Number.isNaN(at) || at < start || at > end) continue
    const seen = new Set<string>()
    for (const word of event.words) {
      if (typeof word !== 'string' || word.trim() === '') continue
      const key = word.trim().toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return counts
}

/** True when a trigger word is broad, given the recent counts. */
export function isBroadWord(word: string, counts: ReadonlyMap<string, number>): boolean {
  if (!isOneWord(word)) return false
  const key = word.trim().toLowerCase()
  return BROAD_WORDS.includes(key) || (counts.get(key) ?? 0) >= BROAD_EVENT_COUNT
}

/** A word in a text and where it sits. */
type Token = { text: string; start: number; end: number }

/** The words of a text; a word may hold `.`, `-`, `_`, `'` or `+` inside, as in `.env`, `C++` or `npm-run`. */
function tokens(text: string): Token[] {
  const out: Token[] = []
  const regex = /\.?[\p{L}\p{N}](?:[\p{L}\p{N}_'.+-]*[\p{L}\p{N}+])?/gu
  for (let found = regex.exec(text); found !== null; found = regex.exec(text)) {
    out.push({ text: found[0], start: found.index, end: found.index + found[0].length })
  }
  return out
}

/**
 * Two-word phrases in a text that hold `word`: the word with the one before or
 * after it, when only spaces part them and the other word is no stopword.
 */
export function phrasesWith(text: string, word: string): string[] {
  const key = word.trim().toLowerCase()
  if (key === '') return []
  const list = tokens(text)
  const out: string[] = []
  const usable = (other: Token | undefined): other is Token =>
    other !== undefined && other.text.toLowerCase() !== key && !STOPWORDS.has(other.text.toLowerCase())
  for (let i = 0; i < list.length; i++) {
    const here = list[i] as Token
    if (here.text.toLowerCase() !== key) continue
    const before = list[i - 1]
    if (usable(before) && /^[ \t]+$/.test(text.slice(before.end, here.start))) out.push(`${before.text} ${here.text}`)
    const after = list[i + 1]
    if (usable(after) && /^[ \t]+$/.test(text.slice(here.end, after.start))) out.push(`${here.text} ${after.text}`)
  }
  return out
}

/** Words without blanks or repeats (ignoring case), trimmed, in their first order. */
export function cleanWords(words: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const word of words) {
    if (typeof word !== 'string') continue
    const trimmed = word.trim().replace(/\s+/g, ' ')
    const key = trimmed.toLowerCase()
    if (trimmed === '' || seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/** Words typed in a field, comma-separated, as a clean list. */
export function parseWords(text: string): string[] {
  return cleanWords(text.split(','))
}

/**
 * Up to three tighter triggers for a rule: each two-word phrase from its text,
 * then its do-instead, that holds a broad word, put in that word's place; with
 * no phrase, the rule's other words with the broad ones left out. A rule whose
 * only trigger is broad and has no phrase gets none.
 */
export function suggestFor(rule: Rule, words: readonly string[], broad: readonly string[]): BroadSuggestion[] {
  const out: BroadSuggestion[] = []
  const seen = new Set(words.map(word => word.toLowerCase()))
  for (const source of [rule.text, rule.instead ?? '']) {
    for (const word of broad) {
      for (const phrase of phrasesWith(source, word)) {
        if (out.length >= MAX_SUGGESTIONS) return out
        const key = phrase.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        const next = cleanWords(words.map(own => (own.toLowerCase() === word.toLowerCase() ? phrase : own)))
        out.push({ label: phrase, words: next })
      }
    }
  }
  if (out.length > 0) return out
  const lower = new Set(broad.map(word => word.toLowerCase()))
  const others = words.filter(word => !lower.has(word.toLowerCase()))
  return others.length === 0 ? [] : [{ label: others.join(', '), words: others }]
}

/**
 * Each active rule with a broad trigger word that is not kept, with its words,
 * the broad ones and up to three suggestions, in the order the rules came.
 */
export function broadRules(
  rules: readonly Rule[],
  events: readonly BroadEvent[],
  kept: BroadKept,
  now: Date,
): BroadRule[] {
  const counts = injectedCounts(events, now)
  const out: BroadRule[] = []
  for (const rule of rules) {
    if (rule.status !== 'active') continue
    const words = cleanWords(rule.when?.words ?? [])
    const keptWords = new Set((kept[rule.id] ?? []).map(word => word.toLowerCase()))
    const broad = words.filter(word => isBroadWord(word, counts) && !keptWords.has(word.toLowerCase()))
    if (broad.length === 0) continue
    out.push({ id: rule.id, text: rule.text, words, broad, suggestions: suggestFor(rule, words, broad) })
  }
  return out
}
