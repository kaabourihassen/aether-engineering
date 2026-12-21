import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { sseSink } from '../../src/realtime/sse-sink.js';

/** A Response stand-in: write() answers as told; 'drain' and 'close' are emitted by the test. */
class FakeRes extends EventEmitter {
  destroyed = false;
  ended = false;
  writes: string[] = [];
  accept = true;
  write(f: string): boolean {
    this.writes.push(f);
    return this.accept;
  }
  end(): void {
    this.ended = true;
  }
}
const sinkOf = (res: FakeRes) => sseSink(res as unknown as Response);

describe('SSE sink (review M2e: a gone client stops the stream)', () => {
  it('reports a destroyed response as gone without writing', async () => {
    const res = new FakeRes();
    res.destroyed = true;
    expect(await sinkOf(res).write('x')).toBe(false);
    expect(res.writes).toEqual([]);
  });

  it('waits for drain when the socket buffer is full', async () => {
    const res = new FakeRes();
    res.accept = false;
    const pending = sinkOf(res).write('x');
    let settled = false;
    void pending.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    res.emit('drain');
    expect(await pending).toBe(true);
  });

  it('reports gone when the client closes while waiting for drain', async () => {
    const res = new FakeRes();
    res.accept = false;
    const pending = sinkOf(res).write('x');
    res.destroyed = true;
    res.emit('close');
    expect(await pending).toBe(false);
  });
});
