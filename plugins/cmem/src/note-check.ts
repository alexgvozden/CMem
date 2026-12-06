/**
 * Migrated or differs (step 5.3): for each active rule saved from an
 * auto-memory note, compare it with the draft the review made of that note
 * and with the note's hash now. Same text apart from whitespace, the same
 * scope, `when`, `instead` and hard mark, and an unchanged note: `migrated`.
 * Anything else: `differs`, with one clash offer showing the note beside the
 * rule. Notes are only read, never changed, moved or deleted.
 */

import { isClassifyAnswer } from './classify'
import type { ClassifyAnswer } from './classify'
import { draftFor } from './capture'
import { addClashOnce, cachePath, excerptOf, readManifest, sha256Hex } from './review'
import type { NoteClashEvent } from './review'
import { toPosix } from './paths'
import type { FileSystem, Store } from './store'
import type { OfferDraft, Rule, RuleWhen } from '../types'

export type NoteCheckState = 'migrated' | 'differs'

export type NoteCheckDeps = {
  fs: FileSystem
  /** The store root, `<home>/.claude/cmem`. */
  root: string
  /** When given, a rule that differs gets a clash offer, once. */
  store?: Pick<Store, 'addOffer'>
  now: () => Date
  log?: (event: NoteClashEvent) => void | Promise<void>
}

function words(text: string | undefined): string {
  return (text ?? '').trim().replace(/\s+/g, ' ')
}

function sortedList(list: readonly string[] | undefined): string {
  return [...(list ?? [])].map((x) => x.trim().toLowerCase()).sort().join('\n')
}

function sameWhen(a: RuleWhen | undefined, b: RuleWhen | undefined): boolean {
  return (
    sortedList(a?.tools) === sortedList(b?.tools) &&
    (a?.match ?? '').trim() === (b?.match ?? '').trim() &&
    sortedList(a?.words) === sortedList(b?.words) &&
    (a?.always ?? false) === (b?.always ?? false)
  )
}

/** True when the rule says what the draft says: whitespace aside, same scope, when, instead and hard. */
export function sameAsDraft(rule: Rule, draft: OfferDraft): boolean {
  return (
    words(rule.text) === words(draft.text) &&
    rule.scope === (draft.scope ?? 'user') &&
    sameWhen(rule.when, draft.when) &&
    words(rule.instead) === words(draft.instead) &&
    rule.hard === (draft.hard ?? false)
  )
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
  return states
}
