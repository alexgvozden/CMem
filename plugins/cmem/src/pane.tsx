/**
 * The CMem pane's view, layout B from the 4.1 design: a status line, a tab row
 * (Offers, Rules, Activity) and the open tab's body, within 24 rows. It draws a
 * `PaneModel` it is handed and calls a `PaneHandlers` callback per button; it
 * never reads or writes the store. What only the view needs (the open tab, the
 * offer shown, the selected rule, the filter, the open dismiss question and the
 * edit field) lives in `$.state` atoms under `cmem`.
 *
 * Every text that came from a prompt, a note or a rule goes through `maskKeys`.
 */

import { atom, read, update } from 'claude-code'
import type { Atom, EngineInterface, RenderInput, RenderSurface } from 'claude-code'

import { maskKeys } from './key'
import type { BroadRule, OfferKind, RuleScope } from '../types'

/** The rows the pane fits in, status line and tab row included. */
export const PANE_ROWS = 24

/** The classifier as the status line names it; `listening` while a call is out. */
export type ClassifierState = 'on' | 'off' | 'listening' | 'error'

/** A running review of auto-memory notes, per batch. */
export type ReviewProgress = {
  batch: number
  batches: number
  /** Notes reviewed so far, of `total`. */
  done: number
  total: number
  /** Offers the review has made so far. */
  offers: number
}

/** The review's notes with no offer: about a tool, one-off, already said, or out of date. */
export type ReviewSkipped = { tool: number; once: number; covered: number; outdated: number }

/** The review's skip counts on one line: "18 about your tools · 7 one-off · …"; empty when none. */
export function reviewSkippedLine(skipped: ReviewSkipped): string {
  const parts: string[] = []
  if (skipped.tool > 0) parts.push(`${skipped.tool} about your tools`)
  if (skipped.once > 0) parts.push(`${skipped.once} one-off`)
  if (skipped.covered > 0) parts.push(`${skipped.covered} already in CLAUDE.md`)
  if (skipped.outdated > 0) parts.push(`${skipped.outdated} out of date`)
  return parts.join(' · ')
}

export type PaneStatus = {
  /** Whether the OpenRouter key is set; the value itself is never here. */
  keySet: boolean
  classifier: ClassifierState
  shadow: boolean
  /** Counts of the user's rules and this project's. */
  yours: number
  thisProject: number
  /** This project's name, as in "This project · my-app". */
  projectName?: string
  review: ReviewProgress | null
  /** Notes the review gave no offer, by reason (step 8.4); absent when none. */
  reviewSkipped?: ReviewSkipped
  /**
   * The last classifier error in words, its time as shown (`21:05`), and the
   * key of its Activity row, which a press on the error opens.
   */
  lastError: { text: string; time: string; key?: string } | null
  /** The command that sets the key, shown when it is not set. */
  keyCommand?: string
  /** `Saving…` and the like while a button's action runs (step 8.20); absent otherwise. */
  busy?: string
  /** CMem-only while it is on; `null` when auto memory is on; absent, no part is drawn. */
  cmemOnly?: CmemOnlyStatus | null
}

/** CMem-only while it is on: since when (`6 Dec`), the trial day, and whether it was kept. */
export type CmemOnlyStatus = {
  since: string
  day: number
  trialDays: number
  kept: boolean
  /** From the day after the last trial day: that last day's date (`6 Dec`). */
  ended?: string
  /** A restore that left this many files not put back. */
  failed?: number
}

/** The pane's CMem-only line: the open Turn on question, and a failure or the restore command. */
export type PaneCmemOnly = {
  confirm: { notes: number; projects: number; folder: string } | null
  /** Shown under the notices until the next try; `command` on a line of its own. */
  notice: { text: string; command?: string } | null
}

/** Make hard's dry match: how many of the last calls the rule would refuse. */
export type PaneHardPreview = { total: number; count: number; calls: string[] }

export type PaneOffer = {
  id: string
  kind: OfferKind
  /** The rule text heard. */
  text: string
  scope: RuleScope
  /** The project the offer was captured in, for "this project (my-app)". */
  project?: string
  /** The `when` condition in words, such as "Bash commands that mention npm". */
  when?: string
  /** True when the draft has a tool condition, so it may be made hard. */
  canBeHard: boolean
  hardPreview?: PaneHardPreview
  /** The new text's source line on an update or clash; "heard just now" when absent. */
  heard?: string
  /** An update's or clash's old rule: its text and source line ("yours · fired 31"). */
  old?: { text: string; source: string }
  /** A note clash's auto-memory note: its path as shown and its text. */
  note?: { path: string; text: string }
  /** A note clash with no rule (two notes, `updates` null): Edit the rule and Retire the rule are not drawn. */
  noRule?: boolean
  /** An offer made from an auto-memory note: the note's path as shown; absent for one heard in a prompt. */
  fromNote?: string
  /** Heard live, it goes against the user's CLAUDE.md: a warning line, and Save asks first (step 8.5). */
  contradicts?: boolean
  /** Claude already wrote it into CLAUDE.md or a memory note in its turn (step 8.13): Save in CMem too and Dismiss. */
  covered?: 'claude-md' | 'memory'
  /**
   * A clash's suggested fix from Claude (step 8.16): `loading` while it is asked, then the clashing
   * words of each side (each an exact substring of `note.text` or `old.text`, or absent), the reason
   * and the proposed rule; `failed` with its reason when no answer came. Absent when never asked.
   */
  resolution?: PaneResolution
}

/** A clash's suggested fix, as the pane draws it. */
export type PaneResolution =
  | { state: 'loading' }
  | { state: 'failed'; reason: string }
  | { state: 'ready'; noteQuote?: string; ruleQuote?: string; why: string; text: string }

/** A remark about the user's own tool (step 8.5): its text, with Copy text and Dismiss. */
export type PaneToolNotice = { text: string } | null

/** The tool notice's words. */
export const TOOL_NOTICE = 'This is about how your own tool works. Change the tool instead of saving a rule.'

/** The warning line on an offer that goes against CLAUDE.md. */
export const CONTRADICTS_WARNING = 'This goes against your CLAUDE.md'

/** The covered offer's line (step 8.13). */
export function coveredLine(by: 'claude-md' | 'memory'): string {
  return by === 'claude-md' ? 'Covered by CLAUDE.md' : 'Covered by a memory note'
}

/** Where a rule that came from an auto-memory note stands against that note. */
export type NoteState = 'migrated' | 'differs' | 'clash' | 'proven' | 'removed'

export type PaneRule = {
  id: string
  group: RuleScope
  hard: boolean
  text: string
  /** How often the rule fired. */
  fired: number
  /**
   * A rule from a note: the note's state, the date a removed note went, and how
   * often the rule fired during the CMem-only trial (absent with no trial).
   */
  note?: { state: NoteState; removed?: string; trialFired?: number }
}

/** Remove note's second question, for a note not proven yet. */
export type PaneNoteAsk = { ruleId: string; text: string } | null

/** Why a note was not removed or restored; `changed` is the note's text now. */
export type PaneNoteNotice = { text: string; changed?: string } | null

export type ActivityVerb = 'refused' | 'added' | 'offered' | 'saved' | 'edited' | 'retired' | 'missed'

/**
 * One Activity line: a key that stays the same across redraws, its time as
 * shown (`21:22`), a verb, the text, and the lines shown when it is selected.
 */
export type PaneActivity = {
  key: string
  time: string
  verb: ActivityVerb
  text: string
  /** Plain lines (older rows) or, since step 8.21, labelled lines; the first holds the time. */
  details: Array<string | PaneDetail>
  /** A classifier error's cause and what to do, wrapped rather than cut. */
  help?: string[]
  /** Which chat the row came from (step 8.17); absent only on rows built before it. */
  chat?: PaneActivityChat
}

/**
 * An Activity row's chat (step 8.17): "this chat" for the current session,
 * the project folder and the time of the chat's first event ("my-app 09:14")
 * for another, "earlier chat" for a line written before sessions were kept.
 */
export type PaneActivityChat = { label: string; current: boolean }

/**
 * One labelled line in an Activity row's details (step 8.21): a dim label in a
 * gutter on the left (`When`, `Trigger`, `Prompt`, `CMem did`, `Rule 1` …) and
 * the text beside it, wrapping under the text. An empty label leaves the gutter
 * blank; `{ text: '' }` with no label is a blank row between blocks.
 */
export type PaneDetail = { label?: string; text: string; tone?: 'bold' | 'dim' }

/** The width of the details' label gutter: the longest label ("Do instead") and two spaces. */
export const DETAIL_GUTTER = 12

/**
 * The Activity tab's This chat / All chats switch (step 8.17): the choice and
 * how many log lines each holds (lines, not rows: a line may draw no row).
 */
export type PaneActivityScope = { scope: 'this' | 'all'; thisChat: number; allChats: number }

/** The first-run offer to review the auto-memory notes. */
export type FirstRunOffer = { notes: number; projects: number }

export type PaneModel = {
  status: PaneStatus
  offers: PaneOffer[]
  rules: PaneRule[]
  /** Newest first. */
  activity: PaneActivity[]
  /** This chat / All chats (step 8.17); absent, there is no switch to draw. */
  activityScope?: PaneActivityScope
  firstRun: FirstRunOffer | null
  /** The CMem-only line on the Rules tab; absent, it is not drawn. */
  cmemOnly?: PaneCmemOnly
  /** Remove note's open question and its last notice (step 8.1). */
  notes?: { confirm: PaneNoteAsk; notice: PaneNoteNotice }
  /** The tool notice on the Offers tab (step 8.5); absent or null, it is not drawn. */
  toolNotice?: PaneToolNotice
  /** The rule a note-clash choice left (step 8.14), on the Offers tab until Done; absent or null, not drawn. */
  clashResult?: PaneClashResult
  /** Rules that listen for a common word (step 8.24), in the Rules tab's order; absent or empty, nothing to review. */
  broad?: BroadRule[]
}

/** A note clash's choice: Both apply, Use the note, Merge, or Keep the rule. */
export type ClashChoice = 'both' | 'note' | 'merge' | 'keep'

/** The rule a clash choice left: the choice, the rule's id and its text now. */
export type PaneClashResult = { choice: ClashChoice; ruleId: string; text: string } | null

/** The one line that says what a clash choice did. */
export const CLASH_RESULT_WORDS: Record<ClashChoice, string> = {
  both: 'Saved: both rules apply',
  note: "The note's rule replaced the rule",
  merge: 'Merged rule saved',
  keep: 'Kept the rule; note linked',
}

export type DismissReason = 'not_rule' | 'not_now'

type Act = void | Promise<void> | boolean | Promise<boolean>

/** An edit's save: false when it did not go through, so the field stays open. */
type EditAct = void | boolean | Promise<void | boolean>

/** One callback per button the design names; step 4.2-fn wires them. */
export type PaneHandlers = {
  /** New offer: Save. */
  onSave: (offerId: string) => Act
  /** New offer: Edit, with the edited text. */
  onEdit: (offerId: string, text: string) => EditAct
  /** New offer: Scope's "change", with the scope to switch to. */
  onChangeScope: (offerId: string, scope: RuleScope) => Act
  /** New offer: Make hard, which runs the dry match. */
  onMakeHard: (offerId: string) => Act
  /** New offer: Save as hard, under the dry match. */
  onSaveAsHard: (offerId: string) => Act
  /** New offer: Dismiss, then Not a rule or Not now. */
  onDismiss: (offerId: string, reason: DismissReason) => Act
  /** Update: Replace. */
  onReplace: (offerId: string) => Act
  /** Update or clash: Keep both. */
  onKeepBoth: (offerId: string) => Act
  /** Update: Keep old. */
  onKeepOld: (offerId: string) => Act
  /** Note clash: Both apply, which adds the note's rule beside the old one. */
  onBothApply: (offerId: string) => Act
  /** Note clash: Use the note, which replaces the rule with the note's. */
  onUseNote: (offerId: string) => Act
  /** Note clash: Merge, with the merged rule's text, which replaces the rule. */
  onMerge: (offerId: string, text: string) => EditAct
  /** Note clash: Keep the rule, which links the note to it. */
  onKeepRule: (offerId: string) => Act
  /** Clash result: Done, or the person moved to another offer or saved an edit; it goes away. */
  onClashResultDone: () => Act
  /** Rules: Edit, with the new text. */
  onRuleEdit: (ruleId: string, text: string) => EditAct
  /** Rules: Make hard or Make soft. */
  onRuleSetHard: (ruleId: string, hard: boolean) => Act
  /** Rules: Retire. */
  onRuleRetire: (ruleId: string) => Act
  /** Common words (step 8.24): Use, with the picked suggestion's `words`. */
  onBroadUse: (ruleId: string, words: string[]) => EditAct
  /** Common words: Edit words' save, with the field's text, comma-separated. */
  onBroadSaveWords: (ruleId: string, text: string) => EditAct
  /** Common words: Keep, so this word on this rule is not shown again. */
  onBroadKeep: (ruleId: string, word: string) => Act
  /** Rules: Restore a removed note. */
  onRestore: (ruleId: string) => Act
  /** Rules: Remove all proven. */
  onRemoveAllProven: () => Act
  /** Rules: Remove note; `confirmed` is the second question's Remove anyway. */
  onRemoveNote: (ruleId: string, confirmed?: boolean) => Act
  /** Rules: the second question's Cancel, or closing a note notice. */
  onRemoveNoteCancel: () => Act
  /** First run: Review. */
  onReview: () => Act
  /** First run: Not now. */
  onNotNow: () => Act
  /** CMem-only: Turn on CMem-only, which asks first. */
  onCmemOnlyAsk: () => Act
  /** CMem-only: the question's Turn on. */
  onCmemOnlyOn: () => Act
  /** CMem-only: the question's Cancel. */
  onCmemOnlyCancel: () => Act
  /** CMem-only: Keep, which ends the trial and keeps it on. */
  onCmemOnlyKeep: () => Act
  /** Tool notice: Copy text, on the surface the press came from. */
  onToolNoticeCopy: (surface?: RenderSurface) => Act
  /** Tool notice: Dismiss. */
  onToolNoticeDismiss: () => Act
  /** Activity: This chat or All chats (step 8.17), kept for the session. */
  onActivityScope: (scope: 'this' | 'all') => Act
  /** Classifier error: Try again, which reruns capture on the prompt it missed. */
  onTryAgain: () => Act
  /** Any edit: Ask Claude to change it, with the field's text and the request; never saves. */
  onImprove: (text: string, ask: string) => Promise<{ ok: true; text: string } | { ok: false; reason: string }>
}

export type PaneTab = 'offers' | 'rules' | 'activity'
type PaneEdit = { kind: 'offer' | 'clash' | 'rule'; id: string }
/**
 * The open "Save anyway" question for an offer that goes against CLAUDE.md:
 * which save it stands for (plain, as hard, or an edit with its text).
 */
type SaveAsk = { id: string; how: 'save' | 'hard' | 'edit'; text?: string }
/**
 * The open edit's own state (step 8.15), for the edit it names: the text typed
 * or proposed, Ask's phase and a failure's reason, and a counter the field's
 * key carries so a proposal redraws the field with it.
 */
type EditDraft = PaneEdit & {
  draft?: string
  ask?: string
  phase?: 'asking' | 'proposed' | 'failed'
  reason?: string
  version: number
}

const tabAtom = atom({ plugin: 'cmem', key: 'paneTab' } as const, null as PaneTab | null)
const offerIndexAtom = atom({ plugin: 'cmem', key: 'offerIndex' } as const, 0)
const selectedRuleAtom = atom({ plugin: 'cmem', key: 'selectedRule' } as const, null as string | null)
const selectedActivityAtom = atom({ plugin: 'cmem', key: 'selectedActivity' } as const, null as string | null)
const filterAtom = atom({ plugin: 'cmem', key: 'ruleFilter' } as const, '')
const dismissAtom = atom({ plugin: 'cmem', key: 'dismissAsk' } as const, null as string | null)
const editAtom = atom({ plugin: 'cmem', key: 'paneEdit' } as const, null as PaneEdit | null)
const saveAskAtom = atom({ plugin: 'cmem', key: 'saveAsk' } as const, null as SaveAsk | null)
const editDraftAtom = atom({ plugin: 'cmem', key: 'editDraft' } as const, null as EditDraft | null)
/**
 * The Rules tab's common-words review (step 8.24): the rule shown, as an index
 * into the list, and the Edit words field's text while it is open; null when closed.
 */
type BroadReview = { index: number; words?: string }
const broadReviewAtom = atom({ plugin: 'cmem', key: 'broadReview' } as const, null as BroadReview | null)
/** The last prompt the classifier missed, for Try again; in memory only, never written to disk or the log. */
export const missedPromptAtom = atom({ plugin: 'cmem', key: 'missedPrompt' } as const, null as string | null)

/** Holds the prompt the classifier missed, or clears it with `null`. */
export async function setMissedPrompt($: EngineInterface, text: string | null): Promise<void> {
  await update($, missedPromptAtom, () => text)
}

/** The prompt the classifier last missed, or `null`. */
export async function readMissedPrompt($: EngineInterface): Promise<string | null> {
  return (await read($, missedPromptAtom)) ?? null
}

/** Where the view keeps its own state: reads and writes by atom. */
export type PaneViewStore = {
  read: <T>(item: Atom<T>) => Promise<T>
  update: <T>(item: Atom<T>, fn: (value: T) => T) => Promise<void>
}

/** The view's state in `$.state`; a write redraws the drawings that read it. */
function atomStore($: EngineInterface): PaneViewStore {
  // The engine's state scan reads each atom by name, so every read and write
  // names its atom literally rather than through a parameter.
  type Fn = (value: unknown) => unknown
  const readAny = async (item: Atom<unknown>): Promise<unknown> => {
    if (item === tabAtom) return read($, tabAtom)
    if (item === offerIndexAtom) return read($, offerIndexAtom)
    if (item === selectedRuleAtom) return read($, selectedRuleAtom)
    if (item === selectedActivityAtom) return read($, selectedActivityAtom)
    if (item === filterAtom) return read($, filterAtom)
    if (item === dismissAtom) return read($, dismissAtom)
    if (item === editAtom) return read($, editAtom)
    if (item === saveAskAtom) return read($, saveAskAtom)
    if (item === editDraftAtom) return read($, editDraftAtom)
    if (item === missedPromptAtom) return read($, missedPromptAtom)
    if (item === broadReviewAtom) return read($, broadReviewAtom)
    return undefined
  }
  const updateAny = async (item: Atom<unknown>, fn: Fn): Promise<void> => {
    if (item === tabAtom) await update($, tabAtom, fn as (v: PaneTab | null) => PaneTab | null)
    else if (item === offerIndexAtom) await update($, offerIndexAtom, fn as (v: number) => number)
    else if (item === selectedRuleAtom) await update($, selectedRuleAtom, fn as (v: string | null) => string | null)
    else if (item === selectedActivityAtom) await update($, selectedActivityAtom, fn as (v: string | null) => string | null)
    else if (item === filterAtom) await update($, filterAtom, fn as (v: string) => string)
    else if (item === dismissAtom) await update($, dismissAtom, fn as (v: string | null) => string | null)
    else if (item === editAtom) await update($, editAtom, fn as (v: PaneEdit | null) => PaneEdit | null)
    else if (item === saveAskAtom) await update($, saveAskAtom, fn as (v: SaveAsk | null) => SaveAsk | null)
    else if (item === editDraftAtom) await update($, editDraftAtom, fn as (v: EditDraft | null) => EditDraft | null)
    else if (item === missedPromptAtom) await update($, missedPromptAtom, fn as (v: string | null) => string | null)
    else if (item === broadReviewAtom) await update($, broadReviewAtom, fn as (v: BroadReview | null) => BroadReview | null)
  }
  return {
    read: async <T,>(item: Atom<T>) => ((await readAny(item as Atom<unknown>)) ?? item.initial) as T,
    update: async <T,>(item: Atom<T>, fn: (value: T) => T) => updateAny(item as Atom<unknown>, fn as Fn),
  }
}

/** The amber accent of the design. */
const ACCENT = 'warning'

const EMPTY_HINT = 'When you correct Claude, or say "always" or "never", CMem offers to save it here.'
const PROPOSED_WORDS = "Claude's version, not saved yet: Save, change it, or ask again."
/** A clash while Claude reads it (step 8.16), and the rows its suggested rule may take. */
const READING_WORDS = 'Claude is reading this clash to suggest one rule…'

/** The dim line when Claude's suggestion did not come (step 8.16), with the reason in a few words. */
export function noSuggestionWords(reason: string): string {
  return `No suggestion from Claude (${reason}). /cmem asks again.`
}
const SUGGESTED_MAX_ROWS = 3
/** The edit block's fields: the rule's field is 3 to 5 rows tall, Ask's is 3. */
const EDIT_FIELD_ROWS = 3
const EDIT_FIELD_MAX_ROWS = 5
const ASK_FIELD_ROWS = 3
/** The bar down a field's left side, in the theme's link blue. */
const FIELD_BAR = 'suggestion'
const FIELD_BAR_GLYPH = '▌'
const ASK_HINT = 'Say what to change, e.g. make it shorter, or make it apply after any finished task'
const KEY_COMMAND ='pwsh -File <plugin>/scripts/cmem-key.ps1 set'

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text
}

/** Where `quote` is in `text`: as written, else ignoring case; undefined when it is not there. */
export function findQuote(text: string, quote: string | undefined): { at: number; length: number } | undefined {
  const q = quote === undefined ? '' : shown(quote)
  if (!q) return undefined
  let at = text.indexOf(q)
  if (at < 0) at = text.toLowerCase().indexOf(q.toLowerCase())
  return at < 0 ? undefined : { at, length: q.length }
}

/**
 * At most `max` characters of `text` with the quote in view: from the start when the
 * quote fits there, else from a word a little before it, with "…" where text is left out.
 */
export function windowAround(text: string, quote: string | undefined, max: number): string {
  if (text.length <= max) return text
  const found = findQuote(text, quote)
  if (!found || found.at + found.length <= max - 1) return cut(text, max)
  // A fifth of the room before the quote, so it reads in its sentence.
  let start = Math.max(0, Math.min(found.at - Math.floor(max / 5), text.length - (max - 1)))
  const space = text.lastIndexOf(' ', start)
  if (space > 0 && start - space < 20) start = space + 1
  const rest = text.slice(start)
  return `…${cut(rest, max - 1)}`
}

/** Rows a text takes when wrapped by words at a width, as the terminal wraps it. */
export function wordRows(text: string, width: number): number {
  let rows = 1
  let at = 0
  for (const word of text.split(' ')) {
    if (word.length > width) {
      rows += (at > 0 ? 1 : 0) + Math.ceil(word.length / width) - 1
      at = word.length % width || width
    } else if (at === 0) at = word.length
    else if (at + 1 + word.length <= width) at += 1 + word.length
    else {
      rows += 1
      at = word.length
    }
  }
  return rows
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** A text from a prompt, note or rule, masked and on one line. */
function shown(text: string): string {
  return maskKeys(text).replace(/\s+/g, ' ').trim()
}

/** The status line's parts; the one that needs attention is in the accent. */
function statusParts(status: PaneStatus): StatusPart[] {
  const parts: StatusPart[] = [{ text: 'CMem' }]
  if (!status.keySet) {
    parts.push({ text: 'key not set', alert: true }, { text: 'capture off' })
  } else {
    parts.push({ text: 'key set' })
    if (status.shadow) parts.push({ text: 'shadow mode', alert: true })
    else if (status.classifier === 'listening') parts.push({ text: 'listening…' })
    else if (status.classifier === 'error') parts.push({ text: 'classifier error', alert: true, opens: true })
    else parts.push({ text: `classifier ${status.classifier}` })
  }
  if (status.review) parts.push({ text: `review ${status.review.done} of ${status.review.total}` })
  const only = status.cmemOnly
  if (only === null) parts.push({ text: 'auto memory on' })
  else if (only !== undefined) {
    parts.push({
      text:
        only.failed !== undefined
          ? `Restore failed: ${only.failed} files, see /cmem-only status`
          : only.kept
            ? `CMem-only: on since ${only.since}, kept`
            : only.ended !== undefined
              ? `CMem-only: on since ${only.since}, trial ended`
              : `CMem-only: on since ${only.since}, day ${only.day} of ${only.trialDays}`,
      alert: only.failed !== undefined || trialEnds(only),
    })
  }
  // The counts are one part, so a narrow pane never splits them over two lines.
  parts.push({ text: `${status.yours} yours · ${status.thisProject} this project` })
  if (status.busy) parts.push({ text: status.busy })
  return parts
}

/** A status part; `opens` is the classifier error, which a press opens in Activity. */
type StatusPart = { text: string; alert?: boolean; opens?: boolean }

/**
 * The status line packed into lines of at most `cols`, breaking only between
 * parts, so a narrow pane wraps the line rather than cutting a word.
 */
export function statusLines(parts: StatusPart[], cols: number): StatusPart[][] {
  const lines: StatusPart[][] = []
  let line: StatusPart[] = []
  let length = 0
  for (const part of parts) {
    const text = cut(part.text, cols)
    if (line.length > 0 && length + 3 + text.length > cols) {
      lines.push(line)
      line = []
      length = 0
    }
    length += (line.length > 0 ? 3 : 0) + text.length
    line.push({ ...part, text })
  }
  if (line.length > 0) lines.push(line)
  return lines
}

/** The trial's last day or later, while it was not kept and no restore failed. */
function trialEnds(only: CmemOnlyStatus | null | undefined): boolean {
  return only != null && !only.kept && only.failed === undefined && only.day >= only.trialDays
}

/** The CMem-only lines under the notices: the trial's end, a failure, the restore command. */
function cmemOnlyLines(model: PaneModel): NoticeLine[] {
  const lines: NoticeLine[] = []
  const only = model.status.cmemOnly
  if (trialEnds(only)) {
    lines.push({
      text:
        only?.ended !== undefined
          ? `Trial ended on ${only.ended}: Keep, or /cmem-only off`
          : 'Trial ends today: open the stats, then Keep, or /cmem-only off',
    })
  }
  const notice = model.cmemOnly?.notice
  if (notice) {
    lines.push({ text: shown(notice.text), dim: notice.command !== undefined })
    if (notice.command !== undefined) lines.push({ text: shown(notice.command) })
  }
  return lines
}

/** The line a notice block shows: the first plain, the rest dim; `opens` opens the error in Activity. */
type NoticeLine = { text: string; dim?: boolean; opens?: boolean }

function noticeLines(status: PaneStatus): NoticeLine[] {
  if (!status.keySet) {
    return [
      { text: 'Capture is off: no OpenRouter key.' },
      { text: 'Run this in your own terminal, not in the chat:', dim: true },
      { text: status.keyCommand ?? KEY_COMMAND },
      { text: 'Your saved rules still apply.', dim: true },
    ]
  }
  if (status.classifier === 'error') {
    const error = status.lastError
    const words = error ? shown(error.text).replace(/[.\s]+$/, '') : ''
    return [
      {
        text: error
          ? `The classifier could not be reached at ${error.time}${words ? `: ${words}` : ''}.`
          : 'The classifier could not be reached.',
        opens: true,
      },
      { text: 'Nothing was blocked. Your saved rules still apply.', dim: true },
      { text: 'CMem tries again with your next prompt.', dim: true },
    ]
  }
  return []
}

function scopeWords(scope: RuleScope, project?: string): string {
  if (scope === 'user') return 'yours (all projects)'
  return project ? `this project (${project})` : 'this project'
}

/** A rule's row in `width` columns: the text is cut, never its mark, count or note tag. */
function ruleLine(rule: PaneRule, width: number): string {
  const mark = rule.hard ? '● blocks' : '○'
  let suffix: string
  if (rule.note?.state === 'removed') {
    suffix = `   note removed${rule.note.removed ? ` ${rule.note.removed}` : ''} · `
  } else {
    const tag = rule.note ? `  [${rule.note.state}]` : ''
    // How often the rule fired during the CMem-only trial, for a note's rule.
    const trial = rule.note?.trialFired === undefined ? '' : ` · trial ${rule.note.trialFired}`
    suffix = `   fired ${rule.fired}${trial}${tag}`
  }
  const room = Math.max(8, width - mark.length - 2 - suffix.length)
  return `${mark}  ${cut(shown(rule.text), room)}${suffix}`
}

/** An offer's short tags in the list: its scope, an update or clash, and a note it came from. */
function offerTags(offer: PaneOffer): string {
  const tags = [offer.scope === 'user' ? 'yours' : 'project']
  if (offer.kind !== 'new') tags.push(offer.kind)
  if (offer.fromNote !== undefined) tags.push('note')
  return tags.join(' · ')
}

/**
 * Splits `avail` rows between groups of `counts` rows: all of a group when it
 * fits, else as many as share fairly, with one row kept for "and N more".
 */
export function fitGroups(counts: number[], avail: number): number[] {
  const total = counts.reduce((sum, n) => sum + n, 0)
  if (total <= avail) return [...counts]
  const shown = counts.map(() => 0)
  let left = avail - counts.filter(n => n > 0).length
  for (let pass = 0; pass < 2; pass++) {
    let moved = true
    while (left > 0 && moved) {
      moved = false
      for (let i = 0; i < counts.length && left > 0; i++) {
        if (shown[i]! < counts[i]!) {
          shown[i]! += 1
          left -= 1
          moved = true
        }
      }
    }
    // A group drawn whole needs no "and N more": its kept row goes back.
    left += counts.filter((n, i) => n > 0 && shown[i] === n).length
    if (pass === 0 && counts.some((n, i) => n > 0 && shown[i] === n)) continue
    break
  }
  return shown
}

/**
 * Draws the pane from `model`, for the `ui.render` hook on the CMem pane. The
 * handlers run on presses; the view clears its own dismiss question and edit
 * field after the handler it opened is called. `view` defaults to the `$.state`
 * atoms; a test, whose own hooks hold no plugin state, hands in its own.
 */
export async function renderPaneView(
  $: EngineInterface,
  e: RenderInput<'Pane'>,
  model: PaneModel,
  handlers: PaneHandlers,
  view: PaneViewStore = atomStore($),
) {
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  const cols = Math.max(20, e.props.bodyColumns || 60)
  const rowsOf = (text: string) => Math.max(1, Math.ceil(text.length / cols))

  const picked = await view.read(tabAtom)
  const offerIndex = (await view.read(offerIndexAtom)) ?? 0
  const selectedId = await view.read(selectedRuleAtom)
  const selectedActivity = await view.read(selectedActivityAtom)
  const filter = (await view.read(filterAtom)) ?? ''
  const dismissAsk = await view.read(dismissAtom)
  const edit = await view.read(editAtom)
  const draftRead = await view.read(editDraftAtom)
  const askRead: unknown = await view.read(saveAskAtom)
  const missedPrompt = await view.read(missedPromptAtom)
  const broadReview = await view.read(broadReviewAtom)
  // A question left open by an older build was stored as the bare offer id.
  const saveAsk: SaveAsk | null =
    typeof askRead === 'string' ? { id: askRead, how: 'save' } : ((askRead as SaveAsk | null) ?? null)

  const { status, offers, rules, activity, firstRun } = model
  const toolNotice = model.toolNotice ?? null
  const clashResult = model.clashResult ?? null
  const tab: PaneTab = picked ?? (offers.length > 0 || firstRun || toolNotice || clashResult ? 'offers' : 'rules')

  const setTab = (to: PaneTab) => view.update(tabAtom, () => to)
  // Closing, cancelling or switching an edit drops its typed text and Claude's version.
  const closeEdit = async () => {
    await view.update(editDraftAtom, () => null)
    await view.update(editAtom, () => null)
  }
  const toggleEdit = async (to: PaneEdit) => {
    await view.update(editDraftAtom, () => null)
    await view.update(editAtom, open => (open && open.kind === to.kind && open.id === to.id ? null : to))
  }
  const noop = () => undefined
  // A press on the classifier error opens Activity with that error's row selected.
  const openError = async () => {
    await setTab('activity')
    const key = status.lastError?.key
    if (key !== undefined) await view.update(selectedActivityAtom, () => key)
  }

  let used = 0
  const body: unknown[] = []

  // One blank line between the header, the tabs, the card, its actions and the list.
  const gap = (key: string) => {
    used += 1
    return <Text key={key}> </Text>
  }

  // The shared edit block (step 8.15): the rule's text once, in its field, then
  // Ask Claude to change it. Claude's answer only fills the field; Save saves.
  // Each part sits on its own lines with a blank line between them, and both
  // fields are at least three rows tall, so there is room to read and type.
  const draftFor = (target: PaneEdit): EditDraft | null =>
    draftRead && draftRead.kind === target.kind && draftRead.id === target.id ? draftRead : null
  const fieldTextOf = (target: PaneEdit, original: string) => draftFor(target)?.draft ?? maskKeys(original)
  // A one-row field scrolls sideways, so a long rule's end would go out of sight:
  // the field is three rows tall and wraps, and a longer rule gets up to five.
  const fieldRows = (text: string) => {
    const width = Math.max(10, cols - 8)
    return Math.max(EDIT_FIELD_ROWS, Math.min(EDIT_FIELD_MAX_ROWS, Math.ceil(text.length / width)))
  }
  const failedWords = (reason: string) => `Claude could not answer (${reason}). The rule is unchanged.`
  /** Ask's state lines, and the blank line under them when there are any. */
  const statusRowsOf = (d: EditDraft | null): number => {
    const rows =
      d?.phase === 'asking'
        ? 1
        : d?.phase === 'proposed'
          ? 1 + rowsOf(PROPOSED_WORDS)
          : d?.phase === 'failed'
            ? rowsOf(failedWords(d.reason ?? 'no answer'))
            : 0
    return rows > 0 ? rows + 1 : 0
  }
  /**
   * The rows the block takes: its label, the field, a blank line, Ask's label and
   * field, a blank line, then Ask's state and a blank line when there is one.
   */
  const blockRowsWith = (field: number, d: EditDraft | null) => 1 + field + 1 + 1 + ASK_FIELD_ROWS + 1 + statusRowsOf(d)
  const editBlockRows = (target: PaneEdit, original: string) =>
    blockRowsWith(fieldRows(fieldTextOf(target, original)), draftFor(target))

  function drawEditBlock(block: {
    target: PaneEdit
    /** The field's key; each proposal adds `-v<n>`, so the field is drawn anew holding it. */
    fieldKey: string
    /** The saved text, before any change; the "Was:" line shows it. */
    original: string
    onSave: (value: string) => Promise<void>
    /** Rows still to come under the block; a long rule's field grows only into the room left. */
    below?: number
  }): () => Promise<void> {
    const { target, fieldKey, original } = block
    const d = draftFor(target)
    const text = fieldTextOf(target, original)
    const rows =
      block.below === undefined
        ? fieldRows(text)
        : Math.max(EDIT_FIELD_ROWS, Math.min(fieldRows(text), PANE_ROWS - used - block.below - blockRowsWith(0, d)))
    const version = d?.version ?? 0
    const same = (v: EditDraft | null): v is EditDraft => v !== null && v.kind === target.kind && v.id === target.id
    const fresh = (v: EditDraft | null): EditDraft => (same(v) ? v : { kind: target.kind, id: target.id, version: 0 })

    const ask = async (request: string) => {
      if (!request.trim() || d?.phase === 'asking') return
      const before = await view.read(editDraftAtom)
      const current = (same(before) ? before.draft : undefined) ?? maskKeys(original)
      // The request stays in its field, so it can be changed and asked again.
      await view.update(editDraftAtom, v => ({ ...fresh(v), ask: request, phase: 'asking', reason: undefined }))
      let result: Awaited<ReturnType<PaneHandlers['onImprove']>>
      try {
        result = await handlers.onImprove(current, request)
      } catch {
        result = { ok: false, reason: 'the call failed' }
      }
      // The answer counts only while the same edit is still open.
      const open = await view.read(editAtom)
      if (!open || open.kind !== target.kind || open.id !== target.id) return
      await view.update(editDraftAtom, v => {
        const was = fresh(v)
        return result.ok
          ? { ...was, phase: 'proposed', draft: result.text, reason: undefined, version: was.version + 1 }
          : { ...was, phase: 'failed', reason: result.reason }
      })
    }

    // The terminal draws an Input as bare text; a bar down its left side shows where the field is.
    const framed = (key: string, height: number, input: unknown) => (
      <Box key={`${key}-frame`} flexDirection="row" width={cols}>
        <Box key={`${key}-bar`} flexDirection="column" width={2}>
          {Array.from({ length: height }, (_, i) => (
            <Text key={`${key}-bar-${i}`} color={FIELD_BAR}>
              {FIELD_BAR_GLYPH}
            </Text>
          ))}
        </Box>
        <Box key={`${key}-input`} flexDirection="column" flexGrow={1} flexShrink={1}>
          {input}
        </Box>
      </Box>
    )

    body.push(
      <Text key={`${fieldKey}-label`} bold>
        Edit the rule, then Save:
      </Text>,
      framed(
        fieldKey,
        rows,
        <Input
          key={version > 0 ? `${fieldKey}-v${version}` : fieldKey}
          value={text}
          submitLabel="Save"
          rows={rows}
          onInput={(value: string) => view.update(editDraftAtom, v => ({ ...fresh(v), draft: value }))}
          onSubmit={block.onSave}
        />,
      ),
    )
    body.push(gap(`${fieldKey}-gap`))
    body.push(
      <Text key={`${fieldKey}-ask-label`} bold>
        Ask Claude to change it:
      </Text>,
      framed(
        `${fieldKey}-ask`,
        ASK_FIELD_ROWS,
        <Input
          key={`${fieldKey}-ask`}
          value={d?.ask ?? ''}
          placeholder={ASK_HINT}
          submitLabel="Ask"
          rows={ASK_FIELD_ROWS}
          onInput={(value: string) => view.update(editDraftAtom, v => ({ ...fresh(v), ask: value }))}
          onSubmit={ask}
        />,
      ),
    )
    used += 1 + rows + 1 + ASK_FIELD_ROWS
    body.push(gap(`${fieldKey}-ask-gap`))
    // Ask's state, between blank lines: waiting, Claude's version, or why it failed.
    if (d?.phase === 'asking') {
      body.push(
        <Text key={`${fieldKey}-asking`} dimColor>
          Asking Claude…
        </Text>,
      )
    } else if (d?.phase === 'proposed') {
      body.push(
        <Text key={`${fieldKey}-proposed`} color={ACCENT}>
          {PROPOSED_WORDS}
        </Text>,
        <Text key={`${fieldKey}-was`} dimColor wrap="truncate-end">
          {`Was: ${cut(shown(original), Math.max(1, cols - 5))}`}
        </Text>,
      )
    } else if (d?.phase === 'failed') {
      body.push(
        <Text key={`${fieldKey}-failed`} color={ACCENT}>
          {failedWords(d.reason ?? 'no answer')}
        </Text>,
      )
    }
    const stateRows = statusRowsOf(d)
    if (stateRows > 0) {
      // The state's lines; gap() counts the blank line under them.
      used += stateRows - 1
      body.push(gap(`${fieldKey}-state-gap`))
    }

    // The button row's Save saves what the field holds, the same as the field's Save.
    return async () => {
      const now = await view.read(editDraftAtom)
      await block.onSave((same(now) ? now.draft : undefined) ?? maskKeys(original))
    }
  }

  // The status line, wrapped between its parts when the pane is narrow.
  const statusLine = statusLines(statusParts(status), cols).map((line, row) => (
    <Box key={`status-${row}`} flexDirection="row">
      {line.map((part, index) =>
        part.opens === true ? (
          <Box key={`status-${row}-${index}`} flexDirection="row">
            {index > 0 && <Text dimColor> · </Text>}
            <Button key="status-error" plain label={part.text} onPress={openError}>
              <Text color={ACCENT} underline>
                {part.text}
              </Text>
            </Button>
          </Box>
        ) : (
          <Text key={`status-${row}-${index}`} dimColor={!part.alert} color={part.alert ? ACCENT : undefined}>
            {index === 0 ? part.text : ` · ${part.text}`}
          </Text>
        ),
      )}
    </Box>
  ))
  used += statusLine.length
  const headerGap = gap('gap-header')

  // The tab row, the open tab bold in the accent.
  const tabs: Array<{ id: PaneTab; label: string }> = [
    { id: 'offers', label: `Offers ${offers.length}` },
    { id: 'rules', label: `Rules ${rules.length}` },
    { id: 'activity', label: 'Activity' },
  ]
  const tabRow = (
    <Box key="tabs" flexDirection="row">
      {tabs.map((item, index) => (
        <Box key={`tab-box-${item.id}`} flexDirection="row">
          {index > 0 && <Text dimColor> · </Text>}
          <Button key={`tab-${item.id}`} plain label={item.label} onPress={() => setTab(item.id)}>
            <Text bold={item.id === tab} underline={item.id === tab} color={item.id === tab ? ACCENT : undefined}>
              {item.label}
            </Text>
          </Button>
        </Box>
      ))}
    </Box>
  )
  used += 1
  body.push(gap('gap-tabs'))

  // A notice block under the tabs on every tab: no key, or the last error.
  const notice = [...noticeLines(status), ...cmemOnlyLines(model)]
  notice.forEach((line, index) => {
    body.push(
      line.opens === true ? (
        <Button key="notice-error" plain label={line.text} onPress={openError}>
          <Text key={`notice-${index}`}>{line.text}</Text>
        </Button>
      ) : (
        <Text key={`notice-${index}`} dimColor={line.dim === true}>
          {line.text}
        </Text>
      ),
    )
    used += rowsOf(line.text)
  })
  if (notice.length > 0) body.push(gap('gap-notice'))

  const more = (key: string, n: number) => (
    <Text key={key} dimColor>
      and {n} more
    </Text>
  )

  if (tab === 'offers') drawOffers()
  else if (tab === 'rules') drawRules()
  else drawActivity()

  return (
    <Box flexDirection="column">
      {statusLine}
      {headerGap}
      {tabRow}
      {body}
    </Box>
  )

  function drawOffers(): void {
    if (status.shadow) {
      const banner = 'Shadow mode: CMem lists what it would have offered. Nothing can be saved.'
      body.push(
        <Text key="shadow-banner" dimColor>
          {banner}
        </Text>,
      )
      used += rowsOf(banner)
      body.push(gap('gap-shadow'))
    }

    if (toolNotice) {
      const remark = `"${cut(shown(toolNotice.text), cols * 2 - 2)}"`
      body.push(
        <Text key="tool-notice" bold>
          {TOOL_NOTICE}
        </Text>,
        <Text key="tool-notice-text" dimColor>
          {remark}
        </Text>,
        <Box key="tool-notice-actions" flexDirection="row">
          <Button key="tool-copy" onPress={(press: { surface?: RenderSurface }) => handlers.onToolNoticeCopy(press?.surface)}>
            Copy text
          </Button>
          <Button key="tool-dismiss" onPress={() => handlers.onToolNoticeDismiss()}>
            Dismiss
          </Button>
        </Box>,
      )
      used += rowsOf(TOOL_NOTICE) + rowsOf(remark) + 1
      if (offers.length > 0 || firstRun || status.review || clashResult) body.push(gap('gap-tool-notice'))
    }

    if (clashResult && !status.shadow) {
      drawClashResult(clashResult)
      // While its rule is being edited the result has the pane to itself; the
      // offers come back on Save or Cancel edit.
      if (edit?.kind === 'rule' && edit.id === clashResult.ruleId) return
    }

    if (firstRun) {
      const heading = `Review ${plural(firstRun.notes, 'memory note')} from ${plural(firstRun.projects, 'project')}?`
      const sent = 'Each note goes to OpenRouter (no training, no retention) and comes back here as an offer.'
      const kept = 'No note is changed or deleted.'
      body.push(
        <Text key="first-run-heading" bold>
          {heading}
        </Text>,
        <Text key="first-run-sent" dimColor>
          {sent}
        </Text>,
        <Text key="first-run-kept" dimColor>
          {kept}
        </Text>,
        gap('gap-first-run'),
        <Box key="first-run-actions" flexDirection="row">
          <Button key="review" variant="primary" onPress={() => handlers.onReview()}>
            Review
          </Button>
          <Button key="review-not-now" onPress={() => handlers.onNotNow()}>
            Not now
          </Button>
        </Box>,
      )
      used += rowsOf(heading) + rowsOf(sent) + rowsOf(kept) + 1
      if (offers.length > 0 || status.review) body.push(gap('gap-first-run-end'))
    }

    if (status.review) {
      const r = status.review
      const line = `Review: batch ${r.batch} of ${r.batches} · ${r.done} of ${plural(r.total, 'note')} · ${plural(r.offers, 'offer')}`
      body.push(
        <Text key="review-progress" dimColor wrap="truncate-end">
          {line}
        </Text>,
      )
      used += 1
    }
    const skippedLine = status.reviewSkipped ? reviewSkippedLine(status.reviewSkipped) : ''
    if (skippedLine !== '') {
      body.push(
        <Text key="review-skipped" dimColor wrap="truncate-end">
          {`Review: ${skippedLine}`}
        </Text>,
      )
      used += 1
    }
    if ((status.review || skippedLine !== '') && offers.length > 0) body.push(gap('gap-review'))

    if (offers.length === 0) {
      if (!firstRun && !status.review && !toolNotice && !clashResult) {
        body.push(
          <Text key="offers-empty" dimColor>
            {EMPTY_HINT}
          </Text>,
        )
        used += rowsOf(EMPTY_HINT)
      }
      return
    }

    const index = Math.min(Math.max(0, offerIndex), offers.length - 1)
    const offer = offers[index]!
    if (offer.kind === 'new') drawNewOffer(offer, index)
    else drawChangeOffer(offer)

    // The other offers after the card, in the order › reaches them: one count
    // line, then one row each with the rule's text and its tags on the right.
    const others = offers.slice(index + 1).concat(offers.slice(0, index))
    const room = PANE_ROWS - used - 2
    if (others.length === 0 || room <= 0) return
    body.push(gap('gap-list'))
    const fromNotes = others.filter(item => item.fromNote !== undefined).length
    const count = `Up next: ${plural(others.length, 'offer')}${fromNotes > 0 ? ` · ${fromNotes} from memory notes` : ''}`
    body.push(
      <Text key="offers-count" bold wrap="truncate-end">
        {cut(count, cols)}
      </Text>,
    )
    used += 1
    const fits = others.length <= room ? others.length : room - 1
    for (const item of others.slice(0, fits)) {
      // The tags sit at the right edge; the text is cut to the room left of them.
      const tags = offerTags(item)
      const textWidth = Math.max(8, cols - tags.length - 2)
      const text = cut(shown(item.text), textWidth).padEnd(textWidth)
      body.push(
        <Text key={`offer-line-${item.id}`} dimColor wrap="truncate-end">
          {`${text}  ${tags}`}
        </Text>,
      )
    }
    if (fits < others.length) body.push(more('offers-more', others.length - fits))
    used += Math.min(room, others.length)
  }

  /**
   * What a note-clash choice left (step 8.14): one line on what happened, the
   * rule's text, and Edit (the Rules tab's edit field for that rule) and Done.
   */
  function drawClashResult(result: NonNullable<PaneClashResult>): void {
    const ruleId = result.ruleId
    const words = CLASH_RESULT_WORDS[result.choice]
    const line = cut(shown(result.text), (cols - 2) * 2)
    const editing = edit?.kind === 'rule' && edit.id === ruleId
    body.push(
      <Text key="clash-result-head" bold color={ACCENT} wrap="truncate-end">
        {cut(words, cols)}
      </Text>,
    )
    used += 1
    // While the field is open it holds the text, so the line is not drawn twice.
    if (!editing) {
      body.push(
        <Box key="clash-result-text" paddingLeft={2}>
          <Text>{line}</Text>
        </Box>,
      )
      used += Math.max(1, Math.ceil(line.length / Math.max(1, cols - 2)))
    }
    const save = editing
      ? drawEditBlock({
          target: { kind: 'rule', id: ruleId },
          fieldKey: 'clash-result-edit-field',
          original: result.text,
          below: 1,
          onSave: async (value: string) => {
            if ((await handlers.onRuleEdit(ruleId, value)) === false) return
            await closeEdit()
            await handlers.onClashResultDone()
          },
        })
      : undefined
    // While editing only Save and Cancel edit show; Done comes back after.
    body.push(
      <Box key="clash-result-actions" flexDirection="row" columnGap={2}>
        {save && (
          <Button key="clash-result-save" variant="primary" onPress={save}>
            Save
          </Button>
        )}
        <Button key="clash-result-edit" onPress={() => toggleEdit({ kind: 'rule', id: ruleId })}>
          {editing ? 'Cancel edit' : 'Edit'}
        </Button>
        {!editing && (
          <Button key="clash-result-done" onPress={() => handlers.onClashResultDone()}>
            Done
          </Button>
        )}
      </Box>,
    )
    used += 1
    if (!editing && (offers.length > 0 || firstRun || status.review)) body.push(gap('gap-clash-result'))
  }

  /** Moving to another offer: the clash result goes, then the index moves. */
  async function moveTo(next: number): Promise<void> {
    if (clashResult) await handlers.onClashResultDone()
    await view.update(offerIndexAtom, () => next)
  }

  function cardHeading(heading: string, index: number | undefined): void {
    body.push(
      <Box key="offer-heading" flexDirection="row">
        <Text bold>{heading}</Text>
        {index !== undefined && offers.length > 1 && (
          <Box key="offer-nav" flexDirection="row">
            <Text> </Text>
            <Button
              key="offer-prev"
              plain
              label="‹"
              onPress={() => moveTo((index - 1 + offers.length) % offers.length)}
            />
            <Text> </Text>
            <Button
              key="offer-next"
              plain
              label="›"
              onPress={() => moveTo((index + 1) % offers.length)}
            />
          </Box>
        )}
      </Box>,
    )
    used += 1
  }

  function drawNewOffer(offer: PaneOffer, index: number): void {
    const shadow = status.shadow
    const id = offer.id
    cardHeading(shadow ? 'Would have offered' : `Offer ${index + 1} of ${offers.length}`, index)

    const editingOffer = !shadow && edit?.kind === 'offer' && edit.id === id
    // While the field is open it holds the text, so the quote is not drawn twice.
    let saveEdit: (() => Promise<void>) | undefined
    if (editingOffer) {
      saveEdit = drawEditBlock({
        target: { kind: 'offer', id },
        fieldKey: `edit-field-${id}`,
        original: offer.text,
        below: 1 + (offer.contradicts ? 1 : 0) + 2,
        onSave: async (value: string) => {
          if (offer.contradicts) {
            // Goes against CLAUDE.md: ask "Save anyway" before the edit is saved.
            await view.update(saveAskAtom, () => ({ id, how: 'edit', text: value }))
            await closeEdit()
            return
          }
          if ((await handlers.onEdit(id, value)) !== false) await closeEdit()
        },
      })
    } else {
      const quoted = `"${cut(shown(offer.text), cols * 3 - 2)}"`
      body.push(<Text key={`offer-text-${id}`}>{quoted}</Text>)
      used += rowsOf(quoted)
    }

    const project = offer.project ?? status.projectName
    const other: RuleScope = offer.scope === 'user' ? 'project' : 'user'
    body.push(
      <Box key={`offer-scope-${id}`} flexDirection="row">
        <Text dimColor wrap="truncate-end">
          Scope: {scopeWords(offer.scope, project)}
        </Text>
        {!shadow && <Text dimColor> · </Text>}
        {!shadow && (
          <Button key={`scope-${id}`} plain label="change" onPress={() => handlers.onChangeScope(id, other)} />
        )}
      </Box>,
    )
    used += 1

    // While editing, When and From memory note show only if they fit with the
    // warning, the blank line and the buttons below them; the edit comes first.
    const rest = (offer.contradicts ? 1 : 0) + 2
    const fits = () => !editingOffer || used + 1 + rest <= PANE_ROWS

    if (offer.when && fits()) {
      body.push(
        <Text key={`offer-when-${id}`} dimColor wrap="truncate-end">
          When: {cut(shown(offer.when), cols - 6)}
        </Text>,
      )
      used += 1
    }

    if (offer.fromNote !== undefined && fits()) {
      body.push(
        <Text key={`offer-from-${id}`} dimColor wrap="truncate-end">
          From memory note: {cut(shown(offer.fromNote), cols - 18)}
        </Text>,
      )
      used += 1
    }

    if (offer.contradicts) {
      body.push(
        <Text key={`offer-contradicts-${id}`} color={ACCENT}>
          {CONTRADICTS_WARNING}
        </Text>,
      )
      used += 1
    }

    if (offer.covered) {
      body.push(
        <Text key={`offer-covered-${id}`} dimColor>
          {coveredLine(offer.covered)}
        </Text>,
      )
      used += 1
    }

    body.push(gap(`gap-actions-${id}`))

    // While editing, the blocking preview waits; it comes back on Cancel edit.
    const preview = offer.hardPreview
    if (offer.canBeHard && preview && !shadow && !editingOffer) {
      const head =
        preview.total === 0
          ? 'No tool calls yet in this session.'
          : `If saved as blocking, this rule would have blocked ${preview.count} of the last ${plural(preview.total, 'tool call')}.`
      body.push(
        <Text key={`hard-head-${id}`} dimColor>
          {head}
        </Text>,
      )
      used += rowsOf(head)
      // Keep a row for Save as hard, its gap and one for the buttons below it, and
      // with other offers four for the list: its gap, count, one row and "and N more".
      const room = Math.max(0, PANE_ROWS - used - 3 - (offers.length > 1 ? 4 : 0))
      preview.calls.slice(0, room).forEach((call, at) => {
        body.push(
          <Text key={`hard-call-${id}-${at}`} dimColor wrap="truncate-end">
            {cut(shown(call), cols)}
          </Text>,
        )
        used += 1
      })
      body.push(
        <Box key={`hard-save-row-${id}`} flexDirection="row">
          <Button
            key={`hard-save-${id}`}
            variant="primary"
            onPress={
              offer.contradicts
                ? () => view.update(saveAskAtom, () => ({ id, how: 'hard' }))
                : () => handlers.onSaveAsHard(id)
            }
          >
            Save as blocking
          </Button>
        </Box>,
      )
      used += 1
      body.push(gap(`gap-hard-${id}`))
    }

    if (dismissAsk === id) {
      const answer = async (reason: DismissReason) => {
        await handlers.onDismiss(id, reason)
        await view.update(dismissAtom, () => null)
      }
      body.push(
        <Box key={`dismiss-ask-${id}`} flexDirection="row">
          <Text>Why dismiss? </Text>
          <Button key={`not-rule-${id}`} onPress={() => answer('not_rule')}>
            Not a rule
          </Button>
          <Button key={`not-now-${id}`} onPress={() => answer('not_now')}>
            Not now
          </Button>
        </Box>,
      )
      used += 1
      return
    }

    if (!shadow && saveAsk?.id === id) {
      const ask = saveAsk
      body.push(
        <Box key={`save-ask-${id}`} flexDirection="row">
          <Button
            key={`save-anyway-${id}`}
            variant="primary"
            onPress={async () => {
              if (ask.how === 'hard') await handlers.onSaveAsHard(id)
              else if (ask.how === 'edit') {
                // An edit that did not go through opens its field again.
                if ((await handlers.onEdit(id, ask.text ?? '')) === false) {
                  await view.update(editDraftAtom, () => ({ kind: 'offer', id, draft: ask.text ?? '', version: 0 }))
                  await view.update(editAtom, () => ({ kind: 'offer', id }))
                }
              } else await handlers.onSave(id)
              await view.update(saveAskAtom, () => null)
            }}
          >
            Save anyway
          </Button>
          <Button key={`save-cancel-${id}`} onPress={() => view.update(saveAskAtom, () => null)}>
            Cancel
          </Button>
        </Box>,
      )
      used += 1
      return
    }

    // Step 8.13: a covered offer has two buttons. Dismiss is not "not a rule",
    // so it is never counted as a false offer.
    if (offer.covered && !shadow && !editingOffer) {
      body.push(
        <Box key={`offer-actions-${id}`} flexDirection="row">
          <Button
            key={`save-too-${id}`}
            variant="primary"
            onPress={offer.contradicts ? () => view.update(saveAskAtom, () => ({ id, how: 'save' })) : () => handlers.onSave(id)}
          >
            Save in CMem too
          </Button>
          <Button key={`dismiss-covered-${id}`} onPress={() => handlers.onDismiss(id, 'not_now')}>
            Dismiss
          </Button>
        </Box>,
      )
      used += 1
      return
    }

    // In shadow mode only Dismiss is live; the rest are drawn dim. While editing
    // only Save (what the field holds) and Cancel edit show.
    body.push(
      <Box key={`offer-actions-${id}`} flexDirection="row">
        <Button
          key={`save-${id}`}
          variant={shadow ? undefined : 'primary'}
          dimColor={shadow}
          onPress={
            shadow
              ? noop
              : saveEdit
                ? saveEdit
                : offer.contradicts
                  ? () => view.update(saveAskAtom, () => ({ id, how: 'save' }))
                  : () => handlers.onSave(id)
          }
        >
          Save
        </Button>
        <Button
          key={`edit-${id}`}
          dimColor={shadow}
          onPress={shadow ? noop : () => toggleEdit({ kind: 'offer', id })}
        >
          {editingOffer ? 'Cancel edit' : 'Edit'}
        </Button>
        {!editingOffer && offer.canBeHard && !preview && (
          <Button key={`hard-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onMakeHard(id)}>
            Block if broken
          </Button>
        )}
        {!editingOffer && (
          <Button key={`dismiss-${id}`} onPress={() => view.update(dismissAtom, () => id)}>
            Dismiss
          </Button>
        )}
      </Box>,
    )
    used += 1
  }

  /** An update or a clash: the old rule (or the note) beside the new text. */
  function drawChangeOffer(offer: PaneOffer): void {
    const id = offer.id
    const shadow = status.shadow
    const noteClash = offer.kind === 'clash' && offer.note !== undefined
    const heading = shadow
      ? 'Would have offered'
      : offer.kind === 'update'
        ? 'Update to a rule you have'
        : noteClash
          ? 'Clash: a memory note and a rule disagree'
          : 'Clash: a new rule and a rule you have disagree'
    cardHeading(heading, offers.indexOf(offer))

    const textWidth = Math.max(1, cols - 2)
    // The terminal wraps by words, so rows are counted the same way.
    const textRows = (text: string) => wordRows(text, textWidth)
    // Each side is a block of its own: a bold label with its source, then its text indented
    // below, and a blank row between the two sides, so it is clear which text is which.
    // A clash's clashing words (step 8.16) are drawn bold in the accent.
    const pair = (key: string, label: string, text: string, source: string, bright: boolean, maxRows = 2, quote?: string) => {
      // A window of maxRows rows by characters; shrunk until it also fits them wrapped by words.
      let room = textWidth * maxRows
      let line = windowAround(shown(text), quote, room)
      while (textRows(line) > maxRows && room > textWidth) {
        room -= Math.max(4, Math.floor(textWidth / 4))
        line = windowAround(shown(text), quote, room)
      }
      const found = findQuote(line, quote)
      body.push(
        <Box key={`${key}-label`} flexDirection="row">
          <Text bold>{label}</Text>
          <Text dimColor wrap="truncate-end">
            {` · ${cut(shown(source), Math.max(1, cols - label.length - 3))}`}
          </Text>
        </Box>,
        <Box key={`${key}-text`} paddingLeft={2}>
          {found ? (
            <Text key={`${key}-marked`} bold={bright}>
              {line.slice(0, found.at)}
              <Text key={`${key}-quote`} bold color={ACCENT}>
                {line.slice(found.at, found.at + found.length)}
              </Text>
              {line.slice(found.at + found.length)}
            </Text>
          ) : (
            <Text bold={bright}>{line}</Text>
          )}
        </Box>,
      )
      used += 1 + textRows(line)
    }

    const old = offer.old ?? { text: '', source: '' }
    // Two notes with no rule: only Keep both, since there is no rule to merge, keep or replace.
    const ruleButtons = noteClash && offer.noRule !== true
    const merging = ruleButtons && !shadow && edit?.kind === 'clash' && edit.id === id
    // Claude's reading of the clash (step 8.16): the clashing words, why, and a rule to accept.
    const resolution = ruleButtons ? offer.resolution : undefined
    const suggestion = resolution?.state === 'ready' ? resolution : undefined
    const loading = resolution?.state === 'loading'
    const failedReason = resolution?.state === 'failed' ? resolution.reason : undefined
    const RULE_MAX_ROWS = 6
    const ruleLine = shown(old.text)
    const ruleRows = Math.min(RULE_MAX_ROWS, textRows(ruleLine))
    const whyLine = suggestion?.why ? `Why: ${shown(suggestion.why)}` : ''
    const suggestedLine = suggestion ? shown(suggestion.text) : ''
    const clashHint = suggestion
      ? 'Accept and Edit replace the rule with the suggestion · Both apply keeps both · Use the note replaces the rule · Keep the rule links the note to it'
      : 'Both apply keeps both · Use the note replaces the rule · Merge edits one rule from both · Keep the rule links the note to it'
    let saveMerge: (() => Promise<void>) | undefined
    if (noteClash) {
      // The rule is shown whole; the note gets the rows left, two at least, with its clashing words in view.
      // After the note: a blank line, the rule, Claude's part, a blank line, the buttons and the hint.
      const claudeRows = suggestion
        ? (whyLine ? 1 + rowsOf(whyLine) : 0) + 1 + 1 + Math.min(SUGGESTED_MAX_ROWS, textRows(suggestedLine))
        : loading || failedReason !== undefined
          ? 2
          : 0
      const afterNote = merging
        ? 1 + 1 + blockRowsWith(EDIT_FIELD_ROWS, draftFor({ kind: 'clash', id })) + 1
        : 1 +
          1 +
          ruleRows +
          claudeRows +
          1 +
          (ruleButtons ? (suggestion ? 2 : 1) + rowsOf(clashHint) : 1)
      const room = PANE_ROWS - used - 1 - afterNote
      const noteRows = merging ? (room < 2 ? 1 : 2) : Math.max(2, Math.min(8, room))
      pair(`note-${id}`, 'Memory note', offer.note!.text, offer.note!.path, false, noteRows, suggestion?.noteQuote)
      body.push(gap(`gap-pair-${id}`))
      if (merging) {
        // The rule's text shows once, in the merge field, under what saving it does.
        body.push(
          <Box key={`merge-label-${id}`} flexDirection="row">
            <Text bold>Merged rule</Text>
            <Text dimColor wrap="truncate-end">
              {cut(' · replaces the rule; the note stays as it is', Math.max(1, cols - 11))}
            </Text>
          </Box>,
        )
        used += 1
        saveMerge = drawEditBlock({
          target: { kind: 'clash', id },
          fieldKey: `merge-field-${id}`,
          original: old.text,
          below: 1,
          onSave: async (value: string) => {
            if ((await handlers.onMerge(id, value)) !== false) await closeEdit()
          },
        })
      } else {
        // The rule is shown whole (up to six rows), with its clashing words marked.
        pair(`rule-${id}`, 'Rule', old.text, old.source, false, ruleRows, suggestion?.ruleQuote)
        if (suggestion) {
          if (whyLine) {
            body.push(gap(`gap-why-${id}`))
            body.push(
              <Text key={`why-${id}`}>
                <Text key={`why-label-${id}`} bold>
                  Why:
                </Text>
                {` ${shown(suggestion.why)}`}
              </Text>,
            )
            used += rowsOf(whyLine)
          }
          body.push(gap(`gap-suggested-${id}`))
          let room = textWidth * SUGGESTED_MAX_ROWS
          let line = cut(suggestedLine, room)
          while (textRows(line) > SUGGESTED_MAX_ROWS && room > textWidth) {
            room -= Math.max(4, Math.floor(textWidth / 4))
            line = cut(suggestedLine, room)
          }
          body.push(
            <Box key={`suggested-${id}-label`} flexDirection="row">
              <Text bold color={ACCENT}>
                Suggested rule
              </Text>
              <Text dimColor wrap="truncate-end">
                {cut(' · Claude wrote it; it replaces the rule', Math.max(1, cols - 14))}
              </Text>
            </Box>,
            <Box key={`suggested-${id}-text`} paddingLeft={2}>
              <Text bold>{line}</Text>
            </Box>,
          )
          used += 1 + textRows(line)
        } else if (loading || failedReason !== undefined) {
          body.push(gap(`gap-reading-${id}`))
          body.push(
            <Text key={`reading-${id}`} dimColor wrap="truncate-end">
              {loading ? READING_WORDS : cut(noSuggestionWords(failedReason!), cols)}
            </Text>,
          )
          used += 1
        }
      }
    } else {
      pair(`old-${id}`, 'Old', old.text, old.source, false)
      body.push(gap(`gap-pair-${id}`))
      const heard = offer.heard ?? (offer.fromNote !== undefined ? `from memory note ${offer.fromNote}` : 'heard just now')
      pair(`new-${id}`, 'New', offer.text, heard, true)
    }

    // The edit block ends in a blank line of its own.
    if (!saveMerge) body.push(gap(`gap-actions-${id}`))

    /** One dim line under the buttons that says what each one does. */
    const hint = (key: string, text: string) => {
      body.push(
        <Text key={key} dimColor>
          {text}
        </Text>,
      )
      used += rowsOf(text)
    }

    // In shadow mode the clash's buttons are all drawn dim and do nothing.
    // While merging only Save (what the field holds) and Cancel merge show.
    if (saveMerge) {
      body.push(
        <Box key={`clash-actions-${id}`} flexDirection="row" columnGap={2}>
          <Button key={`merge-save-${id}`} variant="primary" onPress={saveMerge}>
            Save
          </Button>
          <Button key={`merge-${id}`} onPress={() => toggleEdit({ kind: 'clash', id })}>
            Cancel merge
          </Button>
        </Box>,
      )
      used += 1
    } else if (ruleButtons && suggestion) {
      // Claude's suggestion first, to take as it is or to change; the other choices on a row below.
      const editSuggestion = async () => {
        await view.update(editDraftAtom, () => ({ kind: 'clash', id, draft: maskKeys(suggestion.text), version: 0 }))
        await view.update(editAtom, () => ({ kind: 'clash', id }))
      }
      body.push(
        <Box key={`suggest-actions-${id}`} flexDirection="row" columnGap={2}>
          <Button
            key={`accept-${id}`}
            variant={shadow ? undefined : 'primary'}
            dimColor={shadow}
            onPress={shadow ? noop : () => handlers.onMerge(id, suggestion.text)}
          >
            Accept suggestion
          </Button>
          <Button key={`edit-suggestion-${id}`} dimColor={shadow} onPress={shadow ? noop : editSuggestion}>
            Edit
          </Button>
        </Box>,
        <Box key={`clash-actions-${id}`} flexDirection="row" columnGap={2}>
          <Button key={`both-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onBothApply(id)}>
            Both apply
          </Button>
          <Button key={`use-note-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onUseNote(id)}>
            Use the note
          </Button>
          <Button key={`keep-rule-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onKeepRule(id)}>
            Keep the rule
          </Button>
        </Box>,
      )
      used += 2
      hint(`clash-hint-${id}`, clashHint)
    } else if (ruleButtons) {
      body.push(
        <Box key={`clash-actions-${id}`} flexDirection="row" columnGap={2}>
          <Button
            key={`both-${id}`}
            variant={shadow ? undefined : 'primary'}
            dimColor={shadow}
            onPress={shadow ? noop : () => handlers.onBothApply(id)}
          >
            Both apply
          </Button>
          <Button key={`use-note-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onUseNote(id)}>
            Use the note
          </Button>
          <Button key={`merge-${id}`} dimColor={shadow} onPress={shadow ? noop : () => toggleEdit({ kind: 'clash', id })}>
            Merge
          </Button>
          <Button key={`keep-rule-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onKeepRule(id)}>
            Keep the rule
          </Button>
        </Box>,
      )
      used += 1
      hint(`clash-hint-${id}`, clashHint)
    } else if (noteClash) {
      body.push(
        <Box key={`clash-actions-${id}`} flexDirection="row" columnGap={2}>
          <Button key={`keep-both-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onKeepBoth(id)}>
            Keep both
          </Button>
        </Box>,
      )
      used += 1
    } else {
      body.push(
        <Box key={`update-actions-${id}`} flexDirection="row" columnGap={2}>
          <Button
            key={`replace-${id}`}
            variant={shadow ? undefined : 'primary'}
            dimColor={shadow}
            onPress={shadow ? noop : () => handlers.onReplace(id)}
          >
            Use new
          </Button>
          <Button key={`keep-both-${id}`} dimColor={shadow} onPress={shadow ? noop : () => handlers.onKeepBoth(id)}>
            Keep both
          </Button>
          <Button key={`keep-old-${id}`} onPress={() => handlers.onKeepOld(id)}>
            Keep old
          </Button>
        </Box>,
      )
      used += 1
      hint(
        `update-hint-${id}`,
        'Use new replaces the old rule · Keep both saves the new one as well · Keep old drops this offer',
      )
    }
  }

  /** One row: Turn on, its question, or Keep while the trial runs (`/cmem-only off` turns it off). */
  function drawCmemOnly(): void {
    const only = model.cmemOnly
    if (only === undefined) return
    const on = status.cmemOnly != null
    const confirm = on ? null : only.confirm
    let words = ''
    if (confirm) {
      words =
        `Back up ${plural(confirm.notes, 'note')} from ${plural(confirm.projects, 'project')} ` +
        `to ${confirm.folder}. Applies to new sessions. `
      body.push(
        <Box key="cmem-only-row" flexDirection="row">
          <Text>{`${shown(words)} `}</Text>
          <Button key="cmem-only-on" variant="primary" onPress={() => handlers.onCmemOnlyOn()}>
            Turn on
          </Button>
          <Button key="cmem-only-cancel" onPress={() => handlers.onCmemOnlyCancel()}>
            Cancel
          </Button>
        </Box>,
      )
    } else if (on) {
      if (status.cmemOnly?.kept) return
      words = 'CMem-only: '
      body.push(
        <Box key="cmem-only-row" flexDirection="row">
          <Text dimColor>{`${shown(words)} `}</Text>
          {status.cmemOnly?.kept ? null : (
            <Button key="cmem-only-keep" onPress={() => handlers.onCmemOnlyKeep()}>
              Keep
            </Button>
          )}
        </Box>,
      )
    } else {
      body.push(
        <Box key="cmem-only-row" flexDirection="row">
          <Button key="cmem-only-ask" onPress={() => handlers.onCmemOnlyAsk()}>
            Turn on CMem-only
          </Button>
        </Box>,
      )
    }
    used += rowsOf(`${words}[ Turn on ] [ Cancel ]`)
    body.push(gap('gap-cmem-only'))
  }

  /** The line above the filter when a rule listens for a common word (step 8.24). */
  function drawBroadLine(count: number): void {
    const words = count === 1 ? '1 rule listens for common words ' : `${count} rules listen for common words `
    body.push(
      <Box key="broad-line" flexDirection="row">
        <Text>{words}</Text>
        <Button key="broad-review" onPress={() => view.update(broadReviewAtom, () => ({ index: 0 }))}>
          Review
        </Button>
      </Box>,
    )
    used += rowsOf(`${words}[ Review ]`)
  }

  /**
   * The common-words review (step 8.24), one rule at a time as the clash review is:
   * its text, the words it listens for with the common ones marked, a button per
   * suggestion, then Edit words, Keep and Next. Nothing changes until a press.
   */
  function drawBroadReview(broad: BroadRule[], review: BroadReview): void {
    const index = Math.min(Math.max(0, review.index), broad.length - 1)
    const item = broad[index]!
    const editing = review.words !== undefined
    const textWidth = Math.max(1, cols - 2)
    const closeField = () => view.update(broadReviewAtom, v => (v ? { index: v.index } : v))

    const heading = `Common trigger words · ${index + 1} of ${broad.length}`
    body.push(
      <Box key="broad-heading" flexDirection="row" columnGap={2}>
        <Text bold>{heading}</Text>
        <Button key="broad-back" onPress={() => view.update(broadReviewAtom, () => null)}>
          Back to list
        </Button>
      </Box>,
    )
    used += rowsOf(`${heading}  [ Back to list ]`)
    body.push(gap('gap-broad-heading'))

    // The words it listens for, the common ones bold in the accent; a long list ends in "+N more".
    const common = new Set(item.broad.map(word => word.toLowerCase()))
    const label = 'Listens for: '
    const room = cols * 2 - label.length - 8
    const listed: string[] = []
    let length = 0
    for (const word of item.words) {
      const add = (listed.length > 0 ? 2 : 0) + shown(word).length
      if (listed.length > 0 && length + add > room) break
      listed.push(word)
      length += add
    }
    const left = item.words.length - listed.length
    const wordsLine = `${label}${listed.map(shown).join(', ')}${left > 0 ? ` +${left} more` : ''}`

    // Under the words: the suggestions on one row when they fit, else one per row.
    const labels = item.suggestions.map(s => shown(s.label))
    const inline = 'Try instead: '.length + labels.reduce((sum, l) => sum + l.length + 6, 0) <= cols
    const suggestionRows = labels.length === 0 ? 1 : inline ? 1 : 1 + labels.length
    const hintText =
      `Marked words are common. ${labels.length > 0 ? 'A suggestion or Edit words' : 'Edit words'} tightens it` +
      ` · Keep stops asking${broad.length > 1 ? ' · Next skips' : ''}`
    const restRows = editing
      ? 1 + wordRows(wordsLine, cols) + 1 + 1 + 1 + 1 + 1
      : 1 + wordRows(wordsLine, cols) + 1 + suggestionRows + 1 + 1 + wordRows(hintText, cols)
    const ruleMax = Math.max(1, Math.min(3, PANE_ROWS - used - restRows))

    // The rule's text, quoted, cut to the rows it has.
    const quoted = (max: number) => `"${cut(shown(item.text), Math.max(1, max - 2))}"`
    let roomChars = textWidth * ruleMax
    let ruleLine = quoted(roomChars)
    while (wordRows(ruleLine, cols) > ruleMax && roomChars > textWidth) {
      roomChars -= Math.max(4, Math.floor(textWidth / 4))
      ruleLine = quoted(roomChars)
    }
    body.push(
      <Text key="broad-rule" bold>
        {ruleLine}
      </Text>,
    )
    used += wordRows(ruleLine, cols)
    body.push(gap('gap-broad-rule'))

    body.push(
      <Text key="broad-words">
        <Text key="broad-words-label" bold>
          {label}
        </Text>
        {listed.flatMap((word, at) => [
          at > 0 ? ', ' : '',
          common.has(word.toLowerCase()) ? (
            <Text key={`broad-word-${at}`} bold color={ACCENT}>
              {shown(word)}
            </Text>
          ) : (
            shown(word)
          ),
        ])}
        {left > 0 ? <Text key="broad-words-more" dimColor>{` +${left} more`}</Text> : null}
      </Text>,
    )
    used += wordRows(wordsLine, cols)
    body.push(gap('gap-broad-words'))

    if (editing) {
      // The words in one field, comma-separated; Save writes them, Cancel leaves the rule as it is.
      const save = async (value: string) => {
        if ((await handlers.onBroadSaveWords(item.id, value)) !== false) await closeField()
      }
      body.push(
        <Text key="broad-words-field-label" bold>
          Words, comma-separated:
        </Text>,
        <Box key="broad-words-frame" flexDirection="row" width={cols}>
          <Box key="broad-words-bar" flexDirection="column" width={2}>
            <Text key="broad-words-bar-0" color={FIELD_BAR}>
              {FIELD_BAR_GLYPH}
            </Text>
          </Box>
          <Box key="broad-words-input" flexDirection="column" flexGrow={1} flexShrink={1}>
            <Input
              key={`broad-words-${item.id}`}
              value={review.words ?? ''}
              placeholder="e.g. deploy, release notes"
              submitLabel="Save"
              onInput={(value: string) => view.update(broadReviewAtom, v => (v ? { ...v, words: value } : v))}
              onSubmit={save}
            />
          </Box>
        </Box>,
      )
      used += 2
      body.push(gap('gap-broad-field'))
      body.push(
        <Box key="broad-field-actions" flexDirection="row" columnGap={2}>
          <Button
            key="broad-words-save"
            variant="primary"
            onPress={async () => save((await view.read(broadReviewAtom))?.words ?? review.words ?? '')}
          >
            Save
          </Button>
          <Button key="broad-words-cancel" onPress={closeField}>
            Cancel
          </Button>
        </Box>,
      )
      used += 1
      return
    }

    // One button per suggestion: a press writes its words as the rule's whole list.
    const use = (at: number) => () => handlers.onBroadUse(item.id, item.suggestions[at]!.words)
    const suggestionButton = (l: string, at: number, max: number) => (
      <Button key={`broad-use-${at}`} variant={at === 0 ? 'primary' : undefined} onPress={use(at)}>
        {cut(l, max)}
      </Button>
    )
    if (labels.length === 0) {
      body.push(
        <Text key="broad-none" dimColor wrap="truncate-end">
          {cut('No tighter words found; Edit words to pick your own.', cols)}
        </Text>,
      )
    } else if (inline) {
      body.push(
        <Box key="broad-suggestions" flexDirection="row" columnGap={2}>
          <Text bold>Try instead:</Text>
          {labels.map((l, at) => suggestionButton(l, at, cols))}
        </Box>,
      )
    } else {
      body.push(
        <Text key="broad-suggestions-label" bold>
          Try instead:
        </Text>,
        ...labels.map((l, at) => (
          <Box key={`broad-suggestion-row-${at}`} flexDirection="row" paddingLeft={2}>
            {suggestionButton(l, at, Math.max(1, cols - 6))}
          </Box>
        )),
      )
    }
    used += suggestionRows
    body.push(gap('gap-broad-actions'))

    // Keep stops asking about this rule's common words; Next shows the next rule.
    const keep = async () => {
      for (const word of item.broad) await handlers.onBroadKeep(item.id, word)
    }
    body.push(
      <Box key="broad-actions" flexDirection="row" columnGap={2}>
        <Button
          key="broad-edit"
          onPress={() => view.update(broadReviewAtom, () => ({ index, words: item.words.join(', ') }))}
        >
          Edit words
        </Button>
        <Button key="broad-keep" onPress={keep}>
          Keep
        </Button>
        {broad.length > 1 && (
          <Button key="broad-next" onPress={() => view.update(broadReviewAtom, () => ({ index: (index + 1) % broad.length }))}>
            Next
          </Button>
        )}
      </Box>,
    )
    used += 1
    body.push(
      <Text key="broad-hint" dimColor>
        {hintText}
      </Text>,
    )
    used += wordRows(hintText, cols)
  }

  function drawRules(): void {
    drawCmemOnly()
    const broad = model.broad ?? []
    if (broad.length > 0 && broadReview) {
      drawBroadReview(broad, broadReview)
      return
    }
    if (rules.length === 0) {
      body.push(
        <Text key="rules-empty">No rules yet.</Text>,
        <Text key="rules-empty-hint" dimColor>
          {EMPTY_HINT}
        </Text>,
      )
      used += 1 + rowsOf(EMPTY_HINT)
      return
    }

    if (broad.length > 0) drawBroadLine(broad.length)
    body.push(
      <Input
        key="rules-filter"
        label="Filter:"
        placeholder="type to filter"
        value={filter}
        onInput={(value: string) => view.update(filterAtom, () => value)}
        onSubmit={(value: string) => view.update(filterAtom, () => value)}
      />,
    )
    used += 1

    const needle = filter.trim().toLowerCase()
    const matching = needle ? rules.filter(rule => shown(rule.text).toLowerCase().includes(needle)) : rules
    const groups: Array<{ scope: RuleScope; heading: string; rows: PaneRule[] }> = [
      { scope: 'user', heading: 'Yours', rows: matching.filter(rule => rule.group === 'user') },
    ]
    if (status.projectName || rules.some(rule => rule.group === 'project')) {
      groups.push({
        scope: 'project',
        heading: status.projectName ? `This project · ${status.projectName}` : 'This project',
        rows: matching.filter(rule => rule.group === 'project'),
      })
    }

    const proven = rules.filter(rule => rule.note?.state === 'proven').length
    const editing = edit?.kind === 'rule'
    const noteAsk = model.notes?.confirm ?? null
    const noteNotice = model.notes?.notice ?? null
    const askWords = noteAsk ? `${noteAsk.text} ` : ''
    const noticeWords = noteNotice
      ? `${noteNotice.text}${noteNotice.changed === undefined ? '' : ` ${shown(noteNotice.changed)}`} `
      : ''
    const noteRows = (noteAsk ? rowsOf(`${askWords}[ Remove anyway ] [ Cancel ]`) : 0) +
      (noteNotice ? rowsOf(`${noticeWords}[ Close ]`) : 0)
    // Rows kept for the group headings, the gap above the actions, the footer, the
    // action row, the edit block and a note question.
    const editRule = editing ? rules.find(rule => rule.id === edit.id) : undefined
    const editRows = editRule ? editBlockRows({ kind: 'rule', id: editRule.id }, editRule.text) : 0
    const fixed = groups.length + 1 + (proven > 0 ? 1 : 0) + 1 + editRows + noteRows
    const fits = fitGroups(
      groups.map(group => group.rows.length),
      PANE_ROWS - used - fixed,
    )
    const visible = groups.flatMap((group, at) => group.rows.slice(0, fits[at]))
    // The rule being edited stays selected even when the list is cut above it.
    const selected = editRule ?? visible.find(rule => rule.id === selectedId) ?? visible[0]

    groups.forEach((group, at) => {
      body.push(
        <Text key={`group-${group.scope}`} bold>
          {group.heading} ({group.rows.length})
        </Text>,
      )
      used += 1
      for (const rule of group.rows.slice(0, fits[at])) {
        const line = ruleLine(rule, rule.note?.state === 'removed' ? cols - 12 : cols - 2)
        const isSelected = rule.id === selected?.id
        body.push(
          <Box key={`rule-row-${rule.id}`} flexDirection="row">
            <Button
              key={`rule-${rule.id}`}
              plain
              label={line}
              variant={isSelected ? 'primary' : undefined}
              dimColor={rule.note?.state === 'removed'}
              onPress={() => view.update(selectedRuleAtom, () => rule.id)}
            />
            {rule.note?.state === 'removed' && (
              <Button key={`restore-${rule.id}`} onPress={() => handlers.onRestore(rule.id)}>
                Restore
              </Button>
            )}
          </Box>,
        )
        used += 1
      }
      const hidden = group.rows.length - (fits[at] ?? 0)
      if (hidden > 0) {
        body.push(more(`group-more-${group.scope}`, hidden))
        used += 1
      }
    })

    if (proven > 0 || noteAsk || noteNotice || selected) body.push(gap('gap-rule-actions'))

    if (proven > 0) {
      body.push(
        <Box key="proven-row" flexDirection="row">
          <Button key="remove-proven" onPress={() => handlers.onRemoveAllProven()}>
            {`Remove all proven (${proven})`}
          </Button>
        </Box>,
      )
      used += 1
    }

    if (noteAsk) {
      body.push(
        <Box key="note-ask" flexDirection="row">
          <Text>{askWords}</Text>
          <Button key="note-remove-anyway" onPress={() => handlers.onRemoveNote(noteAsk.ruleId, true)}>
            Remove anyway
          </Button>
          <Button key="note-remove-cancel" onPress={() => handlers.onRemoveNoteCancel()}>
            Cancel
          </Button>
        </Box>,
      )
      used += rowsOf(`${askWords}[ Remove anyway ] [ Cancel ]`)
    }
    if (noteNotice) {
      body.push(
        <Box key="note-notice" flexDirection="row">
          <Text>{noticeWords}</Text>
          <Button key="note-notice-close" onPress={() => handlers.onRemoveNoteCancel()}>
            Close
          </Button>
        </Box>,
      )
      used += rowsOf(`${noticeWords}[ Close ]`)
    }

    if (!selected) return
    const removable = selected.note?.state === 'migrated' || selected.note?.state === 'proven'

    const editingSelected = editing && edit?.id === selected.id
    const save = editingSelected
      ? drawEditBlock({
          target: { kind: 'rule', id: selected.id },
          fieldKey: 'rule-edit-field',
          original: selected.text,
          onSave: async (value: string) => {
            if ((await handlers.onRuleEdit(selected.id, value)) !== false) await closeEdit()
          },
        })
      : undefined

    // While editing only Save (what the field holds) and Cancel edit show.
    body.push(
      <Box key="rule-actions" flexDirection="row">
        <Text>Selected: </Text>
        {save && (
          <Button key="rule-save" variant="primary" onPress={save}>
            Save
          </Button>
        )}
        <Button key="rule-edit" onPress={() => toggleEdit({ kind: 'rule', id: selected.id })}>
          {editingSelected ? 'Cancel edit' : 'Edit'}
        </Button>
        {!save && (
          <Button key="rule-hard" onPress={() => handlers.onRuleSetHard(selected.id, !selected.hard)}>
            {selected.hard ? 'Stop blocking' : 'Block if broken'}
          </Button>
        )}
        {!save && (
          <Button key="rule-retire" onPress={() => handlers.onRuleRetire(selected.id)}>
            Retire
          </Button>
        )}
        {!save && removable && (
          <Button key="rule-remove-note" onPress={() => handlers.onRemoveNote(selected.id)}>
            Remove note
          </Button>
        )}
      </Box>,
    )
    used += 1
  }

  function drawActivity(): void {
    // Step 8.17: This chat / All chats, drawn like the tabs, above the list.
    const scope = model.activityScope
    if (scope !== undefined && PANE_ROWS - used > 0) {
      const choices: Array<{ id: 'this' | 'all'; label: string }> = [
        { id: 'this', label: 'This chat' },
        { id: 'all', label: 'All chats' },
      ]
      body.push(
        <Box key="activity-scope" flexDirection="row">
          <Text dimColor>Show: </Text>
          {choices.map((item, index) => (
            <Box key={`activity-scope-box-${item.id}`} flexDirection="row">
              {index > 0 && <Text dimColor> · </Text>}
              <Button
                key={`activity-scope-${item.id}`}
                plain
                label={item.label}
                onPress={() => handlers.onActivityScope(item.id)}
              >
                <Text
                  bold={item.id === scope.scope}
                  underline={item.id === scope.scope}
                  color={item.id === scope.scope ? ACCENT : undefined}
                >
                  {item.label}
                </Text>
              </Button>
            </Box>
          ))}
        </Box>,
      )
      used += 1
      if (activity.length === 0 && PANE_ROWS - used > 0) {
        body.push(
          <Text key="activity-empty" dimColor>
            {scope.scope === 'this' && scope.allChats > 0
              ? 'Nothing in this chat yet. All chats shows the others.'
              : 'Nothing yet. Rules added to a prompt, refused calls and offers show here.'}
          </Text>,
        )
        used += 1
      }
    }
    const all = PANE_ROWS - used
    if (activity.length === 0 || all <= 0) return
    // A selected row's details sit below the list: a gap, the bold "Details" line, then its lines.
    const chosen = selectedActivity == null ? undefined : activity.find(item => item.key === selectedActivity)
    // Step 8.17: the details wrap, so a rule's whole text shows.
    // Step 8.21: labelled lines sit beside a dim label gutter; plain lines (older rows) keep the chat under the time.
    const detailLines: PaneDetail[] = (() => {
      if (chosen === undefined) return []
      const raw = chosen.details
      if (raw.every(line => typeof line === 'string')) {
        const plain = raw as string[]
        const lines =
          chosen.chat === undefined ? plain : [plain[0] ?? '', `Chat: ${chosen.chat.label}`, ...plain.slice(1)]
        return lines.map(line => ({ text: shown(line) }))
      }
      return raw.map(line => (typeof line === 'string' ? { text: shown(line) } : { ...line, text: shown(line.text) }))
    })()
    // Below 40 columns the label goes in front of its text instead of in a gutter.
    const gutter = cols >= 40 ? DETAIL_GUTTER : 0
    const detailRowsOf = (line: PaneDetail): number => {
      if (line.label === undefined) return line.text === '' ? 1 : wordRows(line.text, Math.max(10, cols - 2))
      if (gutter === 0) return wordRows(`${line.label} ${line.text}`.trim(), Math.max(10, cols - 2))
      return wordRows(line.text, Math.max(10, cols - 2 - gutter))
    }
    const detailWrapRows = detailLines.reduce((sum, line) => sum + detailRowsOf(line), 0)
    // The cause and what to do wrap, so a command is never cut.
    const helpLines = (chosen?.help ?? []).map(line => shown(line))
    const helpRows = helpLines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / Math.max(10, cols - 2))), 0)
    // Try again sits on the newest error's row while its prompt is held in memory.
    const canRetry =
      chosen !== undefined && missedPrompt != null && missedPrompt !== '' && chosen.key === status.lastError?.key
    const detailRows = chosen === undefined ? 0 : 2 + detailWrapRows + helpRows + (canRetry ? 1 : 0)
    const room = Math.max(1, all - detailRows)
    const fits = activity.length <= room ? activity.length : Math.max(1, room - 1)
    // Step 8.21: the opened row stays in the list, last, when its details leave room for fewer rows than its place.
    const chosenAt = chosen === undefined ? -1 : activity.indexOf(chosen)
    const visible =
      chosenAt < fits ? activity.slice(0, fits) : [...activity.slice(0, fits - 1), chosen as PaneActivity]
    visible.forEach((item, at) => {
      const isSelected = item.key === chosen?.key
      // In All chats a row from another chat leads with its chat, dim, so it is never mistaken for this one.
      // The tag gives way first, so a missed row keeps its "Nothing was blocked." in the width.
      const need = item.verb === 'missed' ? 31 : 12
      const tagMax = Math.max(6, Math.min(18, cols - item.time.length - 13 - need - 3))
      const tag =
        scope?.scope === 'all' && item.chat !== undefined && !item.chat.current ? `${cut(item.chat.label, tagMax)} · ` : ''
      const room = Math.max(10, cols - item.time.length - 13 - tag.length)
      let text = cut(shown(item.text), room)
      if (item.verb === 'missed' && !/nothing was blocked/i.test(item.text)) {
        // The reason is cut, never the words that say nothing was blocked.
        const tail = ' Nothing was blocked.'
        const reason = shown(item.text).replace(/[.\s]+$/, '')
        const short = cut(reason, Math.max(10, room - tail.length - 1))
        text = short.endsWith('…') ? `${short}${tail}` : `${short}.${tail}`
      }
      // A press selects the row; a press on the selected row clears it.
      const mark = isSelected ? '› ' : '  '
      body.push(
        <Box key={`activity-${at}`} flexDirection="row">
          <Button
            key={`activity-row-${item.key}`}
            plain
            label={`${mark}${item.time}  ${item.verb.padEnd(7)}  ${tag}${text}`}
            onPress={() => view.update(selectedActivityAtom, open => (open === item.key ? null : item.key))}
          >
            <Text bold={isSelected} color={isSelected ? ACCENT : undefined}>
              {mark}
            </Text>
            <Text dimColor={!isSelected}>{`${item.time}  `}</Text>
            <Text color={item.verb === 'refused' ? ACCENT : undefined} dimColor={item.verb === 'missed'}>
              {`${item.verb.padEnd(7)}  `}
            </Text>
            {tag !== '' && <Text dimColor>{tag}</Text>}
            <Text bold={isSelected} dimColor={item.verb === 'missed'} wrap="truncate-end">
              {text}
            </Text>
          </Button>
        </Box>,
      )
    })
    if (visible.length < activity.length) body.push(more('activity-more', activity.length - visible.length))
    used += Math.min(room, activity.length)
    if (chosen === undefined) return
    body.push(
      gap('gap-activity-details'),
      <Text key="activity-details" bold>
        Details
      </Text>,
    )
    used += 1
    detailLines.forEach((line, at) => {
      const bold = line.tone === 'bold'
      const dim = line.tone === 'dim'
      if (line.label === undefined && line.text === '') {
        body.push(<Text key={`activity-detail-${at}`}> </Text>)
      } else if (line.label === undefined) {
        body.push(
          <Box key={`activity-detail-${at}`} paddingLeft={2}>
            <Text bold={bold} dimColor={dim}>
              {line.text}
            </Text>
          </Box>,
        )
      } else if (gutter === 0) {
        body.push(
          <Box key={`activity-detail-${at}`} paddingLeft={2}>
            <Text bold={bold} dimColor={dim}>
              {line.label === '' ? null : (
                <Text key={`activity-detail-label-${at}`} dimColor>{`${line.label} `}</Text>
              )}
              {line.text}
            </Text>
          </Box>,
        )
      } else {
        body.push(
          <Box key={`activity-detail-${at}`} flexDirection="row" paddingLeft={2}>
            <Box key={`activity-detail-label-${at}`} width={gutter} flexShrink={0}>
              <Text dimColor>{line.label}</Text>
            </Box>
            <Box key={`activity-detail-text-${at}`} flexGrow={1} flexShrink={1}>
              <Text bold={bold} dimColor={dim}>
                {line.text}
              </Text>
            </Box>
          </Box>,
        )
      }
    })
    used += detailWrapRows
    helpLines.forEach((line, at) => {
      body.push(
        <Box key={`activity-help-${at}`} paddingLeft={2}>
          <Text>{line}</Text>
        </Box>,
      )
    })
    used += helpRows
    if (canRetry) {
      body.push(
        <Box key="activity-retry" paddingLeft={2} flexDirection="row">
          <Button key="try-again" onPress={() => handlers.onTryAgain()}>
            Try again
          </Button>
        </Box>,
      )
      used += 1
    }
  }
}
