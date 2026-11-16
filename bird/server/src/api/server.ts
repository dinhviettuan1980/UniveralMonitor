import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, {
  type FastifyRequest,
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
} from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import type { ApiErrorBody } from '@birdmonitor/shared';
import type { AppContext } from '../app/context.js';
import { AppError } from '../util/errors.js';
import { Auth, FailedAuthLimiter, bearerToken } from './auth.js';
import { registerPeopleProxy } from './people-proxy.js';
import { registerRoutes } from './routes.js';
import { registerStreamRoutes } from './streams.js';
import { WsHub } from './ws.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    public?: boolean;
  }
}

/** GET endpoints that may authenticate with a short-lived ?t= media token. */
const MEDIA_TOKEN_ROUTES = [
  /^\/api\/stream$/,
  /^\/api\/audio(\.mp3)?$/,
  /^\/api\/snapshot$/,
  /^\/api\/media\//,
  /^\/api\/sounds\/[^/]+\/file$/,
  /^\/ws$/,
];

function resolveWebDist(configured?: string): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    configured,
    path.resolve(here, '../../../web/dist'),
    path.resolve(process.cwd(), 'web/dist'),
  ];
  return candidates.find((p): p is string => Boolean(p && existsSync(path.join(p, 'index.html'))));
}

export async function createServer(ctx: AppContext): Promise<{ app: FastifyInstance; ws: WsHub }> {
  const env = ctx.config.env;
  const app = Fastify({
    loggerInstance: ctx.log.child({ component: 'http' }) as FastifyBaseLogger,
    logController: new LogController({ disableRequestLogging: true }),
    // nginx on the same host terminates TLS; trust its X-Forwarded-For.
    trustProxy: ['127.0.0.1', '::1'],
    bodyLimit: Math.max(env.TALK_UPLOAD_MAX_BYTES, 1024 * 1024),
  });

  const auth = new Auth(env.API_TOKEN);
  const limiter = new FailedAuthLimiter();
  if (!auth.required)
    ctx.log.warn('API_TOKEN trống: tắt xác thực, ai có địa chỉ cũng truy cập được');

  // Raw audio uploads (iOS sends m4a directly as the body).
  app.addContentTypeParser(
    /^(audio|video)\/.*/,
    { parseAs: 'buffer', bodyLimit: env.TALK_UPLOAD_MAX_BYTES },
    (_req, body, done) => done(null, body),
  );

  await app.register(fastifyMultipart, {
    limits: { fileSize: env.SOUND_UPLOAD_MAX_BYTES, files: 1, fields: 10 },
  });
  // The phone app sends camera keyframes and snapshot JPEGs over /ws; 64 KB cut
  // it off every few minutes.
  await app.register(fastifyWebsocket, { options: { maxPayload: 8 * 1024 * 1024 } });

  const webDist = resolveWebDist(env.WEB_DIST_DIR);
  await app.register(fastifyStatic, {
    root: webDist ?? ctx.paths.root,
    serve: webDist !== undefined,
    wildcard: false,
    index: ['index.html'],
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`))
        res.header('cache-control', 'public, max-age=31536000, immutable');
      else res.header('cache-control', 'no-cache');
    },
  });

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0]!;
    if (!url.startsWith('/api/') && url !== '/ws') return;
    if (req.routeOptions.config.public || !auth.required) return;
    const ip = req.ip;
    if (limiter.isBlocked(ip)) {
      return reply
        .code(429)
        .send(errorBody('AUTH_LOCKED', 'Quá nhiều lần xác thực sai, thử lại sau 15 phút'));
    }
    if (auth.verifyApiToken(bearerToken(req.headers.authorization))) return;
    const t = (req.query as Record<string, string | undefined>).t;
    if (
      req.method === 'GET' &&
      t &&
      MEDIA_TOKEN_ROUTES.some((r) => r.test(url)) &&
      auth.verifyMediaToken(t)
    )
      return;
    limiter.recordFailure(ip);
    ctx.log.warn({ ip, url }, 'xác thực thất bại');
    return reply.code(401).send(errorBody('UNAUTHORIZED', 'Thiếu hoặc sai token xác thực'));
  });

  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      if (err.status >= 500) req.log.warn({ code: err.code, err: err.message }, 'request failed');
      return reply.code(err.status).send(errorBody(err.code, err.message, err.details));
    }
    const fe = err as FastifyError;
    if (fe.validation || (fe.statusCode && fe.statusCode < 500)) {
      return reply.code(fe.statusCode ?? 400).send(errorBody(fe.code ?? 'BAD_REQUEST', fe.message));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(errorBody('INTERNAL', 'Lỗi máy chủ, xem log để biết chi tiết'));
  });

  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0]!;
    if (req.method === 'GET' && webDist && !url.startsWith('/api/') && url !== '/ws') {
      // SPA fallback
      return reply.header('cache-control', 'no-cache').sendFile('index.html', webDist);
    }
    return reply.code(404).send(errorBody('NOT_FOUND', 'Không tìm thấy'));
  });

  await registerPeopleProxy(app, env.PEOPLE_URL);
  registerRoutes(app, ctx, auth);
  registerStreamRoutes(app, ctx);

  const ws = new WsHub(ctx);
  app.get(
    '/ws',
    { websocket: true },
    (socket, req: FastifyRequest<{ Querystring: { role?: string } }>) => {
      // The speaker page shares /ws (matches nginx's WebSocket location).
      if (req.query.role === 'speaker') ctx.speakerHub.accept(socket);
      else if (req.query.role === 'camera') ctx.camera.phone.accept(socket);
      else if (req.query.role === 'call') ctx.calls.accept(socket);
      else void ws.accept(socket);
    },
  );
  ws.start();

  return { app, ws };
}

function errorBody(code: string, message: string, details?: unknown): ApiErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}
