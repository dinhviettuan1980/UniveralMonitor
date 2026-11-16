import { sign, createPrivateKey, type KeyObject } from 'node:crypto';
import http2 from 'node:http2';
import type { Logger } from '../logger.js';

export const APNS_HOST_PRODUCTION = 'https://api.push.apple.com';
export const APNS_HOST_SANDBOX = 'https://api.sandbox.push.apple.com';

/** Apple rejects tokens older than 1 h and throttles refreshes faster than every 20 min. */
const TOKEN_REFRESH_MS = 45 * 60_000;

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** Build an APNs provider token: JWT signed with ES256 using the .p8 key. */
export function createProviderToken(
  key: KeyObject,
  keyId: string,
  teamId: string,
  issuedAtSec: number,
): string {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = base64url(JSON.stringify({ iss: teamId, iat: issuedAtSec }));
  const input = `${header}.${claims}`;
  // JOSE requires the raw r||s signature, not DER.
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${base64url(signature)}`;
}

export interface AlertPayloadInput {
  title: string;
  body: string;
  category?: string;
  threadId?: string;
  timeSensitive?: boolean;
  /** Ask the Notification Service Extension to attach this image (relative API path). */
  imagePath?: string;
  sound?: string;
  /** Custom keys delivered to the app. */
  data?: Record<string, string | number | boolean>;
}

/** Pure builder for the JSON body of an alert push (unit tested). */
export function buildAlertPayload(input: AlertPayloadInput): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    alert: { title: input.title, body: input.body },
    sound: input.sound ?? 'default',
    'interruption-level': input.timeSensitive ? 'time-sensitive' : 'active',
  };
  if (input.timeSensitive) aps['relevance-score'] = 1;
  if (input.category) aps.category = input.category;
  if (input.threadId) aps['thread-id'] = input.threadId;
  if (input.imagePath) aps['mutable-content'] = 1;
  const payload: Record<string, unknown> = { aps, ...(input.data ?? {}) };
  if (input.imagePath) payload.imagePath = input.imagePath;
  const size = Buffer.byteLength(JSON.stringify(payload));
  if (size > 4096) throw new Error(`APNs payload quá lớn (${size} bytes > 4096)`);
  return payload;
}

export interface ApnsSendResult {
  ok: boolean;
  status: number;
  reason?: string;
  apnsId?: string;
  /** Token is permanently invalid and should be removed. */
  unregister: boolean;
}

export interface ApnsOptions {
  keyPem: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  production: boolean;
  log: Logger;
}

/** Minimal APNs HTTP/2 client with a persistent connection and cached provider token. */
export class ApnsClient {
  private readonly key: KeyObject;
  private session: http2.ClientHttp2Session | undefined;
  private token: { value: string; at: number } | undefined;
  readonly host: string;

  constructor(private readonly o: ApnsOptions) {
    this.key = createPrivateKey(o.keyPem);
    this.host = o.production ? APNS_HOST_PRODUCTION : APNS_HOST_SANDBOX;
  }

  private providerToken(): string {
    const now = Date.now();
    if (!this.token || now - this.token.at > TOKEN_REFRESH_MS) {
      this.token = {
        value: createProviderToken(this.key, this.o.keyId, this.o.teamId, Math.floor(now / 1000)),
        at: now,
      };
    }
    return this.token.value;
  }

  private connect(): http2.ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    const session = http2.connect(this.host);
    session.on('error', (err) => this.o.log.warn({ err: err.message }, 'APNs session error'));
    session.on('goaway', () => session.close());
    session.on('close', () => {
      if (this.session === session) this.session = undefined;
    });
    // Keep the connection warm but let the process exit.
    session.unref();
    this.session = session;
    return session;
  }

  send(
    deviceToken: string,
    payload: Record<string, unknown>,
    opts: {
      priority?: 5 | 10;
      expirationSec?: number;
      collapseId?: string;
      pushType?: 'alert' | 'background';
    } = {},
  ): Promise<ApnsSendResult> {
    if (!/^[0-9a-f]{64,200}$/i.test(deviceToken)) {
      return Promise.resolve({
        ok: false,
        status: 400,
        reason: 'BadDeviceToken',
        unregister: true,
      });
    }
    const body = Buffer.from(JSON.stringify(payload));
    const headers: http2.OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': `/3/device/${deviceToken}`,
      authorization: `bearer ${this.providerToken()}`,
      'apns-topic': this.o.bundleId,
      'apns-push-type': opts.pushType ?? 'alert',
      'apns-priority': String(opts.priority ?? 10),
      'apns-expiration': String(Math.floor(Date.now() / 1000) + (opts.expirationSec ?? 3600)),
      'content-type': 'application/json',
      'content-length': body.length,
    };
    if (opts.collapseId) headers['apns-collapse-id'] = opts.collapseId.slice(0, 64);

    return new Promise((resolve, reject) => {
      let req: http2.ClientHttp2Stream;
      try {
        req = this.connect().request(headers);
      } catch (err) {
        reject(err);
        return;
      }
      let status = 0;
      let apnsId: string | undefined;
      const chunks: Buffer[] = [];
      req.setTimeout(15_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on('response', (h) => {
        status = Number(h[':status']);
        apnsId = h['apns-id'] as string | undefined;
      });
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('error', reject);
      req.on('close', () => {
        if (status === 0) {
          reject(new Error('APNs request closed without response'));
          return;
        }
        let reason: string | undefined;
        if (chunks.length) {
          try {
            reason = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reason?: string })
              .reason;
          } catch {
            reason = Buffer.concat(chunks).toString('utf8');
          }
        }
        resolve({
          ok: status === 200,
          status,
          reason,
          apnsId,
          unregister:
            status === 410 ||
            reason === 'BadDeviceToken' ||
            reason === 'Unregistered' ||
            reason === 'DeviceTokenNotForTopic',
        });
      });
      req.end(body);
    });
  }

  close(): void {
    this.session?.close();
    this.session = undefined;
  }
}
