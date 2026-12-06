/**
 * The instructions the user already has: `~/.claude/CLAUDE.md` and a project's
 * `CLAUDE.md`, with their `@path` imports followed (steps 8.4 and 8.5). Read
 * only: nothing is ever written, and only files that exist are read. Pure but
 * for the injected file system, so the tests use a temp home.
 */

import { maskKeys } from './key'
import { join, toPosix } from './paths'
import type { FileSystem } from './store'

/** The whole text is cut to this many characters; the project's file comes first. */
export const INSTRUCTIONS_MAX_CHARS = 40_000

/** Imports are followed at most this many levels below a CLAUDE.md. */
export const IMPORT_MAX_DEPTH = 3

/** An imported file larger than this many bytes is skipped. */
export const IMPORT_MAX_BYTES = 100 * 1024

/**
 * `size` gives a file's size in bytes, or undefined when it cannot tell; an
 * import is then read and its length checked after.
 */
export type InstructionsFs = Pick<FileSystem, 'read' | 'exists'> & {
  size?: (path: string) => Promise<number | undefined>
}

/** One file read, in the order the text holds it. */
export type InstructionsFile = { path: string; text: string }

export type Instructions = {
  /** The text sent to the classifier, at most 40,000 characters; '' when no file exists. */
  text: string
  /** Every file read, project first, imports after the file that named them. */
  files: InstructionsFile[]
  /**
   * Imports that may be followed but were not read (not there yet, unreadable
   * or too large), so a caller can watch them and read again once they change.
   */
  missing: string[]
}

/** A file's stamp when its folder's listing does not hold it. */
export const MISSING_STAMP = '-'

/** One entry of a folder's listing, as far as a stamp needs it. */
export type StampEntry = { name: string; mtimeMs?: number; size?: number }

/**
 * A file's `mtime:size` stamp from its folder's listing, or MISSING_STAMP when
 * it is not there. On Windows names are matched without regard to case.
 */
export function stampFromListing(entries: StampEntry[], name: string, platform: string): string {
  const fold = (s: string) => (platform === 'win32' ? s.toLowerCase() : s)
  const want = fold(name)
  const entry = entries.find(item => fold(item.name) === want)
  if (!entry) return MISSING_STAMP
  return `${entry.mtimeMs ?? ''}:${entry.size ?? ''}`
}

/** Folds `.` and `..` segments, keeping a drive or a leading `/`. */
function normalise(path: string): string {
  const p = toPosix(path)
  const lead = /^[A-Za-z]:\//.test(p) ? p.slice(0, 3) : p.startsWith('/') ? '/' : ''
  const out: string[] = []
  for (const part of p.slice(lead.length).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return lead + out.join('/')
}

function dirOf(path: string): string {
  const p = toPosix(path)
  const i = p.lastIndexOf('/')
  return i <= 0 ? p.slice(0, i + 1) : p.slice(0, i)
}

/** Where an `@path` import points: relative to the importing file, `~` is home. */
export function resolveImport(ref: string, from: string, home: string): string {
  const r = toPosix(ref)
  if (r === '~' || r.startsWith('~/')) return normalise(join(toPosix(home), r.slice(1)))
  if (r.startsWith('/') || /^[A-Za-z]:\//.test(r)) return normalise(r)
  return normalise(`${dirOf(from)}/${r}`)
}

/**
 * The `@path` imports a file names, in order. `@` inside a code fence or a
 * code span is not an import, nor is one that follows a letter (an email).
 */
export function importsOf(text: string): string[] {
  const refs: string[] = []
  let fenced = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const plain = line.replace(/`[^`]*`/g, ' ')
    for (const m of plain.matchAll(/(^|\s)@([^\s`]+)/g)) {
      const ref = m[2].replace(/[),;:!?'"\]]+$/, '').replace(/\.+$/, '')
      if (ref.length > 0) refs.push(ref)
    }
  }
  return refs
}

/** Bytes in the text as UTF-8. */
function bytesOf(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Reads one file; a missing or unreadable one gives undefined. With `limit`,
 * a file over that many bytes is skipped, its size checked before the read.
 */
async function readOne(fs: InstructionsFs, path: string, limit?: number): Promise<string | undefined> {
  try {
    if (!(await fs.exists(path))) return undefined
    if (limit !== undefined && fs.size) {
      const size = await fs.size(path)
      if (size !== undefined && size > limit) return undefined
    }
    const text = await fs.read(path)
    if (limit !== undefined && bytesOf(text) > limit) return undefined
    return text
  } catch {
    return undefined
  }
}

/** True when `path` is `root` or lies below it; case is ignored for a drive path. */
function isInside(path: string, root: string): boolean {
  const drive = /^[A-Za-z]:\//
  const fold = (p: string) => (drive.test(p) ? p.toLowerCase() : p)
  const p = fold(normalise(path))
  const r = fold(normalise(root)).replace(/\/+$/, '')
  if (r === '') return false
  return p === r || p.startsWith(`${r}/`)
}

/**
 * Whether an import may be followed: a `.md` file inside the home folder or
 * the project's folder. Anything else is skipped without a word.
 */
function mayFollow(path: string, roots: string[]): boolean {
  if (!/\.md$/i.test(path)) return false
  return roots.some(root => isInside(path, root))
}

type Walk = {
  fs: InstructionsFs
  home: string
  allowed: string[]
  seen: Set<string>
  out: InstructionsFile[]
  missing: string[]
}

/**
 * A CLAUDE.md and its imports, depth first; each file once, a missing one
 * skipped. An import is followed only when `mayFollow` allows it and the file
 * is at most 100 KB.
 */
async function collect(walk: Walk, path: string, depth: number): Promise<void> {
  const key = normalise(path).toLowerCase()
  if (walk.seen.has(key)) return
  if (depth > 0 && !mayFollow(path, walk.allowed)) return
  walk.seen.add(key)
  const text = await readOne(walk.fs, path, depth > 0 ? IMPORT_MAX_BYTES : undefined)
  if (text === undefined) {
    if (depth > 0) walk.missing.push(normalise(path))
    return
  }
  walk.out.push({ path: normalise(path), text })
  if (depth >= IMPORT_MAX_DEPTH) return
  for (const ref of importsOf(text)) await collect(walk, resolveImport(ref, path, walk.home), depth + 1)
}

/** The CLAUDE.md files the instructions start from: the project's, then the global one. */
export function instructionRoots(home: string, projectDir?: string): string[] {
  const roots: string[] = []
  if (projectDir) roots.push(join(toPosix(projectDir), 'CLAUDE.md'))
  roots.push(join(toPosix(home), '.claude', 'CLAUDE.md'))
  return roots
}

/**
 * Reads the user's instructions: the project's `CLAUDE.md` (when its folder is
 * known) and `~/.claude/CLAUDE.md`, each with its imports. The text keeps the
 * project's file first, so a cut drops the end of the global part.
 */
export async function readInstructions(
  fs: InstructionsFs,
  input: { home: string; projectDir?: string },
): Promise<Instructions> {
  const files: InstructionsFile[] = []
  const allowed = [input.home, ...(input.projectDir ? [input.projectDir] : [])]
  const missing: string[] = []
  const walk: Walk = { fs, home: input.home, allowed, seen: new Set<string>(), out: files, missing }
  for (const root of instructionRoots(input.home, input.projectDir)) await collect(walk, root, 0)
  // Keys are masked before the cut, so a cut never leaves half a key unmasked.
  const text = maskKeys(
    files
      .map((file) => file.text.trim())
      .filter((t) => t.length > 0)
      .join('\n\n'),
  )
  return {
    text: text.slice(0, INSTRUCTIONS_MAX_CHARS),
    files: files.map(file => ({ ...file, text: maskKeys(file.text) })),
    missing,
  }
}
