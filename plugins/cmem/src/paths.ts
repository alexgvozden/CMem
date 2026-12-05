/** An injected file-existence check, so the `.git` walk can be tested without a disk. */
export type Exists = (path: string) => boolean | Promise<boolean>

/** Paths use forward slashes everywhere; the OS accepts them on Windows too. */
export function toPosix(path: string): string {
  return path.replace(/\\/g, '/')
}

/** Joins path pieces with `/`, dropping empty ones and duplicate separators. */
export function join(...parts: string[]): string {
  const kept = parts.filter(part => part.length > 0)
  return kept
    .map((part, i) => {
      const trimmed = part.replace(/^\/+|\/+$/g, '')
      if (i === 0) return part.replace(/\/+$/, '')
      return trimmed
    })
    .filter(part => part.length > 0)
    .join('/')
}

/** The store root: `<home>/.claude/cmem/`. */
export function storeRoot(home: string): string {
  return join(toPosix(home), '.claude', 'cmem')
}

/**
 * The `.claude` folder as scripts/cmem-only.mjs finds it (keep the two alike):
 * CLAUDE_CONFIG_DIR, that folder itself, when set; else the home folder's `.claude`,
 * the home read as Node's os.homedir() does (USERPROFILE first on Windows, HOME elsewhere).
 */
export function claudeDir(env: Record<string, string | undefined>, platform: string | undefined): string | undefined {
  if (env.CLAUDE_CONFIG_DIR) return toPosix(env.CLAUDE_CONFIG_DIR)
  const home = platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE
  return home ? join(toPosix(home), '.claude') : undefined
}

/** Rules for every project: `<root>/rules/user.json`. */
export function userRulesPath(root: string): string {
  return join(root, 'rules', 'user.json')
}

/** Rules for one project: `<root>/rules/projects/<key>.json`. */
export function projectRulesPath(root: string, key: string): string {
  return join(root, 'rules', 'projects', `${key}.json`)
}

/** Pending offers: `<root>/offers.json`. */
export function offersPath(root: string): string {
  return join(root, 'offers.json')
}

function parentDir(path: string): string {
  const cut = path.lastIndexOf('/')
  if (cut < 0) return ''
  return path.slice(0, cut) || '/'
}

/**
 * The nearest folder at or above `path` that holds `.git`, or `path` itself
 * when there is none (a folder that is not a repo). `exists` is injected.
 */
export async function repoRoot(path: string, exists: Exists): Promise<string> {
  const start = toPosix(path).replace(/\/+$/, '') || '/'
  let dir = start
  for (;;) {
    if (await exists(join(dir, '.git'))) return dir
    const parent = parentDir(dir)
    if (parent.length === 0 || parent === dir) return start
    dir = parent
  }
}

/** FNV-1a 32-bit as 8 hex characters; sync, so the key can be built without Web Crypto. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * A slug of a path: lowercase, one `-` between runs of anything else, then the
 * hash of the full normalised path so `my.proj` and `my-proj` never share a key.
 */
export function slug(path: string): string {
  const normalised = toPosix(path).replace(/\/+$/, '').toLowerCase()
  const s = normalised
    .replace(/^([a-z]):/, '$1')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${s.length > 0 ? s : 'root'}-${fnv1a(normalised)}`
}

/**
 * The key for one project: a slug of the repo root, so the same repo opened
 * from a subfolder gives the same key, or a slug of the folder when it is not
 * a repo. `exists` is injected so this is testable.
 */
export async function projectKey(path: string, exists: Exists): Promise<string> {
  return slug(await repoRoot(path, exists))
}
