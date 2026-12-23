import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { loadConfig } from '../../src/config/config.js';
import { createPool } from '../../src/database/database.module.js';

/**
 * M7d (found by the M7c resilience test in CI): a database that accepts the connection and never answers (a restart
 * under way, a black-holed network) must fail the connection attempt after DB_CONNECT_TIMEOUT_MS, not hang it: a
 * hung attempt holds its request forever, and pool.end() waits for it on shutdown.
 */
let server: Server;
const sockets: Socket[] = [];
beforeAll(async () => {
  server = createServer((s) => sockets.push(s)); // accepts, never answers
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((ok) => server.close(() => ok()));
});

const config = (over: Record<string, string>) => loadConfig({
  KEK: Buffer.alloc(32, 1).toString('base64'), RUNTIME_SERVICE_TOKEN: 'r'.repeat(40), EXECUTOR_SERVICE_TOKEN: 'e'.repeat(40),
  DB_PASSWORD: 'db-password-123', EVIDENCE_SIGNING_KEY: 'evidence-key-123456',
  TOKEN_SIGNING_KEY: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  DB_HOST: '127.0.0.1', DB_PORT: String((server.address() as AddressInfo).port), ...over,
});

it('a connection the server never answers fails after DB_CONNECT_TIMEOUT_MS, and the pool still ends', async () => {
  const pool = createPool(config({ DB_CONNECT_TIMEOUT_MS: '1000' }));
  const t0 = Date.now();
  await expect(pool.query('SELECT 1')).rejects.toThrow(/timeout/i);
  expect(Date.now() - t0).toBeLessThan(4000);
  await pool.end();
}, 8000);

it('the connect timeout defaults to 10 s', () => {
  expect(config({}).DB_CONNECT_TIMEOUT_MS).toBe(10_000);
});
