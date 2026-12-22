/**
 * An in-process fake of the GitHub REST endpoints Aether uses (M4a): App JWT auth, installation tokens, installation
 * repositories, rulesets and classic protection. It verifies App JWTs against the key it generated and installation
 * tokens against the ones it minted, so tests exercise real authentication.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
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
}

export class FakeGithub {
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
  private readonly tokens = new Map<string, MintedToken>();
  private failures: { status: number; headers: Record<string, string>; body: unknown }[] = [];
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

  reset(): void {
    this.failures = [];
    this.requests.length = 0;
    this.minted.length = 0;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as unknown) : undefined;
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    this.requests.push({ method: req.method ?? 'GET', path, authorization: req.headers.authorization, body });
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999', ...headers });
      res.end(JSON.stringify(data));
    };
    const failure = this.failures.shift();
    if (failure) return send(failure.status, failure.body, failure.headers);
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
          const token = `ghs_${randomBytes(18).toString('hex')}`;
          this.tokens.set(token, { installationId: inst.id, repositoryIds: b.repository_ids ?? null, permissions: b.permissions ?? inst.permissions });
          this.minted.push({ token, body });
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
