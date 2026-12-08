/**
 * The pane's data and its actions. `buildPaneModel` turns the store, the
 * settings, the key state, the event log and the clock into the `PaneModel`
 * that `pane.tsx` draws, with every dependency injected so a test needs no
 * engine. `paneHandlers` returns one callback per button the design names:
 * each writes through the store and asks the surface to redraw, and a failure
 * shows a toast instead of escaping.
 *
 * The key's value never enters the model; the pane only learns whether it is
 * set. The state a person flips or previews on an offer lives in this pane's
 * own atoms, because the store has no offer patch.
 */

import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { CaptureEvent, CMemSettings } from './capture'
import { denyText } from './guard'
import { improveRule } from './improve'
import { HEADING } from './inject'
import type { ImproveComplete } from './improve'
import { maskKeys } from './key'
import type { KeyState } from './key'
import type { RunResult } from './mod-fs'
import { checkNotes, shownNotePath } from './note-check'
import type { NoteCheckDeps, NoteCheckState } from './note-check'
import { changedNoteText, noteProofs, readProof, readRemoved, removeNote, restoreNote } from './note-remove'
import type { ProofEvent, RemoveFs } from './note-remove'
import {
  DEFAULT_FLAGS,
  REVIEW_BUSY,
  readClashes,
  readFirstRunDecline,
  readManifest,
  sha256Hex,
  withReviewLock,
  writeFirstRunDecline,
} from './review'
import type { ClashRecord, NoteClashEvent, ReviewEvent, ReviewFlags, ReviewSummary, Stage } from './review'
import { broadRules, cleanWords, keepBroadWord, parseWords, readBroadKept } from './broad'
import { hasToolCondition, matchTool, patternFromWords } from './match'
import type { ToolCall } from './match'
import type {
  ClashChoice,
  ClassifierState,
  CmemOnlyStatus,
  DismissReason,
  FirstRunOffer,
  PaneActivity,
  PaneActivityChat,
  PaneClashResult,
  PaneCmemOnly,
  PaneDetail,
  PaneHandlers,
  PaneHardPreview,
  PaneModel,
  PaneNoteAsk,
  PaneNoteNotice,
  PaneOffer,
  PaneResolution,
  PaneRule,
  PaneToolNotice,
} from './pane'
import { readResolution, resolveClash, writeResolution } from './resolve'
import type { ResolveAnswer, ResolveComplete } from './resolve'
import { RuleNotFoundError } from './store'
import type { AddRuleInput, FileSystem, Store } from './store'
import type { Offer, Rule, RuleScope, RuleWhen } from '../types'

/** The pane's id, opened by `/cmem` and drawn by the `ui.render` hook. */
export const PANE_ID = 'cmem'
export const PANE_TITLE = 'CMem'

/** The rule source for an offer, which came from an entered prompt. */
const SOURCE: AddRuleInput['source'] = 'prompt'

/** What the pane itself writes to `events.jsonl`; the hook adds `ts`. */
export type PaneEvent =
  | { type: 'offer_accepted'; offerId: string; ruleId?: string }
  | { type: 'offer_dismissed'; offerId: string }
  | { type: 'offer_not_rule'; offerId: string }
  | { type: 'note_removed'; ruleId: string; path: string }
  | { type: 'note_restored'; ruleId: string; path: string }
  /** A Rules-tab change (step 8.7): the rule id and what changed, never its text. */
  | { type: 'rule_edited'; ruleId: string; change: RuleChange }
  | { type: 'rule_retired'; ruleId: string }

/** What a Rules-tab edit changed. */
export type RuleChange = 'text' | 'hard' | 'soft' | 'words'

/** One line of `events.jsonl`: a capture or pane event, with the time the hook added. */
export type PaneEventLine = (CaptureEvent | PaneEvent | ReviewEvent | NoteClashEvent) & {
  ts?: string
  /** The chat's session id (step 8.17); absent on older lines. */
  session?: string
  /** The project folder's base name (step 8.17); absent on older lines. */
  project?: string
}

/** The Activity tab's This chat / All chats choice (step 8.17). */
export type ActivityScope = 'this' | 'all'

/** This chat / All chats, kept for the session; This chat until the person picks. */
const activityScopeAtom = atom({ plugin: 'cmem', key: 'activityScope' } as const, 'this' as ActivityScope)

/** How many Activity rows the tab keeps, newest first. */
const ACTIVITY_ROWS = 20

/** A scope the person flipped on an offer, kept here until it is saved. */
const scopes = atom({ plugin: 'cmem', key: 'scopeOverrides' } as const, {} as Record<string, RuleScope>)

/** The dry match by offer id, until the offer is saved or dismissed. */
const hardPreviews = atom({ plugin: 'cmem', key: 'hardPreviews' } as const, {} as Record<string, PaneHardPreview>)

/** The first-run offer the session start or a review press left for the pane. */
const firstRunOffer = atom({ plugin: 'cmem', key: 'firstRunOffer' } as const, null as FirstRunOffer | null)

/** CMem-only's Turn on question, open until Turn on or Cancel. */
const cmemOnlyAsk = atom({ plugin: 'cmem', key: 'cmemOnlyAsk' } as const, null as PaneCmemOnly['confirm'])

/** CMem-only's failure or restore command, shown until the next try. */
const cmemOnlyNotice = atom({ plugin: 'cmem', key: 'cmemOnlyNotice' } as const, null as PaneCmemOnly['notice'])

/** Remove note's second question, open until Remove anyway or Cancel. */
const noteAsk = atom({ plugin: 'cmem', key: 'noteRemoveAsk' } as const, null as PaneNoteAsk)

/** Why the last Remove note or Restore did nothing, shown until Close or the next press. */
const noteNotice = atom({ plugin: 'cmem', key: 'noteNotice' } as const, null as PaneNoteNotice)

/** A remark about the user's own tool (step 8.5), shown until Dismiss. */
const toolNotice = atom({ plugin: 'cmem', key: 'toolNotice' } as const, null as PaneToolNotice)

/**
 * The rule a note-clash choice left (step 8.14): the choice, and the rule's id
 * and project. In memory only, until Done; the model reads the rule's text.
 */
export type ClashResultState = {
  choice: ClashChoice
  ruleId: string
  /** The rule's project, for a project rule outside this session's project. */
  project?: string
} | null

const clashResult = atom({ plugin: 'cmem', key: 'clashResult' } as const, null as ClashResultState)

/** The word the pane's top line shows while a button's action runs (step 8.20). */
export type PaneBusy = 'Saving…' | 'Dismissing…' | 'Retiring…' | 'Restoring…' | 'Removing…'

/** The running action's word; `null` when none runs. In memory only. */
const busyAtom = atom({ plugin: 'cmem', key: 'paneBusy' } as const, null as PaneBusy | null)

/**
 * The words of the actions running now, oldest first. Module level, like
 * `offersBusy`; the top line shows the newest, so one ending while another
 * still runs leaves the other's word.
 */
const busyWords: PaneBusy[] = []

/** Shows `word` on the pane's top line while `action` runs; it goes when the action ends or throws. */
function busyWith<T>($: EngineInterface, word: PaneBusy, action: () => Promise<T>): () => Promise<T> {
  return async () => {
    busyWords.push(word)
    try {
      await update($, busyAtom, () => word)
    } catch {
      // The word is a hint; the action runs without it.
    }
    try {
      return await action()
    } finally {
      busyWords.splice(busyWords.indexOf(word), 1)
      try {
        await update($, busyAtom, () => busyWords[busyWords.length - 1] ?? null)
      } catch {
        // Never throw out of a button.
      }
    }
  }
}

/** Sets the tool notice the next render shows; `null` takes it away. */
export async function setToolNotice($: EngineInterface, notice: PaneToolNotice): Promise<void> {
  await update($, toolNotice, () => notice)
}

/** The trial's length in days (Q11: one week). */
export const TRIAL_DAYS = 7

/** What `<root>/cmem-only.json` holds, as `scripts/cmem-only.mjs` writes it. */
export type CmemOnlyFile = {
  state: 'on' | 'off'
  backup?: string
  started?: string
  /** When Restore ended the trial; null or absent while it runs or after Keep. */
  ended?: string | null
  outcome?: 'kept' | 'restored' | 'restore-failed' | null
  /** With outcome `restore-failed`: how many files were not put back. */
  failed?: number
}

/** Reads `<root>/cmem-only.json`; a missing or bad file gives null (auto memory on). */
export async function readCmemOnly(fs: Pick<FileSystem, 'read' | 'exists'>, root: string): Promise<CmemOnlyFile | null> {
  try {
    const path = `${root}/cmem-only.json`
    if (!(await fs.exists(path))) return null
    const parsed = JSON.parse(await fs.read(path)) as unknown
    if (parsed === null || typeof parsed !== 'object') return null
    const file = parsed as CmemOnlyFile
    return file.state === 'on' || file.state === 'off' ? file : null
  } catch {
    return null
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * The trial day: day 1 is the start's local calendar day, day 2 the next local day.
 * The same count as `trialDay` in scripts/cmem-only.mjs; keep the two alike.
 */
export function trialDay(started: Date, now: Date): number {
  if (Number.isNaN(started.getTime())) return 1
  const dayOf = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
  return Math.max(1, Math.round((dayOf(now) - dayOf(started)) / 86_400_000) + 1)
}

const shortDate = (d: Date) => `${d.getDate()} ${MONTHS[d.getMonth()]}`

/** The status line's CMem-only part: null unless it is on; day 1 is the start day, in local days. */
export function cmemOnlyStatus(file: CmemOnlyFile | null, now: Date): CmemOnlyStatus | null {
  if (file?.state !== 'on') return null
  const kept = file.outcome === 'kept'
  const failed = file.outcome === 'restore-failed' ? { failed: Math.max(1, Number(file.failed) || 0) } : {}
  const started = new Date(file.started ?? '')
  if (Number.isNaN(started.getTime())) return { since: '?', day: 1, trialDays: TRIAL_DAYS, kept, ...failed }
  const day = trialDay(started, now)
  // From the day after the last trial day: the date the trial ended.
  const last = new Date(started.getFullYear(), started.getMonth(), started.getDate() + TRIAL_DAYS - 1)
  return {
    since: shortDate(started),
    day,
    trialDays: TRIAL_DAYS,
    kept,
    ...(day > TRIAL_DAYS ? { ended: shortDate(last) } : {}),
    ...failed,
  }
}

/** The notes the first-run offer counts: those the review has not classified yet. */
export function remainingNotes(items: { stage: Stage; dir: string }[]): FirstRunOffer | null {
  const left = items.filter(item => item.stage !== 'classify' && item.stage !== 'offers')
  if (left.length === 0) return null
  return { notes: left.length, projects: new Set(left.map(item => item.dir)).size }
}

/**
 * The first-run card at session start: none once the person said Not now;
 * after a restart, the notes the review has left (so a half-done review keeps
 * its card); with no review yet, what a dry scan counts.
 */
export async function firstRunOfferAtStart(deps: {
  fs: Pick<FileSystem, 'read' | 'exists'>
  root: string
  dryScan: () => Promise<Pick<ReviewSummary, 'notes' | 'projects'>>
}): Promise<FirstRunOffer | null> {
  if (await readFirstRunDecline(deps.fs, deps.root)) return null
  const manifest = await readManifest(deps.fs, deps.root)
  if (manifest.length > 0) return remainingNotes(manifest)
  const summary = await deps.dryScan()
  return summary.notes > 0 ? { notes: summary.notes, projects: summary.projects } : null
}

/** The pane's own atoms, read for a model build. */
export async function readPaneState(
  $: EngineInterface,
): Promise<{
  scopeOverrides: Record<string, RuleScope>
  hardPreviews: Record<string, PaneHardPreview>
  firstRun: FirstRunOffer | null
  cmemOnlyAsk: PaneCmemOnly['confirm']
  cmemOnlyNotice: PaneCmemOnly['notice']
  noteAsk: PaneNoteAsk
  noteNotice: PaneNoteNotice
  toolNotice: PaneToolNotice
  clashResult: ClashResultState
  activityScope: ActivityScope
  busy: PaneBusy | null
}> {
  return {
    busy: (await read($, busyAtom)) ?? null,
    activityScope: (await read($, activityScopeAtom)) === 'all' ? 'all' : 'this',
    scopeOverrides: (await read($, scopes)) ?? {},
    hardPreviews: (await read($, hardPreviews)) ?? {},
    firstRun: (await read($, firstRunOffer)) ?? null,
    cmemOnlyAsk: (await read($, cmemOnlyAsk)) ?? null,
    cmemOnlyNotice: (await read($, cmemOnlyNotice)) ?? null,
    noteAsk: (await read($, noteAsk)) ?? null,
    noteNotice: (await read($, noteNotice)) ?? null,
    toolNotice: (await read($, toolNotice)) ?? null,
    clashResult: (await read($, clashResult)) ?? null,
  }
}

/** One note rule's state as the pane shows it. */
export type NoteStatus = {
  state: NonNullable<PaneRule['note']>['state']
  removed?: string
  trialFired?: number
  /** A clash offer names this rule or its note: never proven, never removed. */
  clash?: boolean
}

/**
 * Each note rule's state with proof (step 8.1): migrated or differs from the
 * check, proven when `noteProofs` says so, clash while a clash offer names it,
 * and removed when `removed/` holds its note. Reads only; removes nothing.
 */
export async function noteStatuses(
  rules: readonly Rule[],
  input: {
    noteStates: ReadonlyMap<string, NoteCheckState>
    offers: readonly Offer[]
    fs: Pick<FileSystem, 'read' | 'exists'>
    root: string
    /** Where `cmem-only.json` is; without it there is no trial, so nothing is proven. */
    onlyRoot?: string
    events: readonly ProofEvent[]
  },
): Promise<Map<string, NoteStatus>> {
  const trial = input.onlyRoot === undefined ? null : await readCmemOnly(input.fs, input.onlyRoot)
  const proof = await readProof(input.fs, input.root)
  const proofs = noteProofs(rules, { noteStates: input.noteStates, offers: input.offers, proof, trial, events: input.events })
  const out = new Map<string, NoteStatus>()
  for (const rule of rules) {
    if (rule.source !== 'auto-memory' || !rule.sourceRef) continue
    const checked = input.noteStates.get(rule.id)
    const p = proofs.get(rule.id)
    const fired = p?.trialFired === undefined ? {} : { trialFired: p.trialFired }
    // A record in `removed/` offers Restore, also when an earlier Remove stopped before the note went.
    // Only a record that names this very note: another note's safe name may be the same.
    const gone = await readRemoved(input.fs, input.root, rule.sourceRef)
    if (gone !== null && gone.path === rule.sourceRef) {
      out.set(rule.id, { state: 'removed', removed: shortDate(new Date(gone.removed)) })
      continue
    }
    if (checked === undefined) continue
    const clash = input.offers.some(
      offer => offer.kind === 'clash' && (offer.updates === rule.id || (offer.note != null && offer.note === rule.sourceRef)),
    )
    // A clash keeps the check's state on show (as before), is never proven, and stops Remove note.
    const state = !clash && p?.proven === true ? 'proven' : checked
    out.set(rule.id, { state, ...fired, ...(clash ? { clash: true } : {}) })
  }
  return out
}

/** Sets the first-run offer the next render shows; `null` takes it away. */
export async function setFirstRunOffer($: EngineInterface, offer: FirstRunOffer | null): Promise<void> {
  await update($, firstRunOffer, () => offer)
}

/** The store calls `buildPaneModel` makes. */
export type PaneModelStore = Pick<Store, 'listOffers' | 'listRules'>

export type PaneModelDeps = {
  store: PaneModelStore
  settings: CMemSettings
  /** Only `status` is read; the key's value never enters the model. */
  key: KeyState
  /** Every line of `events.jsonl`, oldest first. */
  events: PaneEventLine[]
  /** This chat's session id (step 8.17): its rows say "this chat" and This chat shows only them. */
  sessionId?: string
  /** This chat / All chats (step 8.17), from `readPaneState`; 'this' when absent. */
  activityScope?: ActivityScope
  /** This session's project key, for its rules. */
  project?: string
  /** The project's name as shown, as in "my-app". */
  projectName?: string
  /** True while a prompt's capture, classifier call included, is running. */
  captureRunning?: boolean
  /**
   * When the classifier last gave an answer, in epoch milliseconds, kept in
   * memory by the hook. An error event older than this no longer shows.
   */
  lastClassifyOk?: number
  now: Date
  /** A scope flipped on an offer, by offer id. */
  scopeOverrides?: Record<string, RuleScope>
  /** Make hard's dry match, by offer id. */
  hardPreviews?: Record<string, PaneHardPreview>
  /** The first-run offer's counts, or `null` when there is nothing to offer. */
  firstRun?: FirstRunOffer | null
  /** Where the review keeps its notes' drafts, for migrated or differs (step 5.3). */
  notes?: NoteCheckDeps
  /** Where `cmem-only.json` is read from; without it the pane has no CMem-only line. */
  cmemOnlyFile?: { fs: Pick<FileSystem, 'read' | 'exists'>; root: string }
  /** CMem-only's open Turn on question, from `readPaneState`. */
  cmemOnlyAsk?: PaneCmemOnly['confirm']
  /** CMem-only's failure or restore command, from `readPaneState`. */
  cmemOnlyNotice?: PaneCmemOnly['notice']
  /** Remove note's open question, from `readPaneState`. */
  noteAsk?: PaneNoteAsk
  /** Remove note's or Restore's last notice, from `readPaneState`. */
  noteNotice?: PaneNoteNotice
  /** The tool notice (step 8.5), from `readPaneState`. */
  toolNotice?: PaneToolNotice
  /** The rule the last clash choice left, from `readPaneState`; its text is read afresh. */
  clashResult?: ClashResultState
  /** The running action's word for the top line (step 8.20), from `readPaneState`. */
  busy?: PaneBusy | null
  /** The plugin's folder, for the key command in an error's guidance. */
  pluginRoot?: string
  /**
   * Asks Claude for a clash's suggested fix (step 8.16): `$.model.complete` in the hook and the
   * pane's redraw, called when an answer or a failure comes back. Without it no fix is asked;
   * a cached one still shows. Needs `notes` for its files.
   */
  resolve?: PaneResolveDeps
  /**
   * Where `broad-kept.json` is read (step 8.24); without it, `notes`' file system and root.
   * Without either, no word counts as kept.
   */
  broadKept?: BroadKeptFiles
}

/** The store root and its file system, for `broad-kept.json` (step 8.24). */
export type BroadKeptFiles = { fs: Pick<FileSystem, 'read' | 'write' | 'exists' | 'rename'>; root: string }

/**
 * Asks Claude for clash fixes (step 8.16). `background` runs the queue off the pane's draw
 * (a plugin timer in the hook): an ask started inside the draw is cut when the draw is
 * replaced. Without it the queue runs at once (tests).
 */
export type PaneResolveDeps = {
  complete: ResolveComplete
  onResolved: () => void
  background?: (job: () => Promise<void>) => void
}

/** The longest note text a clash offer shows. */
export const NOTE_TEXT_MAX = 2000

/**
 * This session's clash fixes, by offer id and both texts' hashes: the answers
 * that came back, the asks still running and the ones that failed, so none is
 * asked twice in a session and a failure is not asked again in a loop.
 */
const resolvedNow = new Map<string, ResolveAnswer>()
const resolving = new Set<string>()
const resolveFailed = new Map<string, string>()

/** Asks waiting their turn: one runs at a time, so four clashes do not race each other. */
const resolveQueue: Array<() => Promise<void>> = []
let resolveDraining = false

function queueResolve(job: () => Promise<void>, background: PaneResolveDeps['background']): void {
  resolveQueue.push(job)
  if (resolveDraining) return
  resolveDraining = true
  const drain = async (): Promise<void> => {
    try {
      for (let next = resolveQueue.shift(); next !== undefined; next = resolveQueue.shift()) await next()
    } finally {
      resolveDraining = false
    }
  }
  if (background === undefined) {
    void drain()
    return
  }
  try {
    background(drain)
  } catch {
    void drain()
  }
}

/**
 * Forgets this session's failed clash asks, so the next draw asks again; `/cmem` calls it.
 * Answers already kept stay.
 */
export function retryClashFixes(): void {
  resolveFailed.clear()
}

/** The whole body of a note, front matter left out, keys masked, capped. */
function noteBody(text: string): string {
  const body = text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim() || text.trim()
  return maskKeys(body).slice(0, NOTE_TEXT_MAX)
}

/**
 * A clash offer's suggested fix: the session's or the cached answer when its texts match;
 * else, with `resolve`, one ask started in the background and `loading`; else none.
 */
async function resolutionFor(
  offerId: string,
  note: string,
  rule: string,
  deps: PaneModelDeps,
): Promise<PaneResolution | undefined> {
  if (deps.notes === undefined) return undefined
  const { fs, root } = deps.notes
  const key = `${offerId}:${sha256Hex(note)}:${sha256Hex(rule)}`
  const ready = (answer: ResolveAnswer): PaneResolution => ({ state: 'ready', ...answer })
  const known = resolvedNow.get(key)
  if (known !== undefined) return ready(known)
  const cached = await readResolution(fs, root, offerId, note, rule)
  if (cached !== undefined) return ready(cached)
  if (resolving.has(key)) return { state: 'loading' }
  const failed = resolveFailed.get(key)
  if (failed !== undefined) return { state: 'failed', reason: failed }
  if (deps.resolve === undefined) return undefined
  const { complete, onResolved, background } = deps.resolve
  const now = deps.now
  resolving.add(key)
  queueResolve(async () => {
    try {
      // A timed-out ask is tried once more before it counts as failed.
      let result = await resolveClash({ note, rule, complete })
      if (!result.ok && result.reason === 'timed out') result = await resolveClash({ note, rule, complete })
      if (result.ok) {
        const { ok: _ok, ...answer } = result
        resolvedNow.set(key, answer)
        try {
          await writeResolution(fs, root, offerId, note, rule, answer, now)
        } catch {
          // The answer stays for this session; the next one asks again.
        }
      } else {
        resolveFailed.set(key, result.reason)
      }
    } catch {
      resolveFailed.set(key, 'an error')
    } finally {
      resolving.delete(key)
      try {
        onResolved()
      } catch {
        // A redraw that fails is ignored.
      }
    }
  }, background)
  return { state: 'loading' }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** The time as the pane shows it (`21:22`), local, with the clock as a fallback. */
function hhmm(iso: string | undefined, fallback: Date): string {
  const date = iso === undefined ? fallback : new Date(iso)
  const when = Number.isNaN(date.getTime()) ? fallback : date
  return `${pad2(when.getHours())}:${pad2(when.getMinutes())}`
}

/** The full local date and time (`2026-12-06 21:22:05`), for an Activity row's details. */
function fullTime(iso: string | undefined, fallback: Date): string {
  const date = iso === undefined ? fallback : new Date(iso)
  const when = Number.isNaN(date.getTime()) ? fallback : date
  const day = `${when.getFullYear()}-${pad2(when.getMonth() + 1)}-${pad2(when.getDate())}`
  return `${day} ${pad2(when.getHours())}:${pad2(when.getMinutes())}:${pad2(when.getSeconds())}`
}

function fired(rule: Rule): number {
  return rule.stats.injected + rule.stats.denied
}

/**
 * A rule's block in an Activity row's details (step 8.21): its text in bold
 * beside `label`, its do-instead, then dim lines with why it came in, its
 * scope, whether it blocks or is added, how often it fired, and what it
 * listens for.
 */
function ruleDetails(rule: Rule, label = 'Rule', by: string[] = []): PaneDetail[] {
  const lines: PaneDetail[] = [{ label, text: rule.text, tone: 'bold' }]
  if (typeof rule.instead === 'string' && rule.instead.trim() !== '') {
    lines.push({ label: 'Do instead', text: rule.instead })
  }
  const n = fired(rule)
  const facts = [
    ...(by.length === 0 ? [] : [by.includes('every prompt') ? 'on every prompt' : `matched ${by.join(', ')}`]),
    rule.scope === 'project' ? `project ${rule.project ?? ''}`.trim() : 'yours, every project',
    rule.hard ? 'blocks a tool call that breaks it' : 'added to your prompt when it applies',
    `fired ${n} ${n === 1 ? 'time' : 'times'}`,
  ]
  lines.push({ label: '', text: facts.join(' · '), tone: 'dim' })
  const when = whenWords(rule.when)
  if (when !== undefined) lines.push({ label: '', text: `Listens for: ${when}`, tone: 'dim' })
  return lines
}

/** A blank row between blocks of an Activity row's details. */
const BLANK: PaneDetail = { text: '' }

/** The rule's words in the classifier's error line, never the key or a prompt. */
function errorWords(reason: string | undefined): string {
  if (reason === undefined || reason === '') return 'The classifier could not be reached'
  if (reason === 'network') return 'openrouter.ai did not answer'
  if (reason === 'no_endpoints') return 'OpenRouter has no endpoint that allows this request'
  if (reason === 'bad_json') return 'OpenRouter sent an answer that could not be read'
  if (reason === 'timeout') return 'The classifier timed out'
  if (reason.startsWith('http_')) return `OpenRouter answered ${reason.slice(5)}`
  return `The classifier failed (${reason})`
}

/** The command that sets the key, run in the user's own terminal. */
export function keyCommand(pluginRoot?: string): string {
  const root = (pluginRoot ?? '<plugin root>').replace(/\\/g, '/')
  return `powershell -NoProfile -ExecutionPolicy Bypass -File ${root}/scripts/cmem-key.ps1 set`
}

/**
 * A classifier error's cause in plain words and what to do, for its Activity
 * row's details. Never the key or a prompt.
 */
export function errorHelp(reason: string | undefined, pluginRoot?: string): string[] {
  const setKey = `${keyCommand(pluginRoot)} in your own terminal, not in the chat (pwsh -File on macOS or Linux), then Try again.`
  const help = (cause: string, todo: string) => [`Cause: ${cause}`, `What to do: ${todo}`]
  if (reason === 'no_key') return help('there is no OpenRouter key, so CMem cannot ask the classifier.', `run ${setKey}`)
  if (reason === 'http_401' || reason === 'http_403') return help('OpenRouter refused the key.', `set it again: run ${setKey}`)
  if (reason === 'http_402') return help('the OpenRouter account is out of credit.', 'add credit at openrouter.ai/settings/credits, then Try again.')
  if (reason === 'http_429') return help('too many requests went to OpenRouter at once.', 'nothing; CMem tries again with your next prompt.')
  if (reason === 'no_endpoints') {
    return help("no provider meets CMem's privacy settings for this model right now.", 'try again later.')
  }
  if (reason === 'timeout') return help('both models were slow to answer.', 'nothing to fix on your side; use Try again.')
  if (reason === 'network') return help('there was no connection to OpenRouter.', 'check the connection, then Try again.')
  if (reason === 'bad_json') return help('the model answered in a broken form.', 'Try again.')
  if (reason?.startsWith('http_') === true) {
    return help(`OpenRouter or its provider had a problem (${reason.slice(5)}).`, 'Try again; if it keeps failing, try later.')
  }
  return help('something went wrong while asking the classifier.', 'Try again.')
}

/** `when` in words, such as "Bash commands that mention npm". */
export function whenWords(when: RuleWhen | undefined): string | undefined {
  if (when === undefined) return undefined
  const tools = when.tools ?? []
  const words = when.words ?? []
  const raw = typeof when.match === 'string' && when.match.trim().length > 0 ? when.match : undefined
  // A pattern made from the words (`draftWhen`) is shown as the words.
  const pattern = raw !== undefined && raw === patternFromWords(words) ? words.join(', ') : raw

  let toolPart: string | undefined
  if (tools.length === 1 && tools[0] === 'Bash') toolPart = 'Bash commands'
  else if (tools.length > 0) toolPart = `${tools.join(' and ')} calls`

  // Step 8.17: the prompt part (its words, or every prompt) and the tool part, both when both are set.
  let promptPart: string | undefined
  if (when.always === true) promptPart = 'Every prompt'
  else if (words.length > 0) promptPart = `Prompts that mention ${words.join(', ')}`

  let callPart: string | undefined
  if (toolPart !== undefined) callPart = pattern === undefined ? toolPart : `${toolPart} that mention ${pattern}`
  else if (pattern !== undefined) callPart = `Tool calls that mention ${pattern}`

  const parts = [promptPart, callPart].filter((part): part is string => part !== undefined)
  return parts.length === 0 ? undefined : parts.join('; ')
}

/** True when a draft could be made hard: not already hard, with a tool or pattern. */
function canBeHard(offer: Offer): boolean {
  if (offer.draft.hard === true) return false
  return hasToolCondition(offer.draft.when)
}

/** The source line of a rule an offer updates or clashes with: "yours · fired 31". */
function sourceLine(rule: Rule): string {
  return `${rule.scope === 'user' ? 'yours' : 'this project'} · fired ${fired(rule)}`
}

/** The newest classifier event and its place in the log; the log is append order, so scan from the end. */
function newestClassifierEvent(events: PaneEventLine[]): { event: PaneEventLine; index: number } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (
      event?.type === 'offer_shown' ||
      event?.type === 'rule_repeated' ||
      event?.type === 'classify_timeout' ||
      event?.type === 'classify_error'
    ) {
      return { event, index: i }
    }
  }
  return undefined
}

/** An Activity row's key: the event's time and its place in the log, so two events in one second stay apart. */
function activityKey(event: PaneEventLine, index: number): string {
  return `${event.ts ?? ''}-${index}`
}

/** True when an error at `ts` came after the last answer, or there was none. */
function newerThanSuccess(ts: string | undefined, lastOk: number | undefined): boolean {
  if (lastOk === undefined) return true
  const at = ts === undefined ? Number.NaN : Date.parse(ts)
  return !Number.isNaN(at) && at > lastOk
}

/**
 * Draws the pane's data from injected dependencies: no engine, no store lock
 * and no key value. The four sections are built from active rules only, the
 * newest twenty events, and the offers still pending.
 */
export async function buildPaneModel(deps: PaneModelDeps): Promise<PaneModel> {
  const userRules = await deps.store.listRules({ scope: 'user' }, true)
  const projectRules =
    deps.project === undefined ? [] : await deps.store.listRules({ scope: 'project', project: deps.project }, true)
  const activeUser = userRules.filter(rule => rule.status !== 'retired')
  const activeProject = projectRules.filter(rule => rule.status !== 'retired')

  // Migrated or differs, before the offers are read, so a new clash shows now.
  let noteStates = new Map<string, NoteCheckState>()
  let clashRecords: Record<string, ClashRecord> = {}
  if (deps.notes !== undefined) {
    try {
      noteStates = await checkNotes([...activeUser, ...activeProject], deps.notes)
      clashRecords = await readClashes(deps.notes.fs, deps.notes.root)
    } catch {
      // The pane still draws when a note or the review's files cannot be read.
    }
  }
  const offers = await deps.store.listOffers()

  const found = newestClassifierEvent(deps.events)
  const newest = found?.event
  let classifier: ClassifierState = 'on'
  let lastError: { text: string; time: string; key: string } | null = null
  let errorIndex: number | undefined
  if (deps.settings.classifier === 'off') classifier = 'off'
  else if (deps.captureRunning === true) classifier = 'listening'
  else if (
    (newest?.type === 'classify_timeout' || newest?.type === 'classify_error') &&
    newerThanSuccess(newest.ts, deps.lastClassifyOk)
  ) {
    classifier = 'error'
    const words =
      newest.type === 'classify_timeout' ? 'The classifier timed out' : errorWords(newest.reason)
    errorIndex = found?.index ?? 0
    lastError = { text: `${words}.`, time: hhmm(newest.ts, deps.now), key: activityKey(newest, errorIndex) }
  }

  const userById = new Map(userRules.map(rule => [rule.id, rule]))
  const projectById = new Map(projectRules.map(rule => [rule.id, rule]))
  const offerById = new Map(offers.map(offer => [offer.id, offer]))
  const overrides = deps.scopeOverrides ?? {}
  const previews = deps.hardPreviews ?? {}

  /** The rule an offer names, in this session's files or its capture-time project's. */
  const findNamed = async (id: string, captureProject?: string): Promise<Rule | undefined> => {
    const found = userById.get(id) ?? projectById.get(id)
    if (found !== undefined) return found
    if (captureProject === undefined || captureProject === deps.project) return undefined
    const other = await deps.store.listRules({ scope: 'project', project: captureProject }, true)
    return other.find(rule => rule.id === id)
  }

  const paneOffers: PaneOffer[] = []
  for (const offer of offers) {
    const scope = overrides[offer.id] ?? offer.draft.scope ?? 'user'
    const captured = offer.project ?? offer.draft.project
    const item: PaneOffer = { id: offer.id, kind: offer.kind, text: offer.draft.text, scope, canBeHard: canBeHard(offer) }
    if (captured !== undefined) item.project = captured
    const when = whenWords(offer.draft.when)
    if (when !== undefined) item.when = when
    const preview = previews[offer.id]
    if (preview !== undefined) item.hardPreview = preview
    // An offer made from an auto-memory note, told apart in the list from one heard in a prompt.
    if (offer.note) item.fromNote = shownNotePath(offer.note)
    if (offer.contradicts === true) item.contradicts = true
    if (offer.covered === 'claude-md' || offer.covered === 'memory') item.covered = offer.covered
    if ((offer.kind === 'update' || offer.kind === 'clash') && offer.updates !== null) {
      const old = await findNamed(offer.updates, captured)
      if (old !== undefined) item.old = { text: old.text, source: sourceLine(old) }
    }
    if (offer.kind === 'clash' && offer.note) {
      // The whole note, so the clashing part can be seen; the excerpt when it cannot be read.
      let noteText = offer.excerpt
      if (deps.notes !== undefined) {
        try {
          // A note shown before is not read again until the note check runs again (step 8.19).
          const texts = deps.notes.memo?.texts
          let raw = texts?.get(offer.note)
          if (raw === undefined) {
            raw = await deps.notes.fs.read(offer.note)
            texts?.set(offer.note, raw)
          }
          noteText = noteBody(raw) || offer.excerpt
        } catch {
          noteText = offer.excerpt
        }
      }
      item.note = { path: shownNotePath(offer.note), text: noteText }
      if (offer.updates === null) {
        item.noRule = true
      } else if (item.old !== undefined) {
        // A clash with a rule: Claude's suggested fix (step 8.16), asked once.
        const resolution = await resolutionFor(offer.id, noteText, item.old.text, deps)
        if (resolution !== undefined) item.resolution = resolution
      }
      // Two notes that clash, with no rule from the other: the other note sits in the rule's place.
      const other = clashRecords[offer.id]?.other
      if (item.old === undefined && other !== undefined) {
        item.old = { text: other.text, source: shownNotePath(other.path) }
      }
    }
    paneOffers.push(item)
  }

  // Proven, clash and removed on top of migrated or differs (step 8.1).
  let statuses = new Map<string, NoteStatus>()
  if (deps.notes !== undefined) {
    try {
      statuses = await noteStatuses([...activeUser, ...activeProject], {
        noteStates,
        offers,
        fs: deps.notes.fs,
        root: deps.notes.root,
        ...(deps.cmemOnlyFile === undefined ? {} : { onlyRoot: deps.cmemOnlyFile.root }),
        events: deps.events,
      })
    } catch {
      // Without proof the rules still draw, as migrated or differs.
    }
  }

  const paneRules: PaneRule[] = [...activeUser, ...activeProject].map(rule => {
    const paneRule: PaneRule = { id: rule.id, group: rule.scope, hard: rule.hard, text: rule.text, fired: fired(rule) }
    const status = statuses.get(rule.id)
    const state = noteStates.get(rule.id)
    if (status !== undefined) {
      const { clash: _clash, ...shown } = status
      paneRule.note = shown
    } else if (state !== undefined) paneRule.note = { state }
    return paneRule
  })

  const rulesById = new Map([...userRules, ...projectRules].map(rule => [rule.id, rule]))
  const activity: PaneActivity[] = []
  // Step 8.17: each chat's label is its project folder and the time of its first loaded event.
  const chatStart = new Map<string, PaneEventLine>()
  for (const event of deps.events) {
    if (typeof event.session === 'string' && event.session !== '' && !chatStart.has(event.session)) {
      chatStart.set(event.session, event)
    }
  }
  const chatOf = (event: PaneEventLine): PaneActivityChat => {
    const session = typeof event.session === 'string' && event.session !== '' ? event.session : undefined
    if (session === undefined) return { label: 'earlier chat', current: false }
    if (deps.sessionId !== undefined && session === deps.sessionId) return { label: 'this chat', current: true }
    const start = chatStart.get(session) ?? event
    const folder = typeof start.project === 'string' && start.project !== '' ? start.project : 'chat'
    return { label: `${folder} ${hhmm(start.ts, deps.now)}`, current: false }
  }
  // This chat shows only the current session's lines; without a session id there is nothing to tell apart.
  const scope: ActivityScope = deps.activityScope === 'all' ? 'all' : 'this'
  const inThisChat = (event: PaneEventLine): boolean => deps.sessionId === undefined || event.session === deps.sessionId
  const thisChatCount = deps.events.filter(inThisChat).length
  // The key holds the event's place in the log, so two events in one second stay apart.
  const shown: number[] = []
  for (let i = deps.events.length - 1; i >= 0 && shown.length < ACTIVITY_ROWS; i--) {
    if (scope === 'all' || inThisChat(deps.events[i] as PaneEventLine)) shown.push(i)
  }
  // The error the header opens keeps its row, even when it is older than the rows shown or from another chat.
  if (errorIndex !== undefined && !shown.includes(errorIndex)) {
    shown.push(errorIndex)
    shown.sort((a, b) => b - a)
  }
  for (const index of shown) addRow(deps.events[index] as PaneEventLine, index)

  function addRow(event: PaneEventLine, index: number): void {
    const time = hhmm(event.ts, deps.now)
    const key = activityKey(event, index)
    const at = fullTime(event.ts, deps.now)
    const chat = chatOf(event)
    // Step 8.21: every detail line has a label; the first says when and in which chat.
    const when: PaneDetail = { label: 'When', text: `${at} · ${chat.label}` }
    const push = (verb: PaneActivity['verb'], text: string, more: PaneDetail[] = [], help?: string[]): void => {
      activity.push({ key, time, verb, text, details: [when, ...more], chat, ...(help === undefined ? {} : { help }) })
    }
    const line = (label: string, text: string, tone?: PaneDetail['tone']): PaneDetail =>
      tone === undefined ? { label, text } : { label, text, tone }
    // A classifier error's details: what happened, the cause in plain words, and what to do.
    const missed = (reason: string | undefined, detail: string | undefined): string[] => [
      ...(detail === undefined || detail === '' ? [] : [`What happened: ${detail}`]),
      ...errorHelp(reason, deps.pluginRoot),
    ]
    // The prompt an offer was heard in (step 8.14); an offer from a note has its own Note line.
    const heardIn = (offer: { excerpt?: string; note?: string } | undefined): PaneDetail[] => {
      if (offer === undefined || offer.note || typeof offer.excerpt !== 'string') return []
      const excerpt = maskKeys(offer.excerpt).replace(/\s+/g, ' ').trim()
      return excerpt === '' ? [] : [line('Heard in', `"${excerpt}"`)]
    }
    if (event.type === 'rule_denied') {
      const rule = rulesById.get(event.ruleId)
      if (rule !== undefined) {
        // Step 8.14: what was refused; older events hold neither.
        const tool = typeof event.tool === 'string' && event.tool !== '' ? event.tool : undefined
        const more: PaneDetail[] = [line('Trigger', tool === undefined ? "Claude's tool call" : `Claude's tool call: ${tool}`)]
        if (typeof event.command === 'string' && event.command !== '') {
          more.push(line('Command', maskKeys(event.command).slice(0, 120)))
        }
        more.push(line('CMem did', 'refused the call'), line('Told Claude', denyText(rule)), BLANK, ...ruleDetails(rule))
        push('refused', rule.text, more)
      }
    } else if (event.type === 'rule_injected') {
      const n = event.ruleIds.length
      const rules = event.ruleIds.map(id => rulesById.get(id)).filter((rule): rule is Rule => rule !== undefined)
      const words = Array.isArray(event.words)
        ? event.words.filter((word): word is string => typeof word === 'string' && word !== '').map(word => maskKeys(word))
        : []
      // Step 8.17: why each rule came in, on the row and in the details: its own matched words, or every prompt.
      const lower = new Set(words.map(word => word.toLowerCase()))
      const broughtBy = (rule: Rule): string[] => {
        const own = (rule.when?.words ?? []).filter(word => typeof word === 'string' && lower.has(word.toLowerCase()))
        if (own.length > 0) return own
        return rule.when?.always === true ? ['every prompt'] : []
      }
      const why = rules.map(rule => ({ rule, by: broughtBy(rule) }))
      const everyPrompt = why.some(item => item.by.includes('every prompt'))
      const reasons = [
        ...(words.length > 0 ? [`matched: ${words.join(', ')}`] : []),
        ...(everyPrompt ? ['every prompt'] : []),
      ]
      const count = `${n} ${n === 1 ? 'rule' : 'rules'}`
      // Step 8.21: what triggered, the prompt it heard (newer events only), what matched and what CMem added.
      const prompt = typeof event.prompt === 'string' ? maskKeys(event.prompt).replace(/\s+/g, ' ').trim() : ''
      const more: PaneDetail[] = [line('Trigger', 'your prompt')]
      if (prompt !== '') more.push(line('Prompt', `"${prompt}"`))
      if (reasons.length > 0) more.push(line('Matched', [words.join(', '), everyPrompt ? 'every prompt' : ''].filter(part => part !== '').join(' · ')))
      more.push(line('CMem did', `added ${count} to your prompt under "${HEADING}"`))
      why.forEach(({ rule, by }, i) => {
        more.push(BLANK, ...ruleDetails(rule, why.length === 1 ? 'Rule' : `Rule ${i + 1}`, by))
      })
      push('added', reasons.length > 0 ? `${count} · ${reasons.join(' · ')}` : `${count} to your prompt`, more)
    } else if (event.type === 'offer_shown') {
      const offer = event.offerId === undefined ? undefined : offerById.get(event.offerId)
      if (offer !== undefined) {
        const more: PaneDetail[] = [line('Trigger', offer.note ? 'a memory note' : 'your prompt'), ...heardIn(offer)]
        if (offer.note) more.push(line('Note', offer.note))
        more.push(line('CMem did', 'offered to save a rule'), line('Offer', offer.draft.text, 'bold'))
        push('offered', offer.draft.text, more)
      }
    } else if (event.type === 'offer_accepted') {
      const rule = event.ruleId === undefined ? undefined : rulesById.get(event.ruleId)
      const offer = event.offerId === undefined ? undefined : offerById.get(event.offerId)
      const text = rule?.text ?? offer?.draft.text
      if (text !== undefined) {
        const note = offer?.note ?? rule?.sourceRef
        const more: PaneDetail[] = [line('Trigger', note ? 'a memory note' : 'your prompt'), ...heardIn(offer)]
        if (note) more.push(line('Note', note))
        more.push(line('Offer', offer?.draft.text ?? text))
        more.push(line('CMem did', event.ruleId === undefined ? 'saved it as a rule' : `saved it as rule ${event.ruleId}`))
        if (rule !== undefined) more.push(BLANK, ...ruleDetails(rule))
        push('saved', text, more)
      }
    } else if (event.type === 'rule_edited') {
      // Step 8.7: the event holds the id only; the text comes from the store.
      const rule = rulesById.get(event.ruleId)
      if (rule !== undefined) push('edited', rule.text, [line('CMem did', 'saved your edit'), BLANK, ...ruleDetails(rule)])
    } else if (event.type === 'rule_retired') {
      const rule = rulesById.get(event.ruleId)
      if (rule !== undefined) {
        push('retired', rule.text, [line('CMem did', 'retired the rule; it no longer applies'), BLANK, ...ruleDetails(rule)])
      }
    } else if (event.type === 'classify_timeout') {
      // The view adds "Nothing was blocked." and keeps it when the line is cut.
      push('missed', 'The classifier timed out.', [line('Reason', 'timeout')], missed('timeout', event.detail))
    } else if (event.type === 'classify_error') {
      push(
        'missed',
        `${errorWords(event.reason)}.`,
        [line('Reason', event.reason ?? 'unknown')],
        missed(event.reason, event.detail),
      )
    } else if (event.type === 'guard_error') {
      push('missed', 'The guard could not check a call.', [line('Reason', event.reason)])
    } else if (event.type === 'review_batch') {
      // The auto-memory review (step 5.1): counts only, never a note's text.
      const stopped = event.stopped === undefined ? '' : ' Stopped.'
      const more: PaneDetail[] = [
        line('Trigger', 'the memory note review'),
        line('Stage', `${event.stage}, batch ${event.batch}`),
        line('Result', `${event.done} done, ${event.skipped} skipped, ${event.failed} failed`),
      ]
      if (event.stopped !== undefined) more.push(line('Stopped', String(event.stopped)))
      push(
        event.failed > 0 ? 'missed' : 'offered',
        `Note review ${event.stage}, batch ${event.batch}: ${event.done} done, ${event.skipped} skipped, ${event.failed} failed.${stopped}`,
        more,
      )
    }
  }

  const model: PaneModel = {
    status: {
      keySet: deps.key.status === 'set',
      classifier,
      shadow: deps.settings.shadow,
      yours: activeUser.length,
      thisProject: activeProject.length,
      ...(deps.projectName === undefined ? {} : { projectName: deps.projectName }),
      review: null,
      lastError,
    },
    offers: paneOffers,
    rules: paneRules,
    activity,
    activityScope: { scope, thisChat: thisChatCount, allChats: deps.events.length },
    firstRun: deps.firstRun ?? null,
  }
  if (deps.notes !== undefined) {
    try {
      const skipped = { tool: 0, once: 0, covered: 0, outdated: 0 }
      for (const item of await readManifest(deps.notes.fs, deps.notes.root)) {
        if (item.result !== undefined && item.result in skipped) skipped[item.result as keyof typeof skipped]++
      }
      if (skipped.tool + skipped.once + skipped.covered + skipped.outdated > 0) model.status.reviewSkipped = skipped
    } catch {
      // No counts when the manifest cannot be read.
    }
  }
  if (deps.cmemOnlyFile !== undefined) {
    const file = await readCmemOnly(deps.cmemOnlyFile.fs, deps.cmemOnlyFile.root)
    model.status.cmemOnly = cmemOnlyStatus(file, deps.now)
    model.cmemOnly = { confirm: deps.cmemOnlyAsk ?? null, notice: deps.cmemOnlyNotice ?? null }
  }
  if (deps.noteAsk || deps.noteNotice) model.notes = { confirm: deps.noteAsk ?? null, notice: deps.noteNotice ?? null }
  if (deps.toolNotice) model.toolNotice = deps.toolNotice
  if (deps.busy) model.status.busy = deps.busy
  if (deps.clashResult) {
    // The rule's text as it is now, so an edit shows; a rule retired or gone takes the result away.
    const left = deps.clashResult
    const rule = await findNamed(left.ruleId, left.project)
    if (rule !== undefined && rule.status !== 'retired') {
      model.clashResult = { choice: left.choice, ruleId: left.ruleId, text: rule.text } satisfies PaneClashResult
    }
  }
  // Step 8.24: rules that listen for a common word, with tighter words worked out locally.
  const keptFiles = deps.broadKept ?? deps.notes
  const kept = keptFiles === undefined ? {} : await readBroadKept(keptFiles.fs, keptFiles.root)
  const broad = broadRules([...activeUser, ...activeProject], deps.events, kept, deps.now)
  if (broad.length > 0) model.broad = broad
  return model
}

function cut(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** A recorded call as one line: the tool name and its command or path. */
function callLabel(call: ToolCall): string {
  const input = typeof call.input === 'string' ? call.input : undefined
  return input === undefined ? call.tool : `${call.tool}: ${input}`
}

/** The offer's draft as the active rule `matchTool` is run against. */
function draftRule(offer: Offer, scope: RuleScope, project?: string): Rule {
  const rule: Rule = {
    id: `draft-${offer.id}`,
    scope,
    text: offer.draft.text,
    hard: true,
    source: SOURCE,
    supersedes: null,
    status: 'active',
    created: '',
    updated: '',
    stats: { injected: 0, denied: 0, lastFired: null },
  }
  if (project !== undefined) rule.project = project
  if (offer.draft.when !== undefined) rule.when = offer.draft.when
  if (offer.draft.instead !== undefined) rule.instead = offer.draft.instead
  return rule
}

/** The store calls `paneHandlers` makes. */
export type PaneActionStore = Pick<
  Store,
  'listOffers' | 'addRule' | 'removeOffer' | 'listRules' | 'updateRule' | 'retireRule'
>

/** The first-run offer's review (step 5.2): the job's runner and where its state lives. */
export type FirstRunDeps = {
  /** Runs one review stage with the same deps `/cmem-review` uses. */
  review: (stage: Stage, flags: ReviewFlags) => Promise<ReviewSummary>
  /** The store's file system, for the manifest and `review/first-run.json`. */
  fs: Pick<FileSystem, 'read' | 'write' | 'exists'>
  /** The store root, `<home>/.claude/cmem`. */
  root: string
  /** The clock, in epoch milliseconds. */
  now: () => number
}

export type PaneActionDeps = {
  store: PaneActionStore
  /** Writes one pane event to `events.jsonl`. */
  log: (event: PaneEvent) => Promise<void>
  /** This session's project key, for its rules. */
  project?: string
  /** The session's last tool calls, newest last, for Make hard's dry match. */
  recentCalls?: () => ToolCall[]
  /** When set, the first-run card's Review and Not now act; without it they do nothing. */
  firstRun?: FirstRunDeps
  /** When set, the CMem-only line's buttons act; without it they do nothing. */
  cmemOnly?: CmemOnlyDeps
  /** When set, Remove note, Remove all proven and Restore act; without it they do nothing. */
  notes?: NoteRemoveDeps
  /** Try again: reruns capture on the prompt the classifier last missed; without it the button does nothing. */
  tryAgain?: () => void | Promise<void>
  /** Ask Claude to change a rule while editing: `$.model.complete` in the hook; without it Ask fails with a reason. */
  complete?: ImproveComplete
  /** Where Keep writes `broad-kept.json` (step 8.24); without it, `notes`' files; without either, Keep does nothing. */
  broadKept?: BroadKeptFiles
}

/** What Remove note and Restore need: the check, the files and the trial. */
export type NoteRemoveDeps = {
  /** The same deps the pane's note check uses. */
  check: NoteCheckDeps
  /** The file system that may delete one note file. */
  fs: RemoveFs
  /** The store root, `<home>/.claude/cmem`. */
  root: string
  /** Where `cmem-only.json` is. */
  onlyRoot: string
  /** Every line of `events.jsonl`, read at press time. */
  readEvents: () => Promise<ProofEvent[]>
  now: () => Date
}

/** The CMem-only line's script runner, and where `cmem-only.json` is read from. */
export type CmemOnlyDeps = {
  /** Runs `scripts/cmem-only.mjs` with these args; a test hands in a fake. */
  run: (args: string[]) => Promise<RunResult>
  fs: Pick<FileSystem, 'read' | 'exists'>
  /** The store root, `<home>/.claude/cmem`. */
  root: string
}

/** The script's failure line in the pane's words: `CMem-only failed: <file and reason>; nothing was switched`. */
export function cmemOnlyFailure(result: RunResult): string {
  const lines = `${result.stdout}\n${result.stderr ?? ''}`.split(/\r?\n/).map(line => line.trim())
  const line = lines.find(l => l.startsWith('CMem-only failed:')) ?? lines.find(l => l.length > 0) ?? ''
  const reason = maskKeys(line.replace(/^CMem-only failed:\s*/, '').replace(/\.?\s*Nothing was (switched|changed)\.?$/, ''))
  return `CMem-only failed: ${cut(reason || `exit ${result.exitCode}`, 200)}; nothing was switched`
}

/** How many notes the first press of Review classifies before it pauses for approval. */
export const FIRST_RUN_BATCH = 25

/**
 * Runs a button's action; a failure shows a toast instead of escaping. It
 * gives false when the action threw or said it did not finish, else true.
 */
async function guarded($: EngineInterface, action: () => Promise<void | boolean>): Promise<boolean> {
  try {
    return (await action()) !== false
  } catch {
    try {
      await $.ui.toast('CMem could not do that; please try again.')
    } catch {
      // Nothing more to tell; never throw out of a button.
    }
    return false
  }
}

/**
 * Offers with an action running, by offer id. It lives at module level because
 * the handlers are made afresh on every render, and a second press on Save,
 * Dismiss or Keep old while the first runs must do nothing.
 */
const offersBusy = new Set<string>()

/** Runs one offer action at a time per offer; a press while one runs gives false. */
async function oneAtATime(id: string, action: () => Promise<void | boolean>): Promise<void | boolean> {
  if (offersBusy.has(id)) return false
  offersBusy.add(id)
  try {
    return await action()
  } finally {
    offersBusy.delete(id)
  }
}

/**
 * The note handlers' queue (Remove note, Remove anyway, Remove all proven,
 * Restore, Retire). Module level for the same reason as `offersBusy`; a press
 * while one runs waits its turn, so two never touch a note or MEMORY.md at once.
 */
let notesQueue: Promise<unknown> = Promise.resolve()

/** Runs note actions one after another, in the order pressed. */
function oneNoteAtATime<T>(action: () => Promise<T>): Promise<T> {
  const run = notesQueue.then(action, action)
  notesQueue = run.catch(() => undefined)
  return run
}

/** The id a saved offer's rule gets, so a retried Save finds the rule it made. */
export function ruleIdFor(offerId: string): string {
  return `r-${offerId}`
}

/** What a person sees when they save a rule with no text. */
export const EMPTY_TEXT_TOAST = 'A rule needs some text.'

/** Use or Save words left a rule with nothing to fire on (step 8.24). */
export const EMPTY_WORDS_TOAST = 'A rule needs at least one trigger word.'

function scopeOf(offer: Offer, overrides: Record<string, RuleScope>): RuleScope {
  return overrides[offer.id] ?? offer.draft.scope ?? 'user'
}

/**
 * The handlers behind every button. Each takes an id, reads the offer or rule
 * afresh, writes through the store, logs the pane events the plan names and
 * redraws. A note clash's actions change the rule or the offer, never the note.
 */
export function paneHandlers($: EngineInterface, deps: PaneActionDeps): PaneHandlers {
  const offerById = async (id: string): Promise<Offer | undefined> =>
    (await deps.store.listOffers()).find(offer => offer.id === id)

  /** Clears an offer's own state after it leaves the list. */
  const forget = async (id: string): Promise<void> => {
    await update($, scopes, map => {
      const next = { ...map }
      delete next[id]
      return next
    })
    await update($, hardPreviews, map => {
      const next = { ...map }
      delete next[id]
      return next
    })
  }

  const toast = async (text: string): Promise<void> => {
    await $.ui.toast(text)
  }

  const redraw = async (): Promise<void> => {
    await $.ui.invalidate('ui.render')
  }

  /** The log and redraw after a write that worked; their failure is not the person's. */
  const settle = async (event: PaneEvent): Promise<void> => {
    try {
      await deps.log(event)
    } catch {
      // The write stands; a missing event line is not worth an error toast.
    }
    try {
      await redraw()
    } catch {
      // The next render shows the change.
    }
  }

  type SaveOptions = {
    /** Save the rule as hard, whatever the draft says (Save as hard). */
    hard?: boolean
    /** Add the new rule without retiring the one an update names (Keep both). */
    keep?: boolean
    /** The text to save instead of the draft's (Edit). */
    text?: string
    /** The note's hash, when a note clash was settled, so the note check reads it as migrated. */
    noteHash?: string
  }

  /**
   * Saves the offer under the scope flipped last (read afresh, not the one
   * drawn) and the project the offer was captured in, never the current
   * session's. An update retires its old rule where that rule lives, unless
   * Keep both was chosen; if the old rule is gone, nothing is saved and the
   * offer stays.
   */
  const save = async (id: string, options: SaveOptions = {}): Promise<boolean> => {
    const text = options.text
    if (text !== undefined && text.trim() === '') {
      await toast(EMPTY_TEXT_TOAST)
      return false
    }
    const offer = await offerById(id)
    if (offer === undefined) {
      await toast('That offer is no longer here.')
      return false
    }
    const scope = scopeOf(offer, (await read($, scopes)) ?? {})
    const captured = offer.project ?? offer.draft.project
    const project = scope === 'project' ? captured : undefined
    if (scope === 'project' && project === undefined) {
      await toast('No project key, so the rule was not saved.')
      return false
    }

    // A retried Save finds the rule the first try wrote and only removes the offer.
    const ruleId = ruleIdFor(id)
    const target = project === undefined ? { scope: 'user' as const } : { scope: 'project' as const, project }
    const already = (await deps.store.listRules(target, true)).some(rule => rule.id === ruleId)

    if (!already) {
      // Replace retires the rule an update or a clash names; Keep both does not.
      const replace = (offer.kind === 'update' || offer.kind === 'clash') && offer.updates !== null && options.keep !== true
      try {
        await deps.store.addRule({
          id: ruleId,
          scope,
          ...(project === undefined ? {} : { project }),
          text: text === undefined ? offer.draft.text : text.trim(),
          ...(offer.draft.when === undefined ? {} : { when: offer.draft.when }),
          hard: options.hard ?? offer.draft.hard,
          ...(offer.draft.instead === undefined ? {} : { instead: offer.draft.instead }),
          // A note offer (step 5.1's review) saves as auto-memory with its note path.
          ...(offer.note ? { source: 'auto-memory' as const, sourceRef: offer.note } : { source: SOURCE }),
          ...(options.noteHash === undefined ? {} : { noteHash: options.noteHash }),
          ...(replace ? { supersedes: offer.updates } : {}),
          ...(captured === undefined ? {} : { supersedesProject: captured }),
        })
      } catch (error) {
        if (!(error instanceof RuleNotFoundError)) throw error
        await toast('The rule this offer updates is gone, so the offer was not saved.')
        return false
      }
    }
    await deps.store.removeOffer(id)
    await forget(id)
    await settle({ type: 'offer_accepted', offerId: id, ruleId })
    return true
  }

  /**
   * Keep both: adds the new rule beside the old one. On a note clash that names
   * no rule there is nothing to add beside, so the offer goes and nothing changes.
   */
  const keepBoth = async (id: string): Promise<boolean> => {
    const offer = await offerById(id)
    if (offer !== undefined && offer.kind === 'clash' && offer.note != null && offer.updates === null) {
      await dismiss(id, 'offer_dismissed')
      return true
    }
    return save(id, { keep: true })
  }

  /** Removes a dismissed or kept-old offer and logs why it went. */
  const dismiss = async (id: string, type: PaneEvent['type']): Promise<void> => {
    await deps.store.removeOffer(id)
    await forget(id)
    if (type === 'offer_not_rule') await deps.log({ type: 'offer_not_rule', offerId: id })
    else await deps.log({ type: 'offer_dismissed', offerId: id })
    await redraw()
  }

  const changeScope = async (id: string, scope: RuleScope): Promise<void> => {
    await update($, scopes, map => ({ ...map, [id]: scope }))
    await redraw()
  }

  /**
   * The dry match: runs the draft as an active rule against the session's last
   * tool calls in its scope and project, and keeps the count and up to three
   * matching calls for the pane. Nothing is saved.
   */
  const previewHard = async (id: string): Promise<void> => {
    const offer = await offerById(id)
    if (offer === undefined) return
    const scope = scopeOf(offer, (await read($, scopes)) ?? {})
    const captured = offer.project ?? offer.draft.project
    const project = scope === 'project' ? captured : undefined
    const calls = deps.recentCalls?.() ?? []
    const rule = draftRule(offer, scope, project)
    const matched = calls.filter(call => matchTool([rule], call, project).length > 0)
    const preview: PaneHardPreview = {
      total: calls.length,
      count: matched.length,
      calls: matched.slice(0, 3).map(call => cut(callLabel(call))),
    }
    await update($, hardPreviews, map => ({ ...map, [id]: preview }))
    await redraw()
  }

  /** The rule an id names, in the user file or this project's, with its query. */
  const ruleWithQuery = async (id: string): Promise<Rule | undefined> => {
    const user = await deps.store.listRules({ scope: 'user' }, true)
    const inUser = user.find(rule => rule.id === id)
    if (inUser !== undefined) return inUser
    if (deps.project === undefined) return undefined
    const project = await deps.store.listRules({ scope: 'project', project: deps.project }, true)
    return project.find(rule => rule.id === id)
  }

  /** The store query for a rule: the user file, or its project's file. */
  const queryOf = (rule: Rule) =>
    rule.scope === 'project' && rule.project !== undefined
      ? { scope: 'project' as const, project: rule.project }
      : { scope: 'user' as const }

  /** A rule change in its own scope and project, then a redraw. */
  const updateRule = async (id: string, patch: { text?: string; hard?: boolean }): Promise<boolean> => {
    if (patch.text !== undefined && patch.text.trim() === '') {
      await toast(EMPTY_TEXT_TOAST)
      return false
    }
    const rule = await ruleWithQuery(id)
    if (rule === undefined) return false
    const next = patch.text === undefined ? patch : { ...patch, text: patch.text.trim() }
    const updated = await deps.store.updateRule(queryOf(rule), id, next)
    if (updated === undefined) {
      await redraw()
      return false
    }
    // Step 8.7: the id and what changed, never the text.
    await settle({ type: 'rule_edited', ruleId: id, change: 'text' })
    return true
  }

  /**
   * Step 8.24: a rule's new trigger words. The pattern follows when it was made
   * from the old words; an empty list is refused when nothing else would fire it.
   */
  const setWords = async (id: string, words: string[]): Promise<boolean> => {
    const rule = await ruleWithQuery(id)
    if (rule === undefined) return false
    const when: RuleWhen = { ...(rule.when ?? {}) }
    const oldWords = when.words ?? []
    const matchFromWords = when.match !== undefined && oldWords.length > 0 && when.match === patternFromWords(oldWords)
    if (words.length === 0) {
      // A pattern made from the words would go with them, so that is refused too:
      // a hard rule on Bash would then refuse every call.
      const otherTrigger =
        (when.tools ?? []).length > 0 || when.always === true || (when.match ?? '').trim() !== ''
      if (matchFromWords || !otherTrigger) {
        await toast(EMPTY_WORDS_TOAST)
        return false
      }
      delete when.words
    } else {
      when.words = words
      if (matchFromWords) when.match = patternFromWords(words)
    }
    const updated = await deps.store.updateRule(queryOf(rule), id, { when })
    if (updated === undefined) {
      await redraw()
      return false
    }
    // The id and what changed, never the words.
    await settle({ type: 'rule_edited', ruleId: id, change: 'words' })
    return true
  }

  const keepBroad = async (id: string, word: string): Promise<void> => {
    const files = deps.broadKept ?? deps.notes
    if (files === undefined) return
    await keepBroadWord(files.fs, files.root, id, word)
    await redraw()
  }

  /** True when `removed/` holds this rule's note, so Restore must stay on show. */
  const noteIsRemoved = async (rule: Rule): Promise<boolean> => {
    const dep = deps.notes
    if (dep === undefined || rule.source !== 'auto-memory' || !rule.sourceRef) return false
    return (await readRemoved(dep.fs, dep.root, rule.sourceRef))?.path === rule.sourceRef
  }

  const retireRule = async (id: string): Promise<void> => {
    const rule = await ruleWithQuery(id)
    if (rule === undefined) return
    // Retiring would hide Restore for good: the note comes back first.
    if (await noteIsRemoved(rule)) {
      await toast('Its note was removed. Restore the note first, then retire the rule.')
      return
    }
    const retired = await deps.store.retireRule(queryOf(rule), id)
    if (retired === undefined) {
      await redraw()
      return
    }
    await settle({ type: 'rule_retired', ruleId: id })
  }

  const noop = async (): Promise<void> => {}

  /** A clash offer and the rule it names, looked for in the user file and the offer's project. */
  const clashRule = async (id: string): Promise<{ offer: Offer; rule: Rule } | undefined> => {
    const offer = await offerById(id)
    if (offer === undefined || offer.kind !== 'clash' || offer.updates === null) {
      await toast('That offer is no longer here.')
      return undefined
    }
    const ruleId = offer.updates
    const user = await deps.store.listRules({ scope: 'user' }, true)
    let rule = user.find(r => r.id === ruleId)
    const project = offer.project ?? offer.draft.project ?? deps.project
    if (rule === undefined && project !== undefined) {
      rule = (await deps.store.listRules({ scope: 'project', project }, true)).find(r => r.id === ruleId)
    }
    if (rule === undefined || rule.status === 'retired') {
      await toast('The rule this offer names is gone.')
      return undefined
    }
    return { offer, rule }
  }

  /**
   * The note's hash as it is now, read at press time; undefined when the offer
   * has no note or the note cannot be read, so the rule is saved without one.
   */
  const noteHashOf = async (offer: Offer | undefined): Promise<string | undefined> => {
    const fs = deps.notes?.check.fs
    if (offer === undefined || !offer.note || fs === undefined) return undefined
    try {
      return sha256Hex(await fs.read(offer.note))
    } catch {
      return undefined
    }
  }

  /**
   * Note clash, Both apply: the note's rule is added beside the old one. When
   * the old rule came from this same note it is marked settled for this version
   * too, so the note check does not flag it again.
   */
  const bothApply = async (id: string): Promise<boolean> => {
    const offer = await offerById(id)
    const noteHash = await noteHashOf(offer)
    const old = offer?.updates ? await ruleWithQuery(offer.updates) : undefined
    const saved = await save(id, { keep: true, ...(noteHash === undefined ? {} : { noteHash }) })
    if (saved && old !== undefined && noteHash !== undefined && offer?.note && old.sourceRef === offer.note) {
      await deps.store.updateRule(queryOf(old), old.id, { noteHash })
    }
    if (saved) await leaveSaved('both', id, offer)
    return saved
  }

  /**
   * Holds the rule a clash choice left, for the pane to show with Edit and
   * Done (step 8.14), and redraws. In memory only.
   */
  const leaveResult = async (choice: ClashChoice, ruleId: string, project: string | undefined): Promise<void> => {
    await update($, clashResult, () => ({ choice, ruleId, ...(project === undefined ? {} : { project }) }))
    await redraw()
  }

  /** The rule a save from this offer wrote: its id, under the project the offer was captured in. */
  const leaveSaved = async (choice: ClashChoice, id: string, offer: Offer | undefined): Promise<void> =>
    leaveResult(choice, ruleIdFor(id), offer?.project ?? offer?.draft.project)

  /** Note clash, Use the note: the note's rule replaces the old one. */
  const useNote = async (id: string): Promise<boolean> => {
    const offer = await offerById(id)
    const noteHash = await noteHashOf(offer)
    const saved = await save(id, noteHash === undefined ? {} : { noteHash })
    if (saved) await leaveSaved('note', id, offer)
    return saved
  }

  /** Note clash, Merge: one rule with the person's text replaces the old one; the note stays. */
  const merge = async (id: string, text: string): Promise<boolean> => {
    if (text.trim() === '') {
      await toast(EMPTY_TEXT_TOAST)
      return false
    }
    const offer = await offerById(id)
    const noteHash = await noteHashOf(offer)
    const saved = await save(id, { text, ...(noteHash === undefined ? {} : { noteHash }) })
    if (saved) await leaveSaved('merge', id, offer)
    return saved
  }

  /** What Keep the rule says when the rule already stands for another note. */
  const LINKED_ELSEWHERE = 'This rule is already linked to another note; the note stays as it is.'

  /**
   * Note clash, Keep the rule: the rule stays as it is and the note is linked
   * to it, so the note check reads the note as migrated into this rule. A rule
   * linked to another note keeps that link; the offer goes.
   */
  const keepRule = async (id: string): Promise<boolean> => {
    const found = await clashRule(id)
    if (found === undefined) return false
    const note = found.offer.note
    if (!note) {
      await dismiss(id, 'offer_dismissed')
      return true
    }
    if (found.rule.sourceRef && found.rule.sourceRef !== note) {
      await toast(LINKED_ELSEWHERE)
      await dismiss(id, 'offer_dismissed')
      return true
    }
    const noteHash = await noteHashOf(found.offer)
    const updated = await deps.store.updateRule(queryOf(found.rule), found.rule.id, {
      source: 'auto-memory',
      sourceRef: note,
      ...(noteHash === undefined ? {} : { noteHash }),
    })
    if (updated === undefined) {
      await toast('The rule this offer names is gone.')
      return false
    }
    await deps.store.removeOffer(id)
    await forget(id)
    await settle({ type: 'offer_accepted', offerId: id, ruleId: found.rule.id })
    await leaveResult('keep', found.rule.id, found.rule.project)
    return true
  }

  /**
   * The first press runs batch 0 (scan, fetch, classify the first 25, then
   * offers) and pauses; once classify has started, a press runs the rest with
   * no limit. After every stage the pane redraws, and the card is left asking
   * for the notes still not classified. A missing key stops after classify's
   * summary says so, with nothing offered (the pane's status line says it too).
   */
  const reviewFirstRun = async (): Promise<void> => {
    const dep = deps.firstRun
    if (dep === undefined) return
    // One review at a time: a second press while one runs only says so.
    const result = await withReviewLock(() => reviewFirstRunLocked(dep))
    if (result.busy) await toast(REVIEW_BUSY)
  }

  const reviewFirstRunLocked = async (dep: FirstRunDeps): Promise<void> => {
    const before = await readManifest(dep.fs, dep.root)
    const started = before.some(item => item.stage === 'classify' || item.stage === 'offers')
    if (!started) {
      await dep.review('scan', DEFAULT_FLAGS)
      await redraw()
      await dep.review('fetch', DEFAULT_FLAGS)
      await redraw()
    }
    const classify = await dep.review('classify', started ? DEFAULT_FLAGS : { ...DEFAULT_FLAGS, limit: FIRST_RUN_BATCH })
    await redraw()
    if (classify.stopped === undefined) {
      await dep.review('offers', DEFAULT_FLAGS)
      await redraw()
    }
    await setFirstRunOffer($, remainingNotes(await readManifest(dep.fs, dep.root)))
    await redraw()
  }

  /** Not now: records the decline so the offer never comes back. */
  const declineFirstRun = async (): Promise<void> => {
    const dep = deps.firstRun
    if (dep === undefined) return
    await writeFirstRunDecline(dep.fs, dep.root, new Date(dep.now()).toISOString())
    await setFirstRunOffer($, null)
    await redraw()
  }

  /** Turn on CMem-only: asks the script what a backup would hold, then opens the question. */
  const askCmemOnly = async (): Promise<void> => {
    const dep = deps.cmemOnly
    if (dep === undefined) return
    const result = await dep.run(['status'])
    const find = (label: string) => new RegExp(`^${label}: (.+)$`, 'm').exec(result.stdout)?.[1]?.trim()
    const notes = Number.parseInt(find('notes counted') ?? '', 10)
    const projects = Number.parseInt(find('projects counted') ?? '', 10)
    const folder = find('backups go to')
    if (result.exitCode !== 0 || Number.isNaN(notes) || Number.isNaN(projects) || folder === undefined) {
      await toast('CMem could not count the notes to back up; please try again.')
      return
    }
    await update($, cmemOnlyAsk, () => ({ notes, projects, folder }))
    await redraw()
  }

  /** The question's Turn on: runs `on`; a failure stays in the pane until the next try. */
  const turnOnCmemOnly = async (): Promise<void> => {
    const dep = deps.cmemOnly
    if (dep === undefined) return
    const result = await dep.run(['on'])
    await update($, cmemOnlyAsk, () => null)
    if (result.exitCode !== 0) {
      await update($, cmemOnlyNotice, () => ({ text: cmemOnlyFailure(result) }))
    } else {
      await update($, cmemOnlyNotice, () => null)
      await toast('CMem-only is on. It applies to new sessions.')
    }
    await redraw()
  }

  const cancelCmemOnly = async (): Promise<void> => {
    await update($, cmemOnlyAsk, () => null)
    await redraw()
  }

  /** Keep: ends the trial and keeps CMem-only on. */
  const keepCmemOnly = async (): Promise<void> => {
    const dep = deps.cmemOnly
    if (dep === undefined) return
    const result = await dep.run(['keep'])
    if (result.exitCode !== 0) {
      await toast(cut(maskKeys(result.stdout.trim().split(/\r?\n/)[0] || 'CMem-only could not be kept.'), 200))
      return
    }
    await update($, cmemOnlyNotice, () => null)
    await toast('CMem-only kept. Auto memory stays off.')
    await redraw()
  }

  /** This session's note rules with their state, worked out afresh at press time. */
  const noteRules = async (dep: NoteRemoveDeps): Promise<{ rule: Rule; status: NoteStatus }[]> => {
    const user = await deps.store.listRules({ scope: 'user' }, true)
    const project =
      deps.project === undefined ? [] : await deps.store.listRules({ scope: 'project', project: deps.project }, true)
    const rules = [...user, ...project].filter(rule => rule.status !== 'retired')
    const noteStates = await checkNotes(rules, dep.check)
    const statuses = await noteStatuses(rules, {
      noteStates,
      offers: await deps.store.listOffers(),
      fs: dep.fs,
      root: dep.root,
      onlyRoot: dep.onlyRoot,
      events: await dep.readEvents(),
    })
    return rules.flatMap(rule => {
      const status = statuses.get(rule.id)
      return status === undefined ? [] : [{ rule, status }]
    })
  }

  const setNotice = async (notice: PaneNoteNotice): Promise<void> => {
    await update($, noteNotice, () => notice)
  }

  /**
   * Removes one note. Answers null when it went and nothing needs saying, else
   * the notice to show; a question goes to `noteAsk`. Only a press reaches here.
   */
  const removeOne = async (
    dep: NoteRemoveDeps,
    rule: Rule,
    proven: boolean,
    confirmed: boolean,
  ): Promise<PaneNoteNotice> => {
    const shown = shownNotePath(rule.sourceRef ?? '')
    const result = await removeNote(rule, { fs: dep.fs, root: dep.root, now: dep.now }, { proven, confirmed })
    if (result.result === 'removed' || result.result === 'index_failed') {
      await settle({ type: 'note_removed', ruleId: rule.id, path: rule.sourceRef ?? '' })
      return result.result === 'removed'
        ? null
        : { text: `${shown} was removed, but CMem could not update MEMORY.md, so its line is still there. Restore puts the note back.` }
    }
    if (result.result === 'confirm') {
      await update($, noteAsk, () => ({ ruleId: rule.id, text: `This note is not proven yet. Remove ${shown} anyway?` }))
      return null
    }
    if (result.result === 'changed') {
      return { text: `${shown} changed since the review, so it was not removed. It now says:`, changed: result.text }
    }
    if (result.result === 'copy_failed') return { text: `CMem could not keep a copy of ${shown}, so nothing was removed.` }
    if (result.result === 'refused') return { text: `${shown} is not a note in a memory folder, so nothing was removed.` }
    return { text: 'CMem could not find that note, so nothing was removed.' }
  }

  /** Remove note: proven goes at once; not proven asks a second time first. */
  const removeNoteAction = async (ruleId: string, confirmed: boolean): Promise<void> => {
    const dep = deps.notes
    if (dep === undefined) return
    await update($, noteAsk, () => null)
    await setNotice(null)
    const found = (await noteRules(dep)).find(entry => entry.rule.id === ruleId)
    if (found === undefined || found.status.state === 'removed') {
      await setNotice({ text: 'CMem could not find that note, so nothing was removed.' })
    } else if (found.status.clash === true || found.status.state === 'differs') {
      // A note edited since the review shows its new text; else it differs from its rule or is in a clash.
      const changed = found.status.clash === true ? null : await changedNoteText(found.rule.sourceRef ?? '', dep)
      await setNotice(
        changed !== null
          ? { text: `${shownNotePath(found.rule.sourceRef ?? '')} changed since the review, so it was not removed. It now says:`, changed }
          : { text: 'This note differs from its rule or is in a clash, so it was not removed.' },
      )
    } else {
      const notice = await removeOne(dep, found.rule, found.status.state === 'proven', confirmed)
      if (notice !== null) await setNotice(notice)
    }
    await redraw()
  }

  /** Remove all proven: each proven note, and none that is not. */
  const removeAllProven = async (): Promise<void> => {
    const dep = deps.notes
    if (dep === undefined) return
    await update($, noteAsk, () => null)
    await setNotice(null)
    const proven = (await noteRules(dep)).filter(entry => entry.status.state === 'proven')
    const notices: NonNullable<PaneNoteNotice>[] = []
    for (const entry of proven) {
      const notice = await removeOne(dep, entry.rule, true, false)
      if (notice !== null) notices.push(notice)
    }
    if (notices.length === 1) await setNotice(notices[0] as NonNullable<PaneNoteNotice>)
    else if (notices.length > 1) {
      const first = notices.slice(0, 2).map(notice => notice.text.replace(/ It now says:$/, ''))
      const more = notices.length > 2 ? ` And ${notices.length - 2} more.` : ''
      await setNotice({ text: `${notices.length} notes need a look. ${first.join(' ')}${more}` })
    }
    await redraw()
  }

  /** Restore: the note file and its index line back, then `note_restored`. */
  const restoreAction = async (ruleId: string): Promise<void> => {
    const dep = deps.notes
    if (dep === undefined) return
    await setNotice(null)
    const rule = await ruleWithQuery(ruleId)
    if (rule?.sourceRef === undefined) return
    const result = await restoreNote(rule.sourceRef, { fs: dep.fs, root: dep.root, now: dep.now })
    if (result.result === 'restored') {
      await settle({ type: 'note_restored', ruleId, path: rule.sourceRef })
      return
    }
    const shown = shownNotePath(rule.sourceRef)
    await setNotice({
      text:
        result.result === 'occupied'
          ? `Another file is at ${shown} now, so nothing was restored.`
          : result.result === 'refused' && result.why === 'path'
            ? `CMem's record for ${shown} names another file, so nothing was restored.`
            : result.result === 'refused'
              ? `CMem's copy of ${shown} changed since it was removed, so nothing was restored.`
              : 'CMem has no copy of that note, so nothing was restored.',
    })
    await redraw()
  }

  const closeNoteQuestion = async (): Promise<void> => {
    if (deps.notes === undefined) return
    await update($, noteAsk, () => null)
    await setNotice(null)
    await redraw()
  }

  return {
    onSave: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => save(id)))),
    onEdit: (id, text) => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => save(id, { text })))),
    onChangeScope: (id, scope) => guarded($, () => changeScope(id, scope)),
    onMakeHard: id => guarded($, () => previewHard(id)),
    onSaveAsHard: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => save(id, { hard: true })))),
    onDismiss: (id, reason: DismissReason) =>
      guarded($, () =>
        oneAtATime(
          id,
          busyWith($, 'Dismissing…', () => dismiss(id, reason === 'not_rule' ? 'offer_not_rule' : 'offer_dismissed')),
        ),
      ),
    onReplace: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => save(id)))),
    onKeepBoth: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => keepBoth(id)))),
    onKeepOld: id => guarded($, () => oneAtATime(id, busyWith($, 'Dismissing…', () => dismiss(id, 'offer_dismissed')))),
    onBothApply: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => bothApply(id)))),
    onUseNote: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => useNote(id)))),
    onMerge: (id, text) => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => merge(id, text)))),
    onKeepRule: id => guarded($, () => oneAtATime(id, busyWith($, 'Saving…', () => keepRule(id)))),
    onClashResultDone: () =>
      guarded($, async () => {
        await update($, clashResult, () => null)
        await redraw()
      }),
    onRuleEdit: (id, text) => guarded($, () => updateRule(id, { text })),
    onRuleSetHard: (id, hard) =>
      guarded($, async () => {
        const rule = await ruleWithQuery(id)
        if (rule === undefined) return
        if (hard && !hasToolCondition(rule.when)) {
          await toast('This rule has no tool condition, so it cannot block a tool call.')
          return
        }
        const updated = await deps.store.updateRule(queryOf(rule), id, { hard })
        if (updated === undefined) await redraw()
        else await settle({ type: 'rule_edited', ruleId: id, change: hard ? 'hard' : 'soft' })
      }),
    onRuleRetire: id => guarded($, () => oneNoteAtATime(busyWith($, 'Retiring…', () => retireRule(id)))),
    onBroadUse: (ruleId, words) => guarded($, () => setWords(ruleId, cleanWords(words))),
    onBroadSaveWords: (ruleId, text) => guarded($, () => setWords(ruleId, parseWords(text))),
    onBroadKeep: (ruleId, word) => guarded($, () => keepBroad(ruleId, word)),
    onRestore: id => guarded($, () => oneNoteAtATime(busyWith($, 'Restoring…', () => restoreAction(id)))),
    onRemoveAllProven: () => guarded($, () => oneNoteAtATime(busyWith($, 'Removing…', removeAllProven))),
    onRemoveNote: (id, confirmed) => guarded($, () => oneNoteAtATime(
          confirmed === true
            ? busyWith($, 'Removing…', () => removeNoteAction(id, true))
            : () => removeNoteAction(id, false),
        )),
    onRemoveNoteCancel: () => guarded($, closeNoteQuestion),
    onReview: () => guarded($, reviewFirstRun),
    onNotNow: () => guarded($, declineFirstRun),
    onCmemOnlyAsk: () => guarded($, askCmemOnly),
    onCmemOnlyOn: () => guarded($, turnOnCmemOnly),
    onCmemOnlyCancel: () => guarded($, cancelCmemOnly),
    onCmemOnlyKeep: () => guarded($, keepCmemOnly),
    onToolNoticeCopy: surface =>
      guarded($, async () => {
        const notice = await read($, toolNotice)
        if (!notice) return
        const copied = await $.ui.copy({ text: notice.text, ...(surface === undefined ? {} : { surface }) })
        await toast(copied.isCopied ? 'Copied.' : 'CMem could not copy the text.')
      }),
    onToolNoticeDismiss: () =>
      guarded($, async () => {
        await update($, toolNotice, () => null)
        await redraw()
      }),
    onActivityScope: scope =>
      guarded($, async () => {
        await update($, activityScopeAtom, () => (scope === 'all' ? 'all' : 'this'))
        await redraw()
      }),
    onTryAgain: () =>
      guarded($, async () => {
        if (deps.tryAgain !== undefined) await deps.tryAgain()
      }),
    onImprove: (text, ask) =>
      deps.complete === undefined
        ? Promise.resolve({ ok: false as const, reason: 'no model' })
        : improveRule({ text, ask, complete: deps.complete }),
  }
}
