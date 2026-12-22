import { registerSecret } from '../common/redaction.js';
import type { GithubClient } from './github.client.js';

export type Permission = 'read' | 'write';

export interface TokenScope {
  installationId: number;
  /** The repositories the token may touch; empty means every repository of the installation. */
  repositoryIds: number[];
  permissions: Record<string, Permission>;
}

const REFRESH_BEFORE_MS = 5 * 60 * 1000;

/**
 * The only way to an installation token (IN-73). Tokens are minted with the narrowest repository ids and permissions
 * the caller names, kept in process memory only (never stored, logged or returned) and reused until 5 minutes before
 * they expire. Every token is registered with the redactor as soon as it is minted.
 */
export class TokenBroker {
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(
    private readonly client: GithubClient,
    private readonly now: () => number = Date.now,
  ) {}

  async token(scope: TokenScope): Promise<string> {
    const k = cacheKey(scope);
    const hit = this.cache.get(k);
    if (hit && hit.expiresAt - this.now() > REFRESH_BEFORE_MS) return hit.token;
    const pending = this.inflight.get(k);
    if (pending) return pending;
    const minting = this.mint(scope, k).finally(() => this.inflight.delete(k));
    this.inflight.set(k, minting);
    return minting;
  }

  /** Drops every cached token of an installation (it was deleted, suspended or its access changed). */
  forget(installationId: number): void {
    for (const k of this.cache.keys()) if (k.startsWith(`${installationId}|`)) this.cache.delete(k);
  }

  private async mint(scope: TokenScope, k: string): Promise<string> {
    const repositoryIds = [...new Set(scope.repositoryIds)].sort((a, b) => a - b);
    const res = await this.client.request<{ token: string; expires_at: string }>('POST', `/app/installations/${scope.installationId}/access_tokens`, {
      auth: 'app',
      installationId: scope.installationId,
      body: { ...(repositoryIds.length ? { repository_ids: repositoryIds } : {}), permissions: scope.permissions },
    });
    const { token, expires_at } = res.data;
    registerSecret(token);
    for (const [key, v] of this.cache) if (v.expiresAt <= this.now()) this.cache.delete(key);
    this.cache.set(k, { token, expiresAt: Date.parse(expires_at) });
    return token;
  }
}

function cacheKey(s: TokenScope): string {
  const repos = [...new Set(s.repositoryIds)].sort((a, b) => a - b).join(',');
  const perms = Object.entries(s.permissions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([p, v]) => `${p}:${v}`)
    .join(',');
  return `${s.installationId}|${repos}|${perms}`;
}
