/**
 * The auto-memory review job (step 5.1), a staged long job: `scan` lists the
 * notes, `fetch` copies each one untouched into the raw store, `classify` asks
 * the classifier about each raw copy (cached), and `offers` turns the answers
 * into pending offers. Nothing is saved as a rule here, and nothing is written
 * under the projects folder. Pure: the file system, network, key, clock, sleep
 * and log come from the caller, so the tests need no engine.
 */

import type { ClassifyAnswer } from './classify'
import { OPENROUTER_URL, isClassifyAnswer } from './classify'
import { draftFor, isRuleRepeated, offerKind } from './capture'
import { maskKeys } from './key'
import { MODELS_CONFIG } from './models'
import {
  CLASH_PROMPT_VERSION,
  REVIEW_PROMPT_VERSION,
  buildClashRequest,
  buildClassifyRequest,
  clashNotesThatFit,
} from './or-request'
import type { ClashNote } from './or-request'
import { join, projectKey, toPosix } from './paths'
import type { AddOfferInput, FileSystem, Store } from './store'
import type { Offer, Rule } from '../types'

/** An offer's fields as `addOffer` takes them, so the review can rewrite one in place. */
function offerInput(offer: Offer): AddOfferInput {
  return {
    kind: offer.kind,
    draft: offer.draft,
    updates: offer.updates,
    note: offer.note,
    excerpt: offer.excerpt,
    model: offer.model,
    ...(offer.project === undefined ? {} : { project: offer.project }),
    ...(offer.sourceRefs === undefined ? {} : { sourceRefs: offer.sourceRefs }),
  }
}

/** `clash` (step 5.3) runs after `offers`, once per project rather than per note. */
export const STAGES = ['scan', 'fetch', 'classify', 'offers', 'clash'] as const
export type Stage = (typeof STAGES)[number]
export type ItemStatus = 'pending' | 'done' | 'skipped' | 'failed'

/** One note in `review/manifest.jsonl`: the stage it reached and how that went. */
export type ManifestItem = {
  /** `<project folder>/<file>`, stable and unique. */
  key: string
  /** The note's own path under the projects folder; read, never written. */
  path: string
  /** The project folder's name under the projects folder. */
  dir: string
  file: string
  /** CMem's project key for the folder, when it could be found. */
  project?: string
  mtimeMs?: number
  stage: Stage
  status: ItemStatus
  attempts: number
  lastError: string | null
  /** SHA-256 of the note at fetch time. */
  hash?: string
  /** The note's front-matter `type` (feedback, user, reference, project). */
  noteType?: string
  /** The cache key of the classify result. */
  cacheKey?: string
  /** Why `offers` skipped it: `not_rule`, `repeat`, `tool`, `once`, `covered` or `outdated`. */
  result?: string
  offerId?: string
  created: string
  updated: string
}

export type ReviewFlags = {
  limit?: number
  batchSize: number
  concurrency: number
  onlyFailed: boolean
  reprocess: boolean
  ids?: string[]
  /** Epoch milliseconds: only notes changed at or after this. */
  since?: number
  dryRun: boolean
  /** Clash only over notes the classifier marked as rules (the start-up run). */
  rulesOnly?: boolean
}

export const DEFAULT_FLAGS: ReviewFlags = {
  batchSize: 25,
  concurrency: 2,
  onlyFailed: false,
  reprocess: false,
  dryRun: false,
}

/** The timeout per classifier call in the review (live capture waits at most 15 s). */
export const REVIEW_TIMEOUT_MS = 10_000
/** A timeout, 429 or 5xx is retried up to this many times. */
export const MAX_RETRIES = 3
/** Resuming redoes a failed note until it has had this many attempts. */
export const MAX_ATTEMPTS = 3
/** The job stops itself when a batch's failures pass this share. */
export const FAILURE_BUDGET = 0.1
/** The job stops itself before spending more than this, in US dollars. */
export const COST_CAP_USD = 0.5
/** The cost of one call when the answer carries no `usage.cost`. */
export const COST_PER_CALL_ESTIMATE_USD = 0.0005

/** A listing entry, from `$.fs.list`. */
export type ReviewEntry = { name: string; kind: 'file' | 'dir' | 'other'; mtimeMs?: number }

export type ReviewFs = FileSystem & { list: (path: string) => Promise<ReviewEntry[]> }

export type ReviewResponse = { status: number; headers?: Record<string, string>; text(): Promise<string> }

export type ReviewFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<ReviewResponse>

/** The one event a batch writes to the activity; it holds counts only. */
export type ReviewEvent = {
  type: 'review_batch'
  stage: Stage
  batch: number
  done: number
  skipped: number
  failed: number
  stopped?: string
}

/** A clash offer the clash check made: ids only, never a note's text. */
export type NoteClashEvent = {
  type: 'note_clash'
  offerId: string
  ruleId?: string
}

export type ReviewDeps = {
  fs: ReviewFs
  /** `<home>/.claude/projects`: read only. */
  projectsDir: string
  /** The store root, `<home>/.claude/cmem`. */
  root: string
  /** The OpenRouter key; `classify` needs it. Never logged. */
  key?: string
  fetch?: ReviewFetch
  /** `offers` reads rules and adds offers; `classify` reads rules. */
  store?: Pick<Store, 'listRules' | 'addOffer' | 'listOffers' | 'removeOffer'>
  /** CMem's project key for a project folder's name. */
  resolveProject?: (dir: string) => Promise<string | undefined>
  now: () => number
  sleep: (ms: number) => Promise<unknown>
  random?: () => number
  log: (event: ReviewEvent) => void | Promise<void>
  /** The `clash` stage's `note_clash` events. */
  logClash?: (event: NoteClashEvent) => void | Promise<void>
  /**
   * The user's instructions for a project folder's name (step 8.4): the global
   * and the project's CLAUDE.md with their imports, from `src/instructions.ts`.
   * Absent means none.
   */
  instructionsFor?: (dir: string) => Promise<string>
  /**
   * The user's own tools as prompt lines (prompt `r5`), from `src/own-tools.ts`,
   * read once per classify run. Absent means none.
   */
  ownTools?: () => Promise<string>
}

export type TypeCounts = { notes: number; rules: number; complete: number }

export type ReviewSummary = {
  stage: Stage
  dryRun: boolean
  selected: number
  /** For `scan`: the notes it would add, and the projects they come from. */
  notes: number
  projects: number
  done: number
  skipped: number
  failed: number
  batches: number
  stopped?: string
  errors: Record<string, number>
  /** By the note's front-matter type: notes, rule answers or offers, and those with a scope and a `when`. */
  byType: Record<string, TypeCounts>
  /** Offers by kind, and skips by reason. */
  byKind: Record<string, number>
  /** Up to 5 offer texts. */
  samples: string[]
  calls: number
  cached: number
  cost: number
  ratePerMin: number
}

// Paths ---------------------------------------------------------------------

export function reviewDir(root: string): string {
  return join(root, 'review')
}
export function manifestPath(root: string): string {
  return join(reviewDir(root), 'manifest.jsonl')
}
export function progressPath(root: string): string {
  return join(reviewDir(root), 'progress.json')
}
export function rawPath(root: string, item: Pick<ManifestItem, 'dir' | 'file'>): string {
  return join(reviewDir(root), 'raw', item.dir, item.file)
}
export function cachePath(root: string, key: string): string {
  return join(reviewDir(root), 'cache', `${key}.json`)
}
/** The clash stage's per-project record: the key it last asked under and how that went. */
export function clashStatePath(root: string): string {
  return join(reviewDir(root), 'clash.json')
}
/** Every clash offer ever made, by offer id, so none is made twice. */
export function clashesPath(root: string): string {
  return join(reviewDir(root), 'clashes.json')
}
/** The first-run offer's answer: `{"declined": "<ISO time>"}` once the person says Not now. */
export function firstRunPath(root: string): string {
  return join(reviewDir(root), 'first-run.json')
}

/** True when the person declined the first-run offer; a missing or bad file is not a decline. */
export async function readFirstRunDecline(
  fs: Pick<FileSystem, 'read' | 'exists'>,
  root: string,
): Promise<boolean> {
  try {
    const path = firstRunPath(root)
    if (!(await fs.exists(path))) return false
    const parsed = JSON.parse(await fs.read(path)) as { declined?: unknown }
    return typeof parsed?.declined === 'string' && parsed.declined.length > 0
  } catch {
    return false
  }
}

/** Records a decline of the first-run offer, so it never comes back. */
export async function writeFirstRunDecline(
  fs: Pick<FileSystem, 'write'>,
  root: string,
  iso: string,
): Promise<void> {
  await fs.write(firstRunPath(root), JSON.stringify({ declined: iso }) + '\n')
}

// Clash offers, made once ------------------------------------------------------

/** One clash offer the plugin made, in `review/clashes.json`. */
export type ClashRecord = {
  /** A migrated rule that differs from its note, a note against a rule, or two notes. */
  kind: 'differs' | 'rule' | 'note'
  key: string
  rule?: string
  /** The other note of two that clash: its path and its first 200 characters. */
  other?: { path: string; text: string }
  /** The clash stage's project group that made it; none on `differs` records and older ones. */
  group?: string
  created: string
}

/** The offer id for a clash key: the same clash always has the same id. */
export function clashOfferId(key: string): string {
  return `o-clash-${sha256Hex(key).slice(0, 12)}`
}

/** Every clash offer made so far; a missing or bad file is none. */
export async function readClashes(
  fs: Pick<FileSystem, 'read' | 'exists'>,
  root: string,
): Promise<Record<string, ClashRecord>> {
  try {
    const path = clashesPath(root)
    if (!(await fs.exists(path))) return {}
    const parsed = JSON.parse(await fs.read(path)) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, ClashRecord>) : {}
  } catch {
    return {}
  }
}

let clashChain: Promise<unknown> = Promise.resolve()

/**
 * Adds a clash offer unless one with the same key was ever made, then records
 * it. One at a time in this process, so two renders never add it twice.
 * Answers the new offer's id, or undefined when it was made before.
 */
export function addClashOnce(
  fs: FileSystem,
  root: string,
  store: Pick<Store, 'addOffer'>,
  record: Omit<ClashRecord, 'created'>,
  offer: Omit<AddOfferInput, 'id' | 'kind'>,
  iso: string,
): Promise<string | undefined> {
  const run = clashChain.then(async () => {
    const id = clashOfferId(record.key)
    const made = await readClashes(fs, root)
    const existing = made[id]
    if (existing !== undefined) {
      // An older record made again by the clash stage learns its group.
      if (record.group !== undefined && existing.group === undefined) {
        made[id] = { ...existing, group: record.group }
        await writeClashes(fs, root, made)
      }
      return undefined
    }
    // The record is written first, so a crash between the two never makes the offer twice.
    made[id] = { ...record, created: iso }
    await writeClashes(fs, root, made)
    await store.addOffer({ ...offer, kind: 'clash', id })
    return id
  })
  clashChain = run.catch(() => {})
  return run
}

async function writeClashes(fs: FileSystem, root: string, made: Record<string, ClashRecord>): Promise<void> {
  const path = clashesPath(root)
  const tmp = `${path}.tmp-${Date.now()}`
  await fs.write(tmp, JSON.stringify(made, null, 2) + '\n')
  await fs.rename(tmp, path)
}

/**
 * After the clash stage asked a group again: removes that group's pending
 * `rule` and `note` clash offers this answer did not make again, with their
 * records, so the same clash can be offered again later. Saved or dismissed
 * offers (gone from the store) and `differs` offers are left alone. A record
 * with no group belongs to the group whose own notes hold its offer's note.
 * Answers the removed offer ids.
 */
export function dropStaleClashes(
  fs: FileSystem,
  root: string,
  store: Pick<Store, 'listOffers' | 'removeOffer'>,
  group: string,
  ownPaths: readonly string[],
  keep: ReadonlySet<string>,
): Promise<string[]> {
  const run = clashChain.then(async () => {
    const made = await readClashes(fs, root)
    const pending = new Map((await store.listOffers()).filter((o) => o.kind === 'clash').map((o) => [o.id, o]))
    const own = new Set(ownPaths)
    const removed: string[] = []
    for (const [id, record] of Object.entries(made)) {
      if (record.kind !== 'rule' && record.kind !== 'note') continue
      if (keep.has(id)) continue
      const offer = pending.get(id)
      if (!offer) continue
      const mine = record.group !== undefined ? record.group === group : offer.note !== null && own.has(offer.note)
      if (!mine) continue
      // The offer goes first: a crash after it leaves a stale record, never an untracked offer.
      await store.removeOffer(id)
      delete made[id]
      removed.push(id)
    }
    if (removed.length > 0) await writeClashes(fs, root, made)
    return removed
  })
  clashChain = run.catch(() => {})
  return run
}

// One review at a time ---------------------------------------------------------

/** What a second press answers while a review runs. */
export const REVIEW_BUSY = 'A review is already running.'

let reviewChain: Promise<unknown> = Promise.resolve()
/** Runs holding or waiting for the lock. */
let reviewHeld = 0

/** True while a review (pane, `/cmem-review` or the start-up clash run) holds or waits for the lock. */
export function isReviewRunning(): boolean {
  return reviewHeld > 0
}

/**
 * Runs `fn` alone: the pane's Review, every `/cmem-review` stage and the
 * start-up clash run go through this one chain, so the manifest and
 * `progress.json` are written by one run at a time. With `wait` the run is
 * chained after the one in hand (the start-up jobs); without it, a run while
 * another holds the lock answers `{ busy: true }` and does nothing.
 */
export function withReviewLock<T>(
  fn: () => Promise<T>,
  opts: { wait?: boolean } = {},
): Promise<{ busy: true } | { busy: false; value: T }> {
  if (reviewHeld > 0 && !opts.wait) return Promise.resolve({ busy: true })
  reviewHeld++
  const run = reviewChain.then(async () => {
    try {
      return { busy: false as const, value: await fn() }
    } finally {
      reviewHeld--
    }
  })
  reviewChain = run.catch(() => {})
  return run
}

// SHA-256, pure TS ----------------------------------------------------------

function utf8(text: string): number[] {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
        i++
      }
    }
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return out
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]

/** SHA-256 of the text's UTF-8 bytes, as 64 hex characters. */
export function sha256Hex(text: string): string {
  const bytes = utf8(text)
  const bitLength = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const high = Math.floor(bitLength / 0x100000000)
  const low = bitLength >>> 0
  bytes.push((high >>> 24) & 255, (high >>> 16) & 255, (high >>> 8) & 255, high & 255)
  bytes.push((low >>> 24) & 255, (low >>> 16) & 255, (low >>> 8) & 255, low & 255)

  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const w = new Array<number>(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) | 0
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (hh + S1 + ch + K[i] + w[i]) | 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) | 0
      hh = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] = (h[0] + a) | 0
    h[1] = (h[1] + b) | 0
    h[2] = (h[2] + c) | 0
    h[3] = (h[3] + d) | 0
    h[4] = (h[4] + e) | 0
    h[5] = (h[5] + f) | 0
    h[6] = (h[6] + g) | 0
    h[7] = (h[7] + hh) | 0
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('')
}

// Helpers -------------------------------------------------------------------

/** The models the review asks: the step 1.4 pick, primary then fallback. */
export function reviewModels(): [string, string] {
  return [MODELS_CONFIG.picked.primary, MODELS_CONFIG.picked.fallback]
}

/**
 * The cache key: a hash of the models, the review prompt version, the note's
 * hash and the hash of the user's instructions, so a changed CLAUDE.md asks again.
 */
export function cacheKeyFor(noteHash: string, instructions = '', ownTools = ''): string {
  return sha256Hex(`${reviewModels().join(',')}\n${REVIEW_PROMPT_VERSION}\n${noteHash}\n${sha256Hex(instructions)}\n${sha256Hex(ownTools)}`)
}

/** The reason a note gets no offer for its `about` and `covered`, or undefined. */
export function sortSkipReason(answer: Pick<ClassifyAnswer, 'about' | 'covered'>): SkipReason | undefined {
  if (answer.about === 'tool' || answer.about === 'once') return answer.about
  if (answer.covered === 'covered') return 'covered'
  if (answer.covered === 'contradicts') return 'outdated'
  return undefined
}

/** Why a note made no offer for being something other than a lasting, new rule. */
export type SkipReason = 'tool' | 'once' | 'covered' | 'outdated'

/** A draft's text, lowercased, without punctuation or extra spaces. */
export function draftKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * True when two rule drafts say the same: the same text after `draftKey`, or
 * word sets that overlap by 80% or more (shared words over the larger set).
 */
export function sameDraft(a: string, b: string): boolean {
  const ka = draftKey(a)
  const kb = draftKey(b)
  if (ka === '' || kb === '') return false
  if (ka === kb) return true
  const wa = new Set(ka.split(' '))
  const wb = new Set(kb.split(' '))
  let shared = 0
  for (const w of wa) if (wb.has(w)) shared++
  return shared / Math.max(wa.size, wb.size) >= 0.8
}

/** The note's front-matter `type`, when it has one. */
export function noteTypeOf(text: string): string | undefined {
  const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!fm) return undefined
  // Top level, or nested under `metadata:` as auto-memory writes it.
  const type = /^[ \t]*type:\s*["']?([A-Za-z_-]+)/m.exec(fm[1])
  return type ? type[1].toLowerCase() : undefined
}

/** The first 200 characters of the note's body, front matter left out. */
export function excerptOf(text: string): string {
  const body = text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
  return (body || text).slice(0, 200)
}

function norm(path: string): string {
  return toPosix(path).replace(/\/+$/, '').toLowerCase()
}

function normaliseText(text: string): string {
  return text.trim().toLowerCase()
}

/** True when the answer is a rule with a scope and a `when` that can fire. */
function isComplete(answer: ClassifyAnswer): boolean {
  const w = answer.when
  return (
    answer.scope !== 'none' && (w.always || w.words.length > 0 || w.tools.length > 0 || w.match.trim() !== '')
  )
}

function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

/**
 * Parses `<stage> [flags]`. `--since` takes an ISO date; `--ids` takes keys or
 * file names separated by commas.
 */
export function parseReviewArgs(args: string): { stage: Stage; flags: ReviewFlags } | { error: string } {
  const words = args.trim().split(/\s+/).filter((w) => w.length > 0)
  const usage = `Usage: /cmem-review <${STAGES.join('|')}> [--limit N] [--batch-size N] [--concurrency N] [--only-failed] [--reprocess] [--ids a,b] [--since YYYY-MM-DD] [--dry-run]`
  const stage = words.shift()
  if (!stage || !(STAGES as readonly string[]).includes(stage)) return { error: usage }
  const flags: ReviewFlags = { ...DEFAULT_FLAGS }
  for (let i = 0; i < words.length; i++) {
    const [name, inline] = words[i].split('=', 2) as [string, string | undefined]
    const value = (): string | undefined => inline ?? words[++i]
    if (name === '--only-failed') flags.onlyFailed = true
    else if (name === '--reprocess') flags.reprocess = true
    else if (name === '--dry-run') flags.dryRun = true
    else if (name === '--limit' || name === '--batch-size' || name === '--concurrency') {
      const n = parseNumber(value())
      if (n === undefined) return { error: `${name} needs a whole number above 0.\n${usage}` }
      if (name === '--limit') flags.limit = n
      else if (name === '--batch-size') flags.batchSize = n
      else flags.concurrency = n
    } else if (name === '--ids') {
      const v = value()
      if (!v) return { error: `--ids needs a list.\n${usage}` }
      flags.ids = v.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    } else if (name === '--since') {
      const t = Date.parse(value() ?? '')
      if (!Number.isFinite(t)) return { error: `--since needs a date.\n${usage}` }
      flags.since = t
    } else return { error: `Unknown flag ${name}.\n${usage}` }
  }
  return { stage: stage as Stage, flags }
}

/**
 * The real path behind a project folder's name (`C--Users-me-Code-app`): every
 * character but letters and digits was written as `-`, so each `-` is tried as
 * `/`, `-`, `.`, `_` or a space, checking each folder exists. Gives up after
 * `budget` checks.
 */
export async function decodeProjectDir(
  name: string,
  exists: (path: string) => Promise<boolean>,
  budget = 400,
): Promise<string | undefined> {
  let start: string
  let rest: string
  const drive = /^([A-Za-z])--(.*)$/.exec(name)
  if (drive) {
    start = `${drive[1]}:/`
    rest = drive[2]
  } else if (name.startsWith('-')) {
    start = '/'
    rest = name.slice(1)
  } else return undefined
  const tokens = rest.split('-')
  let checks = 0
  const check = async (path: string): Promise<boolean> => {
    if (++checks > budget) return false
    try {
      return await exists(path)
    } catch {
      return false
    }
  }
  const walk = async (i: number, done: string, segment: string): Promise<string | undefined> => {
    if (checks > budget) return undefined
    if (i === tokens.length) {
      const full = done + segment
      return segment.length > 0 && (await check(full)) ? full : undefined
    }
    const token = tokens[i]
    if (i === 0) return walk(1, done, token)
    // A new folder: the segment so far must exist.
    if (segment.length > 0 && (await check(done + segment))) {
      const found = await walk(i + 1, `${done}${segment}/`, token)
      if (found) return found
    }
    for (const sep of ['-', '.', '_', ' ']) {
      const found = await walk(i + 1, done, segment + sep + token)
      if (found) return found
    }
    return undefined
  }
  return walk(0, start, '')
}

/** CMem's project key for a project folder's name, or undefined. */
export async function resolveProjectDir(
  name: string,
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  const path = await decodeProjectDir(name, exists)
  return path ? projectKey(path, exists) : undefined
}

/**
 * Up to `limit` items, taken round-robin by project folder (`dir`), so a first
 * small batch covers many projects rather than the first one only. Each
 * folder's own order is kept.
 */
export function spreadByDir<T extends { dir: string }>(items: readonly T[], limit: number): T[] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(item.dir)
    if (group) group.push(item)
    else groups.set(item.dir, [item])
  }
  const queues = [...groups.values()]
  const out: T[] = []
  for (let round = 0; out.length < limit; round++) {
    let any = false
    for (const queue of queues) {
      const item = queue[round]
      if (item !== undefined) {
        any = true
        if (out.length < limit) out.push(item)
      }
    }
    if (!any) break
  }
  return out
}

/** Runs `fn` over `items` with at most `n` at a time, until `stop()` says so. */
async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>, stop: () => boolean) {
  let next = 0
  const worker = async () => {
    while (!stop() && next < items.length) {
      const item = items[next++]
      await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker))
}

// The job ------------------------------------------------------------------

type Outcome =
  | { status: 'done'; patch?: Partial<ManifestItem> }
  | { status: 'skipped'; patch?: Partial<ManifestItem> }
  | { status: 'failed'; error: string; fatal?: string }

type CallResult =
  | { answer: ClassifyAnswer; model: string }
  | { error: string; fatal?: string }

type CacheEntry = { answer: ClassifyAnswer; model: string; cacheKey: string; created: string }

const PREVIOUS: Record<Stage, Stage | undefined> = {
  scan: undefined,
  fetch: 'scan',
  classify: 'fetch',
  offers: 'classify',
  clash: 'offers',
}

/** The clash answer: each note that contradicts a saved rule or another note. */
export type ClashAnswer = {
  clashes: { note: string; rule: string | null; other_note: string | null; reason: string }[]
}

export function isClashAnswer(value: unknown): value is ClashAnswer {
  const list = (value as { clashes?: unknown } | null)?.clashes
  return (
    Array.isArray(list) &&
    list.every(
      (c) =>
        c !== null &&
        typeof c === 'object' &&
        typeof c.note === 'string' &&
        (c.rule === null || typeof c.rule === 'string') &&
        (c.other_note === null || typeof c.other_note === 'string') &&
        typeof c.reason === 'string',
    )
  )
}

/** One project's entry in `review/clash.json`. */
type ClashGroupState = {
  key: string
  status: ItemStatus
  attempts: number
  lastError: string | null
  /** Notes left out of the request, by note key, with the reason (`too-long`). */
  skipped?: Record<string, string>
  updated: string
}

/**
 * True when `review/clash.json` holds a record from an earlier clash run, so
 * the person has run the clash check in the foreground at least once.
 */
export async function hasClashRecord(fs: Pick<FileSystem, 'read' | 'exists'>, root: string): Promise<boolean> {
  try {
    const path = clashStatePath(root)
    if (!(await fs.exists(path))) return false
    const parsed = JSON.parse(await fs.read(path)) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0
  } catch {
    return false
  }
}

/** The clash cache key: models, clash prompt version, the note hashes and the rule texts. */
export function clashKeyFor(noteHashes: readonly string[], rules: readonly Pick<Rule, 'id' | 'text'>[]): string {
  const notes = [...noteHashes].sort().join(',')
  const texts = rules
    .map((rule) => `${rule.id}=${rule.text}`)
    .sort()
    .join('\n')
  return sha256Hex(`${reviewModels().join(',')}\n${CLASH_PROMPT_VERSION}\n${notes}\n${texts}`)
}

const FATAL_STATUS = new Set([401, 402, 403])

function emptySummary(stage: Stage, dryRun: boolean): ReviewSummary {
  return {
    stage,
    dryRun,
    selected: 0,
    notes: 0,
    projects: 0,
    done: 0,
    skipped: 0,
    failed: 0,
    batches: 0,
    errors: {},
    byType: {},
    byKind: {},
    samples: [],
    calls: 0,
    cached: 0,
    cost: 0,
    ratePerMin: 0,
  }
}

/** Reads the manifest; a missing file or a bad line gives what can be read. */
export async function readManifest(fs: Pick<FileSystem, 'read' | 'exists'>, root: string): Promise<ManifestItem[]> {
  const path = manifestPath(root)
  try {
    if (!(await fs.exists(path))) return []
    const items: ManifestItem[] = []
    for (const line of (await fs.read(path)).split('\n')) {
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line) as ManifestItem
        if (parsed && typeof parsed.key === 'string') items.push(parsed)
      } catch {
        // A corrupt line is skipped.
      }
    }
    return items
  } catch {
    return []
  }
}

/** Runs one stage of the review and answers what it did. */
export async function runReview(stage: Stage, flags: ReviewFlags, deps: ReviewDeps): Promise<ReviewSummary> {
  const { fs, root } = deps
  const summary = emptySummary(stage, flags.dryRun)
  const started = deps.now()
  const iso = () => new Date(deps.now()).toISOString()
  const random = deps.random ?? Math.random
  let tmpCount = 0

  /** Every write goes through here: nothing is ever written under the projects folder. */
  const guard = (path: string) => {
    const p = norm(path)
    const projects = norm(deps.projectsDir)
    if (p === projects || p.startsWith(`${projects}/`)) throw new Error('refused: the review never writes under the projects folder')
  }
  const writeDirect = async (path: string, text: string) => {
    guard(path)
    await fs.write(path, text)
  }
  const writeAtomic = async (path: string, text: string) => {
    guard(path)
    const tmp = `${path}.tmp-${deps.now()}-${tmpCount++}`
    await fs.write(tmp, text)
    await fs.rename(tmp, path)
  }

  const items = await readManifest(fs, root)
  const byKey = new Map(items.map((item) => [item.key, item]))
  const saveManifest = async () => {
    const sorted = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    await writeAtomic(manifestPath(root), sorted.map((item) => JSON.stringify(item)).join('\n') + '\n')
  }
  const wanted = (item: Pick<ManifestItem, 'key' | 'file' | 'mtimeMs'>) =>
    (flags.ids === undefined || flags.ids.includes(item.key) || flags.ids.includes(item.file)) &&
    (flags.since === undefined || (item.mtimeMs ?? 0) >= flags.since)

  // scan ---------------------------------------------------------------------
  if (stage === 'scan') {
    let dirs: ReviewEntry[] = []
    try {
      dirs = (await fs.list(deps.projectsDir)).filter((e) => e.kind === 'dir')
    } catch {
      summary.errors.list = 1
    }
    const found: ManifestItem[] = []
    const changed: ManifestItem[] = []
    for (const dir of [...dirs].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const memory = join(deps.projectsDir, dir.name, 'memory')
      let notes: ReviewEntry[]
      try {
        notes = await fs.list(memory)
      } catch {
        continue
      }
      notes = notes.filter((e) => e.kind === 'file' && /\.md$/i.test(e.name) && e.name.toUpperCase() !== 'MEMORY.MD')
      if (notes.length === 0) continue
      let project: string | undefined
      // A dry scan only counts, so it skips the slow folder lookup.
      try {
        project = deps.resolveProject && !flags.dryRun ? await deps.resolveProject(dir.name) : undefined
      } catch {
        project = undefined
      }
      for (const note of notes.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const key = `${dir.name}/${note.name}`
        const known = byKey.get(key)
        if (known !== undefined) {
          // A note changed since it was fetched goes back to fetch, and on through every stage.
          if (
            note.mtimeMs !== undefined &&
            known.mtimeMs !== note.mtimeMs &&
            known.stage !== 'scan' &&
            wanted({ key, file: note.name, mtimeMs: note.mtimeMs })
          ) {
            changed.push({ ...known, mtimeMs: note.mtimeMs })
          }
          continue
        }
        const item: ManifestItem = {
          key,
          path: join(memory, note.name),
          dir: dir.name,
          file: note.name,
          ...(project === undefined ? {} : { project }),
          ...(note.mtimeMs === undefined ? {} : { mtimeMs: note.mtimeMs }),
          stage: 'scan',
          status: 'done',
          attempts: 1,
          lastError: null,
          created: iso(),
          updated: iso(),
        }
        if (!byKey.has(key) && wanted(item)) found.push(item)
      }
    }
    const added = flags.limit === undefined ? found : spreadByDir(found, flags.limit)
    summary.selected = added.length
    summary.notes = added.length
    summary.projects = new Set(added.map((item) => item.dir)).size
    summary.done = added.length
    summary.batches = 1
    if (!flags.dryRun) {
      for (const item of added) byKey.set(item.key, item)
      for (const item of changed) {
        byKey.set(item.key, { ...item, stage: 'scan', status: 'done', attempts: 1, lastError: null, updated: iso() })
      }
      await saveManifest()
      await appendProgress({ stage, batch: 1, done: added.length, skipped: 0, failed: 0 })
      await deps.log({ type: 'review_batch', stage, batch: 1, done: added.length, skipped: 0, failed: 0 })
    }
    return summary
  }

  // The other stages: select, then batches -----------------------------------
  const previous = PREVIOUS[stage]
  // The user's instructions per project folder, read once per run (step 8.4).
  const instructionsByDir = new Map<string, string>()
  if (stage === 'classify' && deps.instructionsFor) {
    for (const dir of new Set([...byKey.values()].filter(wanted).map((item) => item.dir))) {
      try {
        instructionsByDir.set(dir, await deps.instructionsFor(dir))
      } catch {
        instructionsByDir.set(dir, '')
      }
    }
  }
  const instructionsOf = (item: ManifestItem): string => instructionsByDir.get(item.dir) ?? ''
  // The user's own tools, read once per run (prompt r5).
  let ownTools = ''
  if (stage === 'classify' && deps.ownTools) {
    try {
      ownTools = await deps.ownTools()
    } catch {
      ownTools = ''
    }
  }
  const eligible = (item: ManifestItem): boolean => {
    // The clash stage selects projects, not notes; see `runClash` below.
    if (stage === 'clash' || !wanted(item)) return false
    if (flags.onlyFailed) return item.stage === stage && item.status === 'failed'
    if (item.stage === previous && item.status === 'done') return true
    if (item.stage === stage && item.status === 'pending') return true
    if (item.stage === stage && item.status === 'failed' && item.attempts < MAX_ATTEMPTS) return true
    if (stage === 'classify' && (item.stage === 'classify' || item.stage === 'offers') && item.status !== 'failed') {
      // Redo all with --reprocess, or only those made by an older model or prompt.
      if (flags.reprocess) return true
      if (item.hash !== undefined && item.cacheKey !== undefined && item.cacheKey !== cacheKeyFor(item.hash, instructionsOf(item), ownTools)) return true
    }
    return false
  }
  let selected = [...byKey.values()].filter(eligible).sort((a, b) => (a.key < b.key ? -1 : 1))
  if (flags.limit !== undefined) selected = spreadByDir(selected, flags.limit)
  summary.selected = selected.length
  if (stage !== 'clash' && (flags.dryRun || selected.length === 0)) return summary

  if (stage === 'classify' && (!deps.key || !deps.fetch)) {
    summary.stopped = 'no OpenRouter key is set'
    return summary
  }
  if (stage === 'offers' && !deps.store) {
    summary.stopped = 'no store'
    return summary
  }

  let stopped: string | undefined
  const countType = (item: ManifestItem, rule: boolean, complete: boolean) => {
    const type = item.noteType ?? 'untyped'
    const counts = (summary.byType[type] ??= { notes: 0, rules: 0, complete: 0 })
    counts.notes++
    if (rule) counts.rules++
    if (complete) counts.complete++
  }

  const rulesFor = async (project: string | undefined): Promise<Rule[]> => {
    if (!deps.store) return []
    const user = await deps.store.listRules({ scope: 'user' })
    const own = project ? await deps.store.listRules({ scope: 'project', project }) : []
    return [...user, ...own]
  }

  const readCache = async (key: string): Promise<CacheEntry | undefined> => {
    try {
      const path = cachePath(root, key)
      if (!(await fs.exists(path))) return undefined
      const entry = JSON.parse(await fs.read(path)) as CacheEntry
      return entry && entry.cacheKey === key && isClassifyAnswer(entry.answer) ? entry : undefined
    } catch {
      return undefined
    }
  }

  /** One call, raced against the 10 s timeout. */
  const callOnce = async (
    body: string,
    valid: (answer: unknown) => boolean,
  ): Promise<CallResult & { retry?: boolean; retryAfterMs?: number }> => {
    const fetch = deps.fetch as ReviewFetch
    const call = (async () => {
      const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deps.key}`, 'Content-Type': 'application/json' },
        body,
      })
      return { status: res.status, headers: res.headers ?? {}, text: await res.text() }
    })()
    call.catch(() => {})
    let res: { status: number; headers: Record<string, string>; text: string } | 'timeout'
    try {
      res = await Promise.race([call, deps.sleep(REVIEW_TIMEOUT_MS).then(() => 'timeout' as const)])
    } catch {
      return { error: 'network', retry: true }
    }
    if (res === 'timeout') return { error: 'timeout', retry: true }
    const { status, headers, text } = res
    if (status < 200 || status >= 300) {
      const error = `http_${status}`
      if (FATAL_STATUS.has(status)) return { error, fatal: `the classifier answered ${status}` }
      const retry = status === 429 || status >= 500
      const after = headers['retry-after'] ?? headers['Retry-After']
      let retryAfterMs: number | undefined
      if (after !== undefined) {
        const secs = Number(after)
        retryAfterMs = Number.isFinite(secs) ? secs * 1000 : Math.max(0, Date.parse(after) - deps.now())
        if (!Number.isFinite(retryAfterMs)) retryAfterMs = undefined
      }
      return { error, retry, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
    }
    let envelope: {
      model?: unknown
      choices?: { message?: { content?: unknown } }[]
      usage?: { cost?: unknown }
      error?: unknown
    }
    try {
      envelope = JSON.parse(text)
    } catch {
      summary.cost += COST_PER_CALL_ESTIMATE_USD
      return { error: 'bad_json' }
    }
    const cost = typeof envelope?.usage?.cost === 'number' ? envelope.usage.cost : COST_PER_CALL_ESTIMATE_USD
    summary.cost += cost
    if (envelope && envelope.error !== undefined && !envelope.choices) return { error: 'no_endpoints' }
    const content = Array.isArray(envelope?.choices) ? envelope.choices[0]?.message?.content : undefined
    if (typeof content !== 'string') return { error: 'bad_json' }
    let answer: unknown
    try {
      answer = JSON.parse(content)
    } catch {
      return { error: 'bad_json' }
    }
    if (!valid(answer)) return { error: 'bad_json' }
    const model = typeof envelope.model === 'string' && envelope.model ? envelope.model : reviewModels()[0]
    // A clash answer is carried in the same slot; its caller checks it again.
    return { answer: answer as ClassifyAnswer, model }
  }

  /** A call with up to 3 retries on a timeout, 429 or 5xx, backing off with jitter. */
  const callWithRetry = async (
    body: string,
    valid: (answer: unknown) => boolean = isClassifyAnswer,
  ): Promise<CallResult> => {
    for (let attempt = 0; ; attempt++) {
      if (summary.cost >= COST_CAP_USD) return { error: 'cost_cap', fatal: `the cost cap of $${COST_CAP_USD.toFixed(2)} was reached` }
      summary.calls++
      const result = await callOnce(body, valid)
      if ('answer' in result || !result.retry || attempt >= MAX_RETRIES) return result
      const backoff = Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(random() * 500)
      await deps.sleep(Math.min(60_000, Math.max(backoff, result.retryAfterMs ?? 0)))
    }
  }

  const processFetch = async (item: ManifestItem): Promise<Outcome> => {
    const text = await fs.read(item.path)
    const hash = sha256Hex(text)
    const raw = rawPath(root, item)
    // A raw copy is never edited: one equal to the note is kept as it is.
    const equal = (await fs.exists(raw)) && sha256Hex(await fs.read(raw)) === hash
    if (!equal) {
      await writeDirect(raw, text)
      if (sha256Hex(await fs.read(raw)) !== hash) return { status: 'failed', error: 'raw_mismatch' }
    }
    const noteType = noteTypeOf(text)
    return { status: 'done', patch: { hash, ...(noteType === undefined ? {} : { noteType }) } }
  }

  const processClassify = async (item: ManifestItem): Promise<Outcome> => {
    if (item.hash === undefined) return { status: 'failed', error: 'not_fetched' }
    const text = await fs.read(rawPath(root, item))
    if (sha256Hex(text) !== item.hash) return { status: 'failed', error: 'raw_changed' }
    const instructions = instructionsOf(item)
    const key = cacheKeyFor(item.hash, instructions, ownTools)
    let entry = flags.reprocess ? undefined : await readCache(key)
    if (entry) summary.cached++
    else {
      const rules = await rulesFor(item.project)
      const [primary, fallback] = reviewModels()
      const body = buildClassifyRequest({
        model: primary,
        models: [primary, fallback],
        prompt: text,
        rules: rules.map((rule) => ({ id: rule.id, scope: rule.scope, text: rule.text })),
        system: 'review',
        instructions,
        ownTools,
      })
      const result = await callWithRetry(JSON.stringify(body))
      if ('error' in result) return { status: 'failed', error: result.error, ...(result.fatal ? { fatal: result.fatal } : {}) }
      entry = { answer: result.answer, model: result.model, cacheKey: key, created: iso() }
      await writeDirect(cachePath(root, key), JSON.stringify(entry))
    }
    // The type is read again from the raw note, so notes fetched before a
    // parser fix are counted by their real type.
    const noteType = noteTypeOf(text)
    const typed = noteType === undefined ? item : { ...item, noteType }
    const rule = entry.answer.is_memory && entry.answer.text.trim() !== ''
    countType(typed, rule, rule && isComplete(entry.answer))
    return { status: 'done', patch: { cacheKey: key, ...(noteType === undefined ? {} : { noteType }) } }
  }

  const processOffers = async (item: ManifestItem): Promise<Outcome> => {
    const store = deps.store as NonNullable<ReviewDeps['store']>
    const entry = item.cacheKey ? await readCache(item.cacheKey) : undefined
    if (!entry) return { status: 'failed', error: 'no_result' }
    const answer = entry.answer
    // The note's offer from an earlier review result: pending (in the list, not a
    // clash) it is rebuilt or dropped below; saved or dismissed it is left alone.
    const pending = await store.listOffers()
    const earlier =
      item.offerId === undefined ? undefined : pending.find((offer) => offer.id === item.offerId && offer.kind !== 'clash')
    if (item.offerId !== undefined && !earlier && !pending.some((offer) => offer.id === item.offerId)) {
      if (item.result === 'new' || item.result === 'update' || item.result === 'clash') return { status: 'done', patch: {} }
    }
    /** Takes this note out of its earlier offer; returns the id when the offer is gone. */
    const dropEarlier = async (): Promise<string | undefined> => {
      if (!earlier) return undefined
      await store.removeOffer(earlier.id)
      const refs = (earlier.sourceRefs ?? []).filter((ref) => ref !== item.path)
      if (refs.length === 0) return earlier.id
      await store.addOffer({ ...offerInput(earlier), note: refs[0] as string, sourceRefs: refs, id: earlier.id })
      return undefined
    }
    const skip = async (result: string): Promise<Outcome> => {
      await dropEarlier()
      countType(item, false, false)
      summary.byKind[result] = (summary.byKind[result] ?? 0) + 1
      return { status: 'skipped', patch: { result } }
    }
    if (!answer.is_memory || answer.text.trim() === '') return skip('not_rule')
    const sorted = sortSkipReason(answer)
    if (sorted) return skip(sorted)
    const rules = await rulesFor(item.project)
    const named = answer.updates ? rules.find((rule) => rule.id === answer.updates) : undefined
    const same =
      named && isRuleRepeated(answer, named)
        ? named
        : rules.find((rule) => normaliseText(rule.text) === normaliseText(answer.text))
    if (same) return skip('repeat')
    const keepId = await dropEarlier()
    const text = await fs.read(rawPath(root, item))
    const updates = named ? named.id : null
    const kind = offerKind(answer, updates)
    const draft = draftFor(answer, item.project)
    // A pending review offer saying the same becomes one offer for every note (step 8.4).
    const twin = (await store.listOffers()).find(
      (offer) =>
        offer.note !== null &&
        offer.kind === kind &&
        kind !== 'clash' &&
        offer.updates === updates &&
        offer.id !== keepId &&
        sameDraft(offer.draft.text, draft.text),
    )
    let offer
    if (twin) {
      const refs = [...(twin.sourceRefs ?? [twin.note as string])]
      if (!refs.includes(item.path)) refs.push(item.path)
      const merged = { ...twin.draft }
      if (twin.project !== item.project) {
        merged.scope = 'user'
        delete merged.project
      }
      await store.removeOffer(twin.id)
      offer = await store.addOffer({ ...offerInput(twin), draft: merged, sourceRefs: refs, id: twin.id })
    } else {
      offer = await store.addOffer({
        kind,
        draft,
        updates,
        note: item.path,
        excerpt: excerptOf(text),
        model: entry.model,
        ...(item.project === undefined ? {} : { project: item.project }),
        ...(keepId === undefined ? {} : { id: keepId }),
      })
    }
    countType(item, true, isComplete(answer))
    summary.byKind[kind] = (summary.byKind[kind] ?? 0) + 1
    if (summary.samples.length < 5) summary.samples.push(maskKeys(answer.text).slice(0, 160))
    return { status: 'done', patch: { offerId: offer.id, result: kind } }
  }

  if (stage === 'clash') return runClash()

  /**
   * The clash stage (step 5.3): per project, one call asks which of its notes,
   * and of the notes about the user, contradict an active rule in scope or
   * each other. A project is asked again only when its key (models, prompt
   * version, note hashes, rule texts) changed, or with `--reprocess`.
   */
  async function runClash(): Promise<ReviewSummary> {
    type ClashCache = { answer: ClashAnswer; model: string; cacheKey: string; created: string }
    type Unit = { group: string; own: ManifestItem[]; notes: ManifestItem[]; rules: Rule[]; key: string }

    // Only notes the classifier has seen; never fetched-but-unclassified ones. The start-up run also keeps only rules.
    const classified = [...byKey.values()]
      .filter(
        (item) =>
          item.hash !== undefined &&
          (item.stage === 'classify' || item.stage === 'offers') &&
          (item.status === 'done' || item.status === 'skipped'),
      )
      .sort((a, b) => (a.key < b.key ? -1 : 1))
    const answers = new Map<string, ClassifyAnswer>()
    for (const item of classified) {
      const entry = item.cacheKey ? await readCache(item.cacheKey) : undefined
      if (entry) answers.set(item.key, entry.answer)
    }
    const fetched = flags.rulesOnly === true ? classified.filter((item) => answers.get(item.key)?.is_memory === true) : classified
    const aboutUser = fetched.filter((item) => {
      const answer = answers.get(item.key)
      return answer !== undefined && answer.is_memory && answer.scope === 'user'
    })
    const groups = new Map<string, ManifestItem[]>()
    for (const item of fetched) {
      const group = item.project ?? `dir:${item.dir}`
      groups.set(group, [...(groups.get(group) ?? []), item])
    }

    let state: Record<string, ClashGroupState> = {}
    try {
      if (await fs.exists(clashStatePath(root))) state = JSON.parse(await fs.read(clashStatePath(root))) ?? {}
    } catch {
      state = {}
    }

    const units: Unit[] = []
    for (const group of [...groups.keys()].sort()) {
      const own = groups.get(group) ?? []
      if (!own.some(wanted)) continue
      const notes = [...own, ...aboutUser.filter((item) => !own.includes(item))]
      const rules = await rulesFor(own[0]?.project)
      units.push({ group, own, notes, rules, key: clashKeyFor(notes.map((n) => `${n.key}#${n.hash}`), rules) })
    }
    let chosen = units.filter((unit) => {
      const s = state[unit.group]
      if (flags.onlyFailed) return s?.status === 'failed'
      if (flags.reprocess || s === undefined || s.key !== unit.key || s.status === 'pending') return true
      return s.status === 'failed' && s.attempts < MAX_ATTEMPTS
    })
    // Batch 0 is the first 3 projects with notes: `--limit` counts projects here.
    if (flags.limit !== undefined) chosen = chosen.slice(0, flags.limit)
    summary.selected = chosen.length
    summary.projects = chosen.length
    summary.notes = chosen.reduce((n, unit) => n + unit.own.length, 0)
    if (flags.dryRun || chosen.length === 0) return summary
    if (!deps.key || !deps.fetch) {
      summary.stopped = 'no OpenRouter key is set'
      return summary
    }
    if (!deps.store) {
      summary.stopped = 'no store'
      return summary
    }
    const store = deps.store

    const readClashCache = async (key: string): Promise<ClashCache | undefined> => {
      try {
        const path = cachePath(root, `clash-${key}`)
        if (!(await fs.exists(path))) return undefined
        const entry = JSON.parse(await fs.read(path)) as ClashCache
        return entry && entry.cacheKey === key && isClashAnswer(entry.answer) ? entry : undefined
      } catch {
        return undefined
      }
    }

    const tooLong = new Map<string, string[]>()
    const processUnit = async (unit: Unit): Promise<Outcome> => {
      const ids = unit.notes.map((_, i) => `n${i + 1}`)
      const texts: string[] = []
      for (const note of unit.notes) {
        const text = await fs.read(rawPath(root, note))
        if (sha256Hex(text) !== note.hash) return { status: 'failed', error: 'raw_changed' }
        texts.push(text)
      }
      // Notes past the request's character cap are left out, and recorded as skipped.
      const fit = clashNotesThatFit(texts.map((text) => ({ text })))
      const cut = unit.notes.slice(fit).map((note) => note.key)
      if (cut.length > 0) {
        tooLong.set(unit.group, cut)
        summary.byKind['too-long'] = (summary.byKind['too-long'] ?? 0) + cut.length
      }
      let entry = flags.reprocess ? undefined : await readClashCache(unit.key)
      // Only a fresh answer replaces the group's pending clash offers; a cached one leaves them.
      const fresh = entry === undefined
      if (entry) summary.cached++
      else {
        const [primary, fallback] = reviewModels()
        const notes: ClashNote[] = ids.map((id, i) => ({ id, text: texts[i] ?? '' }))
        const body = buildClashRequest({
          model: primary,
          models: [primary, fallback],
          notes,
          rules: unit.rules.map((rule) => ({ id: rule.id, scope: rule.scope, text: rule.text })),
        })
        const result = await callWithRetry(JSON.stringify(body), isClashAnswer)
        if ('error' in result) return { status: 'failed', error: result.error, ...(result.fatal ? { fatal: result.fatal } : {}) }
        entry = { answer: result.answer as unknown as ClashAnswer, model: result.model, cacheKey: unit.key, created: iso() }
        await writeDirect(cachePath(root, `clash-${unit.key}`), JSON.stringify(entry))
      }

      let made = 0
      const keep = new Set<string>()
      for (const clash of entry.answer.clashes) {
        const i = ids.indexOf(clash.note)
        const note = unit.notes[i]
        if (!note) continue
        const rule = clash.rule === null ? undefined : unit.rules.find((r) => r.id === clash.rule)
        const j = clash.other_note === null ? -1 : ids.indexOf(clash.other_note)
        const other = j >= 0 && j !== i ? unit.notes[j] : undefined
        if (!rule && !other) continue
        // A migrated rule against its own note is the differs check's, in note-check.ts.
        if (rule && rule.sourceRef === note.path) continue
        const answer = answers.get(note.key)
        const draft =
          answer && answer.is_memory && answer.text.trim() !== ''
            ? draftFor(answer, note.project)
            : {
                text: excerptOf(texts[i] ?? ''),
                scope: note.project === undefined ? ('user' as const) : ('project' as const),
                ...(note.project === undefined ? {} : { project: note.project }),
              }
        let record: Omit<ClashRecord, 'created'>
        let updates: string | null
        if (rule) {
          updates = rule.id
          record = { kind: 'rule', key: `rule|${rule.id}|${rule.text}|${note.path}#${note.hash}`, rule: rule.id }
        } else {
          const two = other as ManifestItem
          const pair = [`${note.path}#${note.hash}`, `${two.path}#${two.hash}`].sort()
          updates = unit.rules.find((r) => r.sourceRef === two.path)?.id ?? null
          record = {
            kind: 'note',
            key: `note|${pair.join('|')}`,
            ...(updates === null ? {} : { rule: updates }),
            other: { path: two.path, text: maskKeys(excerptOf(texts[j] ?? '')) },
          }
        }
        record.group = unit.group
        keep.add(clashOfferId(record.key))
        const offerId = await addClashOnce(
          fs,
          root,
          store,
          record,
          {
            draft,
            updates,
            note: note.path,
            excerpt: excerptOf(texts[i] ?? ''),
            model: entry.model,
            ...(note.project === undefined ? {} : { project: note.project }),
          },
          iso(),
        )
        if (offerId === undefined) continue
        made++
        if (summary.samples.length < 5) summary.samples.push(maskKeys(draft.text).slice(0, 160))
        await deps.logClash?.({ type: 'note_clash', offerId, ...(updates === null ? {} : { ruleId: updates }) })
      }
      if (fresh) await dropStaleClashes(fs, root, store, unit.group, unit.own.map((note) => note.path), keep)
      summary.byKind.clash = (summary.byKind.clash ?? 0) + made
      // A project with notes left out is not done: it is skipped, with the reason `too-long`.
      if (cut.length > 0) return { status: 'skipped' }
      return made > 0 ? { status: 'done' } : { status: 'skipped' }
    }

    let stopped: string | undefined
    for (let start = 0; start < chosen.length && stopped === undefined; start += flags.batchSize) {
      const batch = chosen.slice(start, start + flags.batchSize)
      const counts = { done: 0, skipped: 0, failed: 0 }
      const batchErrors: Record<string, number> = {}
      await pool(
        batch,
        flags.concurrency,
        async (unit) => {
          let outcome: Outcome
          try {
            outcome = await processUnit(unit)
          } catch {
            outcome = { status: 'failed', error: 'io_error' }
          }
          const prior = state[unit.group]
          const attempts = prior !== undefined && prior.key === unit.key ? prior.attempts + 1 : 1
          const cut = outcome.status === 'failed' ? undefined : tooLong.get(unit.group)
          state[unit.group] = {
            key: unit.key,
            status: outcome.status,
            attempts,
            lastError: outcome.status === 'failed' ? maskKeys(outcome.error) : cut ? 'too-long' : null,
            ...(cut ? { skipped: Object.fromEntries(cut.map((key) => [key, 'too-long'])) } : {}),
            updated: iso(),
          }
          if (outcome.status === 'failed') {
            batchErrors[outcome.error] = (batchErrors[outcome.error] ?? 0) + 1
            if (outcome.fatal && stopped === undefined) stopped = outcome.fatal
          }
          counts[outcome.status]++
        },
        () => stopped !== undefined,
      )
      summary.batches++
      summary.done += counts.done
      summary.skipped += counts.skipped
      summary.failed += counts.failed
      for (const [k, v] of Object.entries(batchErrors)) summary.errors[k] = (summary.errors[k] ?? 0) + v
      const handled = counts.done + counts.skipped + counts.failed
      if (stopped === undefined && handled > 0 && counts.failed / handled > FAILURE_BUDGET) {
        stopped = `batch ${summary.batches} failed ${counts.failed} of ${handled}, over the 10% budget`
      }
      const minutes = Math.max((deps.now() - started) / 60_000, 1e-9)
      summary.ratePerMin = Math.round(((summary.done + summary.skipped + summary.failed) / minutes) * 10) / 10
      await writeAtomic(clashStatePath(root), JSON.stringify(state, null, 2) + '\n')
      await appendProgress({
        stage,
        batch: summary.batches,
        ...counts,
        left: chosen.length - start - batch.length,
        errors: batchErrors,
        ...(stopped === undefined ? {} : { stopped }),
      })
      await deps.log({ type: 'review_batch', stage, batch: summary.batches, ...counts, ...(stopped === undefined ? {} : { stopped }) })
    }
    if (stopped !== undefined) summary.stopped = stopped
    return summary
  }

  const process = stage === 'fetch' ? processFetch : stage === 'classify' ? processClassify : processOffers
  // The store's writes stay one at a time.
  const concurrency = stage === 'offers' ? 1 : flags.concurrency

  async function appendProgress(line: Record<string, unknown>) {
    const path = progressPath(root)
    let prior = ''
    try {
      if (await fs.exists(path)) prior = await fs.read(path)
    } catch {
      prior = ''
    }
    const text = JSON.stringify({ ts: iso(), ...line })
    await writeAtomic(path, prior === '' || prior.endsWith('\n') ? `${prior}${text}\n` : `${prior}\n${text}\n`)
  }

  for (let start = 0; start < selected.length && stopped === undefined; start += flags.batchSize) {
    const batch = selected.slice(start, start + flags.batchSize)
    const counts = { done: 0, skipped: 0, failed: 0 }
    const batchErrors: Record<string, number> = {}
    await pool(
      batch,
      concurrency,
      async (item) => {
        let outcome: Outcome
        try {
          outcome = await process(item)
        } catch {
          // A read or write that threw; the message may hold a path, so only its kind is kept.
          outcome = { status: 'failed', error: 'io_error' }
        }
        const attempts = item.stage === stage ? item.attempts + 1 : 1
        const next: ManifestItem = { ...item, stage, status: outcome.status, attempts, updated: iso() }
        if (outcome.status === 'failed') {
          next.lastError = maskKeys(outcome.error)
          batchErrors[outcome.error] = (batchErrors[outcome.error] ?? 0) + 1
          if (outcome.fatal && stopped === undefined) stopped = outcome.fatal
        } else {
          next.lastError = null
          Object.assign(next, outcome.patch ?? {})
        }
        byKey.set(item.key, next)
        counts[outcome.status]++
      },
      () => stopped !== undefined,
    )
    summary.batches++
    summary.done += counts.done
    summary.skipped += counts.skipped
    summary.failed += counts.failed
    for (const [k, v] of Object.entries(batchErrors)) summary.errors[k] = (summary.errors[k] ?? 0) + v
    const handled = counts.done + counts.skipped + counts.failed
    if (stopped === undefined && handled > 0 && counts.failed / handled > FAILURE_BUDGET) {
      stopped = `batch ${summary.batches} failed ${counts.failed} of ${handled}, over the 10% budget`
    }
    const minutes = Math.max((deps.now() - started) / 60_000, 1e-9)
    summary.ratePerMin = Math.round(((summary.done + summary.skipped + summary.failed) / minutes) * 10) / 10
    await saveManifest()
    await appendProgress({
      stage,
      batch: summary.batches,
      ...counts,
      ratePerMin: summary.ratePerMin,
      left: selected.length - start - batch.length,
      errors: batchErrors,
      ...(stopped === undefined ? {} : { stopped }),
    })
    await deps.log({
      type: 'review_batch',
      stage,
      batch: summary.batches,
      ...counts,
      ...(stopped === undefined ? {} : { stopped }),
    })
  }
  if (stopped !== undefined) summary.stopped = stopped
  return summary
}

/** The short text `/cmem-review` answers: counts, samples, errors and the rate. Never a key. */
export function formatReviewSummary(summary: ReviewSummary): string {
  const lines: string[] = []
  const what = summary.dryRun ? 'would process' : 'processed'
  lines.push(`CMem review ${summary.stage}: ${what} ${summary.selected} ${summary.stage === 'clash' ? 'projects' : 'notes'}.`)
  if (!summary.dryRun) {
    lines.push(`Done ${summary.done}, skipped ${summary.skipped}, failed ${summary.failed}, in ${summary.batches} batches.`)
  }
  const types = Object.entries(summary.byType)
  if (types.length > 0) {
    const label = summary.stage === 'offers' ? 'offers' : 'rules'
    lines.push(
      `By type: ${types
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([type, c]) => `${type} ${c.notes} notes, ${c.rules} ${label} (${c.complete} with scope and when)`)
        .join('; ')}.`,
    )
  }
  const kinds = Object.entries(summary.byKind)
  if (kinds.length > 0) lines.push(`By kind: ${kinds.map(([k, n]) => `${k} ${n}`).join(', ')}.`)
  if (summary.samples.length > 0) {
    lines.push('Sample offers:')
    for (const text of summary.samples) lines.push(`- ${text}`)
  }
  const errors = Object.entries(summary.errors)
  if (errors.length > 0) lines.push(`Errors: ${errors.map(([k, n]) => `${k} ${n}`).join(', ')}.`)
  if (summary.calls > 0 || summary.cached > 0) {
    lines.push(`Calls ${summary.calls}, cached ${summary.cached}, cost about $${summary.cost.toFixed(4)}.`)
  }
  if (summary.ratePerMin > 0) lines.push(`Rate: ${summary.ratePerMin} notes a minute.`)
  if (summary.stopped) lines.push(`Stopped: ${summary.stopped}.`)
  return maskKeys(lines.join('\n'))
}
