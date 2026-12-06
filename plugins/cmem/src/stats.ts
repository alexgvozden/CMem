/**
 * The weekly stats: the event log folded into one row per ISO week (Monday
 * start, local time) and a self-contained HTML page for it. The page takes
 * only counts, so no prompt text or key can reach it by construction.
 */

import type { EventLine } from './events'
import { powershellArgv, psQuote } from './mod-fs'

/** One week of counts, its `week` the Monday that starts it (`YYYY-MM-DD`). */
export type WeekStats = {
  week: string
  /** True for the week `now` falls in. */
  current: boolean
  offersShown: number
  accepted: number
  dismissed: number
  notRule: number
  /** `notRule` divided by the days that week with an event, one decimal. */
  falsePerDay: number
  restated: number
  injected: number
  refused: number
  timeouts: number
  errors: number
}

export type WeeklyStats = {
  /** Newest week first. */
  weeks: WeekStats[]
  /** How many events the log held, whether or not they had a time. */
  events: number
}

type Bucket = Omit<WeekStats, 'week' | 'current' | 'falsePerDay'> & { days: Set<string> }

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** The local calendar day of a date, `YYYY-MM-DD`. */
function dayOf(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The Monday that starts the local week a date is in, `YYYY-MM-DD`. */
function weekOf(date: Date): string {
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7))
  return dayOf(monday)
}

function emptyBucket(): Bucket {
  return {
    offersShown: 0,
    accepted: 0,
    dismissed: 0,
    notRule: 0,
    restated: 0,
    injected: 0,
    refused: 0,
    timeouts: 0,
    errors: 0,
    days: new Set<string>(),
  }
}

/**
 * The event log folded into weeks, newest first. An event without a readable
 * `ts` counts in `events` but in no week. A shadow `offer_shown` is not an
 * offer shown, and is not counted anywhere.
 */
export function weeklyStats(events: readonly EventLine[], now: Date): WeeklyStats {
  const buckets = new Map<string, Bucket>()
  const current = weekOf(now)
  // Offers the pane showed; only their accepted, dismissed and not-rule events
  // count, so a note offer never logs `offer_shown` and never adds a count.
  const shown = new Set<string>()

  for (const event of events) {
    if (typeof event.ts !== 'string') continue
    const time = Date.parse(event.ts)
    if (Number.isNaN(time)) continue
    const date = new Date(time)
    const week = weekOf(date)
    let bucket = buckets.get(week)
    if (!bucket) {
      bucket = emptyBucket()
      buckets.set(week, bucket)
    }
    bucket.days.add(dayOf(date))

    switch (event.type) {
      case 'offer_shown':
        if (event.shadow !== true) bucket.offersShown += 1
        if (typeof event.offerId === 'string') shown.add(event.offerId)
        break
      case 'offer_accepted':
        if (shown.has(event.offerId)) bucket.accepted += 1
        break
      case 'offer_dismissed':
        if (shown.has(event.offerId)) bucket.dismissed += 1
        break
      case 'offer_not_rule':
        if (shown.has(event.offerId)) bucket.notRule += 1
        break
      case 'rule_repeated':
        bucket.restated += 1
        break
      case 'rule_injected':
        if (Array.isArray(event.ruleIds)) bucket.injected += event.ruleIds.length
        break
      case 'rule_denied':
        bucket.refused += 1
        break
      case 'classify_timeout':
        bucket.timeouts += 1
        break
      case 'classify_error':
        bucket.errors += 1
        break
      default:
        break
    }
  }

  const weeks = [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([week, bucket]): WeekStats => {
      const { days, ...counts } = bucket
      const falsePerDay = days.size === 0 ? 0 : Math.round((bucket.notRule / days.size) * 10) / 10
      return { week, current: week === current, ...counts, falsePerDay }
    })

  return { weeks, events: events.length }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 1rem; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.45; }
  h1 { font-size: 1.3rem; margin: 0 0 .75rem; }
  .wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
  table { border-collapse: collapse; width: max-content; min-width: 100%; font-variant-numeric: tabular-nums; }
  caption { text-align: left; padding-bottom: .35rem; color: #666; }
  th, td { border: 1px solid #ccc; padding: .35rem .55rem; text-align: right; white-space: nowrap; }
  th { background: rgba(127, 127, 127, .12); font-weight: 600; }
  th:first-child, td:first-child { text-align: left; }
  tr.current td { font-weight: 600; }
  .note { max-width: 46rem; margin-top: .75rem; font-size: .85rem; color: #666; }
  .empty { margin-top: 1rem; }
`

/**
 * One self-contained page: inline CSS, no scripts, no outside fonts. A table
 * with a row per week, newest first, then a note on what each column counts.
 * Each count is a number, so no prompt text or key can be in it.
 */
export function renderStatsHtml(stats: WeeklyStats): string {
  const rows = stats.weeks
    .map(week => {
      const cells = [
        week.week + (week.current ? ' (this week)' : ''),
        week.offersShown,
        week.accepted,
        week.dismissed,
        week.notRule,
        week.falsePerDay.toFixed(1),
        week.restated,
        week.injected,
        week.refused,
        week.timeouts,
        week.errors,
      ]
      return `<tr${week.current ? ' class="current"' : ''}>${cells
        .map(cell => `<td>${escapeHtml(String(cell))}</td>`)
        .join('')}</tr>`
    })
    .join('\n')

  const body =
    stats.weeks.length === 0
      ? '<p class="empty">No events yet.</p>'
      : `<div class="wrap"><table>
<caption>One row per week, newest first. Weeks start on Monday, local time.</caption>
<thead><tr>
<th>Week of</th><th>Offers shown</th><th>Accepted</th><th>Dismissed</th><th>Not a rule</th><th>False offers a day</th><th>Restated</th><th>Rules injected</th><th>Rules refused</th><th>Classifier timeouts</th><th>Classifier errors</th>
</tr></thead>
<tbody>
${rows}
</tbody>
</table></div>
<p class="note">Offers shown counts offers the pane showed; an offer made in shadow mode is not counted. False offers a day is the offers marked not a rule divided by the days that week with an event. Restated counts rules the classifier saw repeated. Rules injected counts rule ids added to prompts; rules refused counts calls a hard rule blocked. Classifier timeouts and errors count calls that timed out or gave an answer that could not be read.</p>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CMem stats</title>
<style>${STYLE}</style>
</head>
<body>
<h1>CMem weekly stats</h1>
${body}
</body>
</html>
`
}

/** The report's file name for a day, `stats-<yyyymmdd>.html`. */
export function reportName(now: Date): string {
  return `stats-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.html`
}

/** The argv that opens `path` in the host platform's browser. */
export function openArgv(platform: string, path: string): string[] {
  if (platform === 'win32') return powershellArgv(`Start-Process ${psQuote(path)}`)
  if (platform === 'darwin') return ['open', path]
  return ['xdg-open', path]
}
