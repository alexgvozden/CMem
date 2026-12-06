import { expect, test } from 'claude-code/testing'

import { INSTRUCTIONS_MAX_CHARS, importsOf, readInstructions } from '../src/instructions'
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

test('no instructions files read as empty', async () => {
  const read = await readInstructions(memFs({}), { home: HOME, projectDir: PROJECT })
  expect(read.text).toBe('')
  expect(read.files).toEqual([])
})
