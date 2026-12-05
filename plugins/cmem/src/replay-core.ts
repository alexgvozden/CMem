/**
 * The replay's logic: the failed-rule cases and the check over rules that came
 * from auto-memory notes. It lives in `src/` with no Node imports, so the tests
 * can load it the same way they load every other plugin module.
 * `scripts/replay.ts` adds the key, the real file system and the fetch.
 */

import { guardCall } from './guard.ts'
import { buildRuleBlock } from './inject.ts'
import { hasToolCondition, matchPrompt } from './match.ts'
import type { ToolCall } from './match.ts'
import { MODELS_CONFIG } from './models.ts'
import { buildBody } from './or-request.ts'
import { join as joinPath, userRulesPath } from './paths.ts'
import { openStore } from './store.ts'
import type { FileSystem } from './store.ts'
import type { Rule, RuleScope, RuleWhen } from '../types'

const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions'
const MAX_ATTEMPTS = 4 // one send plus up to three retries
const CALL_TIMEOUT_MS = 10_000
const RETRY_BASE_MS = 500
const FAILED_SHARE = 0.1
const DEFAULT_CAP = 1

type Flags = Record<string, string | boolean | undefined>

type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number }

/** The file system the replay needs: the store's, plus a folder listing. */
export type ReplayFs = FileSystem & { list: (dir: string) => Promise<string[]> }

// ---------------------------------------------------------------- flags

const VALUE_FLAGS = new Set(['cases', 'out', 'json', 'limit', 'cap'])
const BOOL_FLAGS = new Set(['migrated', 'only-failed', 'reprocess', 'help'])

export function parseFlags(argv: string[]): Flags {
  const flags: Flags = {}
  for (let i = 0; i < argv.length; i++) {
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
      if (value === true) value = argv[++i] ?? ''
      flags[name] = String(value)
    } else if (BOOL_FLAGS.has(name)) {
      flags[name] = value === true ? true : value !== 'false'
    } else {
      flags[name] = value
    }
  }
  return flags
}

function numberFlag(flags: Flags, name: string, fallback: number): number {
  const raw = flags[name]
  if (typeof raw !== 'string' || raw.length === 0) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

// ---------------------------------------------------------------- in-memory fs

/** An in-memory file system, so `--cases` needs no disk. */
export function memFs(initial: Record<string, string> = {}): ReplayFs {
  const files = new Map(Object.entries(initial))
  return {
    async read(file) {
      const text = files.get(file)
      if (text === undefined) throw new Error(`ENOENT: ${file}`)
      return text
    },
    async write(file, text) {
      files.set(file, text)
    },
    async exists(file) {
      return files.has(file)
    },
    async rename(from, to) {
      const text = files.get(from)
      if (text === undefined) throw new Error(`ENOENT: ${from}`)
      files.delete(from)
      files.set(to, text)
    },
    async list(dir) {
      const prefix = `${dir.replace(/\/+$/, '')}/`
      return [...files.keys()].filter((file) => file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
    },
  }
}

async function readJson(fsImpl: ReplayFs, file: string): Promise<unknown> {
  if (!(await fsImpl.exists(file))) return undefined
  try {
    return JSON.parse(await fsImpl.read(file)) as unknown
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- cases

export type ReplayAction =
  | { type: 'tool'; tool: string; input?: string | Record<string, unknown>; project?: string }
  | { type: 'prompt'; text: string; project?: string }

export type ReplayCase = {
  id: string
  failure: string
  summary: string
  rule: { text: string; scope: RuleScope; hard: boolean; when?: RuleWhen; instead?: string }
  ruleProject?: string
  action: ReplayAction
  expect: 'refused' | 'injected' | 'not-injected'
}

export type CaseOutcome = 'refused' | 'injected' | 'not-injected' | 'no-answer'

export type CaseResult = {
  id: string
  failure: string
  summary: string
  expect: string
  outcome: CaseOutcome
  pass: boolean
}

/** The one local answer for an action: the hard guard or the prompt block. */
export function evaluateAction(
  rules: readonly Rule[],
  action: ReplayAction,
  projectKey?: string,
): 'refused' | 'injected' | 'not-injected' {
  if (action.type === 'tool') {
    const call: ToolCall = { tool: action.tool, input: action.input }
    return guardCall(rules, call, projectKey) ? 'refused' : 'not-injected'
  }
  const matched = matchPrompt([...rules], action.text, projectKey)
  const block = buildRuleBlock(matched)
  return block !== undefined && block.ruleIds.length > 0 ? 'injected' : 'not-injected'
}

/** Runs each case through an in-memory store holding only that case's rule. */
export async function runCases(
  cases: readonly ReplayCase[],
  options: { log?: (line: string) => void } = {},
): Promise<CaseResult[]> {
  const log = options.log ?? (() => {})
  const results: CaseResult[] = []

  for (const item of cases) {
    const fsImpl = memFs()
    const root = '/replay-store'
    const store = openStore({
      fs: fsImpl,
      root,
      now: () => new Date('2026-12-06T00:00:00Z'),
      suffix: () => '0000',
    })

    const scope = item.rule.scope
    const project = scope === 'project' ? (item.ruleProject ?? item.action.project) : undefined
    await store.addRule({
      id: item.id,
      scope,
      project,
      text: item.rule.text,
      hard: item.rule.hard,
      when: item.rule.when,
      instead: item.rule.instead,
      source: 'manual',
    })

    const rules = [
      ...(await store.listRules({ scope: 'user' })),
      ...(item.action.project === undefined ? [] : await store.listRules({ scope: 'project', project: item.action.project })),
    ]
    const outcome = evaluateAction(rules, item.action, item.action.project)
    const pass = outcome === item.expect
    log(`${item.id} ${item.failure} ${item.expect} ${outcome} ${pass ? 'PASS' : 'FAIL'}`)
    results.push({
      id: item.id,
      failure: item.failure,
      summary: item.summary,
      expect: item.expect,
      outcome,
      pass,
    })
  }

  return results
}

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** A self-contained page for the cases; inline CSS, no outside assets. */
export function casesHtml(results: readonly CaseResult[]): string {
  const passed = results.filter((result) => result.pass).length
  const rows = results
    .map(
      (r) => `<tr class="${r.pass ? 'pass' : 'fail'}">
        <td>${escapeHtml(r.id)}</td>
        <td>${escapeHtml(r.failure)}</td>
        <td>${escapeHtml(r.summary)}</td>
        <td>${escapeHtml(r.expect)}</td>
        <td>${escapeHtml(r.outcome)}</td>
        <td>${r.pass ? 'PASS' : 'FAIL'}</td>
      </tr>`,
    )
    .join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CMem replay</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; margin: 0 auto; padding: 16px; max-width: 900px; }
  h1 { font-size: 1.3rem; margin: 0 0 4px; }
  .sub { color: #666; margin-bottom: 16px; }
  .wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #8884; vertical-align: top; }
  th { font-weight: 600; background: #8881; }
  tr.fail td:last-child { color: #a33; font-weight: 600; }
  tr.pass td:last-child { color: #0a7a2f; font-weight: 600; }
  @media (max-width: 600px) { body { padding: 10px; } th, td { padding: 4px 5px; font-size: .85em; } }
</style>
</head>
<body>
<h1>CMem replay cases</h1>
<div class="sub">${passed} of ${results.length} passed</div>
<div class="wrap"><table>
  <tr><th>id</th><th>failure</th><th>summary</th><th>expect</th><th>outcome</th><th>result</th></tr>
  ${rows}
</table></div>
</body>
</html>
`
}

// ---------------------------------------------------------------- migrated rules

const REPLAY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tool', 'input', 'text'],
  properties: {
    tool: { type: 'string' },
    input: { type: 'string' },
    text: { type: 'string' },
  },
} as const

const REPLAY_MAX_TOKENS = 300

function replaySystemPrompt(): string {
  return [
    'You write one realistic example of an action that a saved coding-agent rule governs.',
    'For a rule about a tool, set tool to that tool name and input to the command, path or text the agent would pass. For any other rule, set text to one short message a developer might type that the rule applies to.',
    'Never contradict the rule: the example must be one the rule should catch. Leave tool and input empty when the rule is about a prompt, and text empty when it is about a tool.',
    'Reply with JSON only.',
  ].join('\n')
}

function replayUserMessage(rule: Rule): string {
  const when = rule.when ?? {}
  return [
    `Rule id: ${rule.id}`,
    `Scope: ${rule.scope}${rule.project ? ` (${rule.project})` : ''}`,
    `Rule: ${rule.text}`,
    `Tools: ${(when.tools ?? []).join(', ') || '(none)'}`,
    `Pattern: ${when.match ?? '(none)'}`,
    `Words: ${(when.words ?? []).join(', ') || '(none)'}`,
    `Always: ${when.always === true ? 'yes' : 'no'}`,
    rule.hard === true && hasToolCondition(rule.when)
      ? 'Write one tool call this rule governs.'
      : 'Write one prompt this rule governs.',
  ].join('\n')
}

type Answer = { tool: string; input: string; text: string }

function responseAnswer(body: unknown): Answer | null {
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
  if (typeof obj.tool !== 'string' || typeof obj.input !== 'string' || typeof obj.text !== 'string') return null
  return { tool: obj.tool, input: obj.input, text: obj.text }
}

function actionFor(rule: Rule, answer: Answer): ReplayAction | null {
  // The guard refuses only a hard rule with a tool condition; every other rule
  // is a prompt rule, even when it lists tools.
  if (rule.hard === true && hasToolCondition(rule.when)) {
    const tool = answer.tool.trim()
    if (tool.length === 0) return null
    return { type: 'tool', tool, input: answer.input }
  }
  const text = answer.text.trim()
  if (text.length === 0) return null
  return { type: 'prompt', text }
}

function rawAction(raw: unknown, rule: Rule): ReplayAction | null {
  if (!raw || typeof raw !== 'object') return null
  const answer = responseAnswer((raw as { response?: unknown }).response)
  return answer === null ? null : actionFor(rule, answer)
}

type RawRecord = {
  ruleId: string
  model: string
  at: string
  response: unknown
  usage: Usage | null
}

type SendResult = { status: number | null; response: unknown; usage: Usage | null; error: string | null }

async function sendOnce(
  model: string,
  rule: Rule,
  key: string,
  fetchImpl: typeof fetch,
): Promise<SendResult> {
  const body = buildBody({
    model,
    system: replaySystemPrompt(),
    user: replayUserMessage(rule),
    name: 'replay_action',
    schema: REPLAY_SCHEMA,
    maxTokens: REPLAY_MAX_TOKENS,
  })
  try {
    const init = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Title': 'CMem replay',
        ...(key.length > 0 ? { Authorization: `Bearer ${key}` } : {}),
      } as Record<string, string>,
      body: JSON.stringify(body),
      ...(typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) } : {}),
    }
    const response = await fetchImpl(CHAT_URL, init)
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = { raw: text.slice(0, 500) }
    }
    const usage = (parsed as { usage?: Usage })?.usage ?? null
    if (!response.ok) {
      return { status: response.status, response: parsed, usage, error: `status ${response.status}` }
    }
    return { status: response.status, response: parsed, usage, error: null }
  } catch (error) {
    return { status: null, response: null, usage: null, error: String((error as Error)?.message ?? error) }
  }
}

async function sendWithRetry(
  model: string,
  rule: Rule,
  key: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<SendResult> {
  let last: SendResult = { status: null, response: null, usage: null, error: 'not sent' }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    last = await sendOnce(model, rule, key, fetchImpl)
    if (last.error === null) {
      if (responseAnswer(last.response) !== null) return last
      last = { ...last, error: 'answer was not the required JSON' }
    }
    if (attempt < MAX_ATTEMPTS) {
      log(`replay: ${rule.id} attempt ${attempt} failed; retrying`)
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1))
    }
  }
  return last
}

async function listAutoMemoryRules(fsImpl: ReplayFs, root: string): Promise<Rule[]> {
  const rules: Rule[] = []
  const userList = await readJson(fsImpl, userRulesPath(root))
  if (Array.isArray(userList)) rules.push(...(userList as Rule[]))

  for (const file of (await fsImpl.list(joinPath(root, 'rules', 'projects'))).sort()) {
    if (!file.endsWith('.json')) continue
    const list = await readJson(fsImpl, file)
    if (Array.isArray(list)) rules.push(...(list as Rule[]))
  }

  return rules
    .filter((rule) => rule.status === 'active' && rule.source === 'auto-memory' && typeof rule.text === 'string')
    .sort((a, b) => a.id.localeCompare(b.id))
}

export type MigratedRuleResult = {
  ruleId: string
  scope: RuleScope
  project?: string
  hard: boolean
  expect: 'refused' | 'injected'
  outcome: CaseOutcome
  pass: boolean
  action: ReplayAction | null
  called: boolean
  cost: number
  rawPath: string
}

export type MigratedSummary = {
  results: MigratedRuleResult[]
  calls: number
  failures: number
  spent: number
  stopped: boolean
  allPassed: boolean
}

export type MigratedOptions = {
  /** The store root, from `storeRoot(home)`. */
  root: string
  flags?: Flags
  fs?: ReplayFs
  fetchImpl?: typeof fetch
  /** A key, or a reader called only when a send is needed. */
  key?: string
  readKey?: () => string
  model?: string
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
}

/** Asks for one action per migrated rule, keeps the raw answer, and runs it locally. */
export async function runMigrated(options: MigratedOptions): Promise<MigratedSummary> {
  const flags = options.flags ?? {}
  const fsImpl = options.fs ?? memFs()
  const root = options.root
  const fetchImpl = options.fetchImpl ?? fetch
  const model = options.model ?? MODELS_CONFIG.picked.primary
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const log = options.log ?? (() => {})
  const cap = numberFlag(flags, 'cap', DEFAULT_CAP)
  const limit = numberFlag(flags, 'limit', Number.POSITIVE_INFINITY)

  let key = options.key ?? ''
  const ensureKey = (): string => {
    if (key.length === 0 && options.readKey !== undefined) key = options.readKey()
    if (key.length === 0) throw new Error('replay: no OpenRouter key (set OPENROUTER_API_KEY or cmem-key.ps1 set)')
    return key
  }

  const rules = (await listAutoMemoryRules(fsImpl, root)).slice(0, limit)
  if (rules.length === 0) {
    log('0 migrated rules')
    return { results: [], calls: 0, failures: 0, spent: 0, stopped: false, allPassed: true }
  }
  const results: MigratedRuleResult[] = []
  let calls = 0
  let failures = 0
  let spent = 0
  let stopped = false

  for (const rule of rules) {
    if (stopped) break
    const rawPath = joinPath(root, 'replay', 'raw', `${rule.id}.json`)
    const raw = await readJson(fsImpl, rawPath)
    const validRaw = raw !== undefined && rawAction(raw, rule) !== null

    let call = false
    if (!flags.reprocess) {
      if (!validRaw) {
        if (raw === undefined) call = true
        else if (flags['only-failed']) call = true
      }
    }

    let record: RawRecord | null = raw !== undefined && typeof raw === 'object' ? (raw as RawRecord) : null
    let called = false
    let cost = 0

    if (call) {
      if (spent >= cap) {
        stopped = true
        log(`replay: cost cap reached ($${spent.toFixed(4)} >= $${cap})`)
        break
      }
      called = true
      const sent = await sendWithRetry(model, rule, ensureKey(), fetchImpl, sleep, log)
      calls += 1
      cost = sent.usage?.cost ?? 0
      spent += cost
      const answer = sent.error === null ? responseAnswer(sent.response) : null
      if (answer === null) {
        failures += 1
        log(`replay: ${rule.id} no valid answer${sent.error ? ` (${sent.error})` : ''}`)
      } else {
        record = { ruleId: rule.id, model, at: now().toISOString(), response: sent.response, usage: sent.usage }
        await fsImpl.write(rawPath, `${JSON.stringify(record, null, 2)}\n`)
      }
      if (spent >= cap) {
        stopped = true
        log(`replay: cost cap reached ($${spent.toFixed(4)} >= $${cap})`)
      }
      if (calls > 0 && failures / calls > FAILED_SHARE) {
        stopped = true
        log(`replay: stopped; ${failures}/${calls} calls failed (${((failures / calls) * 100).toFixed(1)}% > 10%)`)
      }
      if (stopped) {
        results.push(finish(rule, record === null ? null : rawAction(record, rule), called, cost, rawPath))
        break
      }
    }

    results.push(finish(rule, record === null ? null : rawAction(record, rule), called, cost, rawPath))
  }

  const nowStamp = now().toISOString()
  const passing = results.filter((result) => result.pass)
  if (results.length > 0) await mergeProof(fsImpl, root, results, nowStamp)

  for (const result of results) {
    log(
      `${result.ruleId} ${result.hard ? 'hard' : 'soft'} ${result.scope} ${result.expect} ${result.outcome} ${result.pass ? 'PASS' : 'FAIL'}`,
    )
  }
  log(
    `replay: ${passing.length}/${results.length} passed, ${calls} call(s), failures ${failures}, cost $${spent.toFixed(4)}${stopped ? ' (stopped)' : ''}`,
  )

  return {
    results,
    calls,
    failures,
    spent,
    stopped,
    allPassed: results.length === passing.length,
  }
}

function finish(
  rule: Rule,
  action: ReplayAction | null,
  called: boolean,
  cost: number,
  rawPath: string,
): MigratedRuleResult {
  const expect = rule.hard === true && hasToolCondition(rule.when) ? 'refused' : 'injected'
  if (action === null) {
    return {
      ruleId: rule.id,
      scope: rule.scope,
      project: rule.project,
      hard: rule.hard,
      expect,
      outcome: 'no-answer',
      pass: false,
      action,
      called,
      cost,
      rawPath,
    }
  }
  const outcome = evaluateAction([rule], action, rule.project)
  return {
    ruleId: rule.id,
    scope: rule.scope,
    project: rule.project,
    hard: rule.hard,
    expect,
    outcome,
    pass: outcome === expect,
    action,
    called,
    cost,
    rawPath,
  }
}

async function mergeProof(
  fsImpl: ReplayFs,
  root: string,
  results: readonly MigratedRuleResult[],
  updated: string,
): Promise<void> {
  const file = joinPath(root, 'proof.json')
  const existing = await readJson(fsImpl, file)
  const doc =
    existing !== undefined && typeof existing === 'object'
      ? (existing as { updated?: string; rules?: Record<string, unknown> })
      : {}
  const previous = doc.rules !== undefined && typeof doc.rules === 'object' ? { ...doc.rules } : {}
  const active = new Set((await listAutoMemoryRules(fsImpl, root)).map((rule) => rule.id))
  const checked = new Set(results.map((result) => result.ruleId))
  // An entry for a rule that was not checked keeps its old value, unless that
  // rule is retired or no longer in the store; a checked rule takes this run's pass.
  const rules: Record<string, unknown> = {}
  for (const [id, entry] of Object.entries(previous)) {
    if (active.has(id) && !checked.has(id)) rules[id] = entry
  }
  for (const result of results) {
    rules[result.ruleId] = { pass: result.pass, action: result.action, at: updated }
  }
  await fsImpl.write(file, `${JSON.stringify({ updated, rules }, null, 2)}\n`)
}
