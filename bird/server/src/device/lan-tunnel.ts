import net from 'node:net';
import type { Logger } from '../logger.js';
import { errorMessage } from '../util/errors.js';
import type { PhoneLink } from './phone-link.js';

/**
 * Reach a host on the home LAN through the phone app, for libraries that only
 * take an address: each LAN host gets a local port on 127.0.0.1 whose
 * connections the phone opens to host:port on its Wi‑Fi. The Tapo library
 * builds `http://${ip}/app`, so it accepts "127.0.0.1:41234" as the "ip".
 */
export class LanTunnel {
  private readonly forwards = new Map<string, Promise<string>>();
  private readonly servers: net.Server[] = [];

  constructor(
    private readonly phone: PhoneLink,
    private readonly log: Logger,
  ) {}

  get available(): boolean {
    return this.phone.connected;
  }

  /** "127.0.0.1:port" that reaches host:port on the phone's LAN. */
  address(host: string, port = 80): Promise<string> {
    const key = `${host}:${port}`;
    let p = this.forwards.get(key);
    if (!p) {
      p = this.listen(host, port);
      this.forwards.set(key, p);
      p.catch(() => this.forwards.delete(key));
    }
    return p;
  }

  close(): void {
    for (const s of this.servers) s.close();
    this.servers.length = 0;
    this.forwards.clear();
  }

  private listen(host: string, port: number): Promise<string> {
    const server = net.createServer((sock) => {
      sock.pause();
      sock.on('error', () => undefined);
      this.phone
        .tcpOpen(host, port, {
          onData: (d) => sock.write(d),
          onClose: () => sock.end(),
        })
        .then(
          (ch) => {
            sock.on('data', (d: Buffer) => ch.write(d));
            sock.on('close', () => ch.close());
            sock.resume();
          },
          (err: unknown) => {
            this.log.debug({ host, port, err: errorMessage(err) }, 'đường hầm LAN lỗi');
            sock.destroy();
          },
        );
    });
    this.servers.push(server);
    return new Promise<string>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const a = server.address() as net.AddressInfo;
        resolve(`127.0.0.1:${a.port}`);
      });
    });
  }
}
