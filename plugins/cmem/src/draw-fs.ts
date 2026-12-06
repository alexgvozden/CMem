/**
 * The pane's draw cache (step 8.19). A draw used to read every file it shows,
 * and every note behind every rule, on each redraw. With this cache a draw
 * lists each folder under the store root once and reads a file again only when
 * its size or modified time changed since the text was kept, or after CMem
 * wrote or renamed it through this file system.
 *
 * Outside a draw every call goes straight to the file system, so the guard,
 * the capture and the review always read what is on disk. Paths outside the
 * store roots (the notes) are never cached here.
 */

import type { FileSystem } from './store'

/** One entry of `$.fs.list`: size and modified time are 0 for anything but a file. */
export type ListEntry = { name: string; kind: string; size: number; mtimeMs: number }

export type ListFn = (dir: string) => Promise<readonly ListEntry[]>

/** A folder's entries by name; `null` when it could not be listed, so its files are read directly. */
type Listing = Map<string, ListEntry> | null

function posix(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

function dirOf(path: string): string | undefined {
  const at = path.lastIndexOf('/')
  return at <= 0 ? undefined : path.slice(0, at)
}

function baseOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

export class DrawCache {
  private depth = 0
  private scopes: string[] = []
  private listings = new Map<string, Promise<Listing>>()
  private texts = new Map<string, { stamp: string; text: string }>()
  /** Names compared without case, as Windows does. */
  caseless = false

  /** The folders whose files may be kept: the store root, and where `cmem-only.json` is. */
  setScopes(roots: readonly string[]): void {
    const next = [...new Set(roots.map(root => this.key(root)))]
    if (next.join('\n') !== this.scopes.join('\n')) this.reset()
    this.scopes = next
  }

  /** Starts a draw; the outermost one lists every folder afresh. */
  begin(): void {
    if (this.depth++ === 0) this.listings.clear()
  }

  end(): void {
    this.depth = Math.max(0, this.depth - 1)
  }

  get drawing(): boolean {
    return this.depth > 0
  }

  /** Forgets everything: a new session, or new roots. */
  reset(): void {
    this.listings.clear()
    this.texts.clear()
  }

  /** CMem wrote, renamed or removed `path`: its text and the listings that hold it are stale. */
  forget(path: string): void {
    const key = this.key(path)
    this.texts.delete(key)
    for (let dir = dirOf(key); dir !== undefined && this.inScope(dir); dir = dirOf(dir)) this.listings.delete(dir)
  }

  /** The file system the hooks use, answering from the cache while a draw runs. */
  wrap(base: FileSystem, list: ListFn | undefined): FileSystem {
    return {
      exists: async path => {
        const listing = await this.listingFor(path, list)
        if (listing === undefined || listing === null) return base.exists(path)
        return listing.has(this.name(path))
      },
      read: async path => {
        const listing = await this.listingFor(path, list)
        const entry = listing?.get(this.name(path))
        if (entry === undefined || entry.kind !== 'file') return base.read(path)
        const key = this.key(path)
        const stamp = `${entry.size}:${entry.mtimeMs}`
        const kept = this.texts.get(key)
        if (kept !== undefined && kept.stamp === stamp) return kept.text
        const text = await base.read(path)
        this.texts.set(key, { stamp, text })
        return text
      },
      write: async (path, text) => {
        this.forget(path)
        try {
          await base.write(path, text)
        } finally {
          this.forget(path)
        }
      },
      rename: async (from, to) => {
        this.forget(from)
        this.forget(to)
        try {
          await base.rename(from, to)
        } finally {
          this.forget(from)
          this.forget(to)
        }
      },
    }
  }

  private key(path: string): string {
    const p = posix(path)
    return this.caseless ? p.toLowerCase() : p
  }

  private name(path: string): string {
    return baseOf(this.key(path))
  }

  private inScope(key: string): boolean {
    return this.scopes.some(scope => key === scope || key.startsWith(`${scope}/`))
  }

  /** The listing of `path`'s folder in this draw; undefined when the cache does not apply. */
  private async listingFor(path: string, list: ListFn | undefined): Promise<Listing | undefined> {
    if (this.depth === 0 || list === undefined) return undefined
    const dir = dirOf(this.key(path))
    if (dir === undefined || !this.inScope(dir)) return undefined
    return this.listing(dir, posix(path).slice(0, dir.length), list)
  }

  private listing(dir: string, real: string, list: ListFn): Promise<Listing> {
    let got = this.listings.get(dir)
    if (got === undefined) {
      got = this.load(dir, real, list)
      this.listings.set(dir, got)
    }
    return got
  }

  /** Lists a folder once; a folder its parent's listing does not hold is empty without a call. */
  private async load(dir: string, real: string, list: ListFn): Promise<Listing> {
    const parent = dirOf(dir)
    if (parent !== undefined && this.inScope(parent)) {
      const up = await this.listing(parent, real.slice(0, parent.length), list)
      if (up !== null) {
        const entry = up.get(baseOf(dir))
        if (entry === undefined) return new Map()
        if (entry.kind !== 'directory') return null
      }
    }
    try {
      const entries = await list(real)
      return new Map(entries.map(entry => [this.caseless ? entry.name.toLowerCase() : entry.name, entry]))
    } catch {
      return null
    }
  }
}

/** A parse kept for the last text it was given, so an unchanged file is not parsed again. */
export function lastParse<T>(parse: (text: string) => T): (text: string) => T {
  let last: { text: string; value: T } | undefined
  return text => {
    if (last === undefined || last.text !== text) last = { text, value: parse(text) }
    return last.value
  }
}
