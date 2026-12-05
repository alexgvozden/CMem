/**
 * Builds the store's `FileSystem` from the mod API's `$.fs` and `$.process.run`.
 * `$.fs` has read, write and exists but no rename, so a rename runs
 * `Move-Item` through Windows PowerShell or `mv` elsewhere. The paths are passed
 * as separate argv entries, never joined into a shell string.
 */

import type { FileSystem } from './store'

/** The part of the mod's `$.fs` the store needs. */
export type ModFs = {
  read: (path: string) => Promise<string>
  write: (path: string, text: string) => Promise<void>
  exists: (path: string) => Promise<boolean>
}

/** What `$.process.run` answers. */
export type RunResult = { exitCode: number; stdout: string; stderr?: string }

/** The part of the mod's `$.process` the adapter needs. */
export type ModProcess = {
  run: (argv: readonly string[], init?: { timeoutMs?: number }) => Promise<RunResult>
}

const WINDOWS_RENAME = 'Move-Item -LiteralPath $args[0] -Destination $args[1] -Force'

/** The host platform, read defensively because the mod runtime is not always Node. */
export function currentPlatform(): string {
  try {
    const proc = (globalThis as { process?: { platform?: string; env?: Record<string, string | undefined> } }).process
    if (proc?.platform) return proc.platform
    if (proc?.env?.OS === 'Windows_NT') return 'win32'
  } catch {
    // Fall through to the POSIX form.
  }
  return 'linux'
}

/** The argv for a rename on `platform`: PowerShell's Move-Item or `mv -f`. */
export function renameArgv(platform: string, from: string, to: string): string[] {
  if (platform === 'win32') return ['powershell', '-NoProfile', '-Command', WINDOWS_RENAME, from, to]
  return ['mv', '-f', from, to]
}

/** Wraps the mod's file system and process so the store can rename atomically. */
export function modFileSystem(fs: ModFs, process: ModProcess, platform = currentPlatform()): FileSystem {
  return {
    read: (path) => fs.read(path),
    write: (path, text) => fs.write(path, text),
    exists: (path) => fs.exists(path),
    async rename(from, to) {
      const result = await process.run(renameArgv(platform, from, to))
      if (result.exitCode !== 0) {
        const detail = (result.stderr ?? result.stdout ?? '').trim()
        throw new Error(`rename ${from} -> ${to} exited ${result.exitCode}${detail ? `: ${detail}` : ''}`)
      }
    },
  }
}
