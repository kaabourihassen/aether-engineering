/**
 * An in-process fake of the GitHub REST endpoints Aether uses (M4a): App JWT auth, installation tokens, installation
 * repositories, rulesets and classic protection. It verifies App JWTs against the key it generated and installation
 * tokens against the ones it minted, so tests exercise real authentication.
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { importSPKI, jwtVerify } from 'jose';

export interface FakeRepo {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
  installationId: number;
}

export interface FakeInstallation {
  id: number;
  account: { login: string; type: 'User' | 'Organization' };
  permissions: Record<string, string>;
  events: string[];
  repository_selection: 'all' | 'selected';
}

interface MintedToken {
  installationId: number;
  repositoryIds: number[] | null;
  permissions: Record<string, string>;
}

export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
  ifNoneMatch?: string;
}

export interface FakePull {
  number: number;
  node_id: string;
  html_url: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  head: { ref: string; sha: string; label: string };
  base: { ref: string; sha: string };
  maintainer_can_modify: boolean;
  repo: string;
  merged_by?: { login: string } | null;
  merge_commit_sha?: string | null;
  updated_at?: string;
}

export interface FakeCheckSuite {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  app: { slug: string };
}

export class FakeGithub {
  /** Pull requests per `owner/repo` (doc 10 §6): list by head, create (422 on a second open PR of a head), get, patch. */
  pulls: FakePull[] = [];
  /** The SHA a branch's head is at on "GitHub" (the fake has no git): set by tests that push through a fake executor. */
  branchHeads: Record<string, string> = {};
  /** Ruleset details per id (GET /repos/{o}/{r}/rulesets/{id}). */
  rulesets: Record<number, { id: number; name: string; current_user_can_bypass?: string }> = {};
  /** Unified diffs per `owner/repo#number` (Accept: application/vnd.github.diff). */
  diffs: Record<string, string> = {};
  /** Check suites per `owner/repo:sha` (GET /repos/{o}/{r}/commits/{sha}/check-suites). */
  checkSuites: Record<string, FakeCheckSuite[]> = {};
  readonly privateKeyPem: string;
  private readonly publicKeyPem: string;
  readonly appId = 4242;
  installations: FakeInstallation[] = [];
  repos: FakeRepo[] = [];
  /** Ruleset rules per `owner/repo:branch` (GET /repos/{o}/{r}/rules/branches/{b}). */
  rules: Record<string, unknown[]> = {};
  /** Classic protection per `owner/repo:branch`; 'forbidden' answers 403 (no Administration read). */
  classicProtection: Record<string, object | 'forbidden'> = {};
  tokenTtlMs = 60 * 60 * 1000;
  readonly requests: RecordedRequest[] = [];
  readonly minted: { token: string; body: unknown }[] = [];
  /** Every token minted since start (not cleared by reset): the token scan looks for each (M4 AC 4). */
  readonly everMinted: string[] = [];
  /** Reviews submitted (doc 10 §7), per `owner/repo#number`; never cleared. An APPROVE is refused and counted. */
  readonly reviews: { repo: string; number: number; commit_id?: string; event: string; body?: string; comments?: unknown[] }[] = [];
  approveAttempts = 0;
  /** IN-143: merges the App made (`PUT /pulls/{n}/merge`), and the refusal the next ones get (405, as a ruleset gives). */
  readonly merges: { repo: string; number: number; sha?: string; merge_method?: string }[] = [];
  mergeRefusal: string | null = null;
  /** A review comment on a line above this is refused with 422, as GitHub refuses lines outside the diff. */
  commentLineLimit = Number.POSITIVE_INFINITY;
  private readonly tokens = new Map<string, MintedToken>();
  private failures: { status: number; headers: Record<string, string>; body: unknown }[] = [];
  private targeted: { method: string; path: RegExp; status: number; left: number }[] = [];
  private server?: Server;
  url = '';

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    // GitHub hands out PKCS#1 keys ("BEGIN RSA PRIVATE KEY"); the client must accept them.
    this.privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** The next `times` requests answer `status` (with headers, e.g. retry-after). */
  failNext(status: number, times = 1, headers: Record<string, string> = {}, body: unknown = { message: 'injected failure' }): void {
    for (let i = 0; i < times; i++) this.failures.push({ status, headers, body });
  }

  /** Requests matching `method` and `path` answer `status`, the next `times` times (0 clears the rule). */
  failWhen(method: string, path: RegExp, status: number, times: number): void {
    this.targeted = this.targeted.filter((f) => !(f.method === method && f.path.source === path.source));
    if (times > 0) this.targeted.push({ method, path, status, left: times });
  }

  reset(): void {
    this.failures = [];
    this.targeted = [];
    this.requests.length = 0;
    this.minted.length = 0;
    this.reviews.length = 0;
    this.approveAttempts = 0;
    this.merges.length = 0;
    this.mergeRefusal = null;
  }

  /** The scope a request's `authorization` token was minted with (undefined for an unknown token). */
  scopeOf(authorization: string | undefined): { repositoryIds: number[] | null; permissions: Record<string, string> } | undefined {
    const t = this.tokens.get((authorization ?? '').replace(/^(token|Bearer) /, ''));
    return t && { repositoryIds: t.repositoryIds, permissions: t.permissions };
  }

  /** The head SHA a fake push left for `owner/repo:branch`, and on its open PR (GitHub moves the PR with the branch). */
  setHead(fullName: string, branch: string, sha: string): void {
    this.branchHeads[`${fullName}:${branch}`] = sha;
    for (const p of this.pulls) if (p.repo === fullName && p.head.ref === branch && p.state === 'open') p.head.sha = sha;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as unknown) : undefined;
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const ifNoneMatch = req.headers['if-none-match'];
    this.requests.push({ method: req.method ?? 'GET', path, authorization: req.headers.authorization, body, ...(ifNoneMatch ? { ifNoneMatch } : {}) });
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999', ...headers });
      res.end(JSON.stringify(data));
    };
    /** GitHub's conditional requests: a matching If-None-Match answers 304 with no body. */
    const sendTagged = (data: unknown) => {
      const etag = `W/"${createHash('sha1').update(JSON.stringify(data)).digest('hex')}"`;
      if (ifNoneMatch === etag) {
        res.writeHead(304, { etag, 'x-ratelimit-remaining': '4999' });
        return void res.end();
      }
      return send(200, data, { etag });
    };
    const failure = this.failures.shift();
    if (failure) return send(failure.status, failure.body, failure.headers);
    const target = this.targeted.find((f) => f.left > 0 && f.method === req.method && f.path.test(path));
    if (target) {
      target.left--;
      return send(target.status, { message: 'injected failure' });
    }
    try {
      const auth = req.headers.authorization ?? '';
      if (path.startsWith('/app/')) {
        if (!(await this.validJwt(auth))) return send(401, { message: 'A JSON web token could not be decoded' });
        if (req.method === 'GET' && path === '/app/installations') return send(200, this.installations);
        const m = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path);
        const inst = m ? this.installations.find((i) => i.id === Number(m[1])) : undefined;
        if (!m || !inst) return send(404, { message: 'Not Found' });
        if (!m[2] && req.method === 'GET') return send(200, inst);
        if (m[2] && req.method === 'POST') {
          const b = (body ?? {}) as { repository_ids?: number[]; permissions?: Record<string, string> };
          const own = this.repos.filter((r) => r.installationId === inst.id).map((r) => r.id);
          if (b.repository_ids?.some((id) => !own.includes(id))) {
            return send(422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
          }
          // As GitHub does: a token cannot ask for a permission the installation was not granted.
          const missing = Object.keys(b.permissions ?? {}).filter((k) => !(k in inst.permissions));
          if (missing.length) return send(422, { message: `The permissions requested are not granted to this installation: ${missing.join(', ')}` });
          const token = `ghs_${randomBytes(18).toString('hex')}`;
          this.tokens.set(token, { installationId: inst.id, repositoryIds: b.repository_ids ?? null, permissions: b.permissions ?? inst.permissions });
          this.minted.push({ token, body });
          this.everMinted.push(token);
          return send(201, { token, expires_at: new Date(Date.now() + this.tokenTtlMs).toISOString(), permissions: b.permissions ?? inst.permissions });
        }
        return send(404, { message: 'Not Found' });
      }
      const minted = this.tokens.get(auth.replace(/^(token|Bearer) /, ''));
      if (!minted) return send(401, { message: 'Bad credentials' });
      const visible = this.repos.filter((r) => r.installationId === minted.installationId && (!minted.repositoryIds || minted.repositoryIds.includes(r.id)));
      if (path === '/installation/repositories') return send(200, { total_count: visible.length, repositories: visible.map(publicRepo) });
      const byId = /^\/repositories\/(\d+)$/.exec(path);
      if (byId) {
        const repo = visible.find((r) => r.id === Number(byId[1]));
        return repo ? send(200, publicRepo(repo)) : send(404, { message: 'Not Found' });
      }
      const rules = /^\/repos\/([^/]+\/[^/]+)\/rules\/branches\/(.+)$/.exec(path);
      if (rules) {
        if (!visible.some((r) => r.full_name === rules[1])) return send(404, { message: 'Not Found' });
        return send(200, this.rules[`${rules[1]}:${decodeURIComponent(rules[2]!)}`] ?? []);
      }
      const pulls = /^\/repos\/([^/]+\/[^/]+)\/pulls(?:\/(\d+))?$/.exec(path);
      if (pulls) {
        const full = pulls[1]!;
        const repo = visible.find((r) => r.full_name === full);
        if (!repo) return send(404, { message: 'Not Found' });
        const write = minted.permissions.pull_requests === 'write';
        const mine = this.pulls.filter((p) => p.repo === full);
        if (!pulls[2] && req.method === 'GET') {
          const head = url.searchParams.get('head');
          const state = url.searchParams.get('state') ?? 'open';
          return send(200, mine.filter((p) => (!head || p.head.label === head) && (state === 'all' || p.state === state)));
        }
        if (!write && req.method !== 'GET') return send(403, { message: 'Resource not accessible by integration' });
        if (!pulls[2] && req.method === 'POST') {
          const b = body as { title: string; head: string; base: string; body?: string; maintainer_can_modify?: boolean; draft?: boolean };
          const owner = full.split('/')[0]!;
          if (mine.some((p) => p.state === 'open' && p.head.ref === b.head)) {
            return send(422, { message: 'Validation Failed', errors: [{ message: `A pull request already exists for ${owner}:${b.head}.` }] });
          }
          const number = this.pulls.length + 1;
          const pr: FakePull = {
            number, node_id: `PR_${number}`, html_url: `https://github.com/${full}/pull/${number}`, title: b.title, body: b.body ?? '',
            state: 'open', draft: b.draft ?? false, merged: false, maintainer_can_modify: b.maintainer_can_modify ?? true, repo: full,
            head: { ref: b.head, sha: this.branchHeads[`${full}:${b.head}`] ?? '0'.repeat(40), label: `${owner}:${b.head}` },
            base: { ref: b.base, sha: 'b'.repeat(40) },
          };
          this.pulls.push(pr);
          return send(201, pr);
        }
        const pr = mine.find((p) => p.number === Number(pulls[2]));
        if (!pr) return send(404, { message: 'Not Found' });
        if (req.method === 'GET') {
          if (req.headers.accept === 'application/vnd.github.diff') {
            res.writeHead(200, { 'content-type': 'text/x-diff' });
            return void res.end(this.diffs[`${full}#${pr.number}`] ?? '');
          }
          return sendTagged(pr);
        }
        if (req.method === 'PATCH') {
          const b = body as { title?: string; body?: string };
          if (b.title !== undefined) pr.title = b.title;
          if (b.body !== undefined) pr.body = b.body;
          return send(200, pr);
        }
        return send(404, { message: 'Not Found' });
      }
      const merge = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/.exec(path);
      if (merge && req.method === 'PUT') {
        if (!visible.some((r) => r.full_name === merge[1])) return send(404, { message: 'Not Found' });
        if (minted.permissions.contents !== 'write') return send(403, { message: 'Resource not accessible by integration' });
        const pr = this.pulls.find((p) => p.repo === merge[1] && p.number === Number(merge[2]));
        if (!pr) return send(404, { message: 'Not Found' });
        const b = (body ?? {}) as { sha?: string; merge_method?: string };
        if (this.mergeRefusal) return send(405, { message: this.mergeRefusal });
        if (pr.state !== 'open') return send(405, { message: 'Pull Request is not mergeable' });
        if (b.sha && b.sha !== pr.head.sha) return send(409, { message: 'Head branch was modified. Review and try the merge again.' });
        this.merges.push({ repo: merge[1]!, number: pr.number, ...b });
        pr.state = 'closed';
        pr.merged = true;
        pr.merge_commit_sha = 'f'.repeat(40);
        pr.merged_by = { login: 'aether-app[bot]' };
        return send(200, { sha: pr.merge_commit_sha, merged: true, message: 'Pull Request successfully merged' });
      }
      const reviews = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/.exec(path);
      if (reviews && req.method === 'POST') {
        if (!visible.some((r) => r.full_name === reviews[1])) return send(404, { message: 'Not Found' });
        if (minted.permissions.pull_requests !== 'write') return send(403, { message: 'Resource not accessible by integration' });
        const b = body as { commit_id?: string; event: string; body?: string; comments?: unknown[] };
        if (b.event === 'APPROVE') {
          this.approveAttempts++;
          return send(422, { message: 'Aether must never approve' });
        }
        if ((b.comments ?? []).some((c) => Number((c as { line?: number }).line) > this.commentLineLimit)) {
          return send(422, { message: 'Unprocessable Entity', errors: ['Line could not be resolved'] });
        }
        this.reviews.push({ repo: reviews[1]!, number: Number(reviews[2]), ...b });
        return send(200, { id: 5000 + this.reviews.length, state: b.event === 'COMMENT' ? 'COMMENTED' : 'CHANGES_REQUESTED', commit_id: b.commit_id });
      }
      const suites = /^\/repos\/([^/]+\/[^/]+)\/commits\/([0-9a-f]{40})\/check-suites$/.exec(path);
      if (suites) {
        if (!visible.some((r) => r.full_name === suites[1])) return send(404, { message: 'Not Found' });
        const list = this.checkSuites[`${suites[1]}:${suites[2]}`] ?? [];
        return sendTagged({ total_count: list.length, check_suites: list });
      }
      const ruleset = /^\/repos\/([^/]+\/[^/]+)\/rulesets\/(\d+)$/.exec(path);
      if (ruleset) {
        const r = this.rulesets[Number(ruleset[2])];
        return r ? send(200, r) : send(404, { message: 'Not Found' });
      }
      const classic = /^\/repos\/([^/]+\/[^/]+)\/branches\/(.+)\/protection$/.exec(path);
      if (classic) {
        const v = this.classicProtection[`${classic[1]}:${decodeURIComponent(classic[2]!)}`];
        if (v === undefined) return send(404, { message: 'Branch not protected' });
        if (v === 'forbidden' || minted.permissions.administration === undefined) return send(403, { message: 'Resource not accessible by integration' });
        return send(200, v);
      }
      return send(404, { message: 'Not Found' });
    } catch (err) {
      return send(500, { message: (err as Error).message });
    }
  }

  private async validJwt(auth: string): Promise<boolean> {
    const jwt = auth.replace(/^Bearer /, '');
    try {
      const key = await importSPKI(this.publicKeyPem, 'RS256');
      const { payload } = await jwtVerify(jwt, key, { algorithms: ['RS256'] });
      return payload.iss === String(this.appId);
    } catch {
      return false;
    }
  }
}

function publicRepo(r: FakeRepo) {
  return { id: r.id, full_name: r.full_name, default_branch: r.default_branch, private: r.private, name: r.full_name.split('/')[1] };
}
