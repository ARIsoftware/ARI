import fs from 'fs'
import os from 'os'
import path from 'path'

export function getGitHubConfig() {
  const token = process.env.GITHUB_TOKEN
  if (!token) return null

  const owner = process.env.VERCEL_GIT_REPO_OWNER || process.env.GITHUB_REPO_OWNER
  const repo = process.env.VERCEL_GIT_REPO_SLUG || process.env.GITHUB_REPO_NAME
  const branch = process.env.VERCEL_GIT_COMMIT_REF || process.env.GITHUB_BRANCH || 'main'

  if (!owner || !repo) return null

  return { token, owner, repo, branch }
}

type GitHubConfig = NonNullable<ReturnType<typeof getGitHubConfig>>

class GitHubApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'GitHubApiError'
  }
}

async function githubApi(endpoint: string, config: GitHubConfig, options: RequestInit = {}) {
  const url = `https://api.github.com/repos/${config.owner}/${config.repo}${endpoint}`
  const response = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${config.token}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...options.headers,
    },
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new GitHubApiError(
      `GitHub API error: ${response.status} - ${error.message || response.statusText}`,
      response.status
    )
  }
  return response.json()
}

const BINARY_EXTENSIONS = /\.(png|jpg|jpeg|gif|ico|webp|bmp|avif|woff|woff2|ttf|otf|eot|pdf|zip|tar|gz|mp3|mp4|wav)$/i

// Allowlist of roots collectFiles is permitted to read from. Enforced
// in-function as defense-in-depth so a caller that forgets to validate
// can't trigger path traversal via a tainted directory argument.
function getAllowedRoots(): string[] {
  const candidates = [
    path.resolve(process.cwd(), 'modules-core'),
    path.resolve(process.cwd(), 'modules-custom'),
    path.resolve(os.tmpdir(), 'ari-modules'),
  ]
  return candidates.map((p) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return p
    }
  })
}

function isInsideAllowedRoot(resolvedDir: string, roots: string[]): boolean {
  return roots.some(
    (root) => resolvedDir === root || resolvedDir.startsWith(root + path.sep)
  )
}

function collectFiles(dir: string, basePath: string = ''): { path: string; content: string; encoding: 'utf-8' | 'base64' }[] {
  const files: { path: string; content: string; encoding: 'utf-8' | 'base64' }[] = []
  // realpathSync resolves symlinks and also throws if the directory does
  // not exist — replaces the previous separate existsSync check.
  let resolvedDir: string
  try {
    resolvedDir = fs.realpathSync(path.resolve(dir))
  } catch {
    return files
  }

  // Allowlist check on the real path. Must be under a known module root;
  // this is what makes the subsequent fs reads safe regardless of caller.
  if (!isInsideAllowedRoot(resolvedDir, getAllowedRoots())) {
    throw new Error(`Refusing to read directory outside allowed module roots: ${resolvedDir}`)
  }

  for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue

    const fullPath = path.resolve(resolvedDir, entry.name)
    const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name

    // Defense-in-depth: readdir shouldn't return ../ but verify containment anyway
    if (!fullPath.startsWith(resolvedDir + path.sep) && fullPath !== resolvedDir) {
      continue
    }

    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      files.push(...collectFiles(fullPath, relativePath))
    } else if (entry.isFile()) {
      const isBinary = BINARY_EXTENSIONS.test(entry.name)
      const encoding = isBinary ? 'base64' : 'utf-8'
      files.push({ path: relativePath, content: fs.readFileSync(fullPath, encoding), encoding })
    }
  }
  return files
}

/** A branch's HEAD commit and its tree: what an install reads from and commits on top of. */
export type BranchSnapshot = { currentSha: string; baseTreeSha: string }

/** Get current HEAD SHA and base tree SHA for a branch. */
export async function getBranchSnapshot(config: GitHubConfig): Promise<BranchSnapshot> {
  const ref = await githubApi(`/git/ref/heads/${config.branch}`, config)
  const currentSha = ref.object.sha
  const currentCommit = await githubApi(`/git/commits/${currentSha}`, config)
  return { currentSha, baseTreeSha: currentCommit.tree.sha }
}

/**
 * Read repo-root text files as they are at commit `ref`; a missing file is
 * null. Uses the raw media type: the JSON contents API omits files over 1 MB,
 * and pnpm-lock.yaml can be that large.
 */
export async function readRepoFiles(
  config: GitHubConfig,
  paths: readonly string[],
  ref: string
): Promise<Record<string, string | null>> {
  const entries = await Promise.all(
    paths.map(async (filePath) => {
      const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
      const url = `https://api.github.com/repos/${config.owner}/${config.repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`
      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${config.token}`,
          'Accept': 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      })
      if (response.status === 404) return [filePath, null] as const
      if (!response.ok) {
        throw new Error(`GitHub API error reading ${filePath}: ${response.status} ${response.statusText}`)
      }
      return [filePath, await response.text()] as const
    })
  )
  return Object.fromEntries(entries)
}

/** Create a new tree, commit it, and update the branch ref. Returns the new commit SHA. */
async function commitTree(
  config: GitHubConfig,
  baseTreeSha: string,
  treeEntries: any[],
  parentSha: string,
  message: string
): Promise<string> {
  const newTree = await githubApi('/git/trees', config, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
  })
  const newCommit = await githubApi('/git/commits', config, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, tree: newTree.sha, parents: [parentSha] }),
  })
  try {
    await githubApi(`/git/refs/heads/${config.branch}`, config, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: newCommit.sha }),
    })
  } catch (err) {
    // Not a fast-forward: another commit reached the branch after this one's
    // parent was read. Retrying the whole install builds on the new HEAD.
    if (err instanceof GitHubApiError && err.status === 422 && /fast.forward/i.test(err.message)) {
      throw new Error(
        `${config.branch} changed while this module was being installed (another commit reached it first). Install the module again.`
      )
    }
    throw err
  }
  return newCommit.sha
}

/**
 * Extra file payload committed alongside the module directory. Used by the
 * download flow to ship a mutated root `package.json` (when a module's
 * npmDependencies are merged in) in the same atomic commit as the module
 * files. `repoPath` is repo-root-relative — no `modules-custom/` prefix.
 */
export type ExtraCommitFile = {
  repoPath: string
  content: string
  encoding?: 'utf-8' | 'base64'
}

/**
 * Commit module files to GitHub.
 * @param moduleId - The module identifier (e.g., "baseball")
 * @param sourceDir - The local directory containing the module files
 * @param config - GitHub configuration
 * @param extraFiles - Optional repo-root-relative files to include in the
 *                    same commit (e.g. an updated `package.json`).
 * @param base - The snapshot the extra files were derived from. The commit
 *               goes on top of it, and the branch update (never forced) is
 *               refused if the branch moved since — so a concurrent change to
 *               package.json can't be overwritten. Defaults to the current HEAD.
 * @returns Commit result with sha and file count (module files + extras)
 */
export async function commitModuleToGitHub(
  moduleId: string,
  sourceDir: string,
  config: GitHubConfig,
  extraFiles: ExtraCommitFile[] = [],
  base?: BranchSnapshot
): Promise<{ commitSha: string; filesCommitted: number; message: string }> {
  const files = collectFiles(sourceDir)
  if (files.length === 0) {
    throw new Error('No files found in module directory')
  }

  const commitPath = `modules-custom/${moduleId}`
  const { currentSha, baseTreeSha } = base ?? (await getBranchSnapshot(config))

  // Defense-in-depth: extra files must be repo-root-relative and must not
  // climb out of the repo or alias to the module directory.
  for (const extra of extraFiles) {
    if (
      typeof extra.repoPath !== 'string' ||
      extra.repoPath.length === 0 ||
      extra.repoPath.startsWith('/') ||
      extra.repoPath.split('/').some((seg) => seg === '..' || seg === '')
    ) {
      throw new Error(`Invalid extra file path: ${extra.repoPath}`)
    }
  }

  const moduleEntries = await Promise.all(
    files.map(async (file) => {
      const blob = await githubApi('/git/blobs', config, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: file.content, encoding: file.encoding }),
      })
      return {
        path: `${commitPath}/${file.path}`,
        mode: '100644' as const,
        type: 'blob' as const,
        sha: blob.sha,
      }
    })
  )

  const extraEntries = await Promise.all(
    extraFiles.map(async (file) => {
      const blob = await githubApi('/git/blobs', config, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: file.content, encoding: file.encoding ?? 'utf-8' }),
      })
      return {
        path: file.repoPath,
        mode: '100644' as const,
        type: 'blob' as const,
        sha: blob.sha,
      }
    })
  )

  const treeEntries = [...moduleEntries, ...extraEntries]
  const commitMessage =
    extraFiles.length > 0
      ? `Add module: ${moduleId} (+ ${extraFiles.map((f) => f.repoPath).join(', ')})`
      : `Add module: ${moduleId}`

  const commitSha = await commitTree(config, baseTreeSha, treeEntries, currentSha, commitMessage)

  return {
    commitSha,
    filesCommitted: files.length + extraFiles.length,
    message: `Module "${moduleId}" committed to ${config.owner}/${config.repo}@${config.branch}`,
  }
}
