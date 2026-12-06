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
export const PROMPT_VERSION = '5'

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

/** What a note or remark is about (steps 8.4 and 8.5): a lasting rule, the user's own tool, or one run. */
export const ABOUT_VALUES = ['rule', 'tool', 'once'] as const
/** Whether the user's instructions already say it, or now say otherwise. */
export const COVERED_VALUES = ['no', 'covered', 'contradicts'] as const

/**
 * `CLASSIFY_SCHEMA` with the two sorting fields, `about` and `covered`, both
 * required: the review (from `r4`) answers with this schema.
 */
export const SORTED_SCHEMA = {
  ...CLASSIFY_SCHEMA,
  required: [...CLASSIFY_SCHEMA.required, 'about', 'covered'],
  properties: {
    ...CLASSIFY_SCHEMA.properties,
    about: { type: 'string', enum: [...ABOUT_VALUES] },
    covered: { type: 'string', enum: [...COVERED_VALUES] },
  },
} as const

/**
 * `SORTED_SCHEMA` with `about` first (from `r5`): the same fields, but the
 * model sorts the note before it writes the rule.
 */
export const REVIEW_SCHEMA = {
  ...SORTED_SCHEMA,
  properties: { about: SORTED_SCHEMA.properties.about, ...SORTED_SCHEMA.properties },
} as const

/** The heading the review lists the user's own tools under (from `r5`). */
export const OWN_TOOLS_HEADING = "The user's own tools (plugins, skills and commands the user builds):"

/** The heading the user's instructions go under in a system prompt. */
export const INSTRUCTIONS_HEADING = 'Instructions the user already has:'

/** The instructions block, or '(none)' when no file was found. */
function formatInstructions(instructions: string | undefined): string {
  const text = (instructions ?? '').trim()
  return text === '' ? '(none)' : text
}

/** The prompt lines that ask for `about` and `covered`. */
const SORTING_LINES = [
  'about: "rule" for a lasting rule for one repository or for every project; "tool" when it is about how a plugin, skill, script, command or agent workflow the user builds should behave (a change to that tool, not a rule for the agent); "once" for an order meant for one run, step, phase or review only. Use "rule" when is_memory is false.',
  '',
  'covered: "covered" when the instructions the user already has say the same thing; "contradicts" when they now say otherwise; "no" when they say nothing about it.',
] as const

function formatRules(rulesInScope: readonly RuleInScope[]): string {
  if (rulesInScope.length === 0) return '(no saved rules)'
  return rulesInScope.map((rule) => `[${rule.id}] (${rule.scope}) ${rule.text}`).join('\n')
}

/**
 * The review's `about` lines (from `r5`): a note almost always reads as an
 * order, so the prompt says what makes one a tool note or a one-run order.
 */
const REVIEW_ABOUT_LINES = [
  'about: decide this before the other fields. Most notes read as orders to the agent; that alone does not make them lasting rules. Check "once" first, then "tool"; "rule" is what is left.',
  '- "tool" when following the note means changing how one of the user\'s own tools (listed below) works, or how the multi-step agent runs such a tool drives go: how goal, design or build runs and their steps, stories or phases are planned, what work their plans hold or leave out (for example proof-only or re-check steps), how they are tracked (progress or status files, a sidebar or pane), briefed (briefs, packets), paused or stopped (for example at a usage limit), reviewed (review pages, approve or change steps, screenshots for review) or handed between agents. Such a note asks for a change to that tool, so it is "tool" even when it says always or never. Tools not on the list (a browser extension, an MCP server, a service, a CLI, a model) are not the user\'s own: a note on how the agent should use one is "rule".',
  '- "once" when the note is an order for one named run, branch, worktree, phase, story, gate, prototype or release ("in this run", "during the X run", "on branch Y", "until X is done", "in the X plan", "per X story", "in the X prototype", a named version such as v2); it stops applying when that work ends, even when it says never or every. A note that applies at every session, deploy or release of a repository is not "once".',
  '- "rule" for a lasting rule about a project\'s code, product, content, servers, deploys or data, or about how the user likes work done whatever tool runs it. Use "rule" when is_memory is false.',
] as const

/**
 * The live prompt's line on bug reports (step 8.18): a report or a request to
 * fix or change something now is no rule, a complaint about a broken rule is.
 */
export const NOT_A_RULE_LINE =
  'A bug report, a feature request, or a request to fix or change something now (also in the user\'s own tools or this repository) is not a rule: is_memory=false, or about "tool" when it is a lasting remark on how one of the user\'s own tools should behave. A complaint that the agent broke a rule the user already gave still is a rule (or a repeat of a saved one).'

/** The classifier system prompt, with the saved rules passed in. */
export function classifySystemPrompt(
  rulesInScope: readonly RuleInScope[],
  instructions?: string,
  ownTools?: string,
  repo?: string,
): string {
  return [
    'You read one message a developer typed to a coding agent and decide if it states something to remember in future sessions.',
    '',
    `Current repository: ${(repo ?? '').trim() || '(unknown)'}`,
    '',
    'Saved rules in scope:',
    formatRules(rulesInScope),
    '',
    'is_memory=true when the message states a standing rule, a preference, or a lasting fact about the project or the user, or changes/removes a saved memory. A complaint that the agent broke a rule again counts (the rule is implied). is_memory=false for one-off instructions for right now, questions, thanks and chit-chat, even if they say "remember" or name a tool.',
    '',
    NOT_A_RULE_LINE,
    '',
    'kind: rule for an instruction to do or avoid something; preference for how the user likes things; fact for a lasting detail; update when it replaces or removes a saved rule; clash when it contradicts a saved rule without clearly replacing it; none when is_memory is false. For update and clash, set updates to the id of the saved rule it concerns. If the message only restates a saved rule, set updates to the id of that saved rule. Otherwise null.',
    '',
    'scope: "project" when it is about this repository (its code, files, tools, CI, servers, team); "user" when it is about how the user works in every project (language, style, habits, OS) or says always/everywhere/all projects; "none" when is_memory is false.',
    '',
    'when: the tools the rule refuses or governs (tool names such as Bash or Edit; Bash for any shell command), a regular expression on the command or file path that matches only what the rule refuses (for example \\brm\\s+-rf\\b, or git\\s+push\\s+(?:-f|--force)(?![\\w-]) so --force-with-lease is not matched; "" when the rule names no command or path), the words that should make the rule apply, and always=true only when it applies to every request whatever it is about (language, tone, style), never for a rule about one command, tool or file. Use empty arrays, "" and false when nothing applies.',
    '',
    'instead: what the agent should do instead, in one short sentence, or null when there is nothing to do instead.',
    '',
    'text: the memory as one short imperative sentence, or "" when is_memory is false.',
    '',
    ...SORTING_LINES,
    '',
    OWN_TOOLS_HEADING,
    (ownTools ?? '').trim() || '(none found)',
    '',
    INSTRUCTIONS_HEADING,
    formatInstructions(instructions),
    '',
    'Reply with JSON only.',
  ].join('\n')
}

/** Bump when the review prompt changes; the review job caches on it. */
export const REVIEW_PROMPT_VERSION = 'r5'

/**
 * The system prompt for the auto-memory review (step 5.1): the message is one
 * note an agent saved, front matter included, not a typed prompt. From `r4`
 * (step 8.4) it also sorts the note with `about` and `covered`, against the
 * user's instructions.
 */
export function reviewSystemPrompt(rulesInScope: readonly RuleInScope[], instructions?: string, ownTools?: string): string {
  return [
    'You read one auto-memory note that a coding agent saved earlier about a developer or a project, front matter (name, description, type) included, and decide if it is a rule the agent should follow in future sessions.',
    '',
    'First look at the note\'s type. Type feedback: is_memory=true when it tells the agent to do or avoid something or how the user wants work done, which feedback notes almost always do. Type reference, user or project: is_memory=false by default. These notes record facts: where something lives (a server, host, address, URL, slug, path, email), how a machine or screen is set up, who the user is, or what a project decided or how far it got. Such a fact is is_memory=false even when the note adds a "How to apply" line, and even when a rule could be drawn from it. Only when the description itself is a direct instruction to the agent (it starts with or contains "use X", "never Y", "always Z", "write a script first") is a reference, user or project note is_memory=true. Never make up a rule the note does not state.',
    '',
    'Saved rules in scope:',
    formatRules(rulesInScope),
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
    ...REVIEW_ABOUT_LINES,
    '',
    SORTING_LINES[2],
    '',
    OWN_TOOLS_HEADING,
    (ownTools ?? '').trim() || '(none found)',
    '',
    INSTRUCTIONS_HEADING,
    formatInstructions(instructions),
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
  /** The user's CLAUDE.md text, for the `covered` field (review and, from v4, capture). */
  instructions?: string
  /** The user's own tools, as `formatOwnTools` lists them (review and, from v5, capture). */
  ownTools?: string
  /** The current repository's name, for the capture prompt (v5). */
  repo?: string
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
export function buildClassifyRequest({ model, prompt, rules, models, system, instructions, ownTools, repo }: ClassifyRequestInput): Record<string, unknown> {
  return buildBody({
    model,
    models,
    system:
      system === 'review'
        ? reviewSystemPrompt(rules, instructions, ownTools)
        : classifySystemPrompt(rules, instructions, ownTools, repo),
    user: prompt.slice(0, PROMPT_MAX_CHARS),
    name: 'memory',
    schema: system === 'review' ? REVIEW_SCHEMA : SORTED_SCHEMA,
    maxTokens: MAX_TOKENS,
  })
}

/** Bump when the clash prompt changes; the clash stage caches on it. */
export const CLASH_PROMPT_VERSION = 'c2'

/** The longest note text sent in a clash check, in characters. */
export const CLASH_NOTE_MAX_CHARS = 1200

/** The longest clash request, in characters of notes. */
export const CLASH_PROMPT_MAX_CHARS = 24000

/** The clash answer's token budget. */
export const CLASH_MAX_TOKENS = 800

/** The clash answer: each note that contradicts a saved rule or another note. */
export const CLASH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['clashes'],
  properties: {
    clashes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['note', 'rule', 'other_note', 'reason'],
        properties: {
          note: { type: 'string' },
          rule: { type: ['string', 'null'] },
          other_note: { type: ['string', 'null'] },
          reason: { type: 'string' },
        },
      },
    },
  },
} as const

/** One note in a clash check, with the short id the model answers with. */
export type ClashNote = { id: string; text: string }

/** What `buildClashRequest` takes. */
export type ClashRequestInput = {
  model: string
  models?: readonly string[]
  /** The project's notes and the user-scope notes, each with a short id. */
  notes: readonly ClashNote[]
  /** The active rules in scope. */
  rules: readonly RuleInScope[]
}

/** The system prompt for the clash check (step 5.3). */
export function clashSystemPrompt(): string {
  return [
    'You compare auto-memory notes that a coding agent saved with the rules it follows. Find each note that contradicts a saved rule or another note. It is a clash only when both cover the same situation (the same tool, file or task) and give opposite instructions for it, so following one would break the other. Notes that agree, repeat each other, add detail or are about different situations are not clashes. If unsure, return no clash.',
    '',
    'For each clash give note: the note\'s id; rule: the saved rule\'s id, or null; other_note: the other note\'s id, or null. Exactly one of rule and other_note is set. reason: one short sentence. List each pair once. Use only ids that appear below. When nothing clashes, clashes is [].',
    '',
    'Reply with JSON only.',
  ].join('\n')
}

/** The user message for a clash check: the rules, then the notes. */
export function clashUserMessage(notes: readonly ClashNote[], rules: readonly RuleInScope[]): string {
  const parts = ['Saved rules:', formatRules(rules), '', 'Notes:']
  for (const note of notes.slice(0, clashNotesThatFit(notes))) {
    parts.push(`[${note.id}]`, note.text.slice(0, CLASH_NOTE_MAX_CHARS), '')
  }
  return parts.join('\n')
}

/** How many of the notes, from the first, fit in a clash request; the rest are left out. */
export function clashNotesThatFit(notes: readonly Pick<ClashNote, 'text'>[]): number {
  let used = 0
  for (let i = 0; i < notes.length; i++) {
    const length = Math.min(notes[i]?.text.length ?? 0, CLASH_NOTE_MAX_CHARS)
    if (used + length > CLASH_PROMPT_MAX_CHARS) return i
    used += length
  }
  return notes.length
}

/** Builds the clash check's body, with the same privacy settings as every call. */
export function buildClashRequest({ model, models, notes, rules }: ClashRequestInput): Record<string, unknown> {
  return buildBody({
    model,
    models,
    system: clashSystemPrompt(),
    user: clashUserMessage(notes, rules),
    name: 'clashes',
    schema: CLASH_SCHEMA,
    maxTokens: CLASH_MAX_TOKENS,
  })
}

type BodyInput = {
  model: string
  models?: readonly string[]
  system: string
  user: string
  name: string
  schema: unknown
  maxTokens: number
}

/** The one place a body is built: fixed privacy settings, then each model's settings. */
export function buildBody({ model, models, system, user, name, schema, maxTokens }: BodyInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name, strict: true, schema },
    },
    max_tokens: maxTokens,
    temperature: 0,
    usage: { include: true },
    provider: { data_collection: 'deny', zdr: true, require_parameters: true, sort: 'latency' },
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
