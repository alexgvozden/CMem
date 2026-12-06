import { expect, test } from 'claude-code/testing'

import {
  IMPORT_MAX_BYTES,
  INSTRUCTIONS_MAX_CHARS,
  MISSING_STAMP,
  importsOf,
  readInstructions,
  stampFromListing,
} from '../src/instructions'
import type { InstructionsFs } from '../src/instructions'

const HOME = '/home/user'
const PROJECT = '/work/app'

function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

/** A temporary home in memory: no real file is read. */
function memFs(files: Record<string, string>): InstructionsFs {
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]))
  return {
    read: async path => {
      const text = map.get(norm(path))
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    exists: async path => map.has(norm(path)),
  }
}

test('imports are followed: relative to the file, and ~ for the home', async () => {
  const fs = memFs({
    [`${HOME}/.claude/CLAUDE.md`]: 'Global rules.\n@rules/style.md\n',
    [`${HOME}/.claude/rules/style.md`]: 'Write short sentences.\n@~/shared/team.md',
    [`${HOME}/shared/team.md`]: 'Team rule.',
    [`${PROJECT}/CLAUDE.md`]: 'Project rules.\n@./docs/more.md',
    [`${PROJECT}/docs/more.md`]: 'More project rules.',
  })
  const read = await readInstructions(fs, { home: HOME, projectDir: PROJECT })
  expect(read.text.indexOf('Project rules.')).toBe(0)
  for (const part of ['More project rules.', 'Global rules.', 'Write short sentences.', 'Team rule.']) {
    expect(read.text).toContain(part)
  }
  expect(read.text.indexOf('More project rules.')).toBeLessThan(read.text.indexOf('Global rules.'))
})

test('an @ in a code span or a fence is not an import', () => {
  expect(importsOf('Run `npm i @types/node` first.\n```\n@inside.md\n```\n@real.md')).toEqual(['real.md'])
})

test('imports stop after three levels', async () => {
  const fs = memFs({
    [`${HOME}/.claude/CLAUDE.md`]: 'L0\n@one.md',
    [`${HOME}/.claude/one.md`]: 'L1\n@two.md',
    [`${HOME}/.claude/two.md`]: 'L2\n@three.md',
    [`${HOME}/.claude/three.md`]: 'L3\n@four.md',
    [`${HOME}/.claude/four.md`]: 'L4',
  })
  const read = await readInstructions(fs, { home: HOME })
  expect(read.text).toContain('L3')
  expect(read.text).not.toContain('L4')
})

test('a loop reads each file once, and a missing import is skipped', async () => {
  const fs = memFs({
    [`${HOME}/.claude/CLAUDE.md`]: 'Top\n@a.md\n@missing.md',
    [`${HOME}/.claude/a.md`]: 'A\n@b.md',
    [`${HOME}/.claude/b.md`]: 'B\n@a.md\n@CLAUDE.md',
  })
  const read = await readInstructions(fs, { home: HOME })
  expect(read.files.length).toBe(3)
  expect(read.text.split('Top').length).toBe(2)
  expect(read.text.split('\nA\n').length + read.text.split('A\n@b.md').length).toBeGreaterThan(1)
})

test('the text is capped at 40,000 characters, the project file kept first', async () => {
  const fs = memFs({
    [`${PROJECT}/CLAUDE.md`]: `PROJECT ${'p'.repeat(30_000)}`,
    [`${HOME}/.claude/CLAUDE.md`]: `GLOBAL ${'g'.repeat(30_000)}`,
  })
  const read = await readInstructions(fs, { home: HOME, projectDir: PROJECT })
  expect(read.text.length).toBe(INSTRUCTIONS_MAX_CHARS)
  expect(read.text.startsWith('PROJECT')).toBe(true)
})

test('an absolute .md import under the home folder is followed, as the global setup does', async () => {
  const home = 'C:/Users/someone'
  const fs = memFs({
    [`${home}/.claude/CLAUDE.md`]: `@${home}/Code/Rules/rules/CLAUDE.global.md\n`,
    [`${home}/Code/Rules/rules/CLAUDE.global.md`]: 'Global rule from the import.',
  })
  const read = await readInstructions(fs, { home })
  expect(read.text).toContain('Global rule from the import.')
  expect(read.files.length).toBe(2)
})

test('imports are limited: .md only, inside home or the project, at most 100 KB', async () => {
  const sizes = new Map<string, number>([[`${HOME}/.claude/big.md`, IMPORT_MAX_BYTES + 1]])
  const base = memFs({
    [`${HOME}/.claude/CLAUDE.md`]: 'Top\n@notes.txt\n@/etc/outside.md\n@big.md\n@big2.md\n@ok.MD',
    [`${HOME}/.claude/notes.txt`]: 'TXT',
    ['/etc/outside.md']: 'OUTSIDE',
    [`${HOME}/.claude/big.md`]: 'BIG',
    [`${HOME}/.claude/big2.md`]: `BIG2 ${'x'.repeat(IMPORT_MAX_BYTES)}`,
    [`${HOME}/.claude/ok.MD`]: 'OK',
    [`${PROJECT}/CLAUDE.md`]: 'Project\n@../other/out.md\n@docs/in.md',
    ['/work/other/out.md']: 'OTHER',
    [`${PROJECT}/docs/in.md`]: 'IN',
  })
  const read: string[] = []
  const fs: InstructionsFs = {
    ...base,
    read: async path => {
      read.push(path)
      return base.read(path)
    },
    size: async path => sizes.get(path),
  }
  const got = await readInstructions(fs, { home: HOME, projectDir: PROJECT })
  for (const part of ['Top', 'OK', 'Project', 'IN']) expect(got.text).toContain(part)
  for (const part of ['TXT', 'OUTSIDE', 'BIG', 'OTHER']) expect(got.text).not.toContain(part)
  // The size is checked before the read: the big file is never read.
  expect(read.includes(`${HOME}/.claude/big.md`)).toBe(false)
})

test('keys in the instructions are masked', async () => {
  const fs = memFs({ [`${HOME}/.claude/CLAUDE.md`]: `Key: sk-or-v1-${'a'.repeat(40)}` })
  const read = await readInstructions(fs, { home: HOME })
  expect(read.text).toBe('Key: sk-or-****')
  expect(read.files[0]?.text).toBe('Key: sk-or-****')
})

test('a missing import is listed so it can be watched', async () => {
  const fs = memFs({ [`${HOME}/.claude/CLAUDE.md`]: 'Top\n@later.md' })
  const read = await readInstructions(fs, { home: HOME })
  expect(read.missing).toEqual([`${HOME}/.claude/later.md`])
})

test('stamps: a file not listed is missing, and names match without case on Windows', () => {
  const entries = [{ name: 'CLAUDE.md', mtimeMs: 5, size: 9 }]
  expect(stampFromListing(entries, 'later.md', 'linux')).toBe(MISSING_STAMP)
  expect(stampFromListing(entries, 'claude.md', 'win32')).toBe('5:9')
  expect(stampFromListing(entries, 'claude.md', 'linux')).toBe(MISSING_STAMP)
  expect(stampFromListing(entries, 'CLAUDE.md', 'linux')).toBe('5:9')
})

test('no instructions files read as empty', async () => {
  const read = await readInstructions(memFs({}), { home: HOME, projectDir: PROJECT })
  expect(read.text).toBe('')
  expect(read.files).toEqual([])
})
