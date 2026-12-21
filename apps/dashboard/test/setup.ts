import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { reachability, setCsrfToken } from '../src/api/client';
import { FakeEventSource } from './eventSource';
import { server } from './server';

vi.stubGlobal('EventSource', FakeEventSource);

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  cleanup();
  server.resetHandlers();
  setCsrfToken(null);
  reachability.set(true);
  FakeEventSource.instances = [];
});
afterAll(() => server.close());
