/** Reads a text/event-stream response into events until `until` says stop or the server closes the stream. */
export interface SseEvent {
  event: string;
  id?: string;
  data: string;
  comment?: boolean;
}

export async function readSse(res: Response, until: (events: SseEvent[]) => boolean, timeoutMs = 10_000): Promise<{ events: SseEvent[]; closed: boolean }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const timer = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), deadline - Date.now()));
    const next = await Promise.race([reader.read(), timer]);
    if (next === 'timeout') break;
    if (next.done) return { events, closed: true };
    buffer += decoder.decode(next.value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const e: SseEvent = { event: 'message', data: '' };
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) e.comment = true;
        else if (line.startsWith('event: ')) e.event = line.slice(7);
        else if (line.startsWith('id: ')) e.id = line.slice(4);
        else if (line.startsWith('data: ')) e.data += line.slice(6);
      }
      if (!e.comment) events.push(e);
    }
    if (until(events)) {
      await reader.cancel();
      return { events, closed: false };
    }
  }
  await reader.cancel();
  return { events, closed: false };
}
