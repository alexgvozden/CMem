import { expect, test } from 'claude-code/testing'

import {
  ABOUT_MAX_CHARS,
  OWN_TOOLS_MAX_CHARS,
  encodedName,
  formatOwnTools,
  frontMatterField,
  readOwnTools,
  remoteRepos,
  shortAbout,
} from '../src/own-tools'
import type { OwnTool, OwnToolsEntry, OwnToolsFs } from '../src/own-tools'
import { OWN_TOOLS_HEADING, buildClassifyRequest, reviewSystemPrompt } from '../src/or-request'
import { cacheKeyFor } from '../src/review'

const HOME = '/home/dev'

/** A home in memory: folders are implied by the files under them. No real file is read. */
function memFs(files: Record<string, string>): OwnToolsFs {
  const isDir = (path: string) => Object.keys(files).some((file) => file.startsWith(`${path}/`))
  return {
    read: async (path) => {
      const text = files[path]
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      return text
    },
    exists: async (path) => path in files || isDir(path),
    list: async (path) => {
      const names = new Map<string, OwnToolsEntry['kind']>()
      for (const file of Object.keys(files)) {
        if (!file.startsWith(`${path}/`)) continue
        const rest = file.slice(path.length + 1)
        const slash = rest.indexOf('/')
        names.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir')
      }
      return [...names].map(([name, kind]) => ({ name, kind }))
    },
  }
}

test('frontMatterField reads plain, quoted and folded values', () => {
  expect(frontMatterField('---\nname: tidy\ndescription: Tidy the repo. Then stop.\n---\nbody', 'description')).toBe('Tidy the repo. Then stop.')
  expect(frontMatterField('---\r\ndescription: "Quoted one"\r\n---\r\n', 'description')).toBe('Quoted one')
  expect(frontMatterField('---\ndescription: >\n  First line\n  second line\nname: x\n---\n', 'description')).toBe('First line second line')
  expect(frontMatterField('no front matter', 'description')).toBe('')
  expect(frontMatterField('---\nname: x\n---\n', 'description')).toBe('')
})

test('shortAbout keeps the first sentence and cuts long ones', () => {
  expect(shortAbout('Builds the site. Also lints it.')).toBe('Builds the site.')
  expect(shortAbout('v1.2 of the tool ships fixes')).toBe('v1.2 of the tool ships fixes')
  const long = shortAbout('a'.repeat(400))
  expect(long.length).toBe(ABOUT_MAX_CHARS)
  expect(long.endsWith('…')).toBe(true)
})

test('remoteRepos reads https and ssh remotes', () => {
  const config = [
    '[remote "origin"]',
    '\turl = https://github.com/Some-Owner/Tool-Kit.git',
    '[remote "mirror"]',
    '\turl = git@github.com:other/thing',
  ].join('\n')
  expect(remoteRepos(config)).toEqual(['some-owner/tool-kit', 'other/thing'])
  expect(remoteRepos('[core]\n\tbare = false')).toEqual([])
  expect(encodedName('Tool.Kit_2')).toBe('Tool-Kit-2')
})

test('formatOwnTools lists tools with their parts and stops at the cap', () => {
  const tools: OwnTool[] = [
    { kind: 'skill', name: 'tidy', about: 'Tidy the repo.', parts: [] },
    {
      kind: 'plugin',
      name: 'kit',
      about: 'Runs plans.',
      parts: [
        { kind: 'skill', name: 'plan', about: 'Write a plan.', parts: [] },
        { kind: 'command', name: '/go', about: '', parts: [] },
      ],
    },
  ]
  expect(formatOwnTools(tools)).toBe('- skill tidy: Tidy the repo.\n- plugin kit: Runs plans. Its skill plan (Write a plan.); command /go.')
  expect(formatOwnTools([])).toBe('')
  const many = Array.from({ length: 200 }, (_, i): OwnTool => ({ kind: 'skill', name: `s${i}`, about: 'x'.repeat(100), parts: [] }))
  const text = formatOwnTools(many)
  expect(text.length <= OWN_TOOLS_MAX_CHARS).toBe(true)
  expect(text.endsWith('x')).toBe(true)
})

test('readOwnTools lists home skills and commands and plugins from own marketplaces only', async () => {
  const fs = memFs({
    [`${HOME}/.claude/skills/tidy/SKILL.md`]: '---\nname: tidy\ndescription: Tidy the repo. More.\n---\n',
    [`${HOME}/.claude/skills/empty/notes.txt`]: 'not a skill',
    [`${HOME}/.claude/commands/ship.md`]: '---\ndescription: Ship it.\n---\n',
    [`${HOME}/.claude/plugins/known_marketplaces.json`]: JSON.stringify({
      local: { source: { source: 'directory', path: '/src/local' } },
      mine: { source: { source: 'github', repo: 'me/Kit' } },
      theirs: { source: { source: 'github', repo: 'vendor/Store' } },
    }),
    [`${HOME}/.claude/plugins/installed_plugins.json`]: JSON.stringify({
      plugins: {
        'loc@local': [{ installPath: '/src/local/loc' }],
        'kit@mine': [{ installPath: '/cache/mine/kit' }],
        'shop@theirs': [{ installPath: '/cache/theirs/shop' }],
      },
    }),
    '/src/local/loc/.claude-plugin/plugin.json': JSON.stringify({ description: 'Local plugin.' }),
    '/cache/mine/kit/.claude-plugin/plugin.json': JSON.stringify({ description: 'Runs plans. Long tail.' }),
    '/cache/mine/kit/skills/plan/SKILL.md': '---\nname: plan\ndescription: Write a plan.\n---\n',
    '/cache/theirs/shop/.claude-plugin/plugin.json': JSON.stringify({ description: 'Not mine.' }),
    // The user's checkout of me/Kit; vendor/Store has a folder but another remote.
    [`${HOME}/.claude/projects/-work-Kit/x.jsonl`]: '',
    [`${HOME}/.claude/projects/-work-Store/x.jsonl`]: '',
    '/work/Kit/.git/config': '[remote "origin"]\n\turl = https://github.com/me/Kit.git\n',
    '/work/Store/.git/config': '[remote "origin"]\n\turl = https://github.com/someone-else/Store.git\n',
  })
  const decode = async (dir: string) => (dir === '-work-Kit' ? '/work/Kit' : dir === '-work-Store' ? '/work/Store' : undefined)
  const tools = await readOwnTools(fs, { home: HOME, decode })
  expect(formatOwnTools(tools)).toBe(
    [
      '- skill tidy: Tidy the repo.',
      '- command /ship: Ship it.',
      '- plugin loc: Local plugin.',
      '- plugin kit: Runs plans. Its skill plan (Write a plan.).',
    ].join('\n'),
  )
})

test('readOwnTools returns nothing for an empty home', async () => {
  expect(await readOwnTools(memFs({}), { home: HOME, decode: async () => undefined })).toEqual([])
})

test('the review prompt lists the own tools, and the cache key changes with them', () => {
  const withTools = reviewSystemPrompt([], undefined, '- skill tidy: Tidy the repo.')
  expect(withTools).toContain(`${OWN_TOOLS_HEADING}\n- skill tidy: Tidy the repo.`)
  expect(reviewSystemPrompt([])).toContain(`${OWN_TOOLS_HEADING}\n(none found)`)
  const body = buildClassifyRequest({ model: 'm', prompt: 'note', rules: [], system: 'review', ownTools: '- plugin kit' })
  const messages = body.messages as Array<{ role: string; content: string }>
  expect(messages[0].content).toContain('- plugin kit')
  // From step 8.18 the capture prompt lists them too, under the same heading.
  const capture = buildClassifyRequest({ model: 'm', prompt: 'x', rules: [], ownTools: '- plugin kit' })
  expect((capture.messages as Array<{ content: string }>)[0].content).toContain(`${OWN_TOOLS_HEADING}\n- plugin kit`)
  expect(cacheKeyFor('h', 'i', '- plugin kit')).not.toBe(cacheKeyFor('h', 'i', ''))
})
