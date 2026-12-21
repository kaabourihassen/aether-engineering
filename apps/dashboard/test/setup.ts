import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { reachability, setCsrfToken } from '../src/api/client';
import { FakeEventSource } from './eventSource';
import { installFrames, resetFrames } from './frames';
import { server } from './server';

vi.stubGlobal('EventSource', FakeEventSource);
installFrames();

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  cleanup();
  server.resetHandlers();
  setCsrfToken(null);
  reachability.set(true);
  FakeEventSource.instances = [];
  resetFrames();
});
afterAll(() => server.close());
