import { type Infra, startApp, startInfra, type TestApp } from './harness.js';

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

// M6 AC 5 (IN-119): the API is never a document. Even reached directly, not through the dashboard's nginx, its
// responses can't be sniffed into HTML, framed, or cached.
describe('API security headers', () => {
  it.each([
    ['an unauthenticated API call', '/api/v1/auth/me', 401],
    ['the health check', '/api/v1/health', 200],
    ['an unknown route', '/nope', 404],
  ])('%s carries nosniff, a deny-all CSP and no-store', async (_name, path, status) => {
    const res = await t.http.get(path);
    expect(res.status).toBe(status);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
