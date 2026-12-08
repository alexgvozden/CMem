import type { Offer, OfferCoveredBy, Rule, RuleScope, RuleSource, RuleStats, RuleStatus, RuleWhen } from '../types'

import { maskKeys } from './key.ts'
import { offersPath, projectRulesPath, userRulesPath } from './paths.ts'

/**
 * The file system the store writes through. `rename` is required so every write
 * is atomic; the plugin API's `$.fs` has no rename, so the hook builds this type
 * with `modFileSystem` from `mod-fs.ts`, which renames through a process.
 */
export type FileSystem = {
  read: (path: string) => Promise<string>
  write: (path: string, text: string) => Promise<void>
  exists: (path: string) => Promise<boolean>
  rename: (from: string, to: string) => Promise<void>
}

/** Which rule file to work on. */
export type RuleQuery = {
  scope: RuleScope
  /** The project key, required on a project rule. */
  project?: string
}

/** A patch for an existing rule; its id, scope, project and created time stay. */
export type RulePatch = Partial<
  Pick<Rule, 'text' | 'when' | 'hard' | 'instead' | 'status' | 'stats' | 'supersedes' | 'source' | 'sourceRef' | 'noteHash'>
>

export type AddRuleInput = {
  scope: RuleScope
  project?: string
  text: string
  when?: RuleWhen
  hard?: boolean
  instead?: string
  source?: RuleSource
  sourceRef?: string
  /** The note's hash when a clash with that note was settled. */
  noteHash?: string
  supersedes?: string | null
  /**
   * The project the superseded rule may live in, when it differs from the new
   * rule's (an offer's capture-time project). The user file is searched first.
   */
  supersedesProject?: string
  /** Fixed id, for a replay or a test. */
  id?: string
}

export type AddOfferInput = {
  kind: Offer['kind']
  draft: Offer['draft']
  updates?: string | null
  note?: string | null
  excerpt?: string
  model?: string
  /** The project key when the offer was captured. */
  project?: string
  /** Every note a merged review offer stands for. */
  sourceRefs?: string[]
  /** The rule goes against the user's CLAUDE.md (step 8.5). */
  contradicts?: boolean
  /** Fixed id, for a test or an offer the review keeps. */
  id?: string
}

export type StoreOptions = {
  fs: FileSystem
  /** The store root, from `storeRoot(home)`. */
  root: string
  /** The clock, injected so tests can pin it. */
  now?: () => Date
  /** The four-character id suffix, injected so tests can pin it. */
  suffix?: () => string
}

/** The rule and offer store. Every read of a missing or corrupt file is empty. */
export type Store = {
  addRule: (input: AddRuleInput) => Promise<Rule>
  listRules: (query: RuleQuery, includeRetired?: boolean) => Promise<Rule[]>
  updateRule: (query: RuleQuery, id: string, patch: RulePatch) => Promise<Rule | undefined>
  retireRule: (query: RuleQuery, id: string) => Promise<Rule | undefined>
  addOffer: (input: AddOfferInput) => Promise<Offer>
  listOffers: () => Promise<Offer[]>
  removeOffer: (id: string) => Promise<boolean>
  /** Marks a pending offer as covered (step 8.13); undefined when it is gone. */
  markOfferCovered: (id: string, by: OfferCoveredBy) => Promise<Offer | undefined>
}

const MAX_EXCERPT = 200

/** Thrown by `addRule` when the rule it supersedes is in neither file; nothing is written. */
export class RuleNotFoundError extends Error {
  constructor(id: string) {
    super(`The rule ${id} to supersede was not found.`)
    this.name = 'RuleNotFoundError'
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function dateStamp(date: Date): string {
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`
}

function randomSuffix(): string {
  const text = Math.random().toString(36).slice(2)
  return text.padEnd(4, '0').slice(0, 4)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A read error that means the file is gone, not that the read failed. */
function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  if (code === 'ENOENT') return true
  const message = String((error as Error)?.message ?? error)
  return /ENOENT|no such file|not found|does not exist/i.test(message)
}

/** The draft with every key-shaped string masked, so `offers.json` never holds one. */
function maskDraft(draft: Offer['draft']): Offer['draft'] {
  const masked = { ...draft, text: maskKeys(draft.text) }
  if (draft.instead !== undefined) masked.instead = maskKeys(draft.instead)
  return masked
}

export function openStore(options: StoreOptions): Store {
  const { fs, root } = options
  if (typeof fs.rename !== 'function') {
    throw new Error('openStore: the file system has no rename, so writes would not be atomic.')
  }
  const clock = options.now ?? (() => new Date())
  const nextSuffix = options.suffix ?? randomSuffix
  let writes = 0
  /** The last text and parse of each list file. */
  const parsedLists = new Map<string, { text: string; list: Record<string, unknown>[] }>()

  /**
   * One in-process lock: every store operation runs after the one before it
   * has finished, so a read-modify-write never loses another's change. Locking
   * across sessions is deferred.
   */
  let chain: Promise<unknown> = Promise.resolve()
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn)
    chain = run.catch(() => {})
    return run
  }

  const stamp = (): string => clock().toISOString().replace(/[:.]/g, '')

  /**
   * Reads a JSON array from `path`. A missing file, bad JSON or a non-array is
   * an empty list; a corrupt file is renamed aside as `<name>.corrupt-<timestamp>`
   * and a failure to do that throws. Any other read error throws too, so no
   * write follows a read that failed for a reason other than a missing file.
   */
  async function readList<T>(path: string): Promise<T[]> {
    if (!(await fs.exists(path))) return []
    let text: string
    try {
      text = await fs.read(path)
    } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }

    // An unchanged file is not parsed again (step 8.19); each caller gets its own copies.
    const kept = parsedLists.get(path)
    if (kept !== undefined && kept.text === text) return kept.list.map(item => ({ ...item })) as T[]

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      await keepAside(path)
      return []
    }

    if (!Array.isArray(parsed)) {
      await keepAside(path)
      return []
    }

    const list = parsed.filter(isObject)
    parsedLists.set(path, { text, list })
    return list.map(item => ({ ...item })) as unknown as T[]
  }

  async function keepAside(path: string): Promise<void> {
    const aside = `${path}.corrupt-${stamp()}`
    try {
      await fs.rename(path, aside)
    } catch (error) {
      throw new Error(
        `openStore: could not move the corrupt file ${path} aside; refusing to overwrite it: ${String(
          (error as Error)?.message ?? error,
        )}`,
      )
    }
  }

  /** Writes through a temporary name and renames it into place. */
  async function writeAtomic(path: string, text: string): Promise<void> {
    const tmp = `${path}.tmp-${clock().getTime()}-${writes++}`
    await fs.write(tmp, text)
    await fs.rename(tmp, path)
  }

  async function writeList<T>(path: string, list: T[]): Promise<void> {
    await writeAtomic(path, `${JSON.stringify(list, null, 2)}\n`)
  }

  function rulesPath(query: RuleQuery): string {
    if (query.scope === 'project') {
      if (!query.project) throw new Error('A project rule needs a project key.')
      return projectRulesPath(root, query.project)
    }
    return userRulesPath(root)
  }

  function newId(prefix: 'r' | 'o'): string {
    return `${prefix}-${dateStamp(clock())}-${nextSuffix()}`
  }

  /** Retires the rule `id` in the user file, then in the project file. */
  async function retireById(id: string, project?: string): Promise<boolean> {
    for (const path of [userRulesPath(root), project ? projectRulesPath(root, project) : undefined]) {
      if (!path) continue
      const list = await readList<Rule>(path)
      const index = list.findIndex(rule => rule.id === id)
      if (index < 0) continue
      const existing = list[index]
      if (existing) list[index] = { ...existing, status: 'retired', updated: clock().toISOString() }
      await writeList(path, list)
      return true
    }
    return false
  }

  return {
    addRule(input) {
      return locked(async () => {
        if (input.scope === 'project' && !input.project) throw new Error('A project rule needs a project key.')

        const path = rulesPath(input)
        if (input.supersedes) {
          const retired = await retireById(input.supersedes, input.supersedesProject ?? input.project)
          if (!retired) throw new RuleNotFoundError(input.supersedes)
        }

        const time = clock().toISOString()
        const stats: RuleStats = { injected: 0, denied: 0, lastFired: null }
        const rule: Rule = {
          id: input.id ?? newId('r'),
          scope: input.scope,
          text: maskKeys(input.text),
          hard: input.hard ?? false,
          source: input.source ?? 'manual',
          supersedes: input.supersedes ?? null,
          status: 'active',
          created: time,
          updated: time,
          stats,
        }
        if (input.project) rule.project = input.project
        if (input.when) rule.when = input.when
        if (input.instead !== undefined) rule.instead = maskKeys(input.instead)
        if (input.sourceRef !== undefined) rule.sourceRef = input.sourceRef
        if (input.noteHash !== undefined) rule.noteHash = input.noteHash

        const list = await readList<Rule>(path)
        list.push(rule)
        await writeList(path, list)
        return rule
      })
    },

    listRules(query, includeRetired = false) {
      return locked(async () => {
        const path = rulesPath(query)
        const list = await readList<Rule>(path)
        return includeRetired ? list : list.filter(rule => rule.status !== 'retired')
      })
    },

    updateRule(query, id, patch) {
      return locked(async () => {
        const path = rulesPath(query)
        const list = await readList<Rule>(path)
        const index = list.findIndex(rule => rule.id === id)
        const existing = index < 0 ? undefined : list[index]
        if (!existing) return undefined

        // A key pasted into a rule's text is masked here, so no caller can store it.
        const safe: RulePatch = { ...patch }
        if (safe.text !== undefined) safe.text = maskKeys(safe.text)
        if (safe.instead !== undefined) safe.instead = maskKeys(safe.instead)
        const updated: Rule = { ...existing, ...safe, updated: clock().toISOString() }
        list[index] = updated
        await writeList(path, list)
        return updated
      })
    },

    retireRule(query, id) {
      return locked(async () => {
        const path = rulesPath(query)
        const list = await readList<Rule>(path)
        const index = list.findIndex(rule => rule.id === id)
        const existing = index < 0 ? undefined : list[index]
        if (!existing) return undefined

        const retired: Rule = { ...existing, status: 'retired', updated: clock().toISOString() }
        list[index] = retired
        await writeList(path, list)
        return retired
      })
    },

    addOffer(input) {
      return locked(async () => {
        const time = clock().toISOString()
        const offer: Offer = {
          id: input.id ?? newId('o'),
          kind: input.kind,
          draft: maskDraft(input.draft),
          updates: input.updates ?? null,
          note: input.note ?? null,
          excerpt: maskKeys(input.excerpt ?? '').slice(0, MAX_EXCERPT),
          model: input.model ?? '',
          created: time,
        }
        if (input.project) offer.project = input.project
        if (input.sourceRefs !== undefined && input.sourceRefs.length > 0) offer.sourceRefs = [...input.sourceRefs]
        if (input.contradicts === true) offer.contradicts = true

        const path = offersPath(root)
        const list = await readList<Offer>(path)
        list.push(offer)
        await writeList(path, list)
        return offer
      })
    },

    listOffers() {
      return locked(async () => {
        return readList<Offer>(offersPath(root))
      })
    },

    removeOffer(id) {
      return locked(async () => {
        const path = offersPath(root)
        const list = await readList<Offer>(path)
        const next = list.filter(offer => offer.id !== id)
        if (next.length === list.length) return false
        await writeList(path, next)
        return true
      })
    },

    markOfferCovered(id, by) {
      return locked(async () => {
        const path = offersPath(root)
        const list = await readList<Offer>(path)
        const offer = list.find(item => item.id === id)
        if (offer === undefined) return undefined
        offer.covered = by
        await writeList(path, list)
        return offer
      })
    },
  }
}

export type { Offer, Rule, RuleStatus }
