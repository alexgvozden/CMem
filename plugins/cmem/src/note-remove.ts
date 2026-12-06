/**
 * Removing a migrated auto-memory note, and putting it back (step 8.1).
 *
 * Nothing here runs on its own: `removeNote` and `restoreNote` are called only
 * by the pane's Remove note, Remove all proven and Restore handlers. They write
 * under the projects folder only the one note file and that project's
 * `MEMORY.md`. Before anything is deleted, the note and its index line (with
 * the line's position) are copied to `<root>/removed/<project folder>/` and
 * the copy is read back; if that fails, nothing is deleted.
 *
 * "Proven" (Technical implementation): the note is migrated and in no clash,
 * its rule passed its replay case (`proof.json`), the CMem-only trial ended
 * with Keep, and the rule logged no `rule_repeated` during the trial.
 */

import { readManifest, rawPath, sha256Hex } from './review'
import type { ManifestItem } from './review'
import { powershellArgv, psQuote } from './mod-fs'
import { join, toPosix } from './paths'
import type { FileSystem } from './store'
import type { Offer, Rule } from '../types'

/** The file system remove and restore need: the store's, plus deleting one file. */
export type RemoveFs = FileSystem & { remove: (path: string) => Promise<void> }

/** The trial's length in days; the same as `TRIAL_DAYS` in pane-actions (Q11: one week). */
const TRIAL_MS = 7 * 86_400_000

/** What remove and restore read from `cmem-only.json`. */
export type TrialFile = {
  state?: string
  started?: string | null
  ended?: string | null
  outcome?: string | null
}

/** `proof.json` as step 6.2 writes it: each checked rule's replay result. */
export type ProofFile = { updated?: string; rules: Record<string, { pass?: boolean }> }

/** One rule's proof as the pane shows it. */
export type NoteProof = { proven: boolean; trialFired?: number }

// Removed-folder layout ------------------------------------------------------

/** `<root>/removed`. */
export function removedDir(root: string): string {
  return join(root, 'removed')
}

/** A note path's parts: the project folder under `projects/`, the memory folder and the file. */
export function noteParts(path: string): { project: string; memoryDir: string; file: string } {
  const parts = toPosix(path).split('/')
  const file = parts[parts.length - 1] ?? ''
  const memoryDir = parts.slice(0, -1).join('/')
  // `<projects>/<project folder>/memory/<file>`: the folder above `memory`.
  const project = parts[parts.length - 3] ?? 'unknown'
  return { project, memoryDir, file }
}

/** A path with `/` separators and a lower-case drive letter, for comparing. */
function samePathForm(path: string): string {
  return toPosix(path).replace(/^([A-Za-z]):/, (_, d: string) => `${d.toLowerCase()}:`)
}

/** The `.claude` folder the store root `<claude>/cmem` sits in. */
function claudeOf(root: string): string {
  const posix = samePathForm(root).replace(/\/+$/, '')
  return posix.slice(0, posix.lastIndexOf('/'))
}

/**
 * True only for a note Remove and Restore may touch: a `.md` file directly
 * under `<claude>/projects/<one folder>/memory/`, and not `MEMORY.md` itself.
 */
export function isNotePath(root: string, path: string): boolean {
  const base = `${claudeOf(root)}/projects/`
  const posix = samePathForm(path)
  if (!posix.startsWith(base)) return false
  const parts = posix.slice(base.length).split('/')
  if (parts.length !== 3) return false
  const [folder, memory, file] = parts as [string, string, string]
  const plain = (name: string) => name.length > 0 && name !== '.' && name !== '..' && !name.includes(':')
  if (!plain(folder) || memory !== 'memory' || !plain(file)) return false
  return /^[^.].*\.md$/i.test(file) && file.toLowerCase() !== 'memory.md'
}

/** A name safe as one folder or file name. */
function safeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  return cleaned.length > 0 ? cleaned : '_'
}

/** Where a removed note's copy and its record go: `removed/<project folder>/<file>` and `<file>.json`. */
export function removedPaths(root: string, notePath: string): { dir: string; copy: string; record: string } {
  const { project, file } = noteParts(notePath)
  const dir = join(removedDir(root), safeName(project))
  return { dir, copy: join(dir, safeName(file)), record: join(dir, `${safeName(file)}.json`) }
}

/** What `removed/<project folder>/<file>.json` holds. */
export type RemovedRecord = {
  ruleId: string
  /** The note's own path, where Restore puts it back. */
  path: string
  /** That project's `MEMORY.md`. */
  memoryPath: string
  /** The index line removed, its line ending included; null when the index had none. */
  line: string | null
  /** The line's place in `MEMORY.md`, counted from 0; null when there was none. */
  position: number | null
  /** Each line's place, only when more than one line linked the note. */
  positions?: number[]
  /** SHA-256 of `MEMORY.md` just after the line went, so Restore knows if it changed since. */
  indexAfter: string | null
  /** SHA-256 of the note, as copied. */
  hash: string
  removed: string
}

// MEMORY.md lines -------------------------------------------------------------

/** The text's lines, each with its own line ending, so joining them gives the text back byte for byte. */
export function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** True when the line is an index entry linking the note: `- [Title](file.md)`, also with a `"title"`. */
export function isIndexLine(line: string, file: string): boolean {
  const target = `(?:\\./)?${escapeRegExp(file)}`
  const title = `(?:\\s+(?:"[^"]*"|'[^']*'|\\([^)]*\\)))?`
  return new RegExp(`^\\s*[-*]\\s*\\[[^\\]]*\\]\\(\\s*<?${target}>?${title}\\s*\\)`).test(line)
}

/**
 * The index without the note's lines: every other line byte for byte. `line`
 * holds each dropped line in order, `position` the first one's place, and
 * `positions` every place when more than one line linked the note.
 */
export function dropIndexLine(
  text: string,
  file: string,
): { text: string; line: string | null; position: number | null; positions?: number[] } {
  const lines = splitLines(text)
  const ats = lines.flatMap((line, at) => (isIndexLine(line, file) ? [at] : []))
  if (ats.length === 0) return { text, line: null, position: null }
  const kept = lines.filter((_, at) => !ats.includes(at)).join('')
  const line = ats.map(at => lines[at] as string).join('')
  return { text: kept, line, position: ats[0] as number, ...(ats.length > 1 ? { positions: ats } : {}) }
}

/**
 * The index with the line (or lines) put back: at their places when the index
 * is as it was left, else at the end. A line already there is not added twice.
 */
export function putIndexLine(
  text: string,
  line: string,
  position: number | null,
  unchanged: boolean,
  positions?: readonly number[],
): string {
  const lines = splitLines(text)
  const bare = (l: string) => l.replace(/\r?\n$/, '')
  const wanted = splitLines(line).map((l, i) => ({ l, at: positions?.[i] ?? (position === null ? null : position + i) }))
  const missing = wanted.filter(entry => !lines.some(l => bare(l) === bare(entry.l)))
  if (missing.length === 0) return text
  if (unchanged && missing.length === wanted.length) {
    const out = [...lines]
    let fits = true
    for (const entry of missing) {
      if (entry.at === null || entry.at > out.length) {
        fits = false
        break
      }
      out.splice(entry.at, 0, entry.l)
    }
    if (fits) return out.join('')
  }
  const eol = /\r\n/.test(text) || /\r\n/.test(line) ? '\r\n' : '\n'
  const body = text.length > 0 && !text.endsWith('\n') ? `${text}${eol}` : text
  const added = missing.map((entry, i) => (i < missing.length - 1 && !entry.l.endsWith('\n') ? `${entry.l}${eol}` : entry.l))
  return `${body}${added.join('')}`
}

// Proven ------------------------------------------------------------------------

/** Reads `proof.json`; a missing or bad file is no proof. */
export async function readProof(fs: Pick<FileSystem, 'read' | 'exists'>, root: string): Promise<ProofFile> {
  try {
    const path = join(root, 'proof.json')
    if (!(await fs.exists(path))) return { rules: {} }
    const parsed = JSON.parse(await fs.read(path)) as { updated?: string; rules?: unknown }
    const rules = parsed?.rules && typeof parsed.rules === 'object' ? (parsed.rules as ProofFile['rules']) : {}
    return { ...(typeof parsed.updated === 'string' ? { updated: parsed.updated } : {}), rules }
  } catch {
    return { rules: {} }
  }
}

/** The trial's window, from its start to its end (or its last day); null with no start. */
export function trialWindow(trial: TrialFile | null): { from: number; to: number } | null {
  const from = Date.parse(trial?.started ?? '')
  if (Number.isNaN(from)) return null
  const ended = Date.parse(trial?.ended ?? '')
  return { from, to: Number.isNaN(ended) ? from + TRIAL_MS : ended }
}

function inWindow(ts: string | undefined, window: { from: number; to: number }): boolean {
  const at = Date.parse(ts ?? '')
  return !Number.isNaN(at) && at >= window.from && at <= window.to
}

/** An event line as proof reads it; any `events.jsonl` line fits. */
export type ProofEvent = { type: string; ts?: string; ruleId?: unknown; ruleIds?: unknown }

/** How often the rule fired during the trial: added to a prompt or refusing a call. */
export function firedDuringTrial(ruleId: string, events: readonly ProofEvent[], window: { from: number; to: number }): number {
  let n = 0
  for (const event of events) {
    if (!inWindow(event.ts, window)) continue
    if (event.type === 'rule_injected' && Array.isArray(event.ruleIds) && event.ruleIds.includes(ruleId)) n++
    else if (event.type === 'rule_denied' && event.ruleId === ruleId) n++
  }
  return n
}

/**
 * Each auto-memory rule's proof. A rule is proven only when its note is
 * migrated (unchanged and the same rule), no pending clash offer names it or
 * its note, its replay case passed, the trial ended with Keep, and it logged
 * no `rule_repeated` during the trial. A restored trial proves nothing.
 */
export function noteProofs(
  rules: readonly Rule[],
  input: {
    noteStates: ReadonlyMap<string, string>
    offers: readonly Offer[]
    proof: ProofFile
    trial: TrialFile | null
    events: readonly ProofEvent[]
  },
): Map<string, NoteProof> {
  const out = new Map<string, NoteProof>()
  const window = trialWindow(input.trial)
  const kept = input.trial?.outcome === 'kept'
  for (const rule of rules) {
    if (rule.source !== 'auto-memory' || !rule.sourceRef) continue
    const clash = input.offers.some(
      offer => offer.kind === 'clash' && (offer.updates === rule.id || (offer.note != null && offer.note === rule.sourceRef)),
    )
    const repeated =
      window !== null &&
      input.events.some(event => event.type === 'rule_repeated' && event.ruleId === rule.id && inWindow(event.ts, window))
    const proven =
      input.noteStates.get(rule.id) === 'migrated' &&
      !clash &&
      input.proof.rules[rule.id]?.pass === true &&
      kept &&
      window !== null &&
      !repeated
    out.set(rule.id, { proven, ...(window === null ? {} : { trialFired: firedDuringTrial(rule.id, input.events, window) }) })
  }
  return out
}

// Remove and restore ------------------------------------------------------------

export type NoteFileDeps = {
  fs: RemoveFs
  /** The store root, `<home>/.claude/cmem`. */
  root: string
  now: () => Date
}

export type RemoveResult =
  | { result: 'removed'; record: RemovedRecord }
  /** Not proven and not confirmed a second time: nothing was done. */
  | { result: 'confirm' }
  /** The note changed since the review: its text now, and nothing was removed. */
  | { result: 'changed'; text: string }
  /** The review never read this note, or it is already gone. */
  | { result: 'missing' }
  /** The copy could not be written or read back: nothing was removed. */
  | { result: 'copy_failed' }
  /** The path is not a note in a memory folder (or is `MEMORY.md`): nothing was done. */
  | { result: 'refused' }
  /**
   * The note was deleted but `MEMORY.md` could not be written: its line is
   * still there. The record and the copy hold both, so Restore puts the note back.
   */
  | { result: 'index_failed'; record: RemovedRecord }

async function findItem(fs: RemoveFs, root: string, path: string): Promise<ManifestItem | undefined> {
  return (await readManifest(fs, root)).find(item => item.path === path)
}

/** Writes through a temporary name and a rename, as the store does. */
async function writeAtomic(fs: FileSystem, path: string, text: string): Promise<void> {
  const tmp = `${path}.cmem-tmp`
  await fs.write(tmp, text)
  await fs.rename(tmp, path)
}

/**
 * Removes the rule's note: checks it is a note in a memory folder and the
 * same as the review's raw copy, copies the note and its index line to
 * `removed/`, reads the copy back, then deletes the note and drops the line
 * from `MEMORY.md`. A record left by an earlier Remove is kept as it is: its
 * line is the index's line from before. A note not proven needs `confirmed`.
 * Called only from a handler the user pressed.
 */
export async function removeNote(
  rule: Pick<Rule, 'id' | 'sourceRef'>,
  deps: NoteFileDeps,
  options: { proven: boolean; confirmed?: boolean },
): Promise<RemoveResult> {
  if (!options.proven && options.confirmed !== true) return { result: 'confirm' }
  const path = rule.sourceRef
  if (!path) return { result: 'missing' }
  const { fs, root } = deps
  if (!isNotePath(root, path)) return { result: 'refused' }
  const item = await findItem(fs, root, path)
  if (item === undefined || !(await fs.exists(path))) return { result: 'missing' }

  const text = await fs.read(path)
  const hash = sha256Hex(text)
  const raw = rawPath(root, item)
  const reviewed = (await fs.exists(raw)) ? sha256Hex(await fs.read(raw)) : item.hash
  if (reviewed === undefined || hash !== reviewed) return { result: 'changed', text }

  const { memoryDir, file } = noteParts(path)
  const memoryPath = join(memoryDir, 'MEMORY.md')
  const index = (await fs.exists(memoryPath)) ? await fs.read(memoryPath) : null
  const dropped = index === null ? null : dropIndexLine(index, file)

  const lineNow = {
    line: dropped?.line ?? null,
    position: dropped?.position ?? null,
    ...(dropped?.positions === undefined ? {} : { positions: dropped.positions }),
    indexAfter: dropped && dropped.line !== null ? sha256Hex(dropped.text) : null,
  }
  const where = removedPaths(root, path)
  const earlier = await readRemoved(fs, root, path)
  let record: RemovedRecord

  // The copy first, read back; without a good copy nothing is deleted.
  try {
    if (earlier !== null) {
      // An earlier Remove stopped part way. Its record and copy are kept: its
      // line is the index's line from before, which this index may lack now.
      if (earlier.path !== path || earlier.memoryPath !== memoryPath || earlier.hash !== hash) return { result: 'copy_failed' }
      if (sha256Hex(await fs.read(where.copy)) !== hash) return { result: 'copy_failed' }
      record = earlier.line === null && lineNow.line !== null ? { ...earlier, ...lineNow } : earlier
      if (record !== earlier && !(await writeRecord(fs, where.record, record))) return { result: 'copy_failed' }
    } else {
      record = { ruleId: rule.id, path, memoryPath, ...lineNow, hash, removed: deps.now().toISOString() }
      await writeAtomic(fs, where.copy, text)
      if (sha256Hex(await fs.read(where.copy)) !== hash) return { result: 'copy_failed' }
      if (!(await writeRecord(fs, where.record, record))) return { result: 'copy_failed' }
    }
  } catch {
    return { result: 'copy_failed' }
  }

  // The note goes first; if that fails, nothing else has changed.
  await fs.remove(path)
  if (dropped !== null && dropped.line !== null) {
    try {
      await writeAtomic(fs, memoryPath, dropped.text)
    } catch {
      // The line stays in MEMORY.md; the record and the copy still hold the note for Restore.
      return { result: 'index_failed', record }
    }
  }
  return { result: 'removed', record }
}

/** Writes the record and reads it back; false when it did not come back the same. */
async function writeRecord(fs: FileSystem, path: string, record: RemovedRecord): Promise<boolean> {
  await writeAtomic(fs, path, `${JSON.stringify(record, null, 2)}\n`)
  const back = JSON.parse(await fs.read(path)) as RemovedRecord
  return back.line === record.line && back.path === record.path && back.hash === record.hash
}

/** The removed record for a rule's note, or null when it was not removed. */
export async function readRemoved(
  fs: Pick<FileSystem, 'read' | 'exists'>,
  root: string,
  notePath: string,
): Promise<RemovedRecord | null> {
  try {
    const { record } = removedPaths(root, notePath)
    if (!(await fs.exists(record))) return null
    const parsed = JSON.parse(await fs.read(record)) as RemovedRecord
    return parsed && typeof parsed.path === 'string' ? parsed : null
  } catch {
    return null
  }
}

export type RestoreResult =
  | { result: 'restored'; atEnd: boolean }
  /** Nothing in `removed/` for this note. */
  | { result: 'missing' }
  /** Another file now sits at the note's path: nothing was written. */
  | { result: 'occupied' }
  /**
   * Nothing was written: `path` when the record names another file than the
   * rule's note, or a note outside a memory folder; `copy` when the removed
   * copy no longer matches the record's hash.
   */
  | { result: 'refused'; why: 'path' | 'copy' }

/**
 * Puts a removed note back: the file at its path, and its index line at its
 * place in `MEMORY.md` (at the end when the index changed since). Then the
 * record and the copy leave `removed/`. The record's paths are trusted only
 * when they are the rule's own note and that folder's `MEMORY.md`.
 */
export async function restoreNote(notePath: string, deps: NoteFileDeps): Promise<RestoreResult> {
  const { fs, root } = deps
  const record = await readRemoved(fs, root, notePath)
  const where = removedPaths(root, notePath)
  if (record === null || !(await fs.exists(where.copy))) return { result: 'missing' }
  const memoryPath = join(noteParts(notePath).memoryDir, 'MEMORY.md')
  if (record.path !== notePath || record.memoryPath !== memoryPath || !isNotePath(root, notePath)) {
    return { result: 'refused', why: 'path' }
  }
  const text = await fs.read(where.copy)
  if (sha256Hex(text) !== record.hash) return { result: 'refused', why: 'copy' }

  if (await fs.exists(notePath)) {
    if (sha256Hex(await fs.read(notePath)) !== record.hash) return { result: 'occupied' }
  } else {
    await writeAtomic(fs, notePath, text)
  }

  let atEnd = false
  if (record.line !== null) {
    const index = (await fs.exists(memoryPath)) ? await fs.read(memoryPath) : ''
    const unchanged = record.indexAfter !== null && sha256Hex(index) === record.indexAfter
    const next = putIndexLine(index, record.line, record.position, unchanged, record.positions)
    atEnd = !unchanged && next !== index
    if (next !== index) await writeAtomic(fs, memoryPath, next)
  }

  await fs.remove(where.record)
  await fs.remove(where.copy)
  return { result: 'restored', atEnd }
}

/**
 * The argv that deletes one file: PowerShell's Remove-Item with the path as a
 * single-quoted literal in an encoded script, or `rm -f --` with the path as one argv entry.
 */
export function removeArgv(platform: string, path: string): string[] {
  if (platform === 'win32') return powershellArgv(`Remove-Item -LiteralPath ${psQuote(path)} -Force`)
  return ['rm', '-f', '--', path]
}
