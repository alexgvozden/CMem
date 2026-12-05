import type { Register } from 'claude-code'

import { KEY_TIMEOUT_MS, resolveKey } from '../src/key'
import type { KeyState } from '../src/key'
import type { CMemStatus } from '../types'

/** The store folder, shown as `~/.claude/cmem/` until the real home path is known. */
const STORE = '.claude/cmem/'

/**
 * The home folder, when the runtime exposes it. The mod runtime is not Node in
 * every host, so this reads `globalThis.process` defensively and falls back to
 * the `~` form rather than guessing a path.
 */
function homeDir(): string | undefined {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    const home = proc?.env?.HOME || proc?.env?.USERPROFILE
    return home ? home.replace(/\\/g, '/') : undefined
  } catch {
    return undefined
  }
}

/** The environment, when the runtime exposes it; read defensively like `homeDir`. */
function hostEnv(): Record<string, string | undefined> | undefined {
  try {
    return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  } catch {
    return undefined
  }
}

/** The key, looked up once per session and kept in memory only. */
let keyState: Promise<KeyState> | undefined

type Run = (
  argv: readonly string[],
  init?: { timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: string; stderr?: string }>

/** True when the result says the command itself was not found. */
function commandNotFound(result: { exitCode: number; stderr?: string }): boolean {
  if (result.exitCode === 127 || result.exitCode === 9009) return true
  if (result.exitCode === 0) return false
  return /not recognized|command not found|is not recognized|no such file|not found/i.test(result.stderr ?? '')
}

/**
 * Runs `cmem-key.ps1 get` with a 5 s timeout: Windows PowerShell first, then
 * pwsh where `powershell` cannot start (macOS, Linux) or is not installed.
 */
function storeRunner(run: Run, root: string) {
  const script = `${root.replace(/\\/g, '/')}/scripts/cmem-key.ps1`
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'get']

  return async () => {
    try {
      const result = await run(['powershell', ...args], { timeoutMs: KEY_TIMEOUT_MS })
      if (!commandNotFound(result)) return result
    } catch {
      // The process could not start at all; try pwsh.
    }
    return await run(['pwsh', ...args], { timeoutMs: KEY_TIMEOUT_MS })
  }
}

function key(run: Run, root: string): Promise<KeyState> {
  keyState ??= resolveKey(hostEnv(), storeRunner(run, root))
  return keyState
}

function status(): CMemStatus {
  const home = homeDir()
  const storeDir = home ? `${home}/${STORE}` : `~/${STORE}`

  return { loaded: true, storeDir }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'cmem-status',
      description: 'Show CMem status and where its rule store lives',
    })

    return next(e)
  })

  on('command.run', { command: 'cmem-status' }, async $ => {
    const s = status()
    const k = await key((argv, init) => $.process.run(argv, init), $.plugin.root)

    return { text: `CMem loaded. Store folder: ${s.storeDir}\n${k.status === 'set' ? 'key set' : 'key not set'}` }
  })
}
