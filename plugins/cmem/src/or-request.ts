/**
 * Builds every OpenRouter request body CMem sends: the live classifier, the
 * review job, the model comparison and the tests all use this one function.
 * The privacy settings are fixed here and model settings may never change
 * them. Pure: no network, no key, no I/O.
 */

import type { ModelSettings } from './models.ts'
import { MODELS_CONFIG } from './models.ts'

export type { ModelCandidate, ModelSettings, ModelsConfig } from './models.ts'
export { MODELS_CONFIG } from './models.ts'

/** Bump when the prompt or schema changes; the comparison caches on it. */
export const PROMPT_VERSION = '2'

/** The classifier prompt holds at most this many characters of the user's prompt. */
export const PROMPT_MAX_CHARS = 2000

/** The answer is one small JSON object. */
export const MAX_TOKENS = 300

/** A rule as the prompt lists it, so the model can mark updates and clashes. */
export type RuleInScope = { id: string; scope: string; text: string }

/** `settings` keyed by model id. */
export const MODEL_SETTINGS: Record<string, ModelSettings> = Object.fromEntries(
  MODELS_CONFIG.candidates.map((candidate) => [candidate.id, candidate.settings]),
)

/** Every candidate id, in the order the plan lists them. */
export const CANDIDATE_IDS: readonly string[] = MODELS_CONFIG.candidates.map((candidate) => candidate.id)

/**
 * The strict classifier schema. `when` and `instead` widen the research's
 * output (plan.md:149). Every level sets `additionalProperties: false` and
 * lists every field in `required`, as strict JSON schema requires.
 */
export const CLASSIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_memory', 'kind', 'scope', 'updates', 'text', 'when', 'instead'],
  properties: {
    is_memory: { type: 'boolean' },
    kind: {
      type: 'string',
      enum: ['rule', 'preference', 'fact', 'update', 'clash', 'none'],
    },
    scope: { type: 'string', enum: ['user', 'project', 'none'] },
    updates: { type: ['string', 'null'] },
    text: { type: 'string' },
    when: {
      type: 'object',
      additionalProperties: false,
      required: ['tools', 'match', 'words', 'always'],
      properties: {
        tools: { type: 'array', items: { type: 'string' } },
        match: { type: 'string' },
        words: { type: 'array', items: { type: 'string' } },
        always: { type: 'boolean' },
      },
    },
    instead: { type: ['string', 'null'] },
  },
} as const

function formatRules(rulesInScope: readonly RuleInScope[]): string {
  if (rulesInScope.length === 0) return '(no saved rules)'
  return rulesInScope.map((rule) => `[${rule.id}] (${rule.scope}) ${rule.text}`).join('\n')
}

/** The classifier system prompt, with the saved rules passed in. */
export function classifySystemPrompt(rulesInScope: readonly RuleInScope[]): string {
  return [
    'You read one message a developer typed to a coding agent and decide if it states something to remember in future sessions.',
    '',
    'Saved rules in scope:',
    formatRules(rulesInScope),
    '',
    'is_memory=true when the message states a standing rule, a preference, or a lasting fact about the project or the user, or changes/removes a saved memory. A complaint that the agent broke a rule again counts (the rule is implied). is_memory=false for one-off instructions for right now, questions, thanks and chit-chat, even if they say "remember" or name a tool.',
    '',
    'kind: rule for an instruction to do or avoid something; preference for how the user likes things; fact for a lasting detail; update when it replaces or removes a saved rule; clash when it contradicts a saved rule without clearly replacing it; none when is_memory is false. For update and clash, set updates to the id of the saved rule it concerns. If the message only restates a saved rule, set updates to the id of that saved rule. Otherwise null.',
    '',
    'scope: "project" when it is about this repository (its code, files, tools, CI, servers, team); "user" when it is about how the user works in every project (language, style, habits, OS) or says always/everywhere/all projects; "none" when is_memory is false.',
    '',
    'when: the tools the rule refuses or governs (tool names such as Bash or Edit), a regular expression on the command or file path ("" when none applies), the words that should make the rule apply, and always=true only when it applies to every request. Use empty arrays, "" and false when nothing applies.',
    '',
    'instead: what the agent should do instead, in one short sentence, or null when there is nothing to do instead.',
    '',
    'text: the memory as one short imperative sentence, or "" when is_memory is false.',
    '',
    'Reply with JSON only.',
  ].join('\n')
}

/** Bump when the review prompt changes; the review job caches on it. */
export const REVIEW_PROMPT_VERSION = 'r2'

/**
 * The system prompt for the auto-memory review (step 5.1): the message is one
 * note an agent saved, front matter included, not a typed prompt. The capture
 * prompt above stays as it is.
 */
export function reviewSystemPrompt(rulesInScope: readonly RuleInScope[]): string {
  return [
    'You read one auto-memory note that a coding agent saved earlier about a developer or a project, front matter (name, description, type) included, and decide if it is a rule the agent should follow in future sessions.',
    '',
    'Saved rules in scope:',
    formatRules(rulesInScope),
    '',
    'is_memory=true when the note tells the agent to do or avoid something, or how the user wants work done (type feedback notes almost always do). is_memory=false when the note only describes the user (role, background, knowledge), points to a reference (a link, a document, where something lives), or records a project fact or status with nothing for the agent to do or avoid.',
    '',
    'For notes of type reference, user or project, is_memory=true only when the note itself says in words what the agent must do or avoid (such as "use X", "never Y", "write a script first"). A fact the agent may find useful (a server address, a URL or slug, an email address, a screen or machine setup, a project state or decision log) is is_memory=false, even when a rule could be drawn from it. Never make up a rule the note does not state.',
    '',
    'kind: rule for an instruction to do or avoid something; preference for how the user likes things; update when it replaces a saved rule; clash when it contradicts a saved rule without clearly replacing it; none when is_memory is false. For update and clash, set updates to the id of the saved rule it concerns. If the note only restates a saved rule, set updates to the id of that saved rule. Otherwise null.',
    '',
    'scope: "project" when it is about one repository (its code, files, tools, CI, servers, team); "user" when it is about how the user works in every project (language, style, habits, OS); "none" when is_memory is false.',
    '',
    'when: the tools the rule refuses or governs (tool names such as Bash or Edit), a regular expression on the command or file path ("" when none applies), three to eight words that should make the rule apply (always give words when is_memory is true), and always=true only when it applies to every request. Use empty arrays, "" and false when is_memory is false.',
    '',
    'instead: what the agent should do instead, in one short sentence, or null when there is nothing to do instead.',
    '',
    'text: the rule as one short imperative sentence, or "" when is_memory is false.',
    '',
    'Reply with JSON only.',
  ].join('\n')
}

/** What `buildClassifyRequest` takes. */
export type ClassifyRequestInput = {
  /** The primary model id. */
  model: string
  /** The user's typed prompt; cut to 2,000 characters. */
  prompt: string
  /** The rules in scope, listed in the system prompt. */
  rules: readonly RuleInScope[]
  /** Primary then fallback, for the live client. */
  models?: readonly string[]
  /** Which system prompt: a typed prompt (default) or an auto-memory note. */
  system?: 'capture' | 'review'
}

/** Fields a model's own settings may never touch. */
const PROTECTED_FIELDS = new Set([
  'model',
  'models',
  'messages',
  'max_tokens',
  'temperature',
  'response_format',
  'provider',
  'stream',
  'usage',
])

/** Deep equality for JSON-shaped setting values. */
function sameSetting(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const ak = Object.keys(ao)
  const bk = Object.keys(bo)
  if (ak.length !== bk.length) return false
  return ak.every((key) => key in bo && sameSetting(ao[key], bo[key]))
}

/** Builds the OpenRouter chat-completions body, privacy settings included. */
export function buildClassifyRequest({ model, prompt, rules, models, system }: ClassifyRequestInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: system === 'review' ? reviewSystemPrompt(rules) : classifySystemPrompt(rules) },
      { role: 'user', content: prompt.slice(0, PROMPT_MAX_CHARS) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'memory', strict: true, schema: CLASSIFY_SCHEMA },
    },
    max_tokens: MAX_TOKENS,
    temperature: 0,
    usage: { include: true },
    provider: { data_collection: 'deny', zdr: true, require_parameters: true },
  }

  if (models !== undefined && models.length > 0) {
    body.models = [...models]
  }

  // A setting applies to the whole request only when every model in the list
  // asks for the same value: a fallback must not get reasoning it never accepted.
  const list = models !== undefined && models.length > 0 ? [...models] : [model]
  const settingsList = list.map((id) => MODEL_SETTINGS[id] ?? {})
  const keys = new Set(settingsList.flatMap((settings) => Object.keys(settings)))
  for (const key of keys) {
    if (key === 'dropTemperature') {
      // If any model rejects temperature, leaving it in would exclude that
      // fallback under `require_parameters`, so drop it for the whole list.
      if (settingsList.some((settings) => settings.dropTemperature === true)) delete body.temperature
      continue
    }
    if (PROTECTED_FIELDS.has(key)) continue
    const first = settingsList[0][key]
    if (settingsList.every((settings) => sameSetting(settings[key], first))) body[key] = first
  }

  return body
}
