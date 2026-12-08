import type { EngineInterface, Register } from 'claude-code'

import type { CMemSettings, TurnWrite } from '../src/capture'
import { capturePrompt, checkCoverage, hearsSession, readSettings, turnWriteOf } from '../src/capture'
import { askCovered, classify } from '../src/classify'
import type { ClassifyFetch } from '../src/classify'
import { promptExcerpt, readEvents, stampEvent } from '../src/events'
import type { CMemEvent } from '../src/events'
import { guardCall } from '../src/guard'
import { instructionRoots, readInstructions, stampFromListing } from '../src/instructions'
import type { InstructionsFs, StampEntry } from '../src/instructions'
import { buildRuleBlock, isAutomatic, notYetAdded, ruleKey } from '../src/inject'
import { KEY_TIMEOUT_MS, maskKeys, resolveKey } from '../src/key'
import type { KeyState } from '../src/key'
import { matchedWords, matchPrompt } from '../src/match'
import type { MatchError, ToolCall } from '../src/match'
import { currentPlatform, modFileSystem, platformFrom } from '../src/mod-fs'
import { DrawCache } from '../src/draw-fs'
import type { NoteCheckMemo } from '../src/note-check'
import { removeArgv } from '../src/note-remove'
import type { RemoveFs } from '../src/note-remove'
import { readMissedPrompt, renderPaneView, setMissedPrompt } from '../src/pane'
import {
  PANE_ID,
  PANE_TITLE,
  buildPaneModel,
  firstRunOfferAtStart,
  paneHandlers,
  readPaneState,
  remainingNotes,
  retryClashFixes,
  setFirstRunOffer,
  setToolNotice,
} from '../src/pane-actions'
import type { PaneEventLine } from '../src/pane-actions'
import { formatOwnTools, readOwnTools } from '../src/own-tools'
import type { OwnToolsFs } from '../src/own-tools'
import { claudeDir, join, projectKey, storeRoot, toPosix } from '../src/paths'
import {
  DEFAULT_FLAGS,
  REVIEW_BUSY,
  decodeProjectDir,
  formatReviewSummary,
  hasClashRecord,
  parseReviewArgs,
  resolveProjectDir,
  runReview,
  withReviewLock,
} from '../src/review'
import type { NoteClashEvent, ReviewDeps, ReviewFs } from '../src/review'
import { openArgv, renderStatsHtml, reportName, weeklyStats } from '../src/stats'
import { openStore } from '../src/store'
import type { FileSystem, RuleQuery, Store } from '../src/store'
import type { CMemStatus, Rule } from '../types'

/** The store folder, shown as `~/.claude/cmem/` until the real home path is known. */
const STORE = '.claude/cmem/'

/**
 * The home folder, when the runtime exposes it. The mod runtime is not Node in
 * every host, so this reads `globalThis.process` defensively and falls back to
 * the `~` form rather than guessing a path.
 */
function homeDir(): string | undefined {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    const home = proc?.env?.HOME || proc?.env?.USERPROFILE
    return home ? home.replace(/\\/g, '/') : undefined
  } catch {
    return undefined
  }
}

/** The environment, when the runtime exposes it; read defensively like `homeDir`. */
function hostEnv(): Record<string, string | undefined> | undefined {
  try {
    return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  } catch {
    return undefined
  }
}

/** The key, looked up once per session and kept in memory only. */
let keyState: Promise<KeyState> | undefined

type Run = (
  argv: readonly string[],
  init?: { timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: string; stderr?: string }>

/**
 * True when the exit code says the command itself was not found. Only exit
 * codes count: the script's own "key not found" must not send it to pwsh.
 */
function commandNotFound(result: { exitCode: number }): boolean {
  return result.exitCode === 127 || result.exitCode === 9009
}

/**
 * Runs `cmem-key.ps1 get` with a 5 s timeout: Windows PowerShell first, then
 * pwsh where `powershell` cannot start (macOS, Linux) or is not installed.
 */
function storeRunner(run: Run, root: string) {
  const script = `${root.replace(/\\/g, '/')}/scripts/cmem-key.ps1`
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'get']

  return async () => {
    try {
      const result = await run(['powershell', ...args], { timeoutMs: KEY_TIMEOUT_MS })
      if (!commandNotFound(result)) return result
    } catch {
      // The process could not start at all; try pwsh.
    }
    return await run(['pwsh', ...args], { timeoutMs: KEY_TIMEOUT_MS })
  }
}

function key(run: Run, root: string): Promise<KeyState> {
  keyState ??= resolveKey(hostEnv(), storeRunner(run, root)).catch((): KeyState => ({ status: 'not set' }))
  return keyState
}

function status(): CMemStatus {
  const home = homeDir()
  const storeDir = home ? `${home}/${STORE}` : `~/${STORE}`

  return { loaded: true, storeDir }
}

/** The home folder, from the process or the mod API's environment. */
let homePath: string | undefined

/**
 * The host platform for the rename, remove and open commands, read with the
 * home folder; until then `currentPlatform()`, which the mod runtime cannot answer.
 */
let hostPlatform: string | undefined

function platformNow(): string {
  return hostPlatform ?? currentPlatform()
}

async function resolveHome($: EngineInterface): Promise<string | undefined> {
  let home: string | undefined
  try {
    home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
  } catch {
    // The process fallback below still answers the home folder.
  }
  // OS in its own try: a throw there still sets the platform from the home folder.
  let os: string | undefined
  try {
    os = await $.env.get('OS')
  } catch {
    os = undefined
  }
  hostPlatform = platformFrom({ os, home })
  const fromProcess = homeDir()
  if (fromProcess) return fromProcess
  return home ? home.replace(/\\/g, '/') : undefined
}

/** The store root, or undefined when the host exposes no home folder. */
function cmemRoot(): string | undefined {
  return homePath ? storeRoot(homePath) : undefined
}

/** The parts of `$.fs` the store, settings and event log write through. */
function fsOf($: EngineInterface): FileSystem {
  const platform = platformNow()
  drawCache.caseless = platform === 'win32'
  return drawCache.wrap(
    modFileSystem(
      {
        read: path => (fsCalls++, $.fs.read(path)),
        write: (path, text) => (fsCalls++, $.fs.write(path, text)),
        exists: path => (fsCalls++, $.fs.exists(path)),
      },
      { run: (argv, init) => $.process.run(argv, init) },
      platform,
    ),
    // A host without `$.fs.list` throws here; the cache then reads each file directly.
    async dir => {
      fsCalls++
      return $.fs.list(dir)
    },
  )
}

/** Step 8.19: the pane's draw keeps what it read; outside a draw every call goes to disk. */
const drawCache = new DrawCache()
/** `$.fs` calls made through `fsOf`, for the draw's debug line. */
let fsCalls = 0
/** The note check's last answer, kept until a note rule or the review's answers change. */
let noteMemo: NoteCheckMemo = { texts: new Map() }

/**
 * The file system Remove note and Restore use: `fsOf`, plus deleting one file
 * through the same process call as rename. Only the pane's note handlers get it.
 */
function removeFsOf($: EngineInterface, fs: FileSystem): RemoveFs {
  return {
    ...fs,
    remove: async path => {
      const result = await $.process.run(removeArgv(platformNow(), path), { timeoutMs: 15_000 })
      if (result.exitCode !== 0) throw new Error(`remove failed: exit ${result.exitCode}`)
    },
  }
}

/** The working folder `session.start` named, for the project key. */
let sessionCwd: string | undefined

/** The engine's `isInteractive` from `session.start`; false is a headless run (step 8.6). */
let sessionInteractive: boolean | undefined

/** How many tool calls the pane's dry match keeps: the session's last twenty. */
const MAX_SESSION_CALLS = 20

/** The session's last tool calls, newest last; in memory only, never written. */
let sessionCalls: ToolCall[] = []

/**
 * Step 8.23: the keys (`ruleKey`) of the soft rules added in this context, so
 * each is added once; cleared on a session start and a main compaction.
 */
const keptRuleKeys = new Set<string>()

/**
 * Step 8.13: the main thread's current turn, from its prompt to its end: the
 * offer its prompt's capture makes (a promise, as capture runs beside the turn)
 * and the CLAUDE.md or memory files Claude wrote in it. In memory only.
 */
let currentTurn: { offers: Promise<string | undefined>[]; writes: TurnWrite[] } | undefined

/** Notes a main-thread write to a CLAUDE.md or memory file for the turn's check; never throws. */
function recordTurnWrite(e: unknown): void {
  try {
    if (!currentTurn || !homePath) return
    if ((e as { agentId?: unknown }).agentId !== undefined) return
    const write = turnWriteOf(e, homePath, sessionCwd)
    if (write) currentTurn.writes.push(write)
  } catch {
    // Never throw into the call.
  }
}

/**
 * At a main-thread turn's end, off the turn's path: waits for the turn's
 * capture, then marks an offer a written file already covers (step 8.13).
 * With no offer or no write nothing is read or asked.
 */
async function checkTurnCoverage(
  $: EngineInterface,
  turn: { offers: Promise<string | undefined>[]; writes: TurnWrite[] },
): Promise<void> {
  if (turn.writes.length === 0 || turn.offers.length === 0) return
  const ids = (await Promise.all(turn.offers.map(offer => offer.catch(() => undefined)))).filter(
    (id): id is string => id !== undefined,
  )
  if (ids.length === 0) return
  const root = cmemRoot()
  if (!root) return
  const fs = fsOf($)
  const store = await storeFor(root, fs)
  const marked = await checkCoverage(ids, turn.writes, {
    store,
    read: path => fs.read(path),
    key: () => key((argv, init) => $.process.run(argv, init), $.plugin.root),
    askCovered: input =>
      askCovered({
        ...input,
        fetch: async (url, init) => {
          const response = await $.http.fetch(url, { method: init.method, headers: init.headers, body: init.body })
          return { status: response.status, text: async () => response.text }
        },
        sleep: ms => $.clock.sleep(ms),
      }),
    log: event => appendEvent($, root, event),
  })
  if (marked.length > 0) redrawPane($)
}

/**
 * Records one tool call for Make hard's dry match: its tool and the call's
 * command, file path or path, masked. It runs before the guard decides and
 * never throws into the call.
 */
function recordToolCall(e: unknown): void {
  try {
    const call = e as { tool?: unknown; command?: unknown; file_path?: unknown; path?: unknown }
    if (typeof call.tool !== 'string' || call.tool.length === 0) return
    const raw = [call.command, call.file_path, call.path].find(
      (value): value is string => typeof value === 'string',
    )
    const entry: ToolCall = { tool: call.tool }
    if (raw !== undefined) entry.input = maskKeys(raw)
    sessionCalls.push(entry)
    if (sessionCalls.length > MAX_SESSION_CALLS) sessionCalls = sessionCalls.slice(-MAX_SESSION_CALLS)
  } catch {
    // Recording must never throw into the call.
  }
}

let storeState: Promise<Store> | undefined
let projectState: Promise<string | undefined> | undefined

/** One store per session, opened lazily on the first candidate prompt. */
function storeFor(root: string, fs: FileSystem): Promise<Store> {
  storeState ??= Promise.resolve(openStore({ fs, root }))
  return storeState
}

/**
 * The review job's deps, shared by `/cmem-review` and the first-run offer
 * (step 5.2) so both run the same job. The key is optional: `scan` and `fetch`
 * need none, and `classify` says so in its summary when it is missing.
 */
async function reviewDepsFor(
  $: EngineInterface,
  homePath: string,
  root: string,
  apiKey?: string,
): Promise<ReviewDeps> {
  const base = fsOf($)
  const fs: ReviewFs = {
    ...base,
    list: async path => (await $.fs.list(path)).map(entry => ({ name: entry.name, kind: entry.kind, mtimeMs: entry.mtimeMs })),
  }
  const exists = (path: string) => $.fs.exists(path)
  return {
    fs,
    projectsDir: join(homePath, '.claude/projects'),
    root,
    ...(apiKey === undefined ? {} : { key: apiKey }),
    fetch: async (url, init) => {
      const response = await $.http.fetch(url, { method: init.method, headers: init.headers, body: init.body })
      return { status: response.status, headers: response.headers, text: async () => response.text }
    },
    store: await storeFor(root, base),
    resolveProject: dir => resolveProjectDir(dir, exists),
    now: () => Date.now(),
    sleep: ms => $.clock.sleep(ms),
    log: event => appendEvent($, root, event).catch(() => {}),
    logClash: event => appendEvent($, root, event).catch(() => {}),
    instructionsFor: async dir => {
      const projectDir = await decodeProjectDir(dir, exists)
      const read = await readInstructions(instructionsFsOf($), { home: homePath, ...(projectDir ? { projectDir } : {}) })
      return read.text
    },
    ownTools: async () =>
      formatOwnTools(await readOwnTools(fs, { home: toPosix(homePath), decode: dir => decodeProjectDir(dir, exists) })),
  }
}

/** The live prompt's own-tools list, read once a session (step 8.18). */
let ownToolsState: Promise<string> | undefined

/** The user's own tools for the live classifier, as the review lists them; '' on any failure. */
function sessionOwnTools($: EngineInterface, home: string): Promise<string> {
  ownToolsState ??= (async () => {
    const exists = (path: string) => $.fs.exists(path)
    const fs: OwnToolsFs = {
      ...fsOf($),
      list: async path => (await $.fs.list(path)).map(entry => ({ name: entry.name, kind: entry.kind })),
    }
    return formatOwnTools(await readOwnTools(fs, { home: toPosix(home), decode: dir => decodeProjectDir(dir, exists) }))
  })().catch(() => '')
  return ownToolsState
}

/** The working folder's name, as the live prompt names the repository; undefined when unknown. */
function repoName(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined
  const parts = toPosix(cwd).split('/').filter(part => part !== '')
  return parts[parts.length - 1]
}

/** The key for a review that calls out, looked up at the press; never logged. */
async function reviewKey($: EngineInterface): Promise<string | undefined> {
  const k = await key((argv, init) => $.process.run(argv, init), $.plugin.root)
  return k.status === 'set' ? k.key : undefined
}

/** The project key, looked up once; a failure leaves the rule scope user-only. */
function projectFor($: EngineInterface, cwd: string | undefined): Promise<string | undefined> {
  if (!cwd) return Promise.resolve(undefined)
  projectState ??= projectKey(cwd, path => $.fs.exists(path)).catch(() => undefined)
  return projectState
}

/** This session's id, read once per session; a failure is undefined, never a throw. */
let sessionIdState: Promise<string | undefined> | undefined

function sessionIdOf($: EngineInterface): Promise<string | undefined> {
  sessionIdState ??= Promise.resolve()
    .then(() => $.session.id())
    .then(id => (typeof id === 'string' && id !== '' ? id : undefined))
    .catch(() => undefined)
  return sessionIdState
}

/** How old a leftover temporary file must be before a session start removes it. */
const TMP_MAX_AGE_MS = 60_000

/**
 * Removes temporary files older than a minute, left by a write that stopped
 * between write and rename: `events.jsonl.tmp-*` and `offers.json.tmp-*` in the
 * store root (step 8.19 adds offers), and `*.tmp-*` in `rules/` and
 * `rules/projects/`. Quiet: any failure is ignored.
 */
async function removeStaleEventTmps($: EngineInterface, root: string): Promise<void> {
  const now = Date.now()
  const sweep = async (dir: string, isTmp: (name: string) => boolean): Promise<void> => {
    try {
      if (!(await $.fs.exists(dir))) return
      for (const entry of await $.fs.list(dir)) {
        if (entry.kind !== 'file' || !isTmp(entry.name)) continue
        if (typeof entry.mtimeMs !== 'number' || now - entry.mtimeMs < TMP_MAX_AGE_MS) continue
        await $.process.run(removeArgv(platformNow(), `${dir}/${entry.name}`), { timeoutMs: 15_000 }).catch(() => {})
      }
    } catch {
      // Never fail a session start over a leftover file.
    }
  }
  await sweep(root, name => name.startsWith('events.jsonl.tmp-') || name.startsWith('offers.json.tmp-'))
  await sweep(`${root}/rules`, name => /\.json\.tmp-/.test(name))
  await sweep(`${root}/rules/projects`, name => /\.json\.tmp-/.test(name))
}

/** Every append runs after the one before it, so two events never race. */
let eventChain: Promise<void> = Promise.resolve()
let eventWrites = 0

/**
 * One JSON line per event in `<root>/events.jsonl`, `ts` added here. `$.fs` has
 * no append, so the file is read, written under a temporary name and renamed
 * into place. Appends are serialised in this process; locking across sessions
 * is deferred.
 */
function appendEvent($: EngineInterface, root: string, event: CMemEvent): Promise<void> {
  const write = async (): Promise<void> => {
    const fs = fsOf($)
    const path = `${root}/events.jsonl`
    // Step 8.17: the chat and the project folder on every line; a failed lookup gives no field.
    const session = await sessionIdOf($)
    const project = projectNameOf(sessionCwd)
    const stamp = { ts: new Date().toISOString(), ...(session === undefined ? {} : { session }), ...(project === undefined ? {} : { project }) }
    const line = JSON.stringify(stampEvent(event, stamp))
    let prior = ''
    try {
      if (await fs.exists(path)) prior = await fs.read(path)
    } catch {
      prior = ''
    }
    const text = prior === '' || prior.endsWith('\n') ? `${prior}${line}\n` : `${prior}\n${line}\n`
    const tmp = `${path}.tmp-${Date.now()}-${eventWrites++}`
    await fs.write(tmp, text)
    await fs.rename(tmp, path)
  }
  const run = eventChain.then(write, write)
  eventChain = run.catch(() => {})
  return run
}

/** How many prompt captures, classifier calls included, are in flight. */
let capturesRunning = 0

/**
 * When the classifier last gave an answer, in epoch milliseconds; in memory
 * only. The pane drops an error state older than this.
 */
let lastClassifyOk: number | undefined
/** The start-up job (first-run card, clash run) of an interactive session, chained so two never overlap. Never rejects. */
let backgroundClash: Promise<void> = Promise.resolve()

/** Asks the pane to draw again; a pane that is not open, or a failure, is ignored. */
function redrawPane($: EngineInterface): void {
  Promise.resolve()
    .then(() => $.ui.invalidate('ui.render'))
    .catch(() => {})
}

/** The one line `/cmem-only` answers with no args or a wrong one. */
const CMEM_ONLY_USAGE = 'usage: /cmem-only on | off | keep | status | restore <timestamp>'

/** A backup's timestamp; the same pattern as TIMESTAMP_RE in scripts/cmem-only.mjs. */
const CMEM_ONLY_TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d-]+Z(-\d+)?$/

/** Runs `scripts/cmem-only.mjs` with these args, as `/cmem-only` and the pane's CMem-only line do. */
function runCmemOnlyScript($: EngineInterface, args: string[]) {
  return $.process.run(['node', `${$.plugin.root}/scripts/cmem-only.mjs`, ...args], { timeoutMs: 60_000 })
}

/**
 * Where the script keeps `cmem-only.json` and `backup/`: `<claude dir>/cmem`, the folder
 * found as the script finds it (CLAUDE_CONFIG_DIR first). Falls back to the store root.
 */
async function cmemOnlyRoot($: EngineInterface, root: string): Promise<string> {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined>; platform?: string } }).process
    const env = proc?.env ?? { CLAUDE_CONFIG_DIR: (await $.env.get('CLAUDE_CONFIG_DIR')) || undefined }
    const dir = claudeDir(env, proc?.platform)
    return dir ? join(dir, 'cmem') : root
  } catch {
    return root
  }
}

/** The last folder of the session's path, as the pane's project name. */
function projectNameOf(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined
  const parts = cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/')
  return parts[parts.length - 1] || undefined
}

/** The session's instructions, kept with each file's stamp so a change is read again. */
let instructionsCache: { dir: string | undefined; stamps: string[]; text: string } | undefined

/** A path's folder and file name, split at the last `/`. */
function splitPath(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf('/')
  return { folder: at > 0 ? path.slice(0, at) : path, name: path.slice(at + 1) }
}

/** A folder's listing as stamp entries; a missing folder lists as empty. */
async function listingOf($: EngineInterface, folder: string): Promise<StampEntry[]> {
  try {
    return (await $.fs.list(folder)).map(item => ({
      name: item.name,
      ...(item.mtimeMs === undefined ? {} : { mtimeMs: item.mtimeMs }),
      ...((item as { size?: number }).size === undefined ? {} : { size: (item as { size?: number }).size }),
    }))
  } catch {
    return []
  }
}

/**
 * One file's `mtime:size` from its folder's listing, or MISSING_STAMP when it
 * is not there, so a file that appears later changes its stamp.
 */
async function stampOf($: EngineInterface, path: string): Promise<string> {
  const { folder, name } = splitPath(path)
  return stampFromListing(await listingOf($, folder), name, platformNow())
}

/** The file system instructions are read through: `fsOf` plus a file's size from its listing. */
function instructionsFsOf($: EngineInterface): InstructionsFs {
  return {
    ...fsOf($),
    size: async path => {
      const { folder, name } = splitPath(toPosix(path))
      const fold = (s: string) => (platformNow() === 'win32' ? s.toLowerCase() : s)
      return (await listingOf($, folder)).find(item => fold(item.name) === fold(name))?.size
    },
  }
}

/**
 * The user's instructions for capture (step 8.5): read once per session, then
 * again when a file read before (or a root that was missing) changes its time
 * or size. Any failure gives '' so capture goes on.
 */
async function sessionInstructions($: EngineInterface, home: string, projectDir: string | undefined): Promise<string> {
  try {
    const cached = instructionsCache
    if (cached && cached.dir === projectDir) {
      const paths = cached.stamps.map(stamp => stamp.slice(0, stamp.indexOf('|')))
      const now = await Promise.all(paths.map(async path => `${path}|${await stampOf($, path)}`))
      if (now.every((stamp, at) => stamp === cached.stamps[at])) return cached.text
    }
    const read = await readInstructions(instructionsFsOf($), { home, ...(projectDir ? { projectDir } : {}) })
    // Imports not there yet are stamped missing too, so creating one reads again.
    const paths = new Set<string>([
      ...instructionRoots(home, projectDir),
      ...read.files.map(file => file.path),
      ...read.missing,
    ])
    const stamps = await Promise.all([...paths].map(async path => `${path}|${await stampOf($, path)}`))
    instructionsCache = { dir: projectDir, stamps, text: read.text }
    return read.text
  } catch {
    return ''
  }
}

/**
 * Listens to one entered prompt. Every dependency is wired here: the key, the
 * store, the classifier, the settings, the event log, the toast and status.
 */
async function runCapture($: EngineInterface, prompt: { text: string; isMeta?: true }): Promise<string | undefined> {
  homePath ??= await resolveHome($)
  const root = cmemRoot()
  if (!root) return undefined

  const fs = fsOf($)
  const settings: CMemSettings = await readSettings(fs, root)
  const project = await projectFor($, sessionCwd)
  const store = await storeFor(root, fs)
  // The mod answers a plain response; the classifier reads a `text()` call and
  // the API has no timeout or abort option, so `signal` is dropped here.
  const fetch: ClassifyFetch = async (url, init) => {
    const response = await $.http.fetch(url, { method: init.method, headers: init.headers, body: init.body })
    return { status: response.status, text: async () => response.text }
  }

  const offer = await capturePrompt(
    { text: prompt.text, isMeta: prompt.isMeta === true },
    {
      store,
      classify: async input => {
        const result = await classify({
          prompt: input.prompt,
          rules: input.rules,
          key: input.key,
          fetch,
          sleep: ms => $.clock.sleep(ms),
          log: input.log,
          ...(input.instructions ? { instructions: input.instructions } : {}),
          ...(input.ownTools ? { ownTools: input.ownTools } : {}),
          ...(input.repo ? { repo: input.repo } : {}),
        })
        if (result !== undefined) lastClassifyOk = Date.now()
        return result
      },
      key: () => key((argv, init) => $.process.run(argv, init), $.plugin.root),
      project,
      settings,
      instructions: () => (homePath ? sessionInstructions($, homePath, sessionCwd) : Promise.resolve('')),
      ownTools: () => (homePath ? sessionOwnTools($, homePath) : Promise.resolve('')),
      ...(repoName(sessionCwd) ? { repo: repoName(sessionCwd) } : {}),
      toolNotice: async text => {
        await setToolNotice($, { text })
        redrawPane($)
      },
      log: async event => {
        await appendEvent($, root, event)
        // A new offer shows in the pane at once.
        if (event.type === 'offer_shown') redrawPane($)
      },
      toast: text => {
        Promise.resolve()
          .then(() => $.ui.toast(text))
          .catch(() => {})
      },
      status: text => {
        Promise.resolve()
          .then(() => $.ui.status(text))
          .catch(() => {})
      },
      // The missed prompt is held in memory for Try again, never written.
      onMissed: async text => {
        await setMissedPrompt($, text)
        redrawPane($)
      },
      onChecked: () => setMissedPrompt($, null),
    },
  )
  return offer?.id
}

/**
 * Runs capture off the prompt's path: the pane shows `listening…` while it
 * runs, and a failure logs one error event and never throws.
 */
function startCapture($: EngineInterface, prompt: { text: string; isMeta?: true }): Promise<string | undefined> {
  // The pane reads `capturesRunning` to show `listening…` while a call is out.
  capturesRunning += 1
  redrawPane($)
  return runCapture($, prompt)
    .catch(error => {
      const root = cmemRoot()
      if (!root) return undefined
      const detail = maskKeys(String((error as Error)?.message ?? error)).slice(0, 200)
      try {
        appendEvent($, root, { type: 'classify_error', reason: 'capture_failed', detail }).catch(() => {})
      } catch {
        // Never throw into the prompt's path.
      }
      return undefined
    })
    .finally(() => {
      capturesRunning -= 1
      redrawPane($)
    })
}

/** The store query for a rule: the user file, or its project's file. */
function queryFor(rule: Rule): RuleQuery {
  if (rule.scope === 'project' && rule.project !== undefined) return { scope: 'project', project: rule.project }
  return { scope: 'user' }
}

/** The most of a refused command an event keeps. */
const DENIED_COMMAND_MAX = 120

/**
 * A short line for the refused call: the Bash `command`, else the file path or
 * path, masked and cut to 120 characters. Undefined when the input has none.
 */
function deniedCommand(input: Record<string, unknown>): string | undefined {
  for (const key of ['command', 'file_path', 'path', 'url', 'pattern']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return maskKeys(value.replace(/\s+/g, ' ').trim()).slice(0, DENIED_COMMAND_MAX)
    }
  }
  return undefined
}

/**
 * Runs after a hard rule has refused a call: its denied count and lastFired go
 * up in its own scope and project, and one event names its id, the tool and a
 * short command (masked, at most 120 characters), never the rule's text. A
 * failure changes nothing else and never holds the refusal.
 */
async function recordDenial(
  $: EngineInterface,
  root: string,
  rule: Rule,
  call?: { tool?: string; command?: string },
): Promise<void> {
  const store = await storeFor(root, fsOf($))
  const now = new Date(await $.clock.now()).toISOString()
  const stats = { ...rule.stats, denied: rule.stats.denied + 1, lastFired: now }
  await store.updateRule(queryFor(rule), rule.id, { stats })
  const event: CMemEvent = { type: 'rule_denied', ruleId: rule.id }
  if (call?.tool) event.tool = call.tool
  if (call?.command) event.command = maskKeys(call.command).slice(0, DENIED_COMMAND_MAX)
  await appendEvent($, root, event)
}

/**
 * Runs after the prompt has entered: each injected rule's count goes up, and
 * one event names the ids, the rules' words that matched (masked, at most 10)
 * and the prompt's start (step 8.21: at most 100 characters, whitespace
 * collapsed, keys masked; kept in the local event log only, as an offer's
 * excerpt is). A failure logs one error event and changes nothing else; it
 * never reaches the prompt.
 */
async function recordInjection(
  $: EngineInterface,
  root: string,
  rules: Rule[],
  words: string[] = [],
  prompt?: string,
): Promise<void> {
  try {
    const store = await storeFor(root, fsOf($))
    const now = new Date(await $.clock.now()).toISOString()
    for (const rule of rules) {
      const stats = { ...rule.stats, injected: rule.stats.injected + 1, lastFired: now }
      await store.updateRule(queryFor(rule), rule.id, { stats })
    }
    const event: CMemEvent = { type: 'rule_injected', ruleIds: rules.map(rule => rule.id) }
    const kept = words.map(word => maskKeys(word).slice(0, 60)).slice(0, 10)
    if (kept.length > 0) event.words = kept
    const excerpt = promptExcerpt(prompt)
    if (excerpt) event.prompt = excerpt
    await appendEvent($, root, event)
  } catch {
    try {
      await appendEvent($, root, { type: 'inject_error', reason: 'stats_failed' })
    } catch {
      // Never throw into the prompt's path.
    }
  }
}

/** One draw of the pane (step 8.19: the handler times it and keeps its reads). */
async function drawPane($: EngineInterface, e: Parameters<typeof renderPaneView>[1], home: string, root: string) {
  const fs = fsOf($)
  const store = await storeFor(root, fs)
  const onlyRoot = await cmemOnlyRoot($, root)
  drawCache.setScopes([root, onlyRoot])
  const project = await projectFor($, sessionCwd)
  const sessionId = await sessionIdOf($)
  // Migrated or differs: notes are only read; a differs gets one clash offer.
  const noteCheck = {
    fs,
    root,
    store,
    now: () => new Date(),
    log: (event: NoteClashEvent) => appendEvent($, root, event).catch(() => {}),
    memo: noteMemo,
  }
  const model = await buildPaneModel({
    store,
    settings: await readSettings(fs, root),
    key: await key((argv, init) => $.process.run(argv, init), $.plugin.root),
    events: (await readEvents(fs, root)) as PaneEventLine[],
    // Step 8.17: the chat whose rows This chat shows; the choice comes from readPaneState.
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(project === undefined ? {} : { project }),
    ...(projectNameOf(sessionCwd) === undefined ? {} : { projectName: projectNameOf(sessionCwd) }),
    captureRunning: capturesRunning > 0,
    ...(lastClassifyOk === undefined ? {} : { lastClassifyOk }),
    now: new Date(await $.clock.now()),
    ...(await readPaneState($)),
    // Migrated or differs: notes are only read; a differs gets one clash offer.
    notes: noteCheck,
    cmemOnlyFile: { fs, root: onlyRoot },
    pluginRoot: $.plugin.root,
    // A clash's suggested fix: asked once on a plugin timer, not in this draw, which a newer
    // draw abandons (and with it the ask); the pane is drawn again when it comes back.
    resolve: {
      complete: request => $.model.complete(request),
      onResolved: () => redrawPane($),
      background: job => {
        $.clock.after(0, () => {
          void job()
        })
      },
    },
  })
  const handlers = paneHandlers($, {
    // Try again: the prompt the classifier missed, held in memory only.
    tryAgain: async () => {
      const text = await readMissedPrompt($)
      if (text === null || text === '' || capturesRunning > 0) return
      startCapture($, { text })
    },
    // Ask Claude to change a rule while editing; the answer only fills the edit field.
    complete: request => $.model.complete(request),
    // Remove note, Remove all proven and Restore: only these presses delete or write a note.
    notes: {
      check: noteCheck,
      fs: removeFsOf($, fs),
      root,
      onlyRoot,
      readEvents: () => readEvents(fs, root),
      now: () => new Date(),
    },
    store,
    log: event => appendEvent($, root, event),
    recentCalls: () => sessionCalls,
    ...(project === undefined ? {} : { project }),
    // The CMem-only line runs the same script `/cmem-only` runs.
    cmemOnly: { run: args => runCmemOnlyScript($, args), fs, root: onlyRoot },
    // The first-run card's Review runs the same job `/cmem-review` runs.
    firstRun: {
      review: async (stage, flags) => {
        const apiKey = stage === 'classify' && !flags.dryRun ? await reviewKey($) : undefined
        const summary = await runReview(stage, flags, await reviewDepsFor($, home, root, apiKey))
        if (summary.stopped !== undefined) {
          await appendEvent($, root, {
            type: 'review_batch',
            stage,
            batch: 0,
            done: 0,
            skipped: 0,
            failed: 0,
            stopped: summary.stopped,
          }).catch(() => {})
        }
        return summary
      },
      fs,
      root,
      now: () => Date.now(),
    },
  })
  return renderPaneView($, e, model, handlers)
}

export const register: Register = on => {
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e, next) => {
    homePath ??= await resolveHome($)
    const home = homePath
    const root = cmemRoot()
    if (!home || !root) return next(e)

    // Step 8.19: each draw's time and `$.fs` calls go to the debug log only.
    const started = Date.now()
    const callsBefore = fsCalls
    drawCache.begin()
    try {
      return await drawPane($, e, home, root)
    } finally {
      drawCache.end()
      const line = `cmem pane draw: ${Date.now() - started} ms, ${fsCalls - callsBefore} fs calls`
      try {
        void Promise.resolve($.ui.log(line, { to: 'debug' })).catch(() => {})
      } catch {
        // The debug line never fails a draw.
      }
    }
  })


  on('session.start', async ($, e, next) => {
    sessionCwd = e.cwd
    sessionInteractive = (e as { isInteractive?: boolean }).isInteractive
    instructionsCache = undefined
    ownToolsState = undefined
    // The tool calls Make hard may dry-match belong to this session alone.
    sessionCalls = []
    // Step 8.23: a new, cleared, resumed or compacted context holds no added rule yet.
    keptRuleKeys.clear()
    currentTurn = undefined
    // A new session has its own id for the events it writes (step 8.17).
    sessionIdState = undefined
    // A new session may name another folder: look the project and store up again.
    projectState = undefined
    storeState = undefined
    // Step 8.19: the draw's kept files and the note check run afresh once per session.
    drawCache.reset()
    noteMemo = { texts: new Map() }
    // Start the key lookup now, without waiting, so the first prompt finds it ready.
    keyState = undefined
    void key((argv, init) => $.process.run(argv, init), $.plugin.root)
    await $.command.register({
      name: 'cmem-status',
      description: 'Show CMem status and where its rule store lives',
    })
    await $.command.register({
      name: 'cmem',
      description: 'Open the CMem offers pane',
    })
    await $.command.register({
      name: 'cmem-review',
      description: 'Review auto-memory notes in stages: scan, fetch, classify, offers, clash',
    })
    await $.command.register({
      name: 'cmem-stats',
      description: 'Write the weekly stats report and open it in the browser',
    })
    await $.command.register({
      name: 'cmem-only',
      description: 'CMem-only mode: on, off, keep, status, or restore <timestamp>',
    })

    // The start-up review work runs in the background, through the one review
    // lock, and redraws when done; a session start never waits for it. Each
    // start (clear, resume, compact) chains its run after the last one.
    const startUp = async (): Promise<void> => {
      homePath ??= await resolveHome($)
      const root = cmemRoot()
      const home = homePath
      if (!home || !root) return
      const fs = fsOf($)

      // Step 5.2: the first-run card, from the notes left to classify, or from
      // a dry scan (which writes nothing) when no review has run yet.
      try {
        const offer = await firstRunOfferAtStart({
          fs,
          root,
          dryScan: async () => runReview('scan', { ...DEFAULT_FLAGS, dryRun: true }, await reviewDepsFor($, home, root)),
        })
        await setFirstRunOffer($, offer)
        redrawPane($)
      } catch {
        // The offer is optional; a session start must never fail for it.
      }

      // Step 5.3: the clash stage again, only once the person has run it in the
      // foreground. Its cache key covers the note hashes and the rule texts, so
      // only a change makes a call; it looks only at classified rule notes.
      if (!(await hasClashRecord(fs, root))) return
      const apiKey = await reviewKey($)
      if (apiKey === undefined) return
      const summary = await runReview('clash', { ...DEFAULT_FLAGS, rulesOnly: true }, await reviewDepsFor($, home, root, apiKey))
      if (summary.done > 0) redrawPane($)
    }
    // A headless session has no pane for the first-run card or new clash offers, and its
    // start-up job would hold the review lock while a typed `/cmem-review` runs.
    // Step 8.17: leftover temporary event files older than a minute go, quietly and
    // without the start waiting for them, in every session.
    void (async () => {
      homePath ??= await resolveHome($)
      const root = cmemRoot()
      if (root) await removeStaleEventTmps($, root)
    })().catch(() => {})

    if (sessionInteractive !== false) {
      backgroundClash = backgroundClash
        .then(() => withReviewLock(startUp, { wait: true }))
        .then(
          () => {},
          () => {},
        )
    }

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const input = e as typeof e & { command?: string; context?: readonly string[] }
    // A slash command carries no prompt of its own to match.
    if (input.command) return next(e)

    // The soft rules are found before the prompt enters, so they can ride down
    // with it; a failure here lets the prompt through untouched.
    let entered: typeof e = e
    let injected: Rule[] = []
    let words: string[] = []
    let root: string | undefined
    // Step 8.22: a message nobody typed (a task notification, a command's output,
    // an engine note) gets no rules; capture below still runs as before.
    let automatic = false
    try {
      automatic = isAutomatic(input.text, e.isMeta === true)
    } catch {
      automatic = false
    }
    try {
      homePath ??= await resolveHome($)
      root = cmemRoot()
      if (root && !automatic) {
        const fs = fsOf($)
        const project = await projectFor($, sessionCwd)
        const store = await storeFor(root, fs)
        const rules = [
          ...(await store.listRules({ scope: 'user' })),
          ...(project ? await store.listRules({ scope: 'project', project }) : []),
        ]
        // Step 8.23: a rule already added in this context is not added again.
        const matched = notYetAdded(matchPrompt(rules, input.text, project), keptRuleKeys)
        const built = buildRuleBlock(matched)
        if (built) {
          const byId = new Map(matched.map(rule => [rule.id, rule]))
          injected = built.ruleIds.map(id => byId.get(id)).filter((rule): rule is Rule => rule !== undefined)
          for (const rule of injected) keptRuleKeys.add(ruleKey(rule))
          words = matchedWords(injected, input.text)
          entered = { ...input, context: [...(input.context ?? []), built.block] } as typeof e
        }
      }
    } catch {
      const fallback = root ?? cmemRoot()
      if (fallback) {
        try {
          appendEvent($, fallback, { type: 'inject_error', reason: 'inject_failed' }).catch(() => {})
        } catch {
          // Never throw into the prompt's path.
        }
      }
      entered = e
      injected = []
      words = []
    }

    // Step 8.13: a new main-thread turn; its writes and its offer are noted
    // until its end. A subagent's prompt starts no main turn.
    if ((e as { agentId?: unknown }).agentId === undefined) currentTurn = { offers: [], writes: [] }
    const turn = currentTurn

    // The prompt enters first; the listener never holds it back.
    const result = await next(entered)

    if (injected.length > 0 && root !== undefined) {
      void recordInjection($, root, injected, words, input.text).catch(() => {})
    }

    // Step 8.6: a headless session is not heard (no call, no offer, no event)
    // unless CMEM_HEAR_HEADLESS=1; the rules above still applied.
    if (sessionInteractive === false) {
      let hear: string | undefined
      try {
        hear = (await $.env.get('CMEM_HEAR_HEADLESS')) || undefined
      } catch {
        hear = undefined
      }
      if (!hearsSession(sessionInteractive, hear)) return result
    }

    const offer = startCapture($, { text: e.text, isMeta: e.isMeta })
    if (turn) turn.offers.push(offer)

    return result
  })

  // Step 8.13: at a main-thread turn's end, an offer heard in it that Claude
  // also wrote into CLAUDE.md or a memory note is marked covered. Off the
  // turn's path, and it never throws into it.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    try {
      if (e.agentId === undefined && currentTurn) {
        const turn = currentTurn
        currentTurn = undefined
        void checkTurnCoverage($, turn).catch(() => {})
      }
    } catch {
      // Never fail a turn's end.
    }
    return result
  })

  // Step 8.23: once the main conversation is compacted, an added rule may have
  // left the context, so it may be added again. A subagent's compaction and a
  // precompute leave the main context as it is.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    try {
      if (e.agentId === undefined && e.trigger !== 'precompute') keptRuleKeys.clear()
    } catch {
      // Never fail a compaction.
    }
    return result
  })

  on('tool.call', async ($, e, next) => {
    // Before the guard decides, and never in its way.
    recordToolCall(e)
    homePath ??= await resolveHome($)
    recordTurnWrite(e)
    const root = cmemRoot()
    if (!root) return next(e)

    const fs = fsOf($)
    const project = await projectFor($, sessionCwd)
    // A read-only store of its own, so the guard never queues behind the
    // session store's stats writes (one process spawn each on Windows). Reads
    // are safe without that lock because every write is an atomic rename.
    const store = openStore({ fs, root })
    const rules = [
      ...(await store.listRules({ scope: 'user' })),
      ...(project ? await store.listRules({ scope: 'project', project }) : []),
    ]
    const onError = ({ rule }: MatchError) => {
      appendEvent($, root, { type: 'guard_error', reason: 'invalid_regex', ruleId: rule.id }).catch(() => {})
    }
    const match = guardCall(rules, { tool: e.tool, input: e as unknown as Record<string, unknown> }, project, {
      onError,
    })
    if (!match) return next(e)

    // The refusal never waits for the toast, the stats or the event.
    Promise.resolve()
      .then(() => $.ui.toast(`CMem refused: ${match.rule.text}`))
      .catch(() => {})
    const command = deniedCommand(e as unknown as Record<string, unknown>)
    void recordDenial($, root, match.rule, { tool: e.tool, command }).catch(() => {})

    return { deny: match.deny }
  }).catch(($, e, next) => {
    // The guard fails open: a failure never holds the call, and one event says so.
    if (!next.called) {
      const root = cmemRoot()
      if (root) appendEvent($, root, { type: 'guard_error', reason: 'guard_failed' }).catch(() => {})
    }
    return next(e)
  })

  on('command.run', { command: 'cmem' }, async $ => {
    // Clash suggestions that failed earlier in the session are asked again.
    retryClashFixes()
    await $.ui.open({ id: PANE_ID, title: PANE_TITLE })

    return { text: 'CMem offers pane opened.' }
  })

  on('command.run', { command: 'cmem-status' }, async $ => {
    const s = status()
    const k = await key((argv, init) => $.process.run(argv, init), $.plugin.root)

    return { text: `CMem loaded. Store folder: ${s.storeDir}\n${k.status === 'set' ? 'key set' : 'key not set'}` }
  })

  // The weekly stats (step 6.1): counts only, written under reports/ and opened.
  on('command.run', { command: 'cmem-stats' }, async $ => {
    try {
      homePath ??= await resolveHome($)
      const root = cmemRoot()
      if (!root) return { text: 'CMem stats: the home folder is not known.' }

      const now = new Date()
      const stats = weeklyStats(await readEvents(fsOf($), root), now)
      const path = `${root}/reports/${reportName(now)}`
      await fsOf($).write(path, renderStatsHtml(stats))
      try {
        await $.process.run(openArgv(platformNow(), path), { timeoutMs: 5000 })
      } catch {
        // The report is written even when the host cannot open it.
      }
      const weeks = stats.weeks.length
      const tail = stats.events === 0 ? 'no events yet' : `${weeks} week${weeks === 1 ? '' : 's'}`
      return { text: `CMem stats: ${path} (${tail})` }
    } catch (error) {
      return { text: `CMem stats failed: ${maskKeys(String((error as Error)?.message ?? error)).slice(0, 300)}` }
    }
  })

  // CMem-only (step 7.1): only this command and the pane's Turn on run `on`.
  on('command.run', { command: 'cmem-only' }, async ($, e) => {
    const args = String((e as { args?: unknown }).args ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    const [verb, ts, ...extra] = args
    const plain = ['on', 'off', 'keep', 'status'].includes(verb ?? '') && ts === undefined
    const restore = verb === 'restore' && ts !== undefined && CMEM_ONLY_TIMESTAMP.test(ts) && extra.length === 0
    if (!plain && !restore) return { text: CMEM_ONLY_USAGE }
    try {
      const result = await runCmemOnlyScript($, args)
      redrawPane($)
      const out = `${result.stdout}${result.exitCode !== 0 && result.stderr ? `\n${result.stderr}` : ''}`.trim()
      return { text: maskKeys(out || `cmem-only exited ${result.exitCode}`).slice(0, 2000) }
    } catch (error) {
      return { text: `CMem-only failed: ${maskKeys(String((error as Error)?.message ?? error)).slice(0, 300)}` }
    }
  })

  // The auto-memory review (step 5.1): one stage per run, resumable. It only
  // reads the notes; every write goes under the store root.
  on('command.run', { command: 'cmem-review' }, async ($, e) => {
    try {
      const parsed = parseReviewArgs(String((e as { args?: unknown }).args ?? ''))
      if ('error' in parsed) return { text: parsed.error }
      homePath ??= await resolveHome($)
      const root = cmemRoot()
      if (!homePath || !root) return { text: 'CMem review: the home folder is not known.' }

      let apiKey: string | undefined
      if ((parsed.stage === 'classify' || parsed.stage === 'clash') && !parsed.flags.dryRun) {
        const k = await key((argv, init) => $.process.run(argv, init), $.plugin.root)
        if (k.status !== 'set') return { text: `CMem review: no OpenRouter key is set, so ${parsed.stage} cannot run.` }
        apiKey = k.key
      }

      // One review at a time: the pane's Review, every stage here and the start-up runs share one lock.
      // No wait on the start-up job here: waiting on a promise that is not a `$` call spends the
      // hook's 10 s budget, and a headless session starts no start-up job (session.start).
      const home = homePath
      const result = await withReviewLock(async () =>
        runReview(parsed.stage, parsed.flags, await reviewDepsFor($, home, root, apiKey)),
      )
      if (result.busy) return { text: REVIEW_BUSY }
      redrawPane($)
      return { text: formatReviewSummary(result.value) }
    } catch (error) {
      return { text: `CMem review failed: ${maskKeys(String((error as Error)?.message ?? error)).slice(0, 300)}` }
    }
  })
}
