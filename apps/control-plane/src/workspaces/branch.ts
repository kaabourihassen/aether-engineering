/** IN-47: the task branch of a write workspace. Matches WorkspaceProvisionRequest.branch (^aether/[a-z0-9][a-z0-9._-]{0,99}$). */
export function workspaceBranch(taskKey: string, workspaceId: string): string {
  return `aether/${taskKey.toLowerCase()}-${workspaceId.replace(/-/g, '').slice(0, 8)}`;
}

/** IN-77 / doc 10 §5: the platform's branch names. */
export const BRANCH_PATTERN = /^(feature|bugfix|infrastructure)\/[A-Z][A-Z0-9]{1,9}-\d+-[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_BRANCH = 80;
// Letters NFKD does not decompose into ASCII.
const FOLD: Record<string, string> = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };

/** `<feature|bugfix|infrastructure>/<KEY>-<slug of the title>`, at most 80 characters; the agent never chooses it. */
export function platformBranch(t: { type: 'feature' | 'bugfix' | 'infrastructure' | null; key: string; title: string }): string {
  const head = `${t.type ?? 'feature'}/${t.key}-`;
  const ascii = t.title
    .toLowerCase()
    .replace(/[øæœßđðłþı]/g, (c) => FOLD[c] ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  let slug = ascii.slice(0, MAX_BRANCH - head.length);
  if (slug.length < ascii.length && ascii[slug.length] !== '-' && slug.includes('-')) slug = slug.slice(0, slug.lastIndexOf('-'));
  slug = slug.replace(/-+$/g, '');
  return head + (slug || 'task');
}

/** Where the executor keeps a workspace's worktree, inside the aether-data volume (doc 11 §2). */
export const workspaceHostPath = (workspaceId: string): string => `/var/lib/aether/workspaces/${workspaceId}`;

const FILE_SOURCE = /^file:\/\/\/var\/lib\/aether\/sources\/[A-Za-z0-9][A-Za-z0-9._-]*\.git\/?$/;

/**
 * IN-44: a repository source is https:// without credentials (anonymous fetch until the GitHub App, M4) or a bare
 * repository seeded under /var/lib/aether/sources. Returns the reason it is refused, or null when it is accepted.
 */
export function cloneUrlProblem(url: string): string | null {
  if (url.startsWith('file:')) {
    return FILE_SOURCE.test(url) && !url.includes('..') ? null : 'file:// sources must be /var/lib/aether/sources/<name>.git';
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'must be an https:// or file:///var/lib/aether/sources/ URL';
  }
  if (parsed.protocol !== 'https:') return 'must be an https:// or file:///var/lib/aether/sources/ URL';
  if (parsed.username || parsed.password) return 'must not carry credentials';
  return null;
}
