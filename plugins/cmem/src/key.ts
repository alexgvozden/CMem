/**
 * The OpenRouter key: found in the environment or the OS store, kept in memory
 * only, never shown. `cmem-key.ps1 get` is the only thing that reads the store.
 */

/** What running `cmem-key.ps1 get` gave back: its exit code and standard output. */
export type KeyGetResult = { exitCode: number; stdout: string }

/** Runs `cmem-key.ps1 get` once; in the hook this is `$.process.run` with a 5 s timeout. */
export type KeyRunner = () => Promise<KeyGetResult>

/** The key and where it came from, or "not set". Never logged or shown. */
export type KeyState =
  | { status: 'set'; source: 'env' | 'store'; key: string }
  | { status: 'not set' }

/** The environment variable that wins over the store. */
export const KEY_ENV = 'OPENROUTER_API_KEY'

/** How long `cmem-key.ps1 get` may run, in milliseconds. */
export const KEY_TIMEOUT_MS = 5000

const NOT_SET: KeyState = { status: 'not set' }

/**
 * The env var `OPENROUTER_API_KEY` wins. Otherwise the runner is called once;
 * a missing key, a non-zero exit, empty output or a runner that throws all give
 * "not set", with no error raised.
 */
export async function resolveKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
  runGet: KeyRunner,
): Promise<KeyState> {
  const fromEnv = env?.[KEY_ENV]?.trim()
  if (fromEnv) return { status: 'set', source: 'env', key: fromEnv }

  try {
    const r = await runGet()
    const key = r.exitCode === 0 ? r.stdout.trim() : ''
    return key ? { status: 'set', source: 'store', key } : NOT_SET
  } catch {
    return NOT_SET
  }
}

/** What a masked key reads as. */
export const KEY_MASK = 'sk-or-****'

const KEY_SHAPE = /sk-or-[A-Za-z0-9_\-]+/g

/** Replaces every `sk-or-…` shape in the text with a mask. */
export function maskKeys(text: string): string {
  return text.replace(KEY_SHAPE, KEY_MASK)
}
