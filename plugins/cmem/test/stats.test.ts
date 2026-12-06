import { expect, test } from 'claude-code/testing'

import { parseEvents } from '../src/events'
import { powershellArgv } from '../src/mod-fs'
import { openArgv, renderStatsHtml, weeklyStats } from '../src/stats'
import { register } from '../hooks/register'

/** A fixed two-week log: a shadow offer, a bad line and an `sk-or-` string. */
const LOG = [
  '{"ts":"2026-11-24T09:00:00","type":"offer_shown","offerId":"o-1"}',
  '{"ts":"2026-11-24T09:01:00","type":"offer_shown","shadow":true,"offerId":"o-1","kind":"new"}',
  '{"ts":"2026-11-24T09:02:00","type":"offer_accepted","offerId":"o-1","ruleId":"r-1"}',
  '{"ts":"2026-11-24T09:03:00","type":"offer_dismissed","offerId":"o-2"}',
  '{"ts":"2026-11-24T09:04:00","type":"offer_not_rule","offerId":"o-3"}',
  '{"ts":"2026-11-24T09:05:00","type":"rule_repeated","ruleId":"r-1"}',
  '{"ts":"2026-11-24T09:06:00","type":"rule_injected","ruleIds":["r-1","r-2"]}',
  '{"ts":"2026-11-24T09:07:00","type":"rule_denied","ruleId":"r-2"}',
  '{"ts":"2026-11-24T09:08:00","type":"classify_timeout"}',
  '{"ts":"2026-11-24T09:09:00","type":"classify_error","reason":"bad_json"}',
  '{"ts":"2026-11-30T10:00:00","type":"offer_shown","offerId":"o-4"}',
  '{"ts":"2026-11-30T10:01:00","type":"offer_not_rule","offerId":"o-5"}',
  '{"ts":"2026-12-01T10:00:00","type":"rule_injected","ruleIds":["r-1"]}',
  '{"ts":"2026-12-01T10:01:00","type":"classify_error","reason":"bad answer sk-or-v1-abc123"}',
  '{"ts":"2026-12-02T10:00:00","type":"offer_shown","offerId":"o-6"}',
  '{"ts":"2026-12-02T10:01:00","type":"offer_not_rule","offerId":"o-7"}',
  '{not json',
].join('\n')

const NOW = new Date(2026, 11, 6, 12, 0, 0)

test('parseEvents skips the bad line and masks an sk-or- string', () => {
  const events = parseEvents(LOG)
  expect(events).toHaveLength(16)
  expect(JSON.stringify(events)).not.toContain('sk-or-v1-')
  const reasons = events.flatMap(event => (event.type === 'classify_error' && event.reason ? [event.reason] : []))
  expect(reasons).toContain('bad answer sk-or-****')
})

test('weeklyStats counts each week exactly, shadow and unshown offers apart', () => {
  const stats = weeklyStats(parseEvents(LOG), NOW)
  expect(stats.events).toBe(16)
  expect(stats.weeks).toEqual([
    {
      week: '2026-11-30',
      current: true,
      offersShown: 2,
      accepted: 0,
      dismissed: 0,
      notRule: 0,
      falsePerDay: 0,
      restated: 0,
      injected: 1,
      refused: 0,
      timeouts: 0,
      errors: 1,
    },
    {
      week: '2026-11-23',
      current: false,
      offersShown: 1,
      accepted: 1,
      dismissed: 0,
      notRule: 0,
      falsePerDay: 0,
      restated: 1,
      injected: 2,
      refused: 1,
      timeouts: 1,
      errors: 1,
    },
  ])
})

test('weeklyStats counts an offer accepted without an offer_shown only when it was shown', () => {
  const events = parseEvents(
    [
      '{"ts":"2026-12-01T10:00:00","type":"offer_accepted","offerId":"note-1","ruleId":"r-1"}',
      '{"ts":"2026-12-01T10:01:00","type":"offer_dismissed","offerId":"note-2"}',
      '{"ts":"2026-12-01T10:02:00","type":"offer_not_rule","offerId":"note-3"}',
      '{"ts":"2026-12-01T10:03:00","type":"offer_shown","offerId":"pane-1"}',
      '{"ts":"2026-12-01T10:04:00","type":"offer_accepted","offerId":"pane-1","ruleId":"r-2"}',
    ].join('\n'),
  )
  const [week] = weeklyStats(events, NOW).weeks

  expect(week?.offersShown).toBe(1)
  expect(week?.accepted).toBe(1)
  expect(week?.dismissed).toBe(0)
  expect(week?.notRule).toBe(0)
})

test('renderStatsHtml carries the counts and no key or text', () => {
  const html = renderStatsHtml(weeklyStats(parseEvents(LOG), NOW))
  expect(html).toContain('2026-11-30 (this week)')
  expect(html).toContain('2026-11-23')
  expect(html).toContain('<td>0.0</td>')
  expect(html).toContain('<td>2</td>')
  expect(html).not.toContain('sk-or')
  expect(html).not.toContain('bad answer')
  expect(html).not.toContain('<script')
})

test('an empty log still renders a page that says so', () => {
  const stats = weeklyStats([], NOW)
  expect(stats.weeks).toEqual([])
  expect(renderStatsHtml(stats)).toContain('No events yet.')
  expect(openArgv('win32', "C:/a b/it's.html")).toEqual(powershellArgv(`Start-Process 'C:/a b/it''s.html'`))
  expect(openArgv('darwin', 'r.html')).toEqual(['open', 'r.html'])
  expect(openArgv('linux', 'r.html')).toEqual(['xdg-open', 'r.html'])
})

test('/cmem-stats writes the report under reports/ and opens it', async () => {
  type Handler = ($: unknown, e: unknown, next?: unknown) => Promise<unknown>
  const handlers: { event: string; options?: Record<string, unknown>; handler: Handler }[] = []
  // The real `on` answers a promise the hook chains `.catch` on; this one does too.
  const on = (event: string, first: unknown, second?: unknown): Promise<void> => {
    const options = typeof first === 'function' ? undefined : (first as Record<string, unknown>)
    const handler = (typeof first === 'function' ? first : second) as Handler
    handlers.push({ event, ...(options === undefined ? {} : { options }), handler })
    return Promise.resolve()
  }
  register(on as never)

  const entry = handlers.find(h => h.event === 'command.run' && h.options?.command === 'cmem-stats')
  expect(entry).toBeDefined()

  const files = new Map<string, string>()
  const norm = (path: string): string => path.replace(/\\/g, '/')
  const runs: string[][] = []
  const $ = {
    fs: {
      read: async (path: string) => {
        const text = files.get(norm(path))
        if (text === undefined) throw new Error(`missing ${path}`)
        return text
      },
      write: async (path: string, text: string) => {
        files.set(norm(path), text)
      },
      exists: async (path: string) => files.has(norm(path)),
    },
    process: {
      run: async (argv: readonly string[]) => {
        runs.push([...argv])
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    plugin: { root: 'C:/plugin' },
    // A home folder, so the report path is known on any test host.
    env: { get: async (name: string) => (name === 'HOME' ? 'C:/home' : undefined) },
  }

  const result = (await entry!.handler($, {})) as { text: string }
  expect(result.text).toContain('CMem stats: ')
  expect(result.text).toContain('no events yet')

  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const name = `stats-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.html`
  const path = [...files.keys()].find(file => file.endsWith(`/.claude/cmem/reports/${name}`))
  expect(path).toBeDefined()
  expect(files.get(path!)).toContain('No events yet.')
  expect(runs).toHaveLength(1)
  // The platform comes from the test host, so the argv is one of the three.
  const opens = ['win32', 'darwin', 'linux'].map(platform => JSON.stringify(openArgv(platform, path!)))
  expect(opens).toContain(JSON.stringify(runs[0]))
})
