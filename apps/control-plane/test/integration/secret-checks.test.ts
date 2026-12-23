import { secretCheck } from '../../src/retention/secret-checks.service.js';
import { type Infra, startApp, startInfra, type TestApp } from './harness.js';

// M7b final review (IN-121): the control plane records a check value per secret at start, so a backup carries them.
let infra: Infra;
let t: TestApp;
beforeAll(async () => {
  infra = await startInfra();
  t = await startApp(infra);
});
afterAll(async () => {
  await t?.close();
  await infra?.stop();
});

it('records a check value for every secret the data depends on, and none of the secrets', async () => {
  const rows = (await infra.ownerPool.query<{ name: string; check_sha256: string }>('SELECT name, check_sha256 FROM platform_secret_checks ORDER BY name')).rows;
  const c = t.config;
  expect(rows).toEqual([
    { name: 'evidence_signing_key', check_sha256: secretCheck('evidence_signing_key', c.evidenceSigningKey) },
    { name: 'executor_service_token', check_sha256: secretCheck('executor_service_token', c.serviceTokens.executor) },
    { name: 'kek', check_sha256: secretCheck('kek', c.kek.toString('base64')) },
    { name: 'runtime_service_token', check_sha256: secretCheck('runtime_service_token', c.serviceTokens.agentRuntime) },
    { name: 'token_signing_key', check_sha256: secretCheck('token_signing_key', c.tokenSigningKeyPem.trim()) },
  ]);
});
