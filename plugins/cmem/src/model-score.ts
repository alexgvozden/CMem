/**
 * The model comparison's scoring: pure functions and the shapes `score` writes.
 * It lives in `src/` with no Node imports, so the tests can load it the same way
 * they load every other plugin module. `scripts/model-compare.ts` reads the raw
 * store and passes it in.
 */

/** A model qualifies only when routed at least 98%, valid JSON at least 99%, p90 under 1.5 s. */
export const ROUTED_BAR = 0.98
export const VALID_BAR = 0.99
export const P90_BAR = 1500

export type Rule = { id: string; scope: string; text: string }

export type Item = {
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

export type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number }

export type RawRecord = {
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

export type ModelScore = {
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
  /** False memory offers per 100 prompts that got a valid answer, one decimal. */
  falseOffersPer100: number | null
  /** Rules the model missed: is_memory true in the item, false in the answer. */
  missedRules: number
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

const REQUIRED_FIELDS = ['is_memory', 'kind', 'scope', 'updates', 'text', 'when', 'instead']
const WHEN_FIELDS = ['tools', 'match', 'words', 'always']

export function parseAnswer(body: unknown): Record<string, unknown> | null {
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

export function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

export function round(n: number, digits = 3): number {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

export function normalizeScope(scope: string): string {
  return scope === 'global' ? 'user' : scope
}

export function scoreModel(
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
  let answered = 0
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
    if (record.ok && parseAnswer(record.body)) {
      validJson += 1
      answered += 1
    }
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
  const falseOffersPer100 = answered > 0 ? round((fp / answered) * 100, 1) : null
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
    falseOffersPer100,
    missedRules: fn,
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
