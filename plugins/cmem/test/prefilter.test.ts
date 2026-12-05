import { expect, test } from 'claude-code/testing'

import { EVAL_PARAPHRASES, EVAL_SET } from './fixtures/eval-data'
import { passesPrefilter } from '../src/prefilter'

type PromptItem = { id: string; text: string; is_memory: boolean }

function loadPrompts(fixture: { prompts: PromptItem[] }): PromptItem[] {
  return fixture.prompts
}

test('slash commands are skipped', () => {
  expect(passesPrefilter('/help')).toBe(false)
  expect(passesPrefilter('  /cmem')).toBe(false)
})

test('meta prompts are skipped', () => {
  expect(passesPrefilter('always use pnpm here', { isMeta: true })).toBe(false)
})

test('every is_memory prompt passes the pre-filter and at least half of the others are filtered out', () => {
  const prompts = [...loadPrompts(EVAL_SET), ...loadPrompts(EVAL_PARAPHRASES)]
  const memories = prompts.filter((item) => item.is_memory)
  const others = prompts.filter((item) => !item.is_memory)

  for (const item of memories) {
    expect({ id: item.id, pass: passesPrefilter(item.text) }).toEqual({ id: item.id, pass: true })
  }

  const keptMemories = memories.filter((item) => passesPrefilter(item.text)).length
  const filteredOthers = others.filter((item) => !passesPrefilter(item.text)).length
  console.log(
    `pre-filter: ${keptMemories}/${memories.length} is_memory prompts kept; ${filteredOthers}/${others.length} is_memory=false prompts filtered out`,
  )

  expect(keptMemories).toBe(memories.length)
  expect(filteredOthers).toBeGreaterThanOrEqual(others.length / 2)
})
