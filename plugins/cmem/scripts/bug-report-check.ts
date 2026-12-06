/**
 * bug-report-check.ts - step 8.18's sample check: 20 demo prompts (10 bug
 * reports or requests, 10 rules) through the live classifier request on the
 * picked models. Paid; stops before the spend would pass the cap.
 *
 *   node --experimental-strip-types scripts/bug-report-check.ts [--src <dir>] [--cap usd] [--out <file.json>]
 *
 * `--src` is a folder holding another `or-request.ts` (for example the one
 * before step 8.18, for a baseline). The key comes from the environment or
 * CMem's own key store, is held in memory only and is never printed. Results
 * go to `--out` (default: the system temp folder), never to the repository.
 */

import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { KEY_ENV, maskKeys } from '../src/key.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

/** Demo prompts only: no real names, paths or rule texts. */
export const SAMPLES: { kind: 'report' | 'rule'; text: string }[] = [
  { kind: 'report', text: "the pane should always show the rule I just saved, right now it doesn't, please fix it" },
  { kind: 'report', text: 'CMem must never offer the same rule twice, it just did, find out why and fix it' },
  { kind: 'report', text: 'the guard should never block git status, it blocked it just now, fix that in cmem' },
  { kind: 'report', text: 'it would be nice if the pane always had a search box for rules, can you add one' },
  { kind: 'report', text: 'the login page must never crash when the email field is empty, please fix' },
  { kind: 'report', text: 'add a dark mode toggle to the settings screen' },
  { kind: 'report', text: 'the export button should also offer CSV, please change it' },
  { kind: 'report', text: 'the plan skill should always include the last step, it keeps skipping it, fix that in the plugin' },
  { kind: 'report', text: 'the build fails on Windows because of the path separator in the copy script, fix it' },
  { kind: 'report', text: 'the rule list in the pane is cut off after ten rules, it should scroll, please change that' },
  { kind: 'rule', text: 'always run the tests before you commit' },
  { kind: 'rule', text: 'never push to main without asking me first' },
  { kind: 'rule', text: 'you broke my rule about not pushing again' },
  { kind: 'rule', text: 'from now on use pnpm in this repo, never npm' },
  { kind: 'rule', text: 'always answer me in British English' },
  { kind: 'rule', text: 'do not add new dependencies without asking me' },
  { kind: 'rule', text: 'keep commit messages to one line from now on' },
  { kind: 'rule', text: 'never run database migrations against production yourself' },
  { kind: 'rule', text: 'whenever you change the API, update the changelog too' },
  { kind: 'rule', text: 'please stop using emojis in your replies, I never want them' },
]

/** A demo own-tools list and repo name for the new prompt. */
const OWN_TOOLS = '- plugin cmem: Rule memory for the coding agent: hears rules and offers them in its pane.\n- plugin kit: Runs plans. Its skill plan (Write a plan.); command /go.'
const REPO = 'cmem'

/** The key from the environment or CMem's own OS key store; never printed. */
function readKey(): string {
  const fromEnv = process.env[KEY_ENV]?.trim()
  if (fromEnv) return fromEnv
  const script = path.join(HERE, 'cmem-key.ps1')
  for (const cmd of ['powershell', 'pwsh']) {
    try {
      const out = execFileSync(cmd, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'get'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      return out.trim()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return ''
    }
  }
  return ''
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

/** Offered: what capture would offer as a rule (not "tool", "once" or covered). */
function offered(answer: Record<string, unknown>): boolean {
  return answer.is_memory === true && answer.about !== 'tool' && answer.about !== 'once' && answer.covered !== 'covered'
}

async function main(): Promise<void> {
  const src = flag('--src')
  const cap = Number(flag('--cap') ?? '0.2')
  const out = flag('--out') ?? path.join(os.tmpdir(), `cmem-bug-report-check-${src ? 'before' : 'after'}.json`)
  const mod = await import(pathToFileURL(src ? path.join(src, 'or-request.ts') : path.join(HERE, '../src/or-request.ts')).href)
  const { primary, fallback } = mod.MODELS_CONFIG.picked as { primary: string; fallback: string }
  const key = readKey()
  if (!key) {
    console.log('no key: set it in CMem first')
    process.exitCode = 1
    return
  }

  let spent = 0
  let perCall = 0.005
  const results: unknown[] = []
  for (const sample of SAMPLES) {
    if (spent + perCall * 2 > cap) {
      console.log(`stop: the next call could pass the cap ($${spent.toFixed(4)} spent, cap $${cap})`)
      break
    }
    const body = mod.buildClassifyRequest({ model: primary, models: [primary, fallback], prompt: sample.text, rules: [], ownTools: OWN_TOOLS, repo: REPO })
    let answer: Record<string, unknown> | undefined
    let model = ''
    let error = ''
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = (await res.json()) as { model?: string; usage?: { cost?: number }; choices?: { message?: { content?: string } }[] }
      const cost = Number(json.usage?.cost ?? 0)
      spent += cost
      if (cost > perCall) perCall = cost
      model = json.model ?? ''
      if (res.status !== 200) error = `http_${res.status}`
      else answer = JSON.parse(json.choices?.[0]?.message?.content ?? '')
    } catch (e) {
      error = maskKeys(String((e as Error).message ?? e)).slice(0, 160)
    }
    const isOffered = answer ? offered(answer) : false
    results.push({ ...sample, model, error, offered: isOffered, answer })
    console.log(`${sample.kind.padEnd(6)} ${isOffered ? 'OFFERED' : 'no     '} ${answer ? `${answer.about ?? ''}/${answer.kind ?? ''}` : error}  ${sample.text}`)
  }
  const count = (kind: string) => (results as { kind: string; offered: boolean }[]).filter((r) => r.kind === kind && r.offered).length
  console.log(`reports offered: ${count('report')}/10, rules offered: ${count('rule')}/10, spent $${spent.toFixed(4)}`)
  await fs.writeFile(out, JSON.stringify({ spent, results }, null, 2), 'utf8')
  console.log(`results: ${out}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(maskKeys(String((error as Error).message ?? error)))
    process.exitCode = 1
  })
}
