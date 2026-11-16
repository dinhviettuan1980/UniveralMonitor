import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerPeopleProxy } from '../src/api/people-proxy.js';

describe('people proxy (/u)', () => {
  const seen: { method?: string; url?: string; prefix?: string; body: string }[] = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, prefix: req.headers['x-forwarded-prefix'] as string, body });
      if (req.url === '/go') {
        res.writeHead(303, { location: '/u/home' }).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end(`ok ${req.method} ${req.url}`);
    });
  });
  const app = Fastify();
  let base = '';

  beforeAll(async () => {
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const port = (upstream.address() as AddressInfo).port;
    await registerPeopleProxy(app, `http://127.0.0.1:${port}`);
    app.get('/api/health', async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app.close();
    upstream.close();
  });

  it('strips /u and sends the prefix', async () => {
    const r = await fetch(`${base}/u/home?x=1`);
    expect(await r.text()).toBe('ok GET /home?x=1');
    expect(seen.at(-1)?.prefix).toBe('/u');
  });

  it('passes a form body through untouched', async () => {
    const r = await fetch(`${base}/u/home/focus`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'pid=3&x=%C4%90',
    });
    expect(r.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/home/focus', body: 'pid=3&x=%C4%90' });
  });

  it('keeps redirects and leaves other routes alone', async () => {
    const r = await fetch(`${base}/u/go`, { redirect: 'manual' });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/u/home');
    expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true });
    const bare = await fetch(`${base}/u`, { redirect: 'manual' });
    expect(bare.headers.get('location')).toBe('/u/');
  });
});
