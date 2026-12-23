import { EventEmitter } from 'node:events';
import { RequestIdMiddleware } from '../src/common/request-id.middleware';

function call(incoming?: string) {
  const headers: Record<string, string> = {};
  const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader: (k: string, v: string) => { headers[k] = v; } });
  const req = { method: 'GET', path: '/x', header: () => incoming };
  const next = jest.fn();
  new RequestIdMiddleware().use(req as never, res as never, next);
  return { headers, res, next };
}

describe('RequestIdMiddleware', () => {
  it('reuses a well-formed incoming id', () => {
    expect(call('abcdef12-3456').headers['x-request-id']).toBe('abcdef12-3456');
  });

  it('replaces a malformed one with a UUID', () => {
    expect(call('<script>').headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('calls next once', () => {
    expect(call().next).toHaveBeenCalledTimes(1);
  });
});
