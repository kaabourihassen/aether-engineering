import { scrub } from '../common/redaction.js';
import type { GithubAppConfig } from '../config/config.js';
import type { AppAuth } from './app-auth.js';

const REVIEW_ROUTE = /\/pulls\/\d+\/reviews(\/\d+\/events)?$/;

export type GithubErrorCode = 'UPSTREAM_GITHUB' | 'NOT_FOUND' | 'FORBIDDEN' | 'RATE_LIMITED' | 'CIRCUIT_OPEN';

/** A GitHub failure. Its message is scrubbed of tokens and keys; no response body or header is kept on it. */
export class GithubError extends Error {
  constructor(
    readonly status: number,
    readonly code: GithubErrorCode,
    message: string,
  ) {
    super(scrub(message));
    this.name = 'GithubError';
  }
}

export interface GithubRequestOptions {
  auth: 'app' | { token: string };
  /** The installation the call is for: the circuit breaker and the rate-limit record are per installation. */
  installationId?: number;
  body?: unknown;
  headers?: Record<string, string>;
  etag?: string;
  /** The body as text, not JSON (e.g. a diff, Accept: application/vnd.github.diff). */
  raw?: boolean;
  /** Retries after the first attempt for 5xx, network errors and short rate limits (default 3). */
  retries?: number;
}

export interface GithubResponse<T> {
  status: number;
  data: T;
  etag?: string;
  headers: Headers;
}

export interface ClientDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  fetch?: typeof fetch;
}

const BASE_BACKOFF_MS = 500;
const MAX_RATE_LIMIT_WAIT_MS = 60_000;
const CIRCUIT_THRESHOLD = 5;
const CIRCUIT_OPEN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

interface Circuit {
  failures: number;
  openUntil: number;
}

/**
 * The only HTTP path to GitHub (IN-73): retries 5xx and network errors with exponential backoff and jitter, waits out
 * short rate limits (retry-after / x-ratelimit-reset up to 60 s), records x-ratelimit-remaining per installation and
 * opens a per-installation circuit after 5 consecutive failures for 60 s.
 */
export class GithubClient {
  private readonly circuits = new Map<string, Circuit>();
  private readonly remaining = new Map<string, number>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: GithubAppConfig,
    private readonly auth: AppAuth,
    deps: ClientDeps = {},
  ) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.fetchImpl = deps.fetch ?? fetch;
  }

  rateLimitRemaining(installationId?: number): number | undefined {
    return this.remaining.get(key(installationId));
  }

  async request<T>(method: string, path: string, opts: GithubRequestOptions): Promise<GithubResponse<T>> {
    // Doc 10 §7: the App never submits APPROVE, by any review route (create, or submit a pending review).
    if (method === 'POST' && REVIEW_ROUTE.test(path) && (opts.body as { event?: unknown } | undefined)?.event === 'APPROVE') {
      throw new GithubError(400, 'FORBIDDEN', `refused ${method} ${path}: the App never submits APPROVE`);
    }
    const k = key(opts.installationId);
    const circuit = this.circuits.get(k) ?? { failures: 0, openUntil: 0 };
    this.circuits.set(k, circuit);
    if (circuit.openUntil > this.now()) {
      throw new GithubError(503, 'CIRCUIT_OPEN', `GitHub calls for ${k} are paused after repeated failures`);
    }
    const retries = opts.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(this.config.apiUrl + path, {
          method,
          headers: await this.headers(opts),
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        if (attempt < retries) {
          await this.sleep(this.backoff(attempt));
          continue;
        }
        this.fail(circuit);
        throw new GithubError(502, 'UPSTREAM_GITHUB', `GitHub ${method} ${path} failed: ${(err as Error).message}`);
      }
      const left = res.headers.get('x-ratelimit-remaining');
      if (left !== null && Number.isFinite(Number(left))) this.remaining.set(k, Number(left));

      if (res.status < 400) {
        circuit.failures = 0;
        circuit.openUntil = 0;
        const text = res.status === 204 || res.status === 304 ? '' : await res.text();
        return { status: res.status, data: (opts.raw ? text : text ? JSON.parse(text) : undefined) as T, etag: res.headers.get('etag') ?? undefined, headers: res.headers };
      }
      const message = await errorMessage(res);
      const wait = this.rateLimitWait(res);
      if (wait !== null) {
        if (wait <= MAX_RATE_LIMIT_WAIT_MS && attempt < retries) {
          await this.sleep(wait);
          continue;
        }
        throw new GithubError(res.status, 'RATE_LIMITED', `GitHub ${method} ${path} is rate limited: ${message}`);
      }
      if (res.status >= 500) {
        if (attempt < retries) {
          await this.sleep(this.backoff(attempt));
          continue;
        }
        this.fail(circuit);
        throw new GithubError(res.status, 'UPSTREAM_GITHUB', `GitHub ${method} ${path} → ${res.status}: ${message}`);
      }
      const code: GithubErrorCode = res.status === 404 ? 'NOT_FOUND' : res.status === 401 || res.status === 403 ? 'FORBIDDEN' : 'UPSTREAM_GITHUB';
      throw new GithubError(res.status, code, `GitHub ${method} ${path} → ${res.status}: ${message}`);
    }
  }

  private async headers(opts: GithubRequestOptions): Promise<Record<string, string>> {
    const authorization = opts.auth === 'app' ? `Bearer ${await this.auth.jwt()}` : `token ${opts.auth.token}`;
    return {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'aether-engineering',
      authorization,
      ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(opts.etag ? { 'if-none-match': opts.etag } : {}),
      ...opts.headers,
    };
  }

  /** The wait a rate-limited answer asks for, in ms; null when the answer is not a rate limit. */
  private rateLimitWait(res: Response): number | null {
    const limited = res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')));
    if (!limited) return null;
    const after = Number(res.headers.get('retry-after'));
    if (Number.isFinite(after) && after > 0) return after * 1000;
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - this.now());
    return BASE_BACKOFF_MS;
  }

  private backoff(attempt: number): number {
    return Math.round(BASE_BACKOFF_MS * 2 ** attempt * (0.5 + this.random()));
  }

  private fail(circuit: Circuit): void {
    circuit.failures += 1;
    if (circuit.failures >= CIRCUIT_THRESHOLD) circuit.openUntil = this.now() + CIRCUIT_OPEN_MS;
  }
}

function key(installationId?: number): string {
  return installationId === undefined ? 'app' : `installation ${installationId}`;
}

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { message?: unknown };
    if (typeof body.message === 'string') return body.message.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}
