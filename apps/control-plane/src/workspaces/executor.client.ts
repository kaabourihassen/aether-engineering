import { assertContract, type ExecutionProfile, type GitPushRequest, type GitPushResult, type GitStatusResult, type WorkflowChangesResult, type WorkspaceProvisionRequest, type WorkspaceProvisionResult } from '@aether/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/** The executor refused the request (4xx): retrying the same request cannot succeed. */
export class ExecutorRejected extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    /** The problem's code (e.g. a push refusal's BRANCH_POLICY, IN-78). */
    readonly code = '',
  ) {
    super(`executor rejected the request (${status}): ${detail}`);
  }
}

/** The executor is unreachable or failed (network error, timeout, 5xx): the outbox retries with backoff. */
export class ExecutorUnavailable extends Error {}

const TIMEOUT_MS = 30_000;

/** IN-144: the executor's answer to git:update-base. */
export interface BaseUpdate {
  updated: boolean;
  conflict: boolean;
  conflicts: string[];
  /** IN-149: with keepConflicts, the merge is left in progress in the worktree for the developer to resolve. */
  inProgress?: boolean;
  baseSha: string;
  headSha: string;
}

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

  /** IN-78: the policy-checked push of the task branch. The token is in the body only; it is never logged. */
  async push(workspaceId: string, req: GitPushRequest): Promise<GitPushResult> {
    const res = await this.call('POST', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/git:push`, assertContract('GitPushRequest', req), [], 120_000);
    return assertContract('GitPushResult', await res.json());
  }

  /** IN-163: the task branch's .github/workflows changes at `headSha` (contents and diff), for the PO's approval. */
  async workflowChanges(workspaceId: string, headSha: string): Promise<WorkflowChangesResult> {
    const res = await this.call('GET', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/workflow-changes?headSha=${encodeURIComponent(headSha)}`, undefined);
    return assertContract('WorkflowChangesResult', await res.json());
  }

  /** IN-144: merge the default branch into the task branch; a conflict changes nothing and is reported. */
  async updateBase(workspaceId: string, req: { defaultBranch: string; token?: string; keepConflicts?: boolean }): Promise<BaseUpdate> {
    const res = await this.call('POST', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/git:update-base`, req, [], 120_000);
    return (await res.json()) as BaseUpdate;
  }

  /** M6c: a stored artifact's bytes by sha256, or null when the executor's store has none. */
  async artifact(sha256: string): Promise<Buffer | null> {
    const res = await this.call('GET', `/v1/admin/artifacts/${encodeURIComponent(sha256)}`, undefined, [404], 120_000);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    return Buffer.from(await res.arrayBuffer());
  }

  /** M7b (U-16): delete an expired artifact's bytes. 'recent': stored again within a day, kept for now. */
  async deleteArtifact(sha256: string): Promise<'deleted' | 'absent' | 'recent'> {
    const res = await this.call('DELETE', `/v1/admin/artifacts/${encodeURIComponent(sha256)}`, undefined, [404, 409]);
    await res.body?.cancel();
    return res.status === 404 ? 'absent' : res.status === 409 ? 'recent' : 'deleted';
  }

  /** IN-136: replace a live workspace's profile snapshot. 'absent': the executor has no ready workspace by that id. */
  async replaceProfile(workspaceId: string, profile: ExecutionProfile): Promise<'replaced' | 'absent'> {
    const res = await this.call('PUT', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/execution-profile`, assertContract('ExecutionProfile', profile), [404]);
    await res.body?.cancel();
    return res.status === 404 ? 'absent' : 'replaced';
  }

  /** A workspace the executor does not know is already gone: 404 counts as done. */
  async teardown(workspaceId: string): Promise<void> {
    await this.call('DELETE', `/v1/admin/workspaces/${encodeURIComponent(workspaceId)}`, undefined, [404]);
  }

  private async call(method: string, path: string, body: unknown, accept: number[] = [], timeoutMs = TIMEOUT_MS): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.config.EXECUTOR_URL), {
        method,
        headers: {
          authorization: `Bearer ${this.config.serviceTokens.executor}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ExecutorUnavailable(`executor unreachable: ${(err as Error).message}`);
    }
    if (res.ok || accept.includes(res.status)) return res;
    const { detail, code } = await problemDetail(res);
    if (res.status >= 400 && res.status < 500) throw new ExecutorRejected(res.status, detail, code);
    throw new ExecutorUnavailable(`executor answered ${res.status}: ${detail}`);
  }
}

async function problemDetail(res: Response): Promise<{ detail: string; code: string }> {
  const text = await res.text().catch(() => '');
  try {
    const p = JSON.parse(text) as { detail?: unknown; title?: unknown; code?: unknown };
    const code = typeof p.code === 'string' ? p.code : '';
    if (typeof p.detail === 'string') return { detail: p.detail, code };
    return { detail: typeof p.title === 'string' ? p.title : res.statusText, code };
  } catch {
    return { detail: text.slice(0, 500) || res.statusText, code: '' };
  }
}
