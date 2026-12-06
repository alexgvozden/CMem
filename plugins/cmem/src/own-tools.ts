/**
 * The user's own tools (step 8.4, prompt `r5`): the skills and commands in
 * `~/.claude`, and the plugins the user builds. A plugin counts as the user's
 * own when its marketplace is a local folder, or when the marketplace's GitHub
 * repository is also checked out as one of the user's projects. The review
 * lists them, so a note about how one of them should work is sorted `tool`.
 * Read only; any file that is missing or unreadable is skipped.
 */

/** A listing entry, as `$.fs.list` gives it. */
export type OwnToolsEntry = { name: string; kind: 'file' | 'dir' | 'other' }

export type OwnToolsFs = {
  read: (path: string) => Promise<string>
  exists: (path: string) => Promise<boolean>
  list: (path: string) => Promise<OwnToolsEntry[]>
}

/** One tool, as the review prompt lists it. */
export type OwnTool = { kind: 'plugin' | 'skill' | 'command'; name: string; about: string; parts: OwnTool[] }

/** The list is cut to this many characters. */
export const OWN_TOOLS_MAX_CHARS = 6000

/** A description is cut to this many characters. */
export const ABOUT_MAX_CHARS = 160

/** A field of a Markdown file's front matter, folded to one line; '' when absent. */
export function frontMatterField(text: string, field: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!match) return ''
  const lines = (match[1] as string).split(/\r?\n/)
  const at = lines.findIndex((line) => line.startsWith(`${field}:`))
  if (at < 0) return ''
  let value = (lines[at] as string).slice(field.length + 1).trim()
  if (value === '' || value === '>' || value === '|' || value === '>-' || value === '|-') {
    const more: string[] = []
    for (const line of lines.slice(at + 1)) {
      if (!/^\s+\S/.test(line)) break
      more.push(line.trim())
    }
    value = more.join(' ')
  }
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) value = value.slice(1, -1)
  return value.replace(/\s+/g, ' ').trim()
}

/** The first sentence of a description, at most `ABOUT_MAX_CHARS` long. */
export function shortAbout(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const end = flat.search(/[.!?](\s|$)/)
  const first = end < 0 ? flat : flat.slice(0, end + 1)
  return first.length <= ABOUT_MAX_CHARS ? first : `${first.slice(0, ABOUT_MAX_CHARS - 1).trimEnd()}…`
}

/** The `owner/repo` of each remote URL in a `.git/config`, lowercased. */
export function remoteRepos(gitConfig: string): string[] {
  const repos: string[] = []
  for (const match of gitConfig.matchAll(/^\s*url\s*=\s*(\S+)\s*$/gm)) {
    const parts = (match[1] as string).replace(/\.git$/i, '').split(/[/:]/).filter((part) => part !== '')
    if (parts.length >= 2) repos.push(`${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase())
  }
  return repos
}

/** How a project folder's name ends for a repository checked out under its own name. */
export function encodedName(repo: string): string {
  return repo.replace(/[^A-Za-z0-9]/g, '-')
}

/** The tools as prompt lines, cut to `OWN_TOOLS_MAX_CHARS`; '' when there are none. */
export function formatOwnTools(tools: readonly OwnTool[]): string {
  const line = (tool: OwnTool): string => {
    const head = `${tool.kind} ${tool.name}${tool.about ? `: ${tool.about}` : ''}`
    if (tool.parts.length === 0) return `- ${head}`
    const parts = tool.parts.map((part) => `${part.kind} ${part.name}${part.about ? ` (${part.about})` : ''}`)
    return `- ${head}${tool.about ? '' : ':'} Its ${parts.join('; ')}.`
  }
  let text = ''
  for (const tool of tools) {
    const next = text === '' ? line(tool) : `${text}\n${line(tool)}`
    if (next.length > OWN_TOOLS_MAX_CHARS) return text === '' ? next.slice(0, OWN_TOOLS_MAX_CHARS) : text
    text = next
  }
  return text
}

async function tryRead(fs: OwnToolsFs, path: string): Promise<string | undefined> {
  try {
    return (await fs.exists(path)) ? await fs.read(path) : undefined
  } catch {
    return undefined
  }
}

async function tryList(fs: OwnToolsFs, path: string): Promise<OwnToolsEntry[]> {
  try {
    return (await fs.exists(path)) ? await fs.list(path) : []
  } catch {
    return []
  }
}

function tryJson(text: string | undefined): unknown {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The skills (`<dir>/skills/<name>/SKILL.md`) and commands (`<dir>/commands/<name>.md`) in a folder. */
async function skillsAndCommands(fs: OwnToolsFs, dir: string): Promise<OwnTool[]> {
  const found: OwnTool[] = []
  for (const entry of await tryList(fs, `${dir}/skills`)) {
    if (entry.kind !== 'dir') continue
    const text = await tryRead(fs, `${dir}/skills/${entry.name}/SKILL.md`)
    if (text === undefined) continue
    const name = frontMatterField(text, 'name') || entry.name
    found.push({ kind: 'skill', name, about: shortAbout(frontMatterField(text, 'description')), parts: [] })
  }
  for (const entry of await tryList(fs, `${dir}/commands`)) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.md')) continue
    const text = (await tryRead(fs, `${dir}/commands/${entry.name}`)) ?? ''
    found.push({ kind: 'command', name: `/${entry.name.slice(0, -3)}`, about: shortAbout(frontMatterField(text, 'description')), parts: [] })
  }
  return found
}

export type OwnToolsInput = {
  /** The home folder, with forward slashes. */
  home: string
  /** The real folder behind a `~/.claude/projects` folder's name, or undefined. */
  decode: (dir: string) => Promise<string | undefined>
}

/** Whether a GitHub repository is checked out as one of the user's projects. */
async function checkedOut(fs: OwnToolsFs, home: string, repo: string, decode: OwnToolsInput['decode']): Promise<boolean> {
  const name = repo.split('/').pop() ?? ''
  if (name === '') return false
  const tail = `-${encodedName(name)}`.toLowerCase()
  for (const entry of await tryList(fs, `${home}/.claude/projects`)) {
    if (entry.kind !== 'dir' || !entry.name.toLowerCase().endsWith(tail)) continue
    const dir = await decode(entry.name).catch(() => undefined)
    if (dir === undefined) continue
    const config = await tryRead(fs, `${dir.replace(/\\/g, '/')}/.git/config`)
    if (config !== undefined && remoteRepos(config).includes(repo.toLowerCase())) return true
  }
  return false
}

/** The user's own tools: their `~/.claude` skills and commands, then the plugins they build. */
export async function readOwnTools(fs: OwnToolsFs, { home, decode }: OwnToolsInput): Promise<OwnTool[]> {
  const tools = await skillsAndCommands(fs, `${home}/.claude`)
  const marketplaces = tryJson(await tryRead(fs, `${home}/.claude/plugins/known_marketplaces.json`))
  const installed = tryJson(await tryRead(fs, `${home}/.claude/plugins/installed_plugins.json`))
  if (!marketplaces || typeof marketplaces !== 'object') return tools
  const own = new Set<string>()
  for (const [name, value] of Object.entries(marketplaces as Record<string, unknown>)) {
    const source = (value as { source?: { source?: unknown; repo?: unknown } } | null)?.source
    if (source?.source === 'directory') own.add(name)
    else if (source?.source === 'github' && typeof source.repo === 'string' && (await checkedOut(fs, home, source.repo, decode))) own.add(name)
  }
  const plugins = (installed as { plugins?: Record<string, unknown> } | undefined)?.plugins ?? {}
  for (const [id, value] of Object.entries(plugins)) {
    const [name, marketplace] = id.split('@') as [string, string | undefined]
    if (marketplace === undefined || !own.has(marketplace)) continue
    const entry = (Array.isArray(value) ? value[0] : value) as { installPath?: unknown } | undefined
    const dir = typeof entry?.installPath === 'string' ? entry.installPath.replace(/\\/g, '/') : undefined
    const manifest = dir === undefined ? undefined : tryJson(await tryRead(fs, `${dir}/.claude-plugin/plugin.json`))
    const description = (manifest as { description?: unknown } | undefined)?.description
    const about = typeof description === 'string' ? shortAbout(description) : ''
    tools.push({ kind: 'plugin', name, about, parts: dir === undefined ? [] : await skillsAndCommands(fs, dir) })
  }
  return tools
}
