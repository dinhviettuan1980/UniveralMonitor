import http from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * UniveralMonitor: the people part (Python, people/serve.py) is served under /u on this same
 * site, so one address works on the computer and the iPhone. Requests are streamed as they
 * are (bodies untouched, no parsing); "/u" is stripped and sent as X-Forwarded-Prefix so the
 * people pages rewrite their own links.
 *
 * PEOPLE_URL (default http://127.0.0.1:8798) is where people/serve.py listens; empty turns it off.
 */
export const PEOPLE_PREFIX = '/u';

export async function registerPeopleProxy(app: FastifyInstance, target: string): Promise<void> {
  if (!target) return;
  const base = new URL(target);
  await app.register(async (scope) => {
    // Keep the raw request stream for piping: no body parser in this scope.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _payload, done) => done(null));

    const forward = (req: FastifyRequest, reply: FastifyReply) => {
      const rest = req.url.slice(PEOPLE_PREFIX.length) || '/';
      const headers = { ...req.headers };
      delete headers.connection;
      headers.host = base.host;
      headers['x-forwarded-prefix'] = PEOPLE_PREFIX;
      headers['x-forwarded-proto'] = (req.headers['x-forwarded-proto'] as string) ?? req.protocol;
      headers['x-real-ip'] = req.ip;
      reply.hijack();
      const up = http.request(
        { hostname: base.hostname, port: base.port || 80, method: req.method, path: rest.startsWith('/') ? rest : `/${rest}`, headers },
        (res) => {
          reply.raw.writeHead(res.statusCode ?? 502, res.headers);
          res.pipe(reply.raw);
        },
      );
      up.setTimeout(60_000, () => up.destroy(new Error('timeout')));
      up.on('error', () => {
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        }
        reply.raw.end('Phần quan sát người chưa chạy (people/serve.py).');
      });
      req.raw.pipe(up);
    };

    scope.all(PEOPLE_PREFIX, (req, reply) => reply.redirect(`${PEOPLE_PREFIX}/`));
    scope.all(`${PEOPLE_PREFIX}/*`, forward);
  });
}
