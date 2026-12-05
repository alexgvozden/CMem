import { expect, test } from 'claude-code/testing'

import { KEY_MASK, maskKeys, resolveKey } from '../src/key'

// Fake values only; no real key is ever used in a test.
const FAKE_ENV_KEY = 'sk-or-v1-fake-env-0000'
const FAKE_STORE_KEY = 'sk-or-v1-fake-store-1111'

test('the env var wins over the store', async () => {
  let calls = 0
  const runGet = async () => {
    calls++
    return { exitCode: 0, stdout: FAKE_STORE_KEY }
  }

  const fromEnv = await resolveKey({ OPENROUTER_API_KEY: FAKE_ENV_KEY }, runGet)
  expect(fromEnv).toEqual({ status: 'set', source: 'env', key: FAKE_ENV_KEY })
  expect(calls).toBe(0)

  const fromStore = await resolveKey({}, runGet)
  expect(fromStore).toEqual({ status: 'set', source: 'store', key: FAKE_STORE_KEY })
  expect(calls).toBe(1)
})

test('a missing key gives "not set" with no error', async () => {
  expect(await resolveKey({}, async () => ({ exitCode: 1, stdout: '' }))).toEqual({ status: 'not set' })
  expect(await resolveKey(undefined, async () => ({ exitCode: 0, stdout: '  \n' }))).toEqual({ status: 'not set' })
  expect(await resolveKey({}, async () => { throw new Error('timed out') })).toEqual({ status: 'not set' })
})

test('the masking function replaces sk-or- shapes in any text', () => {
  const text = `error: 401 for ${FAKE_STORE_KEY}; header Bearer ${FAKE_ENV_KEY}\n{"k":"sk-or-abc_DEF-9"}`
  const masked = maskKeys(text)
  expect(masked).toBe(`error: 401 for ${KEY_MASK}; header Bearer ${KEY_MASK}\n{"k":"${KEY_MASK}"}`)
  expect(masked.includes('fake')).toBe(false)
  expect(maskKeys('no key here')).toBe('no key here')
})
