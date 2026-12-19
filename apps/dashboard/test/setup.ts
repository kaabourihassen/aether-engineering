import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { reachability, setCsrfToken } from '../src/api/client';
import { server } from './server';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  cleanup();
  server.resetHandlers();
  setCsrfToken(null);
  reachability.set(true);
});
afterAll(() => server.close());
