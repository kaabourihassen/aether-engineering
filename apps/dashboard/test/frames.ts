/** A manual animation-frame queue: callbacks run only when a test calls `flushFrames()`. */
let queue = new Map<number, FrameRequestCallback>();
let next = 1;

export function installFrames(): void {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = next++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queue.delete(id));
}

export function flushFrames(): void {
  const due = [...queue.values()];
  queue = new Map();
  due.forEach((cb) => cb(performance.now()));
}

export function resetFrames(): void {
  queue = new Map();
}
