import type { Register } from 'claude-code'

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

  on('command.run', { command: 'cmem-status' }, async () => {
    const s = status()

    return { text: `CMem loaded. Store folder: ${s.storeDir}` }
  })
}
