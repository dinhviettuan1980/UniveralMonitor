import { execFile } from 'node:child_process';
import net from 'node:net';
import { promisify } from 'node:util';
import type { Logger } from '../logger.js';
import { errorMessage } from '../util/errors.js';

const run = promisify(execFile);

/** Largest subnet scanned (a /22 = 1022 hosts); bigger routes are skipped. */
const MIN_PREFIX = 22;

export interface FoundPlug {
  ip: string;
  nickname: string;
  model: string;
  mac: string;
}

/** Every host address of an IPv4 CIDR (network and broadcast left out). */
export function hostsOf(cidr: string): string[] {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr.trim());
  if (!m) return [];
  const prefix = Number(m[5]);
  if (prefix < MIN_PREFIX || prefix > 32) return [];
  const base = m.slice(1, 5).reduce((n, o) => n * 256 + Number(o), 0);
  const size = 2 ** (32 - prefix);
  const net = base - (base % size);
  const toIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
  if (size === 1) return [toIp(net)];
  return Array.from({ length: size - 2 }, (_, i) => toIp(net + i + 1));
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * Home subnets the VPS can reach: the private IPv4 routes that Tailscale peers
 * (the phone acting as subnet router) advertise. No sudo needed to read them.
 */
export async function tailscaleRoutes(): Promise<string[]> {
  const { stdout } = await run('tailscale', ['status', '--json'], { timeout: 10_000 });
  const status = JSON.parse(stdout) as { Peer?: Record<string, { PrimaryRoutes?: string[] }> };
  const routes = Object.values(status.Peer ?? {}).flatMap((p) => p.PrimaryRoutes ?? []);
  return [...new Set(routes.filter((r) => PRIVATE.test(r)))];
}

function portOpen(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

/**
 * Finds a Tapo plug on the home LAN without knowing its IP: probes port 80 on
 * every host of the subnets, then logs in to the hosts that answer with the
 * Tapo account. Only plugs of that account can log in, so nothing else matches.
 * With `name`, the plug's nickname in the Tapo app must match (case-insensitive);
 * otherwise the first plug not in `exclude` wins.
 */
export async function findTapoPlug(o: {
  email: string;
  password: string;
  subnets: string[];
  name?: string;
  exclude?: string[];
  log: Logger;
  /**
   * Scan from inside the home LAN (the phone app) instead of over Tailscale:
   * the hosts with port 80 open, and the address to dial for each.
   */
  lan?: { hosts: () => Promise<string[]>; address: (ip: string) => Promise<string> };
}): Promise<FoundPlug | undefined> {
  const open: string[] = [];
  if (o.lan) {
    open.push(...(await o.lan.hosts()).filter((ip) => !o.exclude?.includes(ip)));
  } else {
    const hosts = o.subnets.flatMap(hostsOf).filter((ip) => !o.exclude?.includes(ip));
    for (let i = 0; i < hosts.length; i += 64) {
      const batch = hosts.slice(i, i + 64);
      const res = await Promise.all(batch.map((ip) => portOpen(ip, 80, 800)));
      batch.forEach((ip, j) => res[j] && open.push(ip));
    }
  }
  o.log.debug({ subnets: o.subnets, open }, 'dò ổ Tapo: các máy mở cổng 80');
  const { loginDeviceByIp } = await import('tp-link-tapo-connect');
  const want = o.name?.trim().toLowerCase();
  for (const ip of open) {
    try {
      const dial = o.lan ? await o.lan.address(ip) : ip;
      const device = await withTimeout(loginDeviceByIp(o.email, o.password, dial), 6000);
      const info = (await withTimeout(device.getDeviceInfo(), 6000)) as {
        nickname?: string;
        model?: string;
        mac?: string;
        type?: string;
      };
      const found = {
        ip,
        nickname: info.nickname ?? '',
        model: info.model ?? '',
        mac: info.mac ?? '',
      };
      if (!/PLUG/i.test(info.type ?? '') && !/^P1/i.test(found.model)) continue;
      if (want && found.nickname.trim().toLowerCase() !== want) continue;
      return found;
    } catch (err) {
      o.log.debug({ ip, err: errorMessage(err) }, 'không phải ổ Tapo của tài khoản');
    }
  }
  return undefined;
}
