/** IN-47: the task branch of a write workspace. Matches WorkspaceProvisionRequest.branch (^aether/[a-z0-9][a-z0-9._-]{0,99}$). */
export function workspaceBranch(taskKey: string, workspaceId: string): string {
  return `aether/${taskKey.toLowerCase()}-${workspaceId.replace(/-/g, '').slice(0, 8)}`;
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
