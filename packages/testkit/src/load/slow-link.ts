import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

const REFILL_MS = 50;

export class SlowLink {
  readonly url: string;
  private readonly server: Server;
  private readonly sockets: Set<Socket>;

  private constructor(server: Server, sockets: Set<Socket>, path: string) {
    this.server = server;
    this.sockets = sockets;
    this.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  }

  static async open(target: string, bytesPerSecond: number): Promise<SlowLink> {
    const { hostname, port, pathname } = new URL(target);
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      const upstream = connect({ host: hostname, port: Number(port) });
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.once('close', () => {
          sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
        socket.on('error', () => socket.destroy());
      }
      client.pipe(upstream);
      trickle(upstream, client, bytesPerSecond);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return new SlowLink(server, sockets, pathname);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}

function trickle(source: Socket, target: Socket, bytesPerSecond: number): void {
  const share = Math.max(1, Math.floor((bytesPerSecond * REFILL_MS) / 1_000));
  source.pause();
  const timer = setInterval(() => {
    const available = source.readableLength;
    const data = (source.read(Math.min(share, available === 0 ? share : available)) ?? source.read()) as Buffer | null;
    if (data !== null) target.write(data);
  }, REFILL_MS);
  source.once('close', () => clearInterval(timer));
}
