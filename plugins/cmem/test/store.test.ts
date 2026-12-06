import { expect, test } from 'claude-code/testing'

import { modFileSystem, platformFrom } from '../src/mod-fs'
import { projectKey, projectRulesPath, userRulesPath } from '../src/paths'
import type { FileSystem } from '../src/store'
import { openStore } from '../src/store'

type Op = { op: 'write'; path: string } | { op: 'rename'; from: string; to: string }

type FakeFs = FileSystem & { files: Map<string, string>; ops: Op[] }

/** An in-memory file system, with the writes and renames it saw. */
function fakeFs(initial: Record<string, string> = {}): FakeFs {
  const files = new Map(Object.entries(initial))
  const ops: Op[] = []
  return {
    files,
    ops,
    async read(path) {
      const text = files.get(path)
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    async write(path, text) {
      files.set(path, text)
      ops.push({ op: 'write', path })
    },
    async exists(path) {
      return files.has(path)
    },
    async rename(from, to) {
      const text = files.get(from)
      if (text === undefined) throw new Error(`ENOENT: ${from}`)
      files.delete(from)
      files.set(to, text)
      ops.push({ op: 'rename', from, to })
    },
  }
}

/** The message a promise rejects with, or `''` when it resolves. */
async function thrown(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return ''
  } catch (error) {
    return String((error as Error)?.message ?? error)
  }
}

/** The script an `-EncodedCommand` value carries (base64 of UTF-16LE). */
function decodeCommand(encoded: string): string {
  const bytes = atob(encoded)
  let out = ''
  for (let i = 0; i < bytes.length; i += 2) out += String.fromCharCode(bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8))
  return out
}

/** A store with a pinned clock and counted ids, so ids never collide. */
function openPinned(fs: FakeFs, root = '/store') {
  let n = 0
  return openStore({
    fs,
    root,
    now: () => new Date('2026-12-05T10:00:00Z'),
    suffix: () => String(++n).padStart(4, '0'),
  })
}

test('rules are added, listed by scope and project key, updated, and retired with supersedes', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)

  const user = await store.addRule({ scope: 'user', text: 'Use pnpm, not npm.' })
  expect(user.id).toMatch(/^r-20261205-[a-z0-9]{4}$/)
  expect(user.status).toBe('active')

  const project = await store.addRule({
    scope: 'project',
    project: 'repo-a',
    text: 'Run the tests on CI, not locally.',
  })
  expect(project.project).toBe('repo-a')

  const userRules = await store.listRules({ scope: 'user' })
  expect(userRules.map(rule => rule.id)).toEqual([user.id])

  const repoRules = await store.listRules({ scope: 'project', project: 'repo-a' })
  expect(repoRules.map(rule => rule.id)).toEqual([project.id])

  const otherRepo = await store.listRules({ scope: 'project', project: 'repo-b' })
  expect(otherRepo).toEqual([])

  const updated = await store.updateRule({ scope: 'user' }, user.id, { text: 'Use pnpm always.' })
  expect(updated?.text).toBe('Use pnpm always.')
  expect((await store.listRules({ scope: 'user' }))[0]?.text).toBe('Use pnpm always.')

  const replacement = await store.addRule({ scope: 'user', text: 'Use pnpm.', supersedes: user.id })
  const active = await store.listRules({ scope: 'user' })
  expect(active.map(rule => rule.id)).toEqual([replacement.id])

  const all = await store.listRules({ scope: 'user' }, true)
  expect(all.map(rule => rule.id)).toEqual([user.id, replacement.id])
  expect(all[0]?.status).toBe('retired')
})

test('offers are added and removed', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)

  const first = await store.addOffer({
    kind: 'new',
    draft: { scope: 'user', text: 'Prefer small diffs.' },
    excerpt: 'x'.repeat(300),
    model: 'some-model',
  })
  expect(first.id).toMatch(/^o-20261205-[a-z0-9]{4}$/)
  expect(first.excerpt.length).toBe(200)
  expect(first.updates).toBeNull()

  const second = await store.addOffer({ kind: 'update', draft: { text: 'Shorter.' }, updates: 'r-20261205-0001' })
  expect((await store.listOffers()).map(offer => offer.id)).toEqual([first.id, second.id])

  expect(await store.removeOffer(first.id)).toBe(true)
  expect((await store.listOffers()).map(offer => offer.id)).toEqual([second.id])

  expect(await store.removeOffer('o-20261205-9999')).toBe(false)
})

test('an offer never stores a key-shaped string', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)
  const key = `sk-or-${'v1-'}${'a1'.repeat(16)}`

  await store.addOffer({ kind: 'new', draft: { text: `Use ${key} here.`, instead: key }, excerpt: `my key is ${key}` })
  const text = fs.files.get('/store/offers.json') ?? ''
  expect(text).not.toContain(key)
  expect(text).toContain('sk-or-****')
})

test('a rule never stores a key-shaped string, added or updated', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)
  const key = 'sk-or-v1-' + 'a'.repeat(40)

  const added = await store.addRule({ scope: 'user', text: `Use ${key} here.`, instead: key })
  await store.updateRule({ scope: 'user' }, added.id, { text: `Call with ${key}.`, instead: `Pass ${key}` })
  const text = fs.files.get(userRulesPath('/store')) ?? [...fs.files.values()].join('')
  expect(text).not.toContain(key)
  expect(text).toContain('Call with sk-or-****.')
  expect(text).toContain('Pass sk-or-****')
  expect(added.text).toBe('Use sk-or-**** here.')
})

test('a rule superseded in the capture-time project is retired there; a missing one saves nothing', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)
  const old = await store.addRule({ scope: 'project', project: 'repo-a', text: 'Use npm.' })

  // The new rule is user scope; the old one lives in repo-a.
  await store.addRule({ scope: 'user', text: 'Use pnpm.', supersedes: old.id, supersedesProject: 'repo-a' })
  const repo = await store.listRules({ scope: 'project', project: 'repo-a' }, true)
  expect(repo[0]?.status).toBe('retired')

  const before = fs.files.get(userRulesPath('/store'))
  const error = await thrown(store.addRule({ scope: 'user', text: 'Use bun.', supersedes: 'r-gone' }))
  expect(error).toContain('not found')
  expect(fs.files.get(userRulesPath('/store'))).toBe(before)
})

test('an offer added while another is removed is not lost', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)
  const first = await store.addOffer({ kind: 'new', draft: { text: 'One.' } })

  const [, second] = await Promise.all([
    store.removeOffer(first.id),
    store.addOffer({ kind: 'new', draft: { text: 'Two.' } }),
  ])
  expect((await store.listOffers()).map(offer => offer.id)).toEqual([second.id])
})

test('writes are atomic: they go to a temporary name and are renamed', async () => {
  const fs = fakeFs()
  const store = openPinned(fs)
  const final = userRulesPath('/store')

  await store.addRule({ scope: 'user', text: 'Commit only when asked.' })

  const tempWrite = fs.ops.find(op => op.op === 'write' && op.path.includes('.tmp-'))
  expect(tempWrite).toBeDefined()
  const tempPath = tempWrite?.op === 'write' ? tempWrite.path : ''

  const rename = fs.ops.find(op => op.op === 'rename' && op.from === tempPath && op.to === final)
  expect(rename).toBeDefined()

  const direct = fs.ops.find(op => op.op === 'write' && op.path === final)
  expect(direct).toBeUndefined()
  expect(JSON.parse(fs.files.get(final) ?? '[]').length).toBe(1)
})

test('a missing or corrupt file reads as empty, and the bad file is kept aside', async () => {
  const empty = fakeFs()
  expect(await openPinned(empty).listRules({ scope: 'user' })).toEqual([])
  expect(empty.files.size).toBe(0)

  const corruptPath = userRulesPath('/store')
  const corrupt = fakeFs({ [corruptPath]: 'not json' })
  expect(await openPinned(corrupt).listRules({ scope: 'user' })).toEqual([])

  const aside = [...corrupt.files.keys()].find(path => path.startsWith(`${corruptPath}.corrupt-`))
  expect(aside).toBeDefined()
  expect(corrupt.files.has(corruptPath)).toBe(false)
  expect(corrupt.files.get(aside ?? '')).toBe('not json')

  const wrongShape = fakeFs({ [projectRulesPath('/store', 'repo-a')]: '{"rules":[]}' })
  expect(await openPinned(wrongShape).listRules({ scope: 'project', project: 'repo-a' })).toEqual([])
  expect([...wrongShape.files.keys()].some(path => path.includes('.corrupt-'))).toBe(true)
})

test('a file system without rename is refused, so no write is non-atomic', () => {
  const fs = fakeFs()
  const message = (() => {
    try {
      openStore({ fs: { ...fs, rename: undefined } as unknown as FileSystem, root: '/store' })
      return ''
    } catch (error) {
      return String((error as Error)?.message ?? error)
    }
  })()
  expect(message).toContain('no rename')
})

test('a read error other than a missing file throws instead of reading empty', async () => {
  const path = userRulesPath('/store')
  const fs = fakeFs({ [path]: '[]' })
  fs.read = async () => {
    throw new Error('EACCES: permission denied')
  }
  const message = await thrown(openPinned(fs).listRules({ scope: 'user' }))
  expect(message).toContain('EACCES')
  expect(fs.files.get(path)).toBe('[]')
})

test('a corrupt file that cannot be moved aside throws and is not overwritten', async () => {
  const path = userRulesPath('/store')
  const fs = fakeFs({ [path]: 'not json' })
  fs.rename = async () => {
    throw new Error('rename denied')
  }
  const message = await thrown(openPinned(fs).listRules({ scope: 'user' }))
  expect(message).toContain('refusing to overwrite')
  expect(fs.files.get(path)).toBe('not json')
})

test('the mod adapter renames through Move-Item on Windows and mv elsewhere', async () => {
  const calls: string[][] = []
  const proc = {
    async run(argv: readonly string[]) {
      calls.push([...argv])
      return { exitCode: 0, stdout: '' }
    },
  }
  const fs = { read: async () => '', write: async () => {}, exists: async () => false }

  await modFileSystem(fs, proc, 'win32').rename("C:/My Files/it's $HOME;x/a.tmp", 'C:/b’c/a.json')
  const win = calls[0] ?? []
  expect(win.slice(0, 4)).toEqual(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  expect(win.length).toBe(5)
  expect(decodeCommand(win[4] ?? '')).toBe(
    "$ErrorActionPreference = 'Stop'; Move-Item -LiteralPath 'C:/My Files/it''s $HOME;x/a.tmp' -Destination 'C:/b’’c/a.json' -Force",
  )

  await modFileSystem(fs, proc, 'linux').rename('/a.tmp', '/a.json')
  expect(calls[1]).toEqual(['mv', '-f', '--', '/a.tmp', '/a.json'])

  const failing = { async run() { return { exitCode: 1, stdout: '', stderr: 'move failed' } } }
  const message = await thrown(modFileSystem(fs, failing, 'linux').rename('/a', '/b'))
  expect(message).toContain('move failed')
})

test('on Windows a plain path renames through cmd move, and anything else through PowerShell', async () => {
  const calls: string[][] = []
  const proc = {
    async run(argv: readonly string[]) {
      calls.push([...argv])
      return { exitCode: 0, stdout: '' }
    },
  }
  const fs = { read: async () => '', write: async () => {}, exists: async () => false }

  await modFileSystem(fs, proc, 'win32').rename('C:/My Files/a-1_b~2+c.tmp', 'C:\\My Files\\a.json')
  expect(calls).toEqual([['cmd', '/d', '/v:off', '/c', 'move', '/y', 'C:\\My Files\\a-1_b~2+c.tmp', 'C:\\My Files\\a.json']])

  for (const odd of ['C:/a%PATH%/x.tmp', 'C:/a&b/x.tmp', "C:/it's/x.tmp", 'C:/café/x.tmp']) {
    calls.length = 0
    await modFileSystem(fs, proc, 'win32').rename(odd, 'C:/b/x.json')
    expect(calls.length).toBe(1)
    expect(calls[0]?.[0]).toBe('powershell')
  }
  calls.length = 0
  await modFileSystem(fs, proc, 'win32').rename('C:/b/x.tmp', 'C:/a&b/x.json')
  expect(calls[0]?.[0]).toBe('powershell')
})

test('a failed cmd move falls back to PowerShell once, and throws with its result only if that fails too', async () => {
  const calls: string[][] = []
  const fs = { read: async () => '', write: async () => {}, exists: async () => false }
  const cmdFails = {
    async run(argv: readonly string[]) {
      calls.push([...argv])
      return argv[0] === 'cmd' ? { exitCode: 1, stdout: 'The system cannot find the file specified.' } : { exitCode: 0, stdout: '' }
    },
  }
  await modFileSystem(fs, cmdFails, 'win32').rename('C:/a/x.tmp', 'C:/a/x.json')
  expect(calls.map((argv) => argv[0])).toEqual(['cmd', 'powershell'])

  calls.length = 0
  const bothFail = {
    async run(argv: readonly string[]) {
      calls.push([...argv])
      return argv[0] === 'cmd' ? { exitCode: 1, stdout: 'cmd said no' } : { exitCode: 2, stdout: '', stderr: 'Move-Item denied' }
    },
  }
  const message = await thrown(modFileSystem(fs, bothFail, 'win32').rename('C:/a/x.tmp', 'C:/a/x.json'))
  expect(calls.map((argv) => argv[0])).toEqual(['cmd', 'powershell'])
  expect(message).toContain('exited 2')
  expect(message).toContain('Move-Item denied')
})

test('the platform comes from the mod environment, which has no process object', () => {
  expect(platformFrom({ os: 'Windows_NT', home: 'C:\\Users\\a' })).toBe('win32')
  expect(platformFrom({ home: 'C:/Users/a' })).toBe('win32')
  expect(platformFrom({ home: '/Users/a' })).toBe('darwin')
  expect(platformFrom({ home: '/home/a' })).toBe('linux')
  expect(platformFrom({})).toBe('linux')
})

test('project keys are stable for the same repo opened from a subfolder', async () => {
  const dirs = new Set(['/work/repo/.git', '/work/repo/nested/.git'])
  const exists = (path: string) => dirs.has(path)

  const root = await projectKey('/work/repo', exists)
  const subfolder = await projectKey('/work/repo/src/deep', exists)
  expect(subfolder).toBe(root)

  const nested = await projectKey('/work/repo/nested/lib', exists)
  expect(nested).not.toBe(root)
  expect(nested).toMatch(/^work-repo-nested-[0-9a-f]{8}$/)

  const loose = await projectKey('/work/loose/folder', exists)
  expect(loose).toMatch(/^work-loose-folder-[0-9a-f]{8}$/)
  expect(await projectKey('/work/loose/folder/', exists)).toBe(loose)

  // Paths that slug the same must still get different keys.
  const dotted = await projectKey('/work/my.proj', exists)
  const dashed = await projectKey('/work/my-proj', exists)
  expect(dotted).not.toBe(dashed)
  expect(dotted).toMatch(/^work-my-proj-[0-9a-f]{8}$/)
})
