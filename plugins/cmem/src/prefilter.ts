/**
 * The first, cheap word check: does a typed prompt look like it could state a
 * rule, a preference or a lasting fact? It only decides whether the classifier
 * is worth one call. Step 2.1 tunes it; false positives cost one call, false
 * negatives lose a rule, so it leans towards letting prompts through.
 */

/** Correction and rule language from the plan, plus update and lasting-fact words. */
export const PREFILTER_WORDS: readonly string[] = [
  // Plan word list (plan.md:281).
  'always',
  'never',
  'from now on',
  'stop',
  'again',
  "don't",
  'dont',
  'remember',
  'next time',
  'why did you',
  'i told you',
  // Updates and removals.
  'forget',
  'scrap',
  'change of plan',
  // Bare negation covers "X not Y" and "... is X, not Y".
  'not',
  // Words for lasting facts about a project.
  'url',
  'port',
  'endpoint',
  'host',
  'domain',
  'database',
  'env file',
]

/** Common misspellings of "remember" that the word list must still catch. */
export const PREFILTER_MISSPELLINGS: readonly string[] = ['remeber', 'rember', 'remembr']

/** Imperative policy phrasing that states a rule without a keyword. */
export const PREFILTER_PATTERNS: readonly RegExp[] = [
  // "we use X", "we deploy with Y", "we never do Z".
  /\b(?:i|we)\s+(?:use|uses|run|deploy|keep|write|prefer|hate|always|never)\b/i,
  // "use X not Y".
  /\buse\s+[^.;!?]{1,60}?\s+not\s+/i,
  // "in every project", "for all my projects".
  /\bin (?:every|all) (?:project|projects)\b/i,
  /\bfor all (?:my )?projects\b/i,
]

/** "remember" with the middle letters left out, e.g. "rember" or "remeber". */
const REMEMBER_TYPO = /\brem\w{1,4}er\b/i

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const WORD_PATTERNS = PREFILTER_WORDS.map((word) => new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i'))

/** Passed by the hooks when a prompt is known not to be the user's own prose. */
export type PrefilterOptions = {
  /** Meta prompts (such as tool summaries) are not user prose; skip them. */
  isMeta?: boolean
}

/**
 * True when the prompt may state something to remember. Slash commands and meta
 * prompts are skipped outright: they are not the user writing a rule in prose.
 */
export function passesPrefilter(text: string, opts: PrefilterOptions = {}): boolean {
  if (opts.isMeta) return false
  const trimmed = text.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('/')) return false
  if (REMEMBER_TYPO.test(trimmed)) return true
  return WORD_PATTERNS.some((pattern) => pattern.test(trimmed)) || PREFILTER_PATTERNS.some((pattern) => pattern.test(trimmed))
}
