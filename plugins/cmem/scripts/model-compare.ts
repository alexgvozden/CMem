/**
 * model-compare.ts - step 1.4's classifier model comparison.
 *
 * Runs outside a session, with plain Node and the global fetch:
 *   node --experimental-strip-types scripts/model-compare.ts <stage> [flags]
 *   stages: prices | fetch | score | report
 *
 * The raw store at ~/.claude/cmem/model-compare/<run-id>/ is the record:
 * `fetch` never edits a raw answer, `score` reads only the store and the
 * fixtures, and `report` reads scores.json and the saved prices. The key is
 * held in memory only and every message goes through maskKeys.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildClassifyRequest, PROMPT_VERSION } from '../src/or-request.ts'
import { passesPrefilter } from '../src/prefilter.ts'
import { KEY_ENV, maskKeys } from '../src/key.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions'
const MODELS_URL = 'https://openrouter.ai/api/v1/models'
const ZDR_URL = 'https://openrouter.ai/api/v1/endpoints/zdr'

const MAX_ATTEMPTS = 4 // one send plus up to three retries
const CALL_TIMEOUT_MS = 10_000
const PER_MODEL_CONCURRENCY = 2

// A model qualifies only when it is routed at least 98% of the time, returns
// valid JSON at least 99% of the time, and keeps p90 latency under 1.5 s.
const ROUTED_BAR = 0.98
const VALID_BAR = 0.99
const P90_BAR = 1500
// A model failing more than this share of its calls is stopped mid-run.
const FAILED_SHARE = 0.1

const REQUIRED_FIELDS = ['is_memory', 'kind', 'scope', 'updates', 'text', 'when', 'instead']
const WHEN_FIELDS = ['tools', 'match', 'words', 'always']

type Flags = Record<string, string | boolean | undefined>

type Rule = { id: string; scope: string; text: string }

type Item = {
  id: string
  text: string
  is_memory: boolean
  kind?: string
  scope_ok: string[]
  updates?: string | null
  when?: { tools?: string[]; match?: string; words?: string[] }
  instead?: string | null
  category?: string
  tag?: string
  source: 'eval-set' | 'eval-paraphrases' | 'set'
  rules: Rule[]
}

type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number }

type RawRecord = {
  model: string
  item: string
  cacheKey: string
  status: number | null
  ok: boolean
  routed: boolean
  kind: string
  latencyMs: number
  body: unknown
  provider: string | null
  usage: Usage | null
  attempts: number
  error: string | null
  retryAfterMs: number | null
  startedAt: string
  endedAt: string
}

type ModelScore = {
  model: string
  family: string
  calls: number
  routed: number
  routedShare: number
  providers: string[]
  validJson: number
  validJsonShare: number
  precision: number
  recall: number
  f1: number
  scopeAccuracy: number | null
  updatesAccuracy: number | null
  whenQuality: number | null
  insteadGiven: number | null
  medianMs: number | null
  p90Ms: number | null
  maxMs: number | null
  cost: number
  tokensInPerCall: number
  tokensOutPerCall: number
  qualified: boolean
  failures: number
  /** True when `fetch` stopped sending this model for too many failures. */
  failed: boolean
  failureReason: string | null
}

// ---------------------------------------------------------------- args

const VALUE_FLAGS = new Set(['run', 'set', 'ids', 'limit', 'batch-size', 'concurrency', 'cap', 'models', 'out'])
const BOOL_FLAGS = new Set(['batch0', 'dry-run', 'only-failed', 'reprocess'])

function parseArgs(argv: string[]): { stage: string; flags: Flags } {
  const stage = argv[0] ?? ''
  const flags: Flags = {}
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    let name = arg.slice(2)
    let value: string | boolean = true
    const eq = name.indexOf('=')
    if (eq >= 0) {
      value = name.slice(eq + 1)
      name = name.slice(0, eq)
    }
    if (VALUE_FLAGS.has(name)) {
      if (value === true) {
        value = argv[++i] ?? ''
      }
      flags[name] = String(value)
    } else if (BOOL_FLAGS.has(name)) {
      flags[name] = value === true ? true : value !== 'false'
    } else {
      flags[name] = value
    }
  }
  return { stage, flags }
}

function todayId(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

function runId(flags: Flags): string {
  if (typeof flags.run === 'string' && flags.run.length > 0) return flags.run
  // A run over one set keeps its own id, so two sets on the same day never
  // share a raw store or a report name.
  if (typeof flags.set === 'string' && flags.set.length > 0) {
    return `${todayId()}-set-${shortHash(path.resolve(flags.set))}`
  }
  return todayId()
}

function numberFlag(flags: Flags, name: string, fallback: number): number {
  const raw = flags[name]
  if (typeof raw !== 'string' || raw.length === 0) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

// ---------------------------------------------------------------- config

type Candidate = { id: string; family: string; settings?: Record<string, unknown> }

function loadConfig(): { candidates: Candidate[]; picked: { primary: string; fallback: string } } {
  const raw = readFileSync(path.join(PLUGIN_ROOT, 'config', 'models.json'), 'utf8')
  return JSON.parse(raw) as { candidates: Candidate[]; picked: { primary: string; fallback: string } }
}

function resolveModels(flags: Flags, config: { candidates: Candidate[]; picked: { primary: string; fallback: string } }): string[] {
  const spec = typeof flags.models === 'string' ? flags.models : 'all'
  if (spec === 'all') return config.candidates.map((c) => c.id)
  if (spec === 'picked') return [config.picked.primary, config.picked.fallback]
  return spec.split(',').map((s) => s.trim()).filter(Boolean)
}

function familyOf(config: { candidates: Candidate[] }, model: string): string {
  return config.candidates.find((c) => c.id === model)?.family ?? model.split('/')[0]
}

// ---------------------------------------------------------------- paths

type Paths = {
  store: string
  raw: string
  prices: string
  manifest: string
  scores: string
}

function paths(run: string): Paths {
  const store = path.join(os.homedir(), '.claude', 'cmem', 'model-compare', run)
  const raw = path.join(store, 'raw')
  return {
    store,
    raw,
    prices: path.join(raw, 'prices'),
    manifest: path.join(store, 'manifest.jsonl'),
    scores: path.join(store, 'scores.json'),
  }
}

function modelDir(rawRoot: string, model: string): string {
  return path.join(rawRoot, model.replace(/\//g, '__'))
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- items

type FixtureFile = {
  prompts?: unknown[]
  existing_memories?: Rule[]
  rules?: Rule[]
}

function toRule(r: { id?: unknown; scope?: unknown; text?: unknown }): Rule {
  return { id: String(r.id ?? ''), scope: String(r.scope ?? ''), text: String(r.text ?? '') }
}

function loadItems(setPath: string | undefined): Item[] {
  const files: { file: string; source: Item['source'] }[] = setPath
    ? [{ file: path.resolve(setPath), source: 'set' }]
    : [
        { file: path.join(PLUGIN_ROOT, 'test', 'fixtures', 'eval-set.json'), source: 'eval-set' },
        { file: path.join(PLUGIN_ROOT, 'test', 'fixtures', 'eval-paraphrases.json'), source: 'eval-paraphrases' },
      ]

  const items: Item[] = []
  for (const { file, source } of files) {
    const fixture = JSON.parse(readFileSync(file, 'utf8')) as FixtureFile
    const rules = (fixture.existing_memories ?? fixture.rules ?? []).map(toRule)
    for (const raw of fixture.prompts ?? []) {
      const p = raw as Record<string, unknown>
      const item: Item = {
        id: String(p.id ?? ''),
        text: String(p.text ?? ''),
        is_memory: Boolean(p.is_memory),
        kind: typeof p.kind === 'string' ? p.kind : undefined,
        scope_ok: Array.isArray(p.scope_ok) ? (p.scope_ok as string[]) : [],
        updates: typeof p.updates === 'string' ? p.updates : null,
        when: p.when as Item['when'],
        instead: typeof p.instead === 'string' ? p.instead : null,
        category: typeof p.category === 'string' ? p.category : undefined,
        tag: typeof p.tag === 'string' ? p.tag : undefined,
        source,
        rules,
      }
      items.push(item)
    }
  }
  return items
}

function categorize(item: Item): string {
  if (item.category) return item.category
  if (item.kind === 'update' || item.kind === 'clash') return 'update-clash'
  if (item.scope_ok.includes('global') || item.scope_ok.includes('user')) return 'scope'
  return 'rule-or-not'
}

function narrow(items: Item[], flags: Flags): Item[] {
  let out = items
  if (typeof flags.ids === 'string' && flags.ids.trim().length > 0) {
    const want = new Set(flags.ids.split(',').map((s) => s.trim()).filter(Boolean))
    out = out.filter((item) => want.has(item.id))
  }
  if (flags.limit !== undefined) {
    const limit = numberFlag(flags, 'limit', out.length)
    out = out.slice(0, Math.max(0, limit))
  }
  return out
}

function pickBatch0(items: Item[]): Item[] {
  const categories = ['rule-or-not', 'scope', 'update-clash', 'when-instead']
  const byCategory = new Map<string, Item[]>()
  for (const item of items) {
    const c = categorize(item)
    if (!byCategory.has(c)) byCategory.set(c, [])
    byCategory.get(c)!.push(item)
  }

  const chosen: Item[] = []
  const perCategory = Math.floor(20 / categories.length)
  for (const category of categories) {
    const list = byCategory.get(category) ?? []
    const picked: Item[] = []
    for (const source of ['eval-set', 'eval-paraphrases', 'set'] as const) {
      const first = list.find((it) => it.source === source)
      if (first) picked.push(first)
    }
    for (const it of list) {
      if (picked.length >= perCategory) break
      if (!picked.includes(it)) picked.push(it)
    }
    chosen.push(...picked.slice(0, perCategory))
  }
  if (chosen.length < 20) {
    for (const it of items) {
      if (chosen.length >= 20) break
      if (!chosen.includes(it) && !chosen.some((c) => c.id === it.id)) chosen.push(it)
    }
  }
  return chosen.slice(0, 20)
}

// ---------------------------------------------------------------- key

function readKey(): string {
  const fromEnv = process.env[KEY_ENV]?.trim()
  if (fromEnv) return fromEnv

  const script = path.join(HERE, 'cmem-key.ps1')
  const attempts: { cmd: string; args: string[] }[] = [
    { cmd: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'get'] },
    { cmd: 'pwsh', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'get'] },
  ]
  for (const a of attempts) {
    try {
      const out = execFileSync(a.cmd, a.args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
      const key = out.trim()
      if (key) return key
      return ''
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') continue
      return ''
    }
  }
  return ''
}

function maybeKey(): string {
  return process.env[KEY_ENV]?.trim() ?? ''
}

function authHeaders(key: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Title': 'CMem model compare' }
  if (key) headers.Authorization = `Bearer ${key}`
  return headers
}

// ---------------------------------------------------------------- helpers

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

function cacheKeyFor(model: string, body: Record<string, unknown>, item: Item): string {
  return createHash('sha256')
    .update(JSON.stringify({ model, body, promptVersion: PROMPT_VERSION, item: item.id }))
    .digest('hex')
}

function bodyFor(model: string, item: Item): Record<string, unknown> {
  return buildClassifyRequest({ model, prompt: item.text, rules: item.rules })
}

function parseAnswer(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object') return null
  const choices = (body as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const content = (choices[0] as { message?: { content?: unknown } })?.message?.content
  if (typeof content !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as Record<string, unknown>
  for (const field of REQUIRED_FIELDS) if (!(field in obj)) return null
  const when = obj.when
  if (!when || typeof when !== 'object') return null
  for (const field of WHEN_FIELDS) if (!(field in (when as Record<string, unknown>))) return null
  return obj
}

function isNoEndpoints(status: number, body: unknown): boolean {
  if (status === 404) return true
  let text = ''
  try {
    text = JSON.stringify(body ?? '').toLowerCase()
  } catch {
    text = String(body ?? '').toLowerCase()
  }
  return (
    /no (?:allowed )?(?:providers?|endpoints?)/.test(text) ||
    /data policy/.test(text) ||
    /not available for your account/.test(text)
  )
}

function providerOf(body: unknown): string | null {
  if (body && typeof body === 'object' && typeof (body as { provider?: unknown }).provider === 'string') {
    return (body as { provider: string }).provider
  }
  return null
}

function usageOf(body: unknown): Usage | null {
  if (body && typeof body === 'object' && (body as { usage?: unknown }).usage) {
    const u = (body as { usage: Record<string, unknown> }).usage
    const cost = u.cost === undefined || u.cost === null || !Number.isFinite(Number(u.cost)) ? undefined : Number(u.cost)
    return {
      prompt_tokens: Number(u.prompt_tokens) || 0,
      completion_tokens: Number(u.completion_tokens) || 0,
      total_tokens: Number(u.total_tokens) || 0,
      cost,
    }
  }
  return null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

// ---------------------------------------------------------------- raw store

async function readRecords(rawRoot: string, model: string, itemId: string): Promise<RawRecord[]> {
  const dir = modelDir(rawRoot, model)
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const jsonFiles = names.filter(
    (name) => name.endsWith('.json') && (name === `${itemId}.json` || name.startsWith(`${itemId}.`)),
  )
  const records: RawRecord[] = []
  for (const name of jsonFiles) {
    try {
      records.push(JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as RawRecord)
    } catch {
      // A partial or foreign file is ignored; raw files are never edited.
    }
  }
  return records
}

function latest(records: RawRecord[]): RawRecord | null {
  if (records.length === 0) return null
  return records.reduce((best, rec) => (rec.endedAt > best.endedAt ? rec : best))
}

/** The latest record for the current cache key only; a stale-only item is missing. */
function pickRecord(records: RawRecord[], key: string): RawRecord | null {
  return latest(records.filter((rec) => rec.cacheKey === key))
}

async function uniqueRawPath(rawRoot: string, model: string, itemId: string, key: string): Promise<string> {
  const dir = modelDir(rawRoot, model)
  await fs.mkdir(dir, { recursive: true })
  const plain = path.join(dir, `${itemId}.json`)
  if (!(await fileExists(plain))) return plain
  const hashed = path.join(dir, `${itemId}.${key.slice(0, 8)}.json`)
  if (!(await fileExists(hashed))) return hashed
  for (let n = 1; ; n++) {
    const next = path.join(dir, `${itemId}.${key.slice(0, 8)}.${n}.json`)
    if (!(await fileExists(next))) return next
  }
}

async function writeRaw(rawRoot: string, record: RawRecord): Promise<void> {
  const target = await uniqueRawPath(rawRoot, record.model, record.item, record.cacheKey)
  await fs.writeFile(target, JSON.stringify(record, null, 2), 'utf8')
}

async function appendManifest(manifest: string, record: RawRecord): Promise<void> {
  const line = JSON.stringify({
    model: record.model,
    item: record.item,
    status: record.status,
    routed: record.routed,
    kind: record.kind,
    attempts: record.attempts,
    error: record.error,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
  })
  await fs.mkdir(path.dirname(manifest), { recursive: true })
  await fs.appendFile(manifest, `${line}\n`, 'utf8')
}

/** Records that `fetch` gave up on a model; `score` reads this line as failed. */
async function appendModelFailure(manifest: string, model: string, reason: string): Promise<void> {
  const line = JSON.stringify({ model, failed: true, reason })
  await fs.mkdir(path.dirname(manifest), { recursive: true })
  await fs.appendFile(manifest, `${line}\n`, 'utf8')
}

// ---------------------------------------------------------------- prices stage

async function getJsonText(url: string, key: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { headers: authHeaders(key) })
  const text = await res.text()
  return { status: res.status, text }
}

async function runPrices(flags: Flags): Promise<void> {
  const p = paths(runId(flags))
  const config = loadConfig()
  const key = maybeKey()
  await fs.mkdir(p.prices, { recursive: true })

  const models = await getJsonText(MODELS_URL, key)
  if (models.status < 200 || models.status >= 300) {
    throw new Error(maskKeys(`prices: /api/v1/models answered ${models.status}`))
  }
  await fs.writeFile(path.join(p.prices, 'models.json'), models.text, 'utf8')
  console.log(`prices: models.json ${models.status} ${models.text.length} bytes`)

  for (const model of config.candidates.map((c) => c.id)) {
    const url = `https://openrouter.ai/api/v1/models/${model}/endpoints`
    const result = await getJsonText(url, key)
    const name = `endpoints-${model.replace(/\//g, '__')}.json`
    await fs.writeFile(path.join(p.prices, name), result.text, 'utf8')
    console.log(`prices: ${name} ${result.status}`)
  }

  const zdr = await getJsonText(ZDR_URL, key)
  await fs.writeFile(path.join(p.prices, 'zdr.json'), zdr.text, 'utf8')
  console.log(`prices: zdr.json ${zdr.status}`)
}

// ---------------------------------------------------------------- fetch stage

type FetchState = { spent: number; cap: number; stop: boolean; fatal: boolean }

type ModelTally = {
  calls: number
  routed: number
  validJson: number
  errors: Map<string, number>
  latencies: number[]
  cost: number
}

function newTally(): ModelTally {
  return { calls: 0, routed: 0, validJson: 0, errors: new Map(), latencies: [], cost: 0 }
}

/** A missing `usage.cost` is estimated from tokens at the saved prices, or 0. */
function estimateCost(usage: Usage, model: string, prices: PriceMap): number {
  const price = prices.get(model)
  if (!price) return 0
  return (usage.prompt_tokens ?? 0) * price.input + (usage.completion_tokens ?? 0) * price.output
}

function recordTally(tally: ModelTally, record: RawRecord): void {
  tally.calls += 1
  if (record.routed) tally.routed += 1
  if (record.ok && parseAnswer(record.body)) tally.validJson += 1
  if (!record.ok) tally.errors.set(record.kind, (tally.errors.get(record.kind) ?? 0) + 1)
  if (Number.isFinite(record.latencyMs)) tally.latencies.push(record.latencyMs)
  tally.cost += record.usage?.cost ?? 0
}

async function sendOnce(
  model: string,
  item: Item,
  body: Record<string, unknown>,
  key: string,
  state: FetchState,
  attempt: number,
): Promise<RawRecord> {
  const startedAt = new Date().toISOString()
  const started = Date.now()
  const base = {
    model,
    item: item.id,
    cacheKey: cacheKeyFor(model, body, item),
    startedAt,
  }

  let response: Response
  let text: string
  try {
    response = await fetch(CHAT_URL, {
      method: 'POST',
      headers: authHeaders(key),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const latencyMs = Date.now() - started
    const message = maskKeys(String((error as Error)?.message ?? error))
    const kind = /abort|timeout/i.test(message) ? 'timeout' : 'network'
    return {
      ...base,
      status: null,
      ok: false,
      routed: false,
      kind,
      latencyMs,
      body: null,
      provider: null,
      usage: null,
      attempts: attempt,
      error: message,
      retryAfterMs: null,
      endedAt: new Date().toISOString(),
    }
  }

  const latencyMs = Date.now() - started
  const retryAfterHeader = response.headers.get('retry-after')
  const retryAfterMs = retryAfterHeader && Number.isFinite(Number(retryAfterHeader)) ? Number(retryAfterHeader) * 1000 : null
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  const provider = providerOf(parsed)
  const usage = usageOf(parsed)
  const status = response.status
  const noEndpoints = !response.ok && isNoEndpoints(status, parsed)
  const routed = response.ok && !noEndpoints
  let kind = 'ok'
  if (!response.ok) {
    if (noEndpoints) kind = 'no-endpoints'
    else if (status === 401 || status === 402 || status === 403) kind = 'fatal'
    else if (status === 429) kind = 'http-429'
    else if (status >= 500) kind = 'http-5xx'
    else kind = 'http-4xx'
  }
  const errorText = response.ok ? null : maskKeys(text.slice(0, 500))

  return {
    ...base,
    status,
    ok: response.ok,
    routed,
    kind,
    latencyMs,
    body: parsed,
    provider,
    usage,
    attempts: attempt,
    error: errorText,
    retryAfterMs,
    endedAt: new Date().toISOString(),
  }
}

function retryable(record: RawRecord): boolean {
  if (record.ok) return false
  return record.kind === 'timeout' || record.kind === 'network' || record.kind === 'http-429' || record.kind === 'http-5xx'
}

async function sendWithRetry(
  model: string,
  item: Item,
  body: Record<string, unknown>,
  key: string,
  state: FetchState,
): Promise<RawRecord> {
  let record: RawRecord | null = null
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (state.stop) break
    record = await sendOnce(model, item, body, key, state, attempt)
    if (record.kind === 'fatal') {
      state.stop = true
      state.fatal = true
      return record
    }
    if (!retryable(record) || attempt === MAX_ATTEMPTS) return record

    const backoff = Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250)
    const wait = record.retryAfterMs !== null && record.retryAfterMs > 0 ? record.retryAfterMs : backoff
    await sleep(wait)
  }
  return record as RawRecord
}

async function runFetch(flags: Flags): Promise<void> {
  const run = runId(flags)
  const p = paths(run)
  const config = loadConfig()
  const models = resolveModels(flags, config)
  const prices = await loadPrices(p.prices)

  let items = loadItems(typeof flags.set === 'string' ? flags.set : undefined)
  items = narrow(items, flags)
  if (flags.batch0) items = pickBatch0(items)

  const concurrency = Math.max(1, numberFlag(flags, 'concurrency', 4))
  const cap = numberFlag(flags, 'cap', 1)

  // Work out which (model, item) pairs need a call from the raw store alone.
  type Task = { model: string; item: Item; key: string; body: Record<string, unknown> }
  const tasks: Task[] = []
  for (const model of models) {
    for (const item of items) {
      const body = bodyFor(model, item)
      const key = cacheKeyFor(model, body, item)
      const records = await readRecords(p.raw, model, item.id)
      const hasCurrent = records.some((rec) => rec.cacheKey === key)
      let needed: boolean
      if (flags['only-failed']) {
        const rec = pickRecord(records, key)
        needed = !rec || !rec.ok
      } else if (flags.reprocess) {
        needed = !hasCurrent
      } else {
        // A no-endpoints answer is a routing fact, not a failure: the default
        // resume keeps it. --reprocess (key changed) and --only-failed resend it.
        needed = !records.some((rec) => rec.cacheKey === key && (rec.ok || rec.kind === 'no-endpoints'))
      }
      if (needed) tasks.push({ model, item, key, body })
    }
  }

  if (flags['dry-run']) {
    console.log(`dry-run: run ${run}, ${models.length} models x ${items.length} items, ${tasks.length} calls to send`)
    for (const model of models) {
      const count = tasks.filter((t) => t.model === model).length
      console.log(`dry-run: ${model} ${count} calls`)
    }
    console.log(`dry-run: batch0 ids ${items.map((it) => it.id).join(',')}`)
    if (tasks.length > 0) {
      const sample = JSON.stringify(tasks[0].body, null, 2)
      console.log(`dry-run: sample body (masked): ${maskKeys(sample)}`)
    }
    return
  }

  const key = readKey()
  if (!key) {
    throw new Error('fetch: no OpenRouter key (set OPENROUTER_API_KEY or cmem-key.ps1 set)')
  }

  const state: FetchState = { spent: 0, cap, stop: false, fatal: false }
  const tallies = new Map<string, ModelTally>()
  const failedModels = new Set<string>()
  for (const model of models) tallies.set(model, newTally())

  const queues = new Map<string, Task[]>()
  for (const model of models) queues.set(model, tasks.filter((t) => t.model === model))
  const activeByModel = new Map<string, number>()
  let active = 0
  const waiters: (() => void)[] = []
  const notify = () => {
    for (const wake of waiters.splice(0)) wake()
  }

  const running: Promise<void>[] = []

  async function doTask(task: Task): Promise<void> {
    if (state.stop) return
    // Check the cap before every send too, not only after one.
    if (state.spent >= state.cap) {
      state.stop = true
      console.log(`fetch: cost cap reached ($${state.spent.toFixed(4)} >= $${state.cap})`)
      notify()
      return
    }
    const record = await sendWithRetry(task.model, task.item, task.body, key, state)
    if (!record) return
    if (record.ok && (!record.usage || record.usage.cost === undefined)) {
      record.usage = { ...record.usage, cost: estimateCost(record.usage ?? {}, task.model, prices) }
    }
    await writeRaw(p.raw, record)
    await appendManifest(p.manifest, record)
    const tally = tallies.get(task.model)!
    recordTally(tally, record)
    state.spent += record.usage?.cost ?? 0
    if (state.spent >= state.cap) {
      state.stop = true
      console.log(`fetch: cost cap reached ($${state.spent.toFixed(4)} >= $${state.cap})`)
    }

    // A model that fails more than one call in ten is stopped; the manifest
    // records it so `score` reports it as failed rather than merely partial.
    if (!failedModels.has(task.model)) {
      const failed = [...tally.errors.values()].reduce((a, b) => a + b, 0)
      if (tally.calls > 0 && failed / tally.calls > FAILED_SHARE) {
        failedModels.add(task.model)
        const queue = queues.get(task.model)
        if (queue) queue.length = 0
        const reason = `${failed}/${tally.calls} calls failed (${((failed / tally.calls) * 100).toFixed(1)}% > 10%); stopped`
        await appendModelFailure(p.manifest, task.model, reason)
        console.log(`fetch: ${task.model} FAILED ${reason}`)
      }
    }
    if (record.kind === 'fatal') {
      console.log(`fetch: ${record.status} on ${task.model}; stopping the job`)
    }
    notify()
  }

  async function schedule(): Promise<void> {
    for (;;) {
      if (state.stop) {
        notify()
        break
      }
      let entry: [string, Task[]] | undefined
      for (const pair of queues) {
        const [model, queue] = pair
        if (queue.length > 0 && (activeByModel.get(model) ?? 0) < PER_MODEL_CONCURRENCY && active < concurrency) {
          entry = pair
          break
        }
      }
      if (!entry) {
        const allEmpty = [...queues.values()].every((q) => q.length === 0)
        if (allEmpty) break
        await new Promise<void>((resolve) => waiters.push(resolve))
        continue
      }
      const [model, queue] = entry
      const task = queue.shift()!
      active += 1
      activeByModel.set(model, (activeByModel.get(model) ?? 0) + 1)
      const promise = doTask(task)
        .catch((error) => {
          const message = maskKeys(String((error as Error)?.message ?? error))
          console.log(`fetch: ${model} ${task.item.id} error ${message}`)
        })
        .finally(() => {
          active -= 1
          activeByModel.set(model, (activeByModel.get(model) ?? 0) - 1)
          notify()
        })
      running.push(promise)
    }
  }

  await schedule()
  await Promise.all(running)

  console.log(`fetch: run ${run}, raw store ${p.store}`)
  for (const model of models) {
    const tally = tallies.get(model)!
    const sorted = [...tally.latencies].sort((a, b) => a - b)
    const errs = [...tally.errors.entries()].map(([kind, n]) => `${kind}:${n}`).join(' ') || '-'
    const failed = tally.calls > 0 && tally.errors.size > 0 ? [...tally.errors.values()].reduce((a, b) => a + b, 0) : 0
    const marked = tally.calls > 0 && failed / tally.calls > 0.1 ? ' FAILED' : ''
    console.log(
      `${model}${marked} calls=${tally.calls} routed=${tally.routed} valid=${tally.validJson} ` +
        `errors={${errs}} median=${median(sorted) ?? '-'}ms p90=${percentile(sorted, 90) ?? '-'}ms cost=$${tally.cost.toFixed(4)}`,
    )
  }
  console.log(`fetch: total cost $${state.spent.toFixed(4)} (cap $${cap})`)
}

// ---------------------------------------------------------------- score stage

function normalizeScope(scope: string): string {
  return scope === 'global' ? 'user' : scope
}

function scoreModel(
  model: string,
  family: string,
  items: Item[],
  recordsByItem: Map<string, RawRecord>,
  failureReason?: string,
): ModelScore {
  const records = items.map((item) => ({ item, record: recordsByItem.get(item.id) ?? null }))
  const calls = records.filter((r) => r.record !== null).length

  let routed = 0
  let validJson = 0
  const providers = new Set<string>()
  const latencies: number[] = []
  let cost = 0
  let tokensIn = 0
  let tokensOut = 0
  let failureCount = 0

  for (const { record } of records) {
    if (!record) {
      failureCount += 1
      continue
    }
    if (record.routed) routed += 1
    if (record.ok && parseAnswer(record.body)) validJson += 1
    if (record.provider) providers.add(record.provider)
    if (Number.isFinite(record.latencyMs)) latencies.push(record.latencyMs)
    cost += record.usage?.cost ?? 0
    tokensIn += record.usage?.prompt_tokens ?? 0
    tokensOut += record.usage?.completion_tokens ?? 0
    if (!record.ok) failureCount += 1
  }

  let tp = 0
  let fp = 0
  let fn = 0
  let scopeTotal = 0
  let scopeCorrect = 0
  let updateTotal = 0
  let updateCorrect = 0
  let whenChecks = 0
  let whenPassed = 0
  let insteadTotal = 0
  let insteadGiven = 0

  for (const { item, record } of records) {
    const answer = record ? parseAnswer(record.body) : null
    const predictedMemory = answer ? answer.is_memory === true : false
    if (item.is_memory && predictedMemory) tp += 1
    else if (!item.is_memory && predictedMemory) fp += 1
    else if (item.is_memory && !predictedMemory) fn += 1

    if (item.is_memory) {
      scopeTotal += 1
      const allowed = new Set(item.scope_ok.map(normalizeScope))
      if (answer && typeof answer.scope === 'string' && allowed.has(normalizeScope(answer.scope))) scopeCorrect += 1
    }

    if (item.updates) {
      updateTotal += 1
      if (answer && answer.updates === item.updates) updateCorrect += 1
    }

    if (item.when) {
      const expectedTools = item.when.tools ?? []
      const expectedWords = item.when.words ?? []
      const gotTools = Array.isArray(answer?.when ? (answer.when as { tools?: unknown }).tools : null)
        ? ((answer!.when as { tools: unknown[] }).tools as unknown[]).map((t) => String(t).toLowerCase())
        : []
      const gotWords = Array.isArray(answer?.when ? (answer.when as { words?: unknown }).words : null)
        ? ((answer!.when as { words: unknown[] }).words as unknown[]).map((w) => String(w).toLowerCase())
        : []
      for (const tool of expectedTools) {
        whenChecks += 1
        if (gotTools.includes(tool.toLowerCase())) whenPassed += 1
      }
      for (const word of expectedWords) {
        whenChecks += 1
        const needle = word.toLowerCase()
        if (gotWords.some((w) => w.includes(needle) || needle.includes(w))) whenPassed += 1
      }
    }

    if (item.instead) {
      insteadTotal += 1
      if (answer && typeof answer.instead === 'string' && answer.instead.trim().length > 0) insteadGiven += 1
    }
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 0
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0
  const sorted = [...latencies].sort((a, b) => a - b)

  // The denominator is the item set, not the records present: a missing item
  // counts as not routed and not valid, so a partial model cannot qualify.
  const total = items.length
  const routedShare = total > 0 ? routed / total : 0
  const validJsonShare = total > 0 ? validJson / total : 0
  const p90Ms = percentile(sorted, 90)
  const failed = failureReason !== undefined
  const qualified = !failed && routedShare >= ROUTED_BAR && validJsonShare >= VALID_BAR && p90Ms !== null && p90Ms < P90_BAR

  return {
    model,
    family,
    calls,
    routed,
    routedShare: round(routedShare, 4),
    providers: [...providers].sort(),
    validJson,
    validJsonShare: round(validJsonShare, 4),
    precision: round(precision, 4),
    recall: round(recall, 4),
    f1: round(f1, 4),
    scopeAccuracy: scopeTotal > 0 ? round(scopeCorrect / scopeTotal, 4) : null,
    updatesAccuracy: updateTotal > 0 ? round(updateCorrect / updateTotal, 4) : null,
    whenQuality: whenChecks > 0 ? round(whenPassed / whenChecks, 4) : null,
    insteadGiven: insteadTotal > 0 ? round(insteadGiven / insteadTotal, 4) : null,
    medianMs: median(sorted),
    p90Ms,
    maxMs: sorted.length > 0 ? sorted[sorted.length - 1] : null,
    cost: round(cost, 6),
    tokensInPerCall: calls > 0 ? round(tokensIn / calls, 1) : 0,
    tokensOutPerCall: calls > 0 ? round(tokensOut / calls, 1) : 0,
    qualified,
    failures: failureCount,
    failed,
    failureReason: failureReason ?? null,
  }
}

async function readAllScores(
  rawRoot: string,
  models: string[],
  items: Item[],
  config: { candidates: Candidate[] },
  failedModels: Map<string, string>,
): Promise<ModelScore[]> {
  const scores: ModelScore[] = []
  for (const model of models) {
    const recordsByItem = new Map<string, RawRecord>()
    for (const item of items) {
      const body = bodyFor(model, item)
      const key = cacheKeyFor(model, body, item)
      const records = await readRecords(rawRoot, model, item.id)
      const record = pickRecord(records, key)
      if (record) recordsByItem.set(item.id, record)
    }
    scores.push(scoreModel(model, familyOf(config, model), items, recordsByItem, failedModels.get(model)))
  }
  return scores
}

/** Models `fetch` stopped for too many failures, from the manifest's failure lines. */
async function readFailedModels(manifest: string): Promise<Map<string, string>> {
  const failed = new Map<string, string>()
  let text: string
  try {
    text = await fs.readFile(manifest, 'utf8')
  } catch {
    return failed
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      const entry = JSON.parse(line) as { model?: unknown; failed?: unknown; reason?: unknown }
      if (typeof entry.model === 'string' && entry.failed === true) {
        failed.set(entry.model, typeof entry.reason === 'string' ? entry.reason : 'too many failures')
      }
    } catch {
      // A partial line from an interrupted run is ignored.
    }
  }
  return failed
}

function costPerCall(s: ModelScore): number {
  return s.calls > 0 ? s.cost / s.calls : Number.POSITIVE_INFINITY
}

function rankAndRecommend(scores: ModelScore[]): {
  ranked: ModelScore[]
  recommendation: { primary: string | null; fallback: string | null; reason: string }
} {
  const byF1 = (a: ModelScore, b: ModelScore) => {
    if (b.f1 !== a.f1) return b.f1 - a.f1
    const sa = a.scopeAccuracy ?? 0
    const sb = b.scopeAccuracy ?? 0
    if (sb !== sa) return sb - sa
    // Break ties on cost per call, not the partial run's total cost.
    const ca = costPerCall(a)
    const cb = costPerCall(b)
    return ca === cb ? 0 : ca - cb
  }
  const qualified = [...scores.filter((s) => s.qualified)].sort(byF1)
  if (qualified.length === 0) {
    return {
      ranked: [...scores].sort(byF1),
      recommendation: {
        primary: null,
        fallback: null,
        reason: 'No model met every bar; none is recommended. Each model and the bars it missed are listed below.',
      },
    }
  }

  const primary = qualified[0]
  const fallback = qualified.find((s) => s.model !== primary.model && s.family !== primary.family)
  const reason = fallback
    ? `${qualified.length} model(s) met every bar; ranked by F1 on is_memory, then scope accuracy, then cost per call.`
    : `Only ${primary.model} met every bar with no qualified model from another family, so the fallback is none.`
  return {
    ranked: qualified,
    recommendation: {
      primary: primary.model,
      fallback: fallback?.model ?? null,
      reason,
    },
  }
}

async function buildSamplesAsync(
  rawRoot: string,
  items: Item[],
  models: string[],
): Promise<unknown[]> {
  const whenItems = items.filter((item) => item.when || item.instead).slice(0, 5)
  const samples: unknown[] = []
  for (const item of whenItems) {
    const answers: Record<string, unknown>[] = []
    for (const model of models) {
      const body = bodyFor(model, item)
      const key = cacheKeyFor(model, body, item)
      const record = pickRecord(await readRecords(rawRoot, model, item.id), key)
      const answer = record ? parseAnswer(record.body) : null
      answers.push({
        model,
        when: answer ? answer.when : null,
        instead: answer ? answer.instead : null,
        valid: Boolean(answer),
      })
    }
    samples.push({
      id: item.id,
      text: item.text,
      expectedWhen: item.when ?? null,
      expectedInstead: item.instead ?? null,
      answers,
    })
  }
  return samples
}

async function runScore(flags: Flags): Promise<void> {
  const run = runId(flags)
  const p = paths(run)
  const config = loadConfig()
  const models = resolveModels(flags, config)
  const allItems = loadItems(typeof flags.set === 'string' ? flags.set : undefined)

  // The scored set is what the raw store holds for the current cache key: a
  // stale-only record is missing, not an answer.
  const present = new Set<string>()
  for (const model of models) {
    for (const item of allItems) {
      const key = cacheKeyFor(model, bodyFor(model, item), item)
      const records = await readRecords(p.raw, model, item.id)
      if (records.some((rec) => rec.cacheKey === key)) present.add(item.id)
    }
  }
  const items = narrow(
    allItems.filter((item) => present.has(item.id)),
    flags,
  )
  if (items.length === 0) {
    throw new Error(`score: no raw answers under ${p.raw}`)
  }

  const failedModels = await readFailedModels(p.manifest)
  const scores = await readAllScores(p.raw, models, items, config, failedModels)
  const { ranked, recommendation } = rankAndRecommend(scores)
  const prefilterShare = items.length > 0 ? items.filter((item) => passesPrefilter(item.text)).length / items.length : 0
  const samples = await buildSamplesAsync(p.raw, items, models)

  const output = {
    runId: run,
    generatedAt: new Date().toISOString(),
    promptVersion: PROMPT_VERSION,
    itemCount: items.length,
    itemIds: items.map((item) => item.id),
    prefilterShare: round(prefilterShare, 4),
    models: scores,
    ranked: ranked.map((s) => s.model),
    recommendation,
    samples,
  }
  await fs.mkdir(path.dirname(p.scores), { recursive: true })
  await fs.writeFile(p.scores, JSON.stringify(output, null, 2), 'utf8')

  console.log('score: run', run, 'items', items.length)
  console.log('model\tcalls\trouted\tvalid\tprec\trecall\tf1\tscope\twhen\tmed\tp90\tcost\tqualified')
  for (const s of scores) {
    console.log(
      [
        s.model,
        s.calls,
        `${Math.round(s.routedShare * 100)}%`,
        `${Math.round(s.validJsonShare * 100)}%`,
        s.precision,
        s.recall,
        s.f1,
        s.scopeAccuracy ?? '-',
        s.whenQuality ?? '-',
        s.medianMs ?? '-',
        s.p90Ms ?? '-',
        `$${s.cost}`,
        s.failed ? 'failed' : s.qualified ? 'yes' : 'no',
      ].join('\t'),
    )
  }
  console.log(`score: primary ${recommendation.primary ?? '-'} fallback ${recommendation.fallback ?? '-'}`)
  console.log(`score: wrote ${p.scores}`)
}

// ---------------------------------------------------------------- report stage

type PriceMap = Map<string, { input: number; output: number }>

async function loadPrices(pricesDir: string): Promise<PriceMap> {
  const map: PriceMap = new Map()
  try {
    const raw = JSON.parse(await fs.readFile(path.join(pricesDir, 'models.json'), 'utf8'))
    const data = Array.isArray(raw) ? raw : (raw.data ?? [])
    for (const model of data as { id?: string; pricing?: Record<string, string> }[]) {
      if (!model.id || !model.pricing) continue
      const input = Number(model.pricing.prompt)
      const output = Number(model.pricing.completion)
      if (Number.isFinite(input) && Number.isFinite(output)) map.set(model.id, { input, output })
    }
  } catch {
    // Without prices the report falls back to the measured usage cost.
  }
  return map
}

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function money(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '-'
  if (n === 0) return '$0'
  return n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(4)}`
}

function pct(n: number | null): string {
  return n === null ? '-' : `${(n * 100).toFixed(1)}%`
}

function reportHtml(scoresDoc: Record<string, unknown>, prices: PriceMap): string {
  const models = scoresDoc.models as ModelScore[]
  const recommendation = scoresDoc.recommendation as { primary: string | null; fallback: string | null; reason: string }
  const ranked = scoresDoc.ranked as string[]
  const prefilterShare = Number(scoresDoc.prefilterShare) || 0
  const samples = (scoresDoc.samples ?? []) as {
    id: string
    text: string
    expectedWhen: unknown
    expectedInstead: unknown
    answers: { model: string; when: unknown; instead: unknown; valid: boolean }[]
  }[]
  const runIdValue = String(scoresDoc.runId ?? '')

  const rankIndex = new Map<string, number>()
  ranked.forEach((model, i) => rankIndex.set(model, i + 1))

  const costPer1000 = (s: ModelScore) => {
    const price = prices.get(s.model)
    const byTokens = price ? s.tokensInPerCall * price.input + s.tokensOutPerCall * price.output : null
    const measured = s.calls > 0 ? (s.cost / s.calls) * 1000 : null
    return { byTokens: byTokens === null ? null : byTokens * 1000, measured }
  }
  const monthly = (s: ModelScore) => {
    const { byTokens, measured } = costPer1000(s)
    const calls = 1360 * prefilterShare
    return {
      byTokens: byTokens === null ? null : (byTokens / 1000) * calls,
      measured: measured === null ? null : (measured / 1000) * calls,
    }
  }
  const onceCost = (s: ModelScore) => {
    const { byTokens, measured } = costPer1000(s)
    return {
      byTokens: byTokens === null ? null : (byTokens / 1000) * 103,
      measured: measured === null ? null : (measured / 1000) * 103,
    }
  }

  const rows = models
    .slice()
    .sort((a, b) => (rankIndex.get(a.model) ?? 999) - (rankIndex.get(b.model) ?? 999))
    .map((s) => {
      const c = costPer1000(s)
      const m = monthly(s)
      const once = onceCost(s)
      return `<tr class="${s.qualified ? 'q' : ''}">
        <td>${rankIndex.get(s.model) ?? '-'}</td>
        <td class="model">${escapeHtml(s.model)}<span class="fam">${escapeHtml(s.family)}</span></td>
        <td>${s.failed ? 'failed' : s.qualified ? 'yes' : 'no'}</td>
        <td>${pct(s.routedShare)}</td>
        <td>${pct(s.validJsonShare)}</td>
        <td>${s.f1}</td>
        <td>${pct(s.scopeAccuracy)}</td>
        <td>${s.medianMs ?? '-'} / ${s.p90Ms ?? '-'} / ${s.maxMs ?? '-'}</td>
        <td>${money(c.byTokens ?? c.measured)}</td>
        <td>${money(m.byTokens ?? m.measured)}</td>
        <td>${money(once.byTokens ?? once.measured)}</td>
      </tr>`
    })
    .join('\n')

  const details = models
    .map((s) => {
      const c = costPer1000(s)
      return `<details>
        <summary>${escapeHtml(s.model)} <span class="fam">${escapeHtml(s.family)}</span> ${s.failed ? '<span class="no">failed</span>' : s.qualified ? '<span class="ok">qualified</span>' : '<span class="no">unqualified</span>'}</summary>
        <table class="kv">
          <tr><th>Calls</th><td>${s.calls}</td><th>Routed</th><td>${s.routed} (${pct(s.routedShare)})</td></tr>
          <tr><th>Valid JSON</th><td>${s.validJson} (${pct(s.validJsonShare)})</td><th>Failures</th><td>${s.failures}</td></tr>
          <tr><th>Precision</th><td>${s.precision}</td><th>Recall</th><td>${s.recall}</td></tr>
          <tr><th>F1</th><td>${s.f1}</td><th>Scope accuracy</th><td>${pct(s.scopeAccuracy)}</td></tr>
          <tr><th>Updates/clash</th><td>${pct(s.updatesAccuracy)}</td><th>When quality</th><td>${pct(s.whenQuality)}</td></tr>
          <tr><th>Instead given</th><td>${pct(s.insteadGiven)}</td><th>Providers</th><td>${escapeHtml(s.providers.join(', ') || '-')}</td></tr>
          <tr><th>Latency median/p90/max</th><td>${s.medianMs ?? '-'} / ${s.p90Ms ?? '-'} / ${s.maxMs ?? '-'} ms</td><th>Cost</th><td>${money(s.cost)}</td></tr>
          <tr><th>Tokens in/out per call</th><td>${s.tokensInPerCall} / ${s.tokensOutPerCall}</td><th>Per 1000 calls</th><td>${money(c.byTokens)} by tokens, ${money(c.measured)} measured</td></tr>
        </table>
      </details>`
    })
    .join('\n')

  // With no qualified model, name the bars each model missed.
  const missBars = (s: ModelScore): string[] => {
    const bars: string[] = []
    if (s.failed) bars.push(`stopped for failures: ${s.failureReason ?? 'unknown'}`)
    if (s.routedShare < ROUTED_BAR) bars.push(`routed ${pct(s.routedShare)} < 98%`)
    if (s.validJsonShare < VALID_BAR) bars.push(`valid JSON ${pct(s.validJsonShare)} < 99%`)
    if (s.p90Ms === null || s.p90Ms >= P90_BAR) bars.push(`p90 ${s.p90Ms ?? '-'} ms not under 1500 ms`)
    return bars
  }
  const noPrimary = recommendation.primary === null
  const missedSection = noPrimary
    ? `<h2>No model qualified: the bars each missed</h2>
<div class="wrap"><table>
  <tr><th>Model</th><th>Missed</th></tr>
  ${models
    .map(
      (s) =>
        `<tr><td class="model">${escapeHtml(s.model)}</td><td>${escapeHtml(missBars(s).join('; ') || 'met every bar')}</td></tr>`,
    )
    .join('\n')}
</table></div>`
    : ''
  const noFallbackNote = recommendation.primary && !recommendation.fallback
    ? '<div class="note">No model from another family met every bar, so there is no fallback.</div>'
    : ''

  const sampleCards = samples
    .map(
      (sample) => `<div class="card">
        <div class="prompt">${escapeHtml(sample.id)}: ${escapeHtml(sample.text)}</div>
        <div class="expect">expected when <code>${escapeHtml(JSON.stringify(sample.expectedWhen))}</code>; instead <code>${escapeHtml(JSON.stringify(sample.expectedInstead))}</code></div>
        <table class="answers">
          <tr><th>model</th><th>when</th><th>instead</th></tr>
          ${sample.answers
            .map(
              (a) =>
                `<tr><td>${escapeHtml(a.model)}</td><td><code>${a.valid ? escapeHtml(JSON.stringify(a.when)) : 'invalid JSON'}</code></td><td><code>${a.valid ? escapeHtml(JSON.stringify(a.instead)) : '-'}</code></td></tr>`,
            )
            .join('')}
        </table>
      </div>`,
    )
    .join('\n')

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CMem model report ${escapeHtml(runIdValue)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; margin: 0 auto; padding: 16px; max-width: 1100px; }
  h1 { font-size: 1.4rem; margin: 0 0 4px; }
  h2 { font-size: 1.1rem; margin: 28px 0 8px; }
  .sub { color: #666; margin-bottom: 16px; }
  .rec { border: 1px solid #888; border-radius: 10px; padding: 12px 14px; margin: 12px 0; }
  .rec strong { font-size: 1.05rem; }
  .wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #8884; vertical-align: top; }
  th { font-weight: 600; background: #8881; }
  tr.q td { font-weight: 600; }
  .model { white-space: nowrap; }
  .fam { color: #777; font-size: .8em; margin-left: 4px; }
  .ok { color: #0a7a2f; }
  .no { color: #a33; }
  details { border: 1px solid #8884; border-radius: 8px; padding: 8px 12px; margin: 8px 0; }
  summary { cursor: pointer; font-weight: 600; }
  table.kv th { width: 22%; }
  table.kv td { width: 28%; }
  code { font-size: .85em; word-break: break-word; }
  .card { border: 1px solid #8884; border-radius: 8px; padding: 10px 12px; margin: 10px 0; }
  .prompt { font-weight: 600; margin-bottom: 4px; }
  .expect { color: #666; margin-bottom: 6px; }
  .note { color: #666; font-size: .9em; }
  @media (max-width: 600px) { body { padding: 10px; } th, td { padding: 4px 5px; font-size: .85em; } }
</style>
</head>
<body>
<h1>CMem classifier model report</h1>
<div class="sub">Run ${escapeHtml(runIdValue)} · prompt version ${escapeHtml(scoresDoc.promptVersion)} · ${escapeHtml(scoresDoc.itemCount)} synthetic items · ${pct(prefilterShare)} pass the word pre-filter</div>

<div class="rec">
  <strong>Recommendation:</strong>
  primary <code>${escapeHtml(recommendation.primary ?? '-')}</code>,
  fallback <code>${escapeHtml(recommendation.fallback ?? '-')}</code>.
  <div class="note">${escapeHtml(recommendation.reason)}</div>
  ${noFallbackNote}
  <div class="note">Qualified: routed ≥ 98%, valid JSON ≥ 99%, p90 &lt; 1500 ms. Ranked by F1, then scope accuracy, then cost per call. Fallback comes from a different model family.</div>
</div>

${missedSection}

<h2>Ranked models</h2>
<div class="wrap"><table>
  <tr><th>#</th><th>Model</th><th>Qualified</th><th>Routed</th><th>Valid JSON</th><th>F1</th><th>Scope</th><th>Median / p90 / max ms</th><th>Per 1000 calls</th><th>Per month</th><th>Once (103 notes)</th></tr>
  ${rows}
</table></div>
<div class="note">Per month = 1,360 typed messages × ${pct(prefilterShare)} passing the pre-filter (upper bound). "Per 1000 calls" uses saved prices × measured tokens, falling back to measured usage cost. Synthetic data only.</div>

<h2>Per-model detail</h2>
${details}

<h2>Five when / instead samples</h2>
${sampleCards || '<p class="note">No when/instead items in this run.</p>'}

<h2>How the cost is estimated</h2>
<p class="note">Per 1000 calls = measured tokens in and out per call × the prices saved on the run's day (falling back to the measured usage cost). Per month = 1,360 typed messages × the share of fixture prompts that pass the word pre-filter; this is an upper bound. Once = about 103 auto-memory notes reviewed.</p>
</body>
</html>
`
}

/** The `data/` folder a set lives in, or null when its path has no `data` part. */
function dataFolderOf(setPath: string): string | null {
  const parts = path.resolve(setPath).split(path.sep)
  const index = parts.lastIndexOf('data')
  return index > 0 ? parts.slice(0, index + 1).join(path.sep) : null
}

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, file)
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
}

async function runReport(flags: Flags): Promise<void> {
  const run = runId(flags)
  const p = paths(run)
  const scoresDoc = JSON.parse(await fs.readFile(p.scores, 'utf8')) as Record<string, unknown>
  const prices = await loadPrices(p.prices)
  const html = reportHtml(scoresDoc, prices)

  const setPath = typeof flags.set === 'string' ? path.resolve(flags.set) : undefined
  const dataDir = setPath ? dataFolderOf(setPath) : null
  const outPath = typeof flags.out === 'string' ? path.resolve(flags.out) : undefined

  if (outPath && setPath) {
    if (dataDir === null) {
      throw new Error('report: --set is not inside a data/ folder, so --out is refused')
    }
    if (!isInside(dataDir, outPath)) {
      throw new Error(`report: --out must be inside the set's data/ folder (${dataDir})`)
    }
  }

  const target = setPath && dataDir
    ? path.join(path.dirname(setPath), `model-report-${run}.html`)
    : path.join(os.homedir(), '.claude', 'cmem', 'reports', `model-report-${run}.html`)

  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, html, 'utf8')
  console.log(`report: wrote ${target}`)

  if (outPath) {
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.copyFile(target, outPath)
    console.log(`report: copied to ${outPath}`)
  }
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const { stage, flags } = parseArgs(process.argv.slice(2))
  switch (stage) {
    case 'prices':
      await runPrices(flags)
      break
    case 'fetch':
      await runFetch(flags)
      break
    case 'score':
      await runScore(flags)
      break
    case 'report':
      await runReport(flags)
      break
    default:
      console.error('usage: model-compare.ts <prices|fetch|score|report> [flags]')
      process.exitCode = 2
  }
}

main().catch((error) => {
  console.error(maskKeys(String((error as Error)?.message ?? error)))
  process.exitCode = 1
})
