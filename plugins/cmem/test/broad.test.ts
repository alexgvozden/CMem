import { expect, test } from 'claude-code/testing'

import {
  BROAD_WORDS,
  broadKeptPath,
  broadRules,
  injectedCounts,
  isBroadWord,
  keepBroadWord,
  parseWords,
  phrasesWith,
  readBroadKept,
} from '../src/broad'
import type { BroadEvent } from '../src/broad'
import { storeRoot } from '../src/paths'
import type { FileSystem } from '../src/store'
import type { Rule } from '../types'

// Step 8.24: demo rules only.

const ROOT = storeRoot('/home/user')
const NOW = new Date('2026-12-08T12:00:00Z')

function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

function memFs(files: Map<string, string>): FileSystem {
  return {
    read: async path => {
      const text = files.get(norm(path))
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    write: async (path, text) => {
      files.set(norm(path), text)
    },
    exists: async path => files.has(norm(path)),
    rename: async (from, to) => {
      const text = files.get(norm(from))
      if (text === undefined) throw new Error(`ENOENT: ${from}`)
      files.delete(norm(from))
      files.set(norm(to), text)
    },
  }
}

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'r-1',
    scope: 'user',
    text: 'Demo rule.',
    hard: false,
    source: 'manual',
    supersedes: null,
    status: 'active',
    created: '2026-12-01T00:00:00Z',
    updated: '2026-12-01T00:00:00Z',
    stats: { injected: 0, denied: 0, lastFired: null },
    ...over,
  }
}

/** `count` rule_injected events for `word`, `daysAgo` days before NOW. */
function injected(word: string, count: number, daysAgo = 1): BroadEvent[] {
  const ts = new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString()
  return Array.from({ length: count }, () => ({ type: 'rule_injected', ts, words: [word] }))
}

test('the fixed list holds the common words', () => {
  for (const word of ['run', 'test', 'tests', 'prompt', 'design', 'ui', 'notification', 'report', 'key', 'link', 'chat',
    'verify', 'decision', 'spec', 'research', 'planning', 'plan', 'build', 'check', 'fix', 'file', 'page', 'review']) {
    expect(BROAD_WORDS).toContain(word)
  }
  const none = new Map<string, number>()
  expect(isBroadWord('Plan', none)).toBe(true)
  expect(isBroadWord('lint', none)).toBe(false)
  // A phrase is never broad, even with a listed word in it.
  expect(isBroadWord('release plan', none)).toBe(false)
})

test('a word is broad at ten rule_injected events in fourteen days, not nine, not older ones', () => {
  const events: BroadEvent[] = [
    ...injected('widget', 10),
    ...injected('gadget', 9),
    ...injected('gizmo', 5, 2),
    ...injected('gizmo', 5, 20),
    { type: 'rule_edited', ts: NOW.toISOString(), words: ['gadget'] },
    // One event names a word once, however often it repeats.
    { type: 'rule_injected', ts: NOW.toISOString(), words: ['gadget', 'Gadget'] },
  ]
  const counts = injectedCounts(events, NOW)
  expect(counts.get('widget')).toBe(10)
  expect(counts.get('gadget')).toBe(10)
  expect(counts.get('gizmo')).toBe(5)
  expect(isBroadWord('widget', counts)).toBe(true)
  expect(isBroadWord('gizmo', counts)).toBe(false)
  expect(injectedCounts(injected('gadget', 9), NOW).get('gadget')).toBe(9)
  expect(isBroadWord('gadget', injectedCounts(injected('gadget', 9), NOW))).toBe(false)
})

test('broadRules lists active rules with a broad word, with phrases from the text and do-instead', () => {
  const rules = [
    rule({ id: 'r-1', text: 'Write the release plan in a table.', when: { words: ['plan', 'table'] } }),
    rule({ id: 'r-2', text: 'Keep lint quiet.', when: { words: ['lint'] } }),
    rule({ id: 'r-3', text: 'Old one about the plan.', status: 'retired', when: { words: ['plan'] } }),
    rule({ id: 'r-4', text: 'Do not skip a build.', instead: 'Run the nightly build first.', when: { words: ['build'] } }),
  ]
  const list = broadRules(rules, [], {}, NOW)
  expect(list.map(item => item.id)).toEqual(['r-1', 'r-4'])
  expect(list[0]).toEqual({
    id: 'r-1',
    text: 'Write the release plan in a table.',
    words: ['plan', 'table'],
    broad: ['plan'],
    suggestions: [{ label: 'release plan', words: ['release plan', 'table'] }],
  })
  // "a build" has a stopword before it; the do-instead gives "nightly build".
  expect(list[1]?.suggestions).toEqual([{ label: 'nightly build', words: ['nightly build'] }])
})

test('phrases: two words side by side, no stopword, at most three suggestions', () => {
  expect(phrasesWith('Check the design review, then the review notes.', 'review')).toEqual(['design review', 'review notes'])
  expect(phrasesWith('A test. Smoke test', 'test')).toEqual(['Smoke test'])
  const many = rule({
    text: 'unit test, smoke test, load test and fuzz test',
    when: { words: ['test'] },
  })
  const [item] = broadRules([many], [], {}, NOW)
  expect(item?.suggestions.map(s => s.label)).toEqual(['unit test', 'smoke test', 'load test'])
})

test('no phrase: the other words without the broad one; only a broad word: no suggestion', () => {
  const rules = [
    rule({ id: 'r-1', text: 'Mind the fix.', when: { words: ['fix', 'hotfix'] } }),
    rule({ id: 'r-2', text: 'Mind the fix.', when: { words: ['fix'] } }),
  ]
  const [withOthers, alone] = broadRules(rules, [], {}, NOW)
  expect(withOthers?.suggestions).toEqual([{ label: 'hotfix', words: ['hotfix'] }])
  expect(alone?.id).toBe('r-2')
  expect(alone?.suggestions).toEqual([])
})

test('a kept word is not listed; the kept file is read, written and survives a bad file', async () => {
  const files = new Map<string, string>()
  const fs = memFs(files)
  expect(await readBroadKept(fs, ROOT)).toEqual({})

  await keepBroadWord(fs, ROOT, 'r-1', 'Plan')
  await keepBroadWord(fs, ROOT, 'r-1', 'plan')
  expect(JSON.parse(files.get(norm(broadKeptPath(ROOT))) ?? '{}')).toEqual({ 'r-1': ['plan'] })
  expect([...files.keys()].filter(path => path.includes('.tmp-'))).toEqual([])

  const kept = await readBroadKept(fs, ROOT)
  const rules = [
    rule({ id: 'r-1', text: 'Write the release plan.', when: { words: ['plan'] } }),
    rule({ id: 'r-2', text: 'Write the release plan.', when: { words: ['plan'] } }),
  ]
  expect(broadRules(rules, [], kept, NOW).map(item => item.id)).toEqual(['r-2'])

  files.set(norm(broadKeptPath(ROOT)), 'not json')
  expect(await readBroadKept(fs, ROOT)).toEqual({})
})

test('typed words: comma-separated, trimmed, no blanks or repeats', () => {
  expect(parseWords(' release plan, table ,, Table,')).toEqual(['release plan', 'table'])
  expect(parseWords(' , ')).toEqual([])
})
