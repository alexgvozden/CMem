/**
 * The prompt listener's logic: after a prompt has entered, decide whether it
 * may state a rule, ask the classifier when a key is set, and turn its answer
 * into one offer (or a repeat). Pure: the store, the classifier, the key, the
 * settings, logging, the toast, the status line and the clock all come from the
 * caller, so the hook wires the mod API and the tests pass fakes.
 */

import type { ClassifyAnswer, ClassifyErrorEvent, ClassifyResult } from './classify'
import type { KeyState } from './key'
import type { RuleInScope } from './or-request'
import { draftWhen } from './match'
import { join } from './paths'
import { passesPrefilter } from './prefilter'
import type { AddOfferInput, FileSystem, Store } from './store'
import type { Offer, OfferCoveredBy, OfferDraft, OfferKind, Rule } from '../types'

/** The parts of `settings.json` the listener reads. */
export type CMemSettings = {
  /** List offers as "would have offered" and keep none. */
  shadow: boolean
  /** `off` sends nothing to the classifier. */
  classifier: 'on' | 'off'
}

export const DEFAULT_SETTINGS: CMemSettings = { shadow: false, classifier: 'on' }

/** `<root>/settings.json`. */
export function settingsPath(root: string): string {
  return join(root, 'settings.json')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads `settings.json` through the injected file system. A missing file, a
 * corrupt one or one that is not an object gives the defaults.
 */
export async function readSettings(
  fs: Pick<FileSystem, 'read' | 'exists'>,
  root: string,
): Promise<CMemSettings> {
  try {
    const path = settingsPath(root)
    if (!(await fs.exists(path))) return { ...DEFAULT_SETTINGS }
    const parsed: unknown = JSON.parse(await fs.read(path))
    if (!isObject(parsed)) return { ...DEFAULT_SETTINGS }
    return {
      shadow: parsed.shadow === true,
      classifier: parsed.classifier === 'off' ? 'off' : 'on',
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

/** What the listener writes to `events.jsonl`; the hook adds `ts`. */
export type CaptureEvent =
  | {
      type: 'offer_shown'
      offerId?: string
      model?: string
      shadow?: boolean
      /** On a shadow event: the offer kind and the rule id it names, never text. */
      kind?: OfferKind
      updates?: string | null
    }
  | { type: 'rule_repeated'; ruleId: string }
  | { type: 'rule_injected'; ruleIds: string[]; words?: string[]; prompt?: string }
  | { type: 'rule_denied'; ruleId: string; tool?: string; command?: string }
  | { type: 'guard_error'; reason: string; ruleId?: string }
  | { type: 'inject_error'; reason: string }
  | { type: 'classify_timeout'; detail?: string }
  | { type: 'classify_error'; reason?: string; detail?: string }
  /** A remark about the user's own tool (step 8.5): no offer, never the prompt's text. */
  | { type: 'tool_note'; model?: string }
  /** A rule heard but not offered (step 8.5): meant for one run, or CLAUDE.md already says it. */
  | { type: 'not_offered'; reason: NotOfferedReason; model?: string }
  /** A live offer Claude wrote into CLAUDE.md or a memory note in the same turn (step 8.13). */
  | { type: 'offer_covered'; offerId: string; by: OfferCoveredBy; via: 'words' | 'classifier' }

/** Why a heard rule made no offer. */
export type NotOfferedReason = 'once' | 'covered'

/** What the listener hands the classifier. */
export type CaptureClassifyInput = {
  prompt: string
  rules: readonly RuleInScope[]
  key: string
  log: (event: ClassifyErrorEvent) => void
  /** The user's CLAUDE.md text (step 8.5); '' when there is none. */
  instructions?: string
  /** The user's own tools (step 8.18); absent when none or unreadable. */
  ownTools?: string
  /** The current repository's name (step 8.18); absent when unknown. */
  repo?: string
}

export type CaptureDeps = {
  store: Pick<Store, 'listRules' | 'addOffer'>
  classify: (input: CaptureClassifyInput) => Promise<ClassifyResult | undefined>
  key: () => Promise<KeyState>
  /** The project's key, or undefined when the working folder is unknown. */
  project?: string
  settings: CMemSettings
  log: (event: CaptureEvent) => void | Promise<void>
  toast: (text: string) => void | Promise<void>
  /** Sets the status line entry; undefined clears it (an empty string would leave a bare "cmem:"). */
  status: (text: string | undefined) => void | Promise<void>
  /**
   * The user's global and project instructions (step 8.5), read through the
   * session's cache. Absent, or a failure, gives '' and capture goes on.
   */
  instructions?: () => Promise<string>
  /**
   * The user's own tools as `formatOwnTools` lists them (step 8.18). Absent,
   * or a failure, gives '' and capture goes on.
   */
  ownTools?: () => Promise<string>
  /** The current repository's name (step 8.18), or undefined when unknown. */
  repo?: string
  /** Shows the pane's tool notice with the remark's text (step 8.5). */
  toolNotice?: (text: string) => void | Promise<void>
  /**
   * Called with the prompt's text when the classifier could not be reached, so
   * the pane can offer Try again. The caller keeps it in memory only.
   */
  onMissed?: (prompt: string) => void | Promise<void>
  /** Called when the classifier answered, so a held missed prompt is dropped. */
  onChecked?: () => void | Promise<void>
}

/** The status line while the classifier is asked. */
export const CHECKING_STATUS = 'CMem: checking for a rule…'

/** The toast when an offer is waiting. */
export const HEARD_TOAST = 'CMem heard a rule. Save it in the CMem pane.'

/** Why the classifier failed, in a few plain words for the toast. */
export function shortReason(reason: string | undefined): string {
  switch (reason) {
    case 'timeout':
      return 'both models were slow to answer'
    case 'network':
      return 'no connection to OpenRouter'
    case 'no_endpoints':
      return "no provider meets CMem's privacy settings right now"
    case 'bad_json':
      return 'the model answered in a broken form'
    case 'http_401':
    case 'http_403':
      return 'the OpenRouter key was refused'
    case 'http_402':
      return 'the OpenRouter account is out of credit'
    case 'http_429':
      return 'too many requests'
  }
  if (reason?.startsWith('http_')) return `OpenRouter answered ${reason.slice(5)}`
  return 'something went wrong'
}

/** The toast when the classifier could not be reached. */
export function missedToast(reason: string | undefined): string {
  return `CMem could not check this prompt: ${shortReason(reason)}. Open the CMem pane and click the error for details.`
}

/**
 * Whether the listener hears this session (step 8.6). The signal is the
 * engine's own `isInteractive` on `session.start`: `false` is a headless run
 * (`claude -p`, an SDK run, a builder a goal run started), so it is not heard
 * unless `CMEM_HEAR_HEADLESS=1`. Unknown counts as interactive. Only listening
 * stops; injection and the guard are not asked.
 */
export function hearsSession(isInteractive: boolean | undefined, hearHeadless: string | undefined): boolean {
  if (isInteractive !== false) return true
  return hearHeadless === '1'
}

/** Runs a call whose result nobody waits for, so a failure is never an unhandled rejection. */
function quietly(call: () => void | Promise<void>): void {
  Promise.resolve()
    .then(call)
    .catch(() => {})
}

/** The prompt fields the listener reads, from `prompt.submit`'s input. */
export type PromptInput = {
  text: string
  isMeta?: boolean
}

function normalise(text: string): string {
  return text.trim().toLowerCase()
}

/**
 * True when an answer that names an active rule only restates it: the answer is
 * no update or clash, or its draft text is the rule's text after trimming and
 * case. The caller has already checked that `updates` names the rule.
 */
export function isRuleRepeated(answer: ClassifyAnswer, rule: Rule): boolean {
  if (answer.kind !== 'update' && answer.kind !== 'clash') return true
  return normalise(answer.text) === normalise(rule.text)
}

/**
 * The offer kind the answer asks for. `updates` must name an active rule;
 * when it names none the caller passes null and the offer is a new rule.
 */
export function offerKind(answer: ClassifyAnswer, updates: string | null = answer.updates): OfferKind {
  if (!updates) return 'new'
  if (answer.kind === 'clash') return 'clash'
  return 'update'
}

/** The draft rule an accepted offer would add. */
export function draftFor(answer: ClassifyAnswer, project: string | undefined): OfferDraft {
  const scope = answer.scope === 'project' ? 'project' : 'user'
  const draft: OfferDraft = {
    scope,
    text: answer.text,
    when: draftWhen(answer.when),
    hard: false,
    instead: answer.instead ?? undefined,
  }
  if (scope === 'project' && project) draft.project = project
  return draft
}

async function rulesInScope(store: CaptureDeps['store'], project: string | undefined): Promise<Rule[]> {
  const userRules = await store.listRules({ scope: 'user' })
  const projectRules = project ? await store.listRules({ scope: 'project', project }) : []
  return [...userRules, ...projectRules]
}

/**
 * Runs the listener for one submitted prompt. Returns without doing anything
 * when the classifier is off, the word check fails, the key is missing, the
 * answer says nothing lasting, or the answer only restates an active rule.
 */
export async function capturePrompt(prompt: PromptInput, deps: CaptureDeps): Promise<Offer | undefined> {
  if (deps.settings.classifier === 'off') return
  if (!passesPrefilter(prompt.text, { isMeta: prompt.isMeta === true })) return

  const keyState = await deps.key()
  if (keyState.status !== 'set') {
    quietly(() => deps.status('no key'))
    return
  }

  const rules = await rulesInScope(deps.store, deps.project)
  // Fail-open: instructions that cannot be read are sent as none.
  let instructions = ''
  if (deps.instructions) {
    try {
      instructions = await deps.instructions()
    } catch {
      instructions = ''
    }
  }
  // Fail-open the same way: own tools that cannot be read are sent as none.
  let ownTools = ''
  if (deps.ownTools) {
    try {
      ownTools = await deps.ownTools()
    } catch {
      ownTools = ''
    }
  }
  quietly(() => deps.status(CHECKING_STATUS))
  let failed: string | undefined
  let result: ClassifyResult | undefined
  try {
    result = await deps.classify({
      prompt: prompt.text,
      rules: rules.map(rule => ({ id: rule.id, scope: rule.scope, text: rule.text })),
      key: keyState.key,
      log: event => {
        failed = event.reason
        if (event.reason === 'timeout') {
          const detail = event.detail
          quietly(() => deps.log(detail === undefined ? { type: 'classify_timeout' } : { type: 'classify_timeout', detail }))
        } else quietly(() => deps.log({ type: 'classify_error', reason: event.reason, detail: event.detail }))
      },
      ...(instructions === '' ? {} : { instructions }),
      ...(ownTools === '' ? {} : { ownTools }),
      ...(deps.repo ? { repo: deps.repo } : {}),
    })
  } finally {
    // Every outcome clears the "checking" line.
    quietly(() => deps.status(undefined))
  }
  if (!result) {
    const onMissed = deps.onMissed
    if (onMissed) quietly(() => onMissed(prompt.text))
    const reason = failed
    quietly(() => deps.toast(missedToast(reason)))
    return
  }
  const onChecked = deps.onChecked
  if (onChecked) quietly(() => onChecked())
  if (!result.answer.is_memory) return

  const answer = result.answer
  if (answer.text.trim() === '') return

  // A saved rule said again is counted first, whatever else the answer says.
  const named = answer.updates ? rules.find(rule => rule.id === answer.updates) : undefined
  const same = named && isRuleRepeated(answer, named) ? named : rules.find(rule => normalise(rule.text) === normalise(answer.text))
  if (same) {
    await deps.log({ type: 'rule_repeated', ruleId: same.id })
    return
  }

  // Step 8.5: a remark about the user's own tool points at the tool, not a rule.
  if (answer.about === 'tool') {
    await deps.log({ type: 'tool_note', model: result.model })
    if (!deps.settings.shadow && deps.toolNotice) {
      const notice = deps.toolNotice
      quietly(() => notice(prompt.text.slice(0, 200)))
    }
    return
  }
  if (answer.about === 'once' || answer.covered === 'covered') {
    const reason: NotOfferedReason = answer.about === 'once' ? 'once' : 'covered'
    await deps.log({ type: 'not_offered', reason, model: result.model })
    return
  }

  // An id that names no active rule is dropped: the offer is a new rule.
  const updates = named ? named.id : null
  const kind = offerKind(answer, updates)
  const offer: AddOfferInput = {
    kind,
    draft: draftFor(answer, deps.project),
    updates,
    excerpt: prompt.text.slice(0, 200),
    model: result.model,
    project: deps.project,
  }
  // Stated live it may be a deliberate change, so it is offered, with a warning.
  if (answer.covered === 'contradicts') offer.contradicts = true

  if (deps.settings.shadow) {
    await deps.log({ type: 'offer_shown', model: result.model, shadow: true, kind, updates })
    return
  }

  const added = await deps.store.addOffer(offer)
  await deps.log({ type: 'offer_shown', offerId: added.id, model: result.model })
  quietly(() => deps.toast(HEARD_TOAST))
  return added
}

// Step 8.13: a rule Claude already wrote into CLAUDE.md or a memory note in the
// turn it was heard. CMem only reads those files; it never writes them.

/** A file Claude wrote or edited in a turn that may already hold a heard rule. */
export type TurnWrite = { path: string; by: OfferCoveredBy }

/** The tools whose path is a write. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function posixLower(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * The folder name Claude Code keeps a project's auto-memory under: the working
 * folder with every character but a letter or digit turned into `-`.
 */
export function claudeProjectFolder(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

/**
 * What a written path is: a `CLAUDE.md` anywhere, or a file under
 * `<home>/.claude/projects/<project>/memory/` (only the session's project when
 * its working folder is known). Undefined for anything else.
 */
export function coveredKindOf(path: string, home: string, cwd?: string): OfferCoveredBy | undefined {
  const file = posixLower(path)
  if (file === '') return undefined
  const name = file.slice(file.lastIndexOf('/') + 1)
  if (name === 'claude.md') return 'claude-md'
  const base = `${posixLower(home)}/.claude/projects/`
  if (!file.startsWith(base)) return undefined
  const parts = file.slice(base.length).split('/')
  if (parts.length < 3 || parts[1] !== 'memory' || parts[0] === '') return undefined
  if (cwd !== undefined && cwd !== '' && parts[0] !== claudeProjectFolder(cwd).toLowerCase()) return undefined
  return 'memory'
}

/** The write a tool call makes to a CLAUDE.md or memory file, or undefined. Never throws. */
export function turnWriteOf(call: unknown, home: string, cwd?: string): TurnWrite | undefined {
  try {
    const input = call as { tool?: unknown; file_path?: unknown; notebook_path?: unknown }
    if (typeof input.tool !== 'string' || !WRITE_TOOLS.has(input.tool)) return undefined
    const path = [input.file_path, input.notebook_path].find((v): v is string => typeof v === 'string' && v !== '')
    if (path === undefined) return undefined
    const by = coveredKindOf(path, home, cwd)
    return by === undefined ? undefined : { path, by }
  } catch {
    return undefined
  }
}

/** Short words that say nothing about which rule it is. */
const STOP_WORDS = new Set(
  'the and for are but not you your with this that from have has had was were will would should could can into onto then than them they their there here when what which who how why all any each every some its our out use using always never please just also only very about over under after before while been being does did done'.split(
    ' ',
  ),
)

/** The words that carry a text's meaning: lower case, three letters or more, a plain `s` plural cut. */
export function contentWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word.length >= 3 && !STOP_WORDS.has(word))
    .map(word => (word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word))
}

/** At or above this share of the rule's words on one line or paragraph, the text covers it. */
export const COVER_YES = 0.8
/** Below this share of the rule's words in the whole text, it does not. */
export const COVER_NO = 0.4

export type Overlap = 'yes' | 'no' | 'unclear'

/**
 * The word-overlap test: a clear yes when one line or paragraph of the text has
 * at least `COVER_YES` of the rule's words, a clear no when the whole text has
 * under `COVER_NO` of them, and unclear between. A rule with no content words is a no.
 */
export function wordOverlap(rule: string, text: string): Overlap {
  const words = [...new Set(contentWords(rule))]
  if (words.length === 0) return 'no'
  const share = (part: string): number => {
    const have = new Set(contentWords(part))
    return words.filter(word => have.has(word)).length / words.length
  }
  if (share(text) < COVER_NO) return 'no'
  const parts = [...text.split(/\n\s*\n/), ...text.split('\n')]
  if (parts.some(part => share(part) >= COVER_YES)) return 'yes'
  return 'unclear'
}

export type CoverageDeps = {
  store: Pick<Store, 'listOffers' | 'markOfferCovered'>
  /** Reads a written file's new text. */
  read: (path: string) => Promise<string>
  key: () => Promise<KeyState>
  /** One classifier call: true or false, undefined when it failed or was slow. */
  askCovered: (input: { rule: string; text: string; key: string }) => Promise<boolean | undefined>
  log: (event: CaptureEvent) => void | Promise<void>
}

/**
 * At a main-thread turn's end: marks each of the turn's pending live offers
 * that a written CLAUDE.md or memory file already says. Nothing is read or
 * asked without both an offer and a write. The words decide a clear case; an
 * unclear one gets one classifier call per offer, only with a key. Returns the
 * ids marked; every failure changes nothing and never throws.
 */
export async function checkCoverage(
  offerIds: readonly string[],
  writes: readonly TurnWrite[],
  deps: CoverageDeps,
): Promise<string[]> {
  const marked: string[] = []
  try {
    if (offerIds.length === 0 || writes.length === 0) return marked
    const wanted = new Set(offerIds)
    const offers = (await deps.store.listOffers()).filter(
      offer => wanted.has(offer.id) && offer.covered === undefined && !offer.note,
    )
    if (offers.length === 0) return marked

    const texts: { text: string; by: OfferCoveredBy }[] = []
    const seen = new Set<string>()
    for (const write of writes) {
      if (seen.has(write.path)) continue
      seen.add(write.path)
      try {
        texts.push({ text: await deps.read(write.path), by: write.by })
      } catch {
        // A file that cannot be read covers nothing.
      }
    }
    if (texts.length === 0) return marked

    let keyState: KeyState | undefined
    for (const offer of offers) {
      try {
        let covered: { by: OfferCoveredBy; via: 'words' | 'classifier' } | undefined
        let unclear: { text: string; by: OfferCoveredBy } | undefined
        for (const file of texts) {
          const overlap = wordOverlap(offer.draft.text, file.text)
          if (overlap === 'yes') {
            covered = { by: file.by, via: 'words' }
            break
          }
          if (overlap === 'unclear') unclear ??= file
        }
        if (!covered && unclear) {
          keyState ??= await deps.key()
          if (keyState.status === 'set') {
            const answer = await deps.askCovered({ rule: offer.draft.text, text: unclear.text, key: keyState.key })
            if (answer === true) covered = { by: unclear.by, via: 'classifier' }
          }
        }
        if (!covered) continue
        const done = await deps.store.markOfferCovered(offer.id, covered.by)
        if (done === undefined) continue
        marked.push(offer.id)
        const event: CaptureEvent = { type: 'offer_covered', offerId: offer.id, by: covered.by, via: covered.via }
        quietly(() => deps.log(event))
      } catch {
        // One offer's failure leaves it as it was.
      }
    }
  } catch {
    // Fail open: the offers stay as they were.
  }
  return marked
}
