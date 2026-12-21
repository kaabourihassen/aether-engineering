import type { Response } from 'express';
import type { StreamSink } from './run-stream.service.js';

/**
 * An SSE sink over a raw Express response. `write` resolves false once the client is gone, and waits for `drain`
 * when the socket buffer is full, so a slow client is paced instead of buffered without bound.
 */
export function sseSink(res: Response): StreamSink {
  return {
    write: (frame) => {
      if (res.destroyed) return Promise.resolve(false);
      if (res.write(frame)) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve(!res.destroyed);
        };
        res.on('drain', done);
        res.on('close', done);
      });
    },
    end: () => {
      if (!res.destroyed) res.end();
    },
  };
}
