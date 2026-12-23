import { connect, createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

export interface Target {
  host: string;
  port: number;
}

/**
 * A TCP proxy between the app and a container, so the container can be restarted (Docker gives it a new host port)
 * while the app keeps the address it was configured with (M7c resilience tests, doc 14 §4). `target` is asked on
 * every new connection; `cut()` drops every open connection, as a restart does.
 */
export class ChaosProxy {
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private blocked = false;

  async start(target: () => Target | Promise<Target>): Promise<number> {
    this.server = createServer((client) => {
      if (this.blocked) {
        client.destroy(); // the service is down: connections are refused
        return;
      }
      this.track(client);
      client.pause();
      Promise.resolve(target()).then(
        ({ host, port }) => {
          const upstream = connect(port, host);
          this.track(upstream);
          upstream.on('close', () => client.destroy());
          client.on('close', () => upstream.destroy());
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        },
        () => client.destroy(),
      );
    });
    await new Promise<void>((ok) => this.server!.listen(0, '127.0.0.1', ok));
    return (this.server.address() as AddressInfo).port;
  }

  cut(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  /** Drops every connection and refuses new ones until `unblock()`: the service is down. */
  block(): void {
    this.blocked = true;
    this.cut();
  }

  unblock(): void {
    this.blocked = false;
  }

  async stop(): Promise<void> {
    this.cut();
    await new Promise<void>((ok) => (this.server ? this.server.close(() => ok()) : ok()));
  }

  private track(s: Socket): void {
    this.sockets.add(s);
    s.on('error', () => s.destroy()); // a reset during a restart is expected
    s.on('close', () => this.sockets.delete(s));
  }
}
