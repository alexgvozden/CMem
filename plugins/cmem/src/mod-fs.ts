/**
 * Builds the store's `FileSystem` from the mod API's `$.fs` and `$.process.run`.
 * `$.fs` has read, write and exists but no rename, so a rename runs
 * `Move-Item` through Windows PowerShell or `mv` elsewhere. On POSIX the paths
 * are separate argv entries; on Windows they are single-quoted literals in a
 * script passed as `-EncodedCommand`, so no path is ever parsed as code.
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

/**
 * A PowerShell single-quoted literal. PowerShell reads `'` and the curly
 * quotes U+2018 to U+201B alike as single quotes, so each is doubled; inside
 * single quotes nothing else (`$`, backtick, `;`) is special, so the text is
 * never run as code.
 */
export function psQuote(text: string): string {
  return `'${text.replace(/['‘’‚‛]/g, '$&$&')}'`
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Base64 of the script as UTF-16LE, the form `-EncodedCommand` takes. */
export function encodeCommand(script: string): string {
  const bytes: number[] = []
  for (let i = 0; i < script.length; i++) {
    const unit = script.charCodeAt(i)
    bytes.push(unit & 0xff, unit >> 8)
  }
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
    out += BASE64[(n >> 18) & 63]
    out += BASE64[(n >> 12) & 63]
    out += b === undefined ? '=' : BASE64[(n >> 6) & 63]
    out += c === undefined ? '=' : BASE64[n & 63]
  }
  return out
}

/**
 * The argv that runs one PowerShell script with no profile and no prompt.
 * The script goes as `-EncodedCommand`, so nothing after it is joined into the
 * command text; any path in it must already be a `psQuote` literal.
 */
export function powershellArgv(script: string): string[] {
  return ['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(`$ErrorActionPreference = 'Stop'; ${script}`)]
}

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

/**
 * The host platform from what the mod API's `$.env` reads, for the mod runtime,
 * which has no `process` (a live Windows session read `linux` from
 * `currentPlatform`). `OS` is `Windows_NT` on every Windows; failing that, a
 * home folder with a drive letter is Windows and one under `/Users/` is macOS.
 */
export function platformFrom(env: { os?: string; home?: string }): string {
  if (env.os === 'Windows_NT' || /^[A-Za-z]:[\\/]/.test(env.home ?? '')) return 'win32'
  if ((env.home ?? '').startsWith('/Users/')) return 'darwin'
  return 'linux'
}

/** The argv for a rename on `platform`: PowerShell's Move-Item with quoted literals, or `mv -f --`. */
export function renameArgv(platform: string, from: string, to: string): string[] {
  if (platform === 'win32') {
    return powershellArgv(`Move-Item -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)} -Force`)
  }
  return ['mv', '-f', '--', from, to]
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
