/**
 * replay.ts - step 6.2's replay of the failed-rule cases, and the check over
 * rules that came from auto-memory notes.
 *
 * Runs outside a session, with plain Node and the global fetch:
 *   node --experimental-strip-types scripts/replay.ts --cases <path> [--out <file.html>] [--json <file>]
 *   node --experimental-strip-types scripts/replay.ts --migrated [--limit n] [--cap usd] [--only-failed] [--reprocess]
 *
 * `--cases` is local only: it builds an in-memory store per case and runs the
 * real guard and match paths. `--migrated` asks the picked classifier for one
 * action per rule and keeps every raw answer under ~/.claude/cmem/replay/raw/,
 * so a rerun never pays for a rule it already answered. The key is held in
 * memory only and every message goes through maskKeys.
 *
 * The logic is in `src/replay-core.ts`; this file adds the key, the real file
 * system and the command line.
 */

import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { KEY_ENV, maskKeys } from '../src/key.ts'
import { storeRoot } from '../src/paths.ts'
import { casesHtml, parseFlags, runCases, runMigrated } from '../src/replay-core.ts'
import type { ReplayCase, ReplayFs } from '../src/replay-core.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** The real file system, with a folder listing and parent folders made on write. */
function nodeReplayFs(): ReplayFs {
  return {
    read: (file) => fs.readFile(file, 'utf8'),
    async write(file, text) {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, text, 'utf8')
    },
    async exists(file) {
      try {
        await fs.access(file)
        return true
      } catch {
        return false
      }
    },
    rename: (from, to) => fs.rename(from, to),
    async list(dir) {
      try {
        const names = await fs.readdir(dir)
        return names.map((name) => `${dir.replace(/\\/g, '/').replace(/\/+$/, '')}/${name}`)
      } catch {
        return []
      }
    },
  }
}

/** The key from the environment or CMem's own OS key store; never printed. */
function readKey(): string {
  const fromEnv = process.env[KEY_ENV]?.trim()
  if (fromEnv) return fromEnv

  const script = path.join(HERE, 'cmem-key.ps1')
  const attempts: { cmd: string; args: string[] }[] = [
    { cmd: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'get'] },
    { cmd: 'pwsh', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'get'] },
  ]
  for (const attempt of attempts) {
    try {
      const out = execFileSync(attempt.cmd, attempt.args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
      const key = out.trim()
      if (key) return key
      return ''
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') continue
      return ''
    }
  }
  return ''
}

function usage(): void {
  console.error(
    'usage: replay.ts --cases <path> [--out <file.html>] [--json <file>] | --migrated [--limit n] [--cap usd] [--only-failed] [--reprocess]',
  )
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2))

  if (flags.migrated) {
    const summary = await runMigrated({
      root: storeRoot(os.homedir()),
      fs: nodeReplayFs(),
      flags,
      readKey,
      log: (line) => console.log(line),
    })
    process.exitCode = summary.allPassed ? 0 : 1
    return
  }

  const casesPath = typeof flags.cases === 'string' ? flags.cases : ''
  if (casesPath.length === 0) {
    usage()
    process.exitCode = 2
    return
  }

  const document = JSON.parse(await fs.readFile(casesPath, 'utf8')) as { cases?: unknown }
  if (!Array.isArray(document.cases)) throw new Error(`${casesPath} has no cases array`)
  const results = await runCases(document.cases as ReplayCase[], { log: (line) => console.log(line) })
  const passed = results.filter((result) => result.pass).length
  console.log(`replay: ${passed}/${results.length} passed`)

  if (typeof flags.out === 'string' && flags.out.length > 0) {
    const out = path.resolve(flags.out)
    await fs.mkdir(path.dirname(out), { recursive: true })
    await fs.writeFile(out, casesHtml(results), 'utf8')
    console.log(`replay: wrote ${out}`)
  }
  if (typeof flags.json === 'string' && flags.json.length > 0) {
    const target = path.resolve(flags.json)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(
      target,
      `${JSON.stringify({ generatedAt: new Date().toISOString(), total: results.length, passed, cases: results }, null, 2)}\n`,
      'utf8',
    )
    console.log(`replay: wrote ${target}`)
  }

  process.exitCode = passed === results.length ? 0 : 1
}

/** Run only when invoked as a script, so a test can import the functions. */
const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  main().catch((error) => {
    console.error(maskKeys(String((error as Error)?.message ?? error)))
    process.exitCode = 1
  })
}
