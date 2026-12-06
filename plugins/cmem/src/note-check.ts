/**
 * Migrated or differs (step 5.3): for each active rule saved from an
 * auto-memory note, compare it with the draft the review made of that note
 * and with the note's hash now. The same rule and an unchanged note:
 * `migrated`. Anything else: `differs`, with one clash offer showing the note
 * beside the rule. Notes are only read, never changed, moved or deleted.
 *
 * Only what the pane shows counts: the text (letters and digits, so a comma
 * for a semicolon is the same rule), the scope and the hard mark. The trigger
 * words and `instead` are tuned after the review, so they never make an offer.
 * A rule that now reads as migrated loses its pending `differs` offer.
 */

import { isClassifyAnswer } from './classify'
import type { ClassifyAnswer } from './classify'
import { draftFor } from './capture'
import { addClashOnce, cachePath, excerptOf, readClashes, readManifest, sha256Hex } from './review'
import type { NoteClashEvent } from './review'
import { toPosix } from './paths'
import type { FileSystem, Store } from './store'
import type { OfferDraft, Rule } from '../types'

export type NoteCheckState = 'migrated' | 'differs'

export type NoteCheckDeps = {
  fs: FileSystem
  /** The store root, `<home>/.claude/cmem`. */
  root: string
  /**
   * When given, a rule that differs gets a clash offer, once; with
   * `listOffers` and `removeOffer` too, a migrated rule's pending one goes.
   */
  store?: Pick<Store, 'addOffer'> & Partial<Pick<Store, 'listOffers' | 'removeOffer'>>
  now: () => Date
  log?: (event: NoteClashEvent) => void | Promise<void>
  /**
   * The last check's result (step 8.19), kept by the hook for the session. While
   * the note rules and the review's manifest are as they were, the check reads
   * no note and gives the same states.
   */
  memo?: NoteCheckMemo
}

export type NoteCheckMemo = {
  key?: string
  states?: ReadonlyMap<string, NoteCheckState>
  /** Note texts the pane showed since the last check, by path. */
  texts: Map<string, string>
}

/** What the check's result depends on: each note rule as it is saved, and the review's answers. */
function memoKey(rules: readonly Rule[], items: unknown): string {
  const shown = rules.map(r => [r.id, r.text, r.scope, r.hard, r.project, r.sourceRef, r.noteHash, r.status])
  return JSON.stringify([shown, items])
}

/** The words the user reads: letters and digits only, in lower case. */
function sameWords(a: string | undefined, b: string | undefined): boolean {
  const key = (text: string | undefined) => (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return key(a) === key(b)
}

/** True when the rule says what the draft says, as the pane shows it: the words, the scope and the hard mark. */
export function sameAsDraft(rule: Rule, draft: OfferDraft): boolean {
  return sameWords(rule.text, draft.text) && rule.scope === (draft.scope ?? 'user') && rule.hard === (draft.hard ?? false)
}

/** A note's path as the pane shows it: its project folder, `memory` and the file. */
export function shownNotePath(path: string): string {
  return toPosix(path).split('/').filter(Boolean).slice(-3).join('/')
}

/**
 * Each auto-memory rule's state by rule id. A rule whose note the review
 * never classified, or whose note can no longer be read, gets no state.
 */
export async function checkNotes(rules: readonly Rule[], deps: NoteCheckDeps): Promise<Map<string, NoteCheckState>> {
  const states = new Map<string, NoteCheckState>()
  const fromNotes = rules.filter((rule) => rule.status !== 'retired' && rule.source === 'auto-memory' && rule.sourceRef)
  if (fromNotes.length === 0) return states
  const items = await readManifest(deps.fs, deps.root)
  const memo = deps.memo
  const key = memo === undefined ? '' : memoKey(fromNotes, items)
  if (memo !== undefined && memo.key === key && memo.states !== undefined) return new Map(memo.states)
  if (memo !== undefined) {
    memo.key = undefined
    memo.texts.clear()
  }
  const nowMigrated: string[] = []

  for (const rule of fromNotes) {
    const ref = rule.sourceRef as string
    // A clash the user settled for this version of the note stays settled.
    if (rule.noteHash !== undefined) {
      let settled = false
      try {
        settled = sha256Hex(await deps.fs.read(ref)) === rule.noteHash
      } catch {
        settled = false
      }
      if (settled) {
        states.set(rule.id, 'migrated')
        continue
      }
    }
    const item = items.find((i) => i.path === ref)
    if (!item || item.hash === undefined || item.cacheKey === undefined) continue
    let answer: ClassifyAnswer
    let model = ''
    try {
      const path = cachePath(deps.root, item.cacheKey)
      if (!(await deps.fs.exists(path))) continue
      const entry = JSON.parse(await deps.fs.read(path)) as { answer?: unknown; model?: unknown }
      if (!isClassifyAnswer(entry.answer)) continue
      answer = entry.answer
      if (typeof entry.model === 'string') model = entry.model
    } catch {
      continue
    }
    let text: string
    try {
      text = await deps.fs.read(ref)
    } catch {
      continue
    }
    const hash = sha256Hex(text)
    const draft = draftFor(answer, item.project ?? rule.project)
    if (hash === item.hash && sameAsDraft(rule, draft)) {
      states.set(rule.id, 'migrated')
      nowMigrated.push(rule.id)
      continue
    }
    states.set(rule.id, 'differs')
    if (!deps.store) continue
    const project = rule.project ?? item.project
    const offerId = await addClashOnce(
      deps.fs,
      deps.root,
      deps.store,
      { kind: 'differs', key: `differs|${rule.id}|${hash}`, rule: rule.id },
      {
        draft,
        updates: rule.id,
        note: ref,
        excerpt: excerptOf(text),
        model,
        ...(project === undefined ? {} : { project }),
      },
      deps.now().toISOString(),
    )
    if (offerId !== undefined) await deps.log?.({ type: 'note_clash', offerId, ruleId: rule.id })
  }
  if (nowMigrated.length > 0) await dropSettledDiffers(deps, new Set(nowMigrated))
  if (memo !== undefined) {
    memo.key = key
    memo.states = new Map(states)
  }
  return states
}

/** Removes the pending `differs` offers of rules that now read as migrated. Their records stay, so they are not made again. */
async function dropSettledDiffers(deps: NoteCheckDeps, ruleIds: ReadonlySet<string>): Promise<void> {
  const store = deps.store
  if (!store?.listOffers || !store.removeOffer) return
  const made = await readClashes(deps.fs, deps.root)
  for (const offer of await store.listOffers()) {
    const record = made[offer.id]
    if (offer.kind !== 'clash' || record?.kind !== 'differs' || record.rule === undefined) continue
    if (ruleIds.has(record.rule)) await store.removeOffer(offer.id)
  }
}
