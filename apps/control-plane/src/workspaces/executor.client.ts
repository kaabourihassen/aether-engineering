import { assertContract, type GitStatusResult, type WorkspaceProvisionRequest, type WorkspaceProvisionResult } from '@aether/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/** The executor refused the request (4xx): retrying the same request cannot succeed. */
export class ExecutorRejected extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`executor rejected the request (${status}): ${detail}`);
  }
}

/** The executor is unreachable or failed (network error, timeout, 5xx): the outbox retries with backoff. */
export class ExecutorUnavailable extends Error {}

const TIMEOUT_MS = 30_000;

/** The control plane's side of the executor admin API (doc 09 `/v1/admin/workspaces`), authenticated by the executor service token. */
@Injectable()
export class ExecutorClient {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** The worktree, or null while the executor's provisioning job still runs (202, I-4a: submit again later). */
  async provision(req: WorkspaceProvisionRequest): Promise<WorkspaceProvisionResult | null> {
    const res = await this.call('POST', '/v1/admin/workspaces', assertContract('WorkspaceProvisionRequest', req));
    if (res.status === 202) {
      await res.body?.cancel();
      return null;
    }
    return assertContract('WorkspaceProvisionResult', await res.json());
  }

  /** M3e (IN-63): the branch's current head, commits ahead of base and dirtiness, as the executor's host-side git sees them. */
  async gitState(workspaceId: string): Promise<GitStatusResult> {
    const res = await this.call('GET', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/git`, undefined);
    return assertContract('GitStatusResult', await res.json());
  }

  /** A workspace the executor does not know is already gone: 404 counts as done. */
  async teardown(workspaceId: string): Promise<void> {
    await this.call('DELETE', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}`, undefined, [404]);
  }

  private async call(method: string, path: string, body: unknown, accept: number[] = []): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.config.EXECUTOR_URL), {
        method,
        headers: {
          authorization: `Bearer ${this.config.serviceTokens.executor}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new ExecutorUnavailable(`executor unreachable: ${(err as Error).message}`);
    }
    if (res.ok || accept.includes(res.status)) return res;
    const detail = await problemDetail(res);
    if (res.status >= 400 && res.status < 500) throw new ExecutorRejected(res.status, detail);
    throw new ExecutorUnavailable(`executor answered ${res.status}: ${detail}`);
  }
}

async function problemDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const p = JSON.parse(text) as { detail?: unknown; title?: unknown };
    if (typeof p.detail === 'string') return p.detail;
    return typeof p.title === 'string' ? p.title : res.statusText;
  } catch {
    return text.slice(0, 500) || res.statusText;
  }
}
